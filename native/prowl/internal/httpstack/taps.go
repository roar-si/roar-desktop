package httpstack

import (
	"encoding/binary"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"roar.app/prowl/internal/ipc"
)

// Taps read WebSocket frames and Server-Sent Events as they pass, without
// changing or delaying them, and a collector bounds what is kept. They are
// ports of the reference proxy's websocket.ts, sse.ts and messages.ts, so a
// stream reads the same in the history whichever path captured it.

/* ───────────── Message collector ───────────── */

const (
	defaultMaxMessages  = 5000
	defaultMaxText      = 8 * 1024
	defaultMaxTextBytes = 1024 * 1024
)

// messageCollector keeps one flow's messages, dropping the oldest beyond its
// bounds and recording how many were dropped.
type messageCollector struct {
	mu          sync.Mutex
	now         func() time.Time
	list        []ipc.Message
	bytes       int
	seq         int
	dropped     int
	noticeAdded bool
}

func newMessageCollector(now func() time.Time) *messageCollector {
	return &messageCollector{now: now}
}

func (c *messageCollector) push(direction, kind, text string, bytes int64, truncated bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	shortened := utf16Len(text) > defaultMaxText
	if shortened {
		text = fmt.Sprintf("%s\n[message truncated; %d bytes]", utf16Slice(text, defaultMaxText), bytes)
	}
	c.seq++
	c.list = append(c.list, ipc.Message{
		Seq: c.seq, At: c.now().UnixMilli(), Direction: direction, Kind: kind,
		Text: text, Bytes: bytes, Truncated: truncated || shortened,
	})
	c.bytes += len(text)
	for len(c.list) > defaultMaxMessages || c.bytes > defaultMaxTextBytes {
		if len(c.list) == 0 {
			break
		}
		c.bytes -= len(c.list[0].Text)
		c.list = c.list[1:]
		c.dropped++
	}
}

// snapshot is the messages so far, without the dropped-message notice.
func (c *messageCollector) snapshot() []ipc.Message {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]ipc.Message, len(c.list))
	copy(out, c.list)
	return out
}

func (c *messageCollector) finish() []ipc.Message {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.dropped > 0 && !c.noticeAdded {
		c.noticeAdded = true
		plural := "s were"
		if c.dropped == 1 {
			plural = " was"
		}
		c.seq++
		c.list = append(c.list, ipc.Message{
			Seq: c.seq, At: c.now().UnixMilli(), Direction: ipc.DirectionDown, Kind: ipc.MessageNotice,
			Text:  fmt.Sprintf("%d earlier message%s dropped to keep this capture within its bound.", c.dropped, plural),
			Bytes: 0, Truncated: true,
		})
	}
	out := make([]ipc.Message, len(c.list))
	copy(out, c.list)
	return out
}

// utf16Len and utf16Slice measure text in UTF-16 code units, as the
// JavaScript reference's string lengths do.
func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func utf16Slice(s string, units int) string {
	n := 0
	for i, r := range s {
		width := 1
		if r >= 0x10000 {
			width = 2
		}
		if n+width > units {
			return s[:i]
		}
		n += width
	}
	return s
}

/* ───────────── WebSocket frames ───────────── */

const (
	defaultMaxMessage = 64 * 1024
	defaultMaxBuffer  = 1024 * 1024
)

type frameState struct {
	buffer            []byte
	fragments         [][]byte
	fragmentBytes     int
	fragmentOpcode    byte // 0 means none in progress; 1 text, 2 binary
	fragmentTruncated bool
	fragmentTotal     int64
	skipRemaining     int64
	skipOpcode        int // -1 none, 0 continuation, 1 text, 2 binary
	skipFin           bool
	skipTotal         int64
}

func newFrameState() *frameState { return &frameState{skipOpcode: -1} }

// frameTap reassembles WebSocket messages in each direction.
type frameTap struct {
	mu      sync.Mutex
	states  map[string]*frameState
	onMsg   func(direction, kind, text string, bytes int64, truncated bool)
	onError func(message string)
	maxMsg  int64
	maxBuf  int
}

func newFrameTap(onMessage func(direction, kind, text string, bytes int64, truncated bool), onError func(string)) *frameTap {
	return &frameTap{
		states: map[string]*frameState{ipc.DirectionUp: newFrameState(), ipc.DirectionDown: newFrameState()},
		onMsg:  onMessage, onError: onError,
		maxMsg: defaultMaxMessage, maxBuf: defaultMaxBuffer,
	}
}

func (t *frameTap) fail(message string) {
	if t.onError != nil {
		t.onError(message)
	}
}

func (t *frameTap) push(direction string, chunk []byte) {
	if len(chunk) == 0 {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	state := t.states[direction]
	if state.skipRemaining > 0 {
		t.consumeSkipped(state, direction, chunk)
		return
	}
	state.buffer = append(state.buffer, chunk...)
	if len(state.buffer) > t.maxBuf {
		t.fail("The WebSocket frame buffer grew past its bound; messages were not captured.")
		state.buffer = nil
		resetMessage(state)
		return
	}
	t.drain(state, direction)
}

func (t *frameTap) consumeSkipped(state *frameState, direction string, chunk []byte) {
	take := int64(len(chunk))
	if take > state.skipRemaining {
		take = state.skipRemaining
	}
	state.skipRemaining -= take
	state.skipTotal += take
	if state.skipRemaining > 0 {
		return
	}
	t.completeSkip(state, direction)
	if rest := chunk[take:]; len(rest) > 0 {
		state.buffer = append([]byte(nil), rest...)
		t.drain(state, direction)
	}
}

func (t *frameTap) completeSkip(state *frameState, direction string) {
	opcode, fin, total := state.skipOpcode, state.skipFin, state.skipTotal
	state.skipOpcode, state.skipFin, state.skipTotal = -1, false, 0
	if opcode < 0 {
		return
	}
	if opcode == 0 {
		if state.fragmentOpcode == 0 {
			t.fail("A WebSocket continuation frame arrived without a message to continue.")
			return
		}
		state.fragmentTotal += total
		state.fragmentTruncated = true
		if fin {
			t.finishFragments(state, direction)
		}
		return
	}
	if state.fragmentOpcode != 0 {
		t.fail("A new WebSocket message began before the previous one ended; the earlier message was dropped.")
		resetMessage(state)
	}
	if fin {
		kind, text := ipc.MessageBinary, fmt.Sprintf("Binary message of %d bytes was larger than the capture bound.", total)
		if opcode == 1 {
			kind, text = ipc.MessageText, fmt.Sprintf("Text message of %d bytes was larger than the capture bound.", total)
		}
		t.onMsg(direction, kind, text, total, true)
		return
	}
	state.fragmentTruncated = true
	state.fragmentOpcode = byte(opcode)
	state.fragmentTotal = total
}

func (t *frameTap) drain(state *frameState, direction string) {
	for {
		if state.skipRemaining > 0 {
			return
		}
		buffer := state.buffer
		if len(buffer) < 2 {
			return
		}
		first, second := buffer[0], buffer[1]
		fin := first&0x80 != 0
		rsv := first & 0x70
		opcode := first & 0x0f
		masked := second&0x80 != 0
		length := int64(second & 0x7f)
		offset := 2
		switch length {
		case 126:
			if len(buffer) < 4 {
				return
			}
			length = int64(binary.BigEndian.Uint16(buffer[2:4]))
			offset = 4
		case 127:
			if len(buffer) < 10 {
				return
			}
			high := binary.BigEndian.Uint32(buffer[2:6])
			low := binary.BigEndian.Uint32(buffer[6:10])
			if high > 0x1f_ffff {
				t.fail("A WebSocket frame declared a payload larger than can be handled; capture stopped for this direction.")
				state.buffer = nil
				resetMessage(state)
				return
			}
			length = int64(high)<<32 | int64(low)
			offset = 10
		}
		maskOffset := offset
		if masked {
			offset += 4
		}
		if len(buffer) < offset {
			return
		}
		if rsv != 0 {
			t.fail("A compressed WebSocket frame was seen; message capture needs an uncompressed handshake.")
			state.buffer = nil
			resetMessage(state)
			return
		}
		control := opcode >= 0x8
		if control && (!fin || length > 125) {
			t.fail("A WebSocket control frame was fragmented or too large; capture stopped for this direction.")
			state.buffer = nil
			resetMessage(state)
			return
		}
		if length > t.maxMsg {
			available := int64(len(buffer) - offset)
			if available > length {
				available = length
			}
			state.buffer = append([]byte(nil), buffer[offset+int(available):]...)
			state.skipRemaining = length - available
			state.skipOpcode = -1
			if opcode <= 2 {
				state.skipOpcode = int(opcode)
			}
			state.skipFin = fin
			state.skipTotal = available
			if state.skipRemaining == 0 {
				t.completeSkip(state, direction)
			}
			continue
		}
		if int64(len(buffer)) < int64(offset)+length {
			return
		}
		payload := append([]byte(nil), buffer[offset:offset+int(length)]...)
		if masked {
			mask := buffer[maskOffset : maskOffset+4]
			for i := range payload {
				payload[i] ^= mask[i&3]
			}
		}
		state.buffer = append([]byte(nil), buffer[offset+int(length):]...)
		t.frame(state, direction, fin, opcode, payload)
	}
}

func (t *frameTap) frame(state *frameState, direction string, fin bool, opcode byte, payload []byte) {
	switch opcode {
	case 0x8:
		code, reason := 1005, ""
		if len(payload) >= 2 {
			code = int(binary.BigEndian.Uint16(payload[:2]))
			reason = strings.ToValidUTF8(string(payload[2:]), "�")
		}
		text := fmt.Sprintf("Close %d", code)
		if reason != "" {
			text = fmt.Sprintf("Close %d: %s", code, reason)
		}
		t.onMsg(direction, ipc.MessageClose, text, int64(len(payload)), false)
		resetMessage(state)
	case 0x9, 0xa:
	case 0x0:
		if state.fragmentOpcode == 0 {
			t.fail("A WebSocket continuation frame arrived without a message to continue.")
			return
		}
		t.addFragment(state, payload)
		if fin {
			t.finishFragments(state, direction)
		}
	case 0x1, 0x2:
		if state.fragmentOpcode != 0 {
			t.fail("A new WebSocket message began before the previous one ended; the earlier message was dropped.")
			resetMessage(state)
		}
		if fin {
			t.emitPayload(direction, opcode, payload, false, int64(len(payload)))
		} else {
			state.fragmentOpcode = opcode
			t.addFragment(state, payload)
		}
	default:
		t.fail(fmt.Sprintf("A WebSocket frame used an unknown opcode (%d).", opcode))
	}
}

func (t *frameTap) addFragment(state *frameState, payload []byte) {
	state.fragmentTotal += int64(len(payload))
	if state.fragmentTruncated {
		return
	}
	if int64(state.fragmentBytes+len(payload)) > t.maxMsg {
		state.fragmentTruncated = true
		return
	}
	state.fragments = append(state.fragments, payload)
	state.fragmentBytes += len(payload)
}

func (t *frameTap) finishFragments(state *frameState, direction string) {
	opcode := state.fragmentOpcode
	if opcode == 0 {
		opcode = 1
	}
	total, truncated := state.fragmentTotal, state.fragmentTruncated
	var payload []byte
	for _, fragment := range state.fragments {
		payload = append(payload, fragment...)
	}
	resetMessage(state)
	t.emitPayload(direction, opcode, payload, truncated, total)
}

func (t *frameTap) emitPayload(direction string, opcode byte, payload []byte, truncated bool, total int64) {
	if opcode == 0x1 {
		text := strings.ToValidUTF8(string(payload), "�")
		if truncated {
			text = fmt.Sprintf("%s\n[message truncated; %d bytes]", utf16Slice(text, int(t.maxMsg)), total)
		}
		t.onMsg(direction, ipc.MessageText, text, total, truncated)
		return
	}
	text := describeBinary(total)
	if truncated {
		text = fmt.Sprintf("Binary message, %d bytes; only the first %d bytes were kept.", total, len(payload))
	}
	t.onMsg(direction, ipc.MessageBinary, text, total, truncated)
}

func describeBinary(bytes int64) string {
	if bytes == 1 {
		return "Binary message, 1 byte."
	}
	return fmt.Sprintf("Binary message, %d bytes.", bytes)
}

func resetMessage(state *frameState) {
	state.fragments = nil
	state.fragmentBytes = 0
	state.fragmentOpcode = 0
	state.fragmentTruncated = false
	state.fragmentTotal = 0
}

/* ───────────── Server-Sent Events ───────────── */

const defaultMaxEvent = 64 * 1024

var retryDigits = regexp.MustCompile(`^\d+$`)

// sseTap reports each event as soon as its terminating blank line arrives.
type sseTap struct {
	mu           sync.Mutex
	onEvent      func(text string, bytes int64, truncated bool)
	maxEvent     int
	pending      string
	partial      []byte
	event        *string
	id           *string
	retry        *int64
	data         []string
	dataBytes    int
	truncated    bool
	skippingLine bool
}

func newSSETap(onEvent func(text string, bytes int64, truncated bool)) *sseTap {
	return &sseTap{onEvent: onEvent, maxEvent: defaultMaxEvent}
}

// decode appends a chunk's complete UTF-8 to pending, holding back a sequence
// split across chunks — the streaming decoder's behavior.
func (t *sseTap) decode(chunk []byte, final bool) {
	data := append(t.partial, chunk...)
	t.partial = nil
	if !final {
		cut := len(data)
		for back := 1; back <= 3 && back <= len(data); back++ {
			b := data[len(data)-back]
			if b&0xC0 == 0x80 {
				continue
			}
			if b >= 0xC0 {
				need := 2
				if b >= 0xE0 {
					need = 3
				}
				if b >= 0xF0 {
					need = 4
				}
				if need > back {
					cut = len(data) - back
				}
			}
			break
		}
		t.partial = append([]byte(nil), data[cut:]...)
		data = data[:cut]
	}
	t.pending += strings.ToValidUTF8(string(data), "�")
}

func (t *sseTap) push(chunk []byte) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.decode(chunk, false)
	if t.skippingLine {
		end := strings.IndexAny(t.pending, "\r\n")
		if end < 0 {
			t.pending = ""
			return
		}
		t.pending = t.pending[end+1:]
		t.skippingLine = false
	}
	t.drain(false)
	if !t.skippingLine && utf16Len(t.pending) > t.maxEvent*2 && !strings.ContainsAny(t.pending, "\r\n") {
		t.truncated = true
		t.pending = ""
		t.skippingLine = true
	}
}

func (t *sseTap) end() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.decode(nil, true)
	if t.skippingLine {
		t.pending = ""
		t.skippingLine = false
		t.truncated = true
	}
	t.drain(true)
	if t.pending != "" {
		line := utf16Slice(t.pending, t.maxEvent*2)
		if len(line) < len(t.pending) {
			t.truncated = true
		}
		t.pending = ""
		t.line(line)
	}
	t.dispatch()
}

func (t *sseTap) drain(final bool) {
	for {
		index := strings.IndexAny(t.pending, "\r\n")
		if index < 0 {
			return
		}
		if t.pending[index] == '\r' && index == len(t.pending)-1 && !final {
			return
		}
		skip := 1
		if t.pending[index] == '\r' && index+1 < len(t.pending) && t.pending[index+1] == '\n' {
			skip = 2
		}
		if utf16Len(t.pending[:index]) > t.maxEvent*2 {
			t.truncated = true
			t.pending = t.pending[index+skip:]
			continue
		}
		line := t.pending[:index]
		t.pending = t.pending[index+skip:]
		t.line(line)
	}
}

func (t *sseTap) line(line string) {
	if line == "" {
		t.dispatch()
		return
	}
	if strings.HasPrefix(line, ":") {
		return
	}
	field, value := line, ""
	if colon := strings.IndexByte(line, ':'); colon >= 0 {
		field, value = line[:colon], line[colon+1:]
	}
	value = strings.TrimPrefix(value, " ")
	switch field {
	case "event":
		v := value
		t.event = &v
	case "data":
		t.addData(value)
	case "id":
		if !strings.ContainsRune(value, 0) {
			v := value
			t.id = &v
		}
	case "retry":
		if retryDigits.MatchString(value) {
			if retry, err := strconv.ParseInt(value, 10, 64); err == nil && retry <= 9007199254740991 {
				t.retry = &retry
			}
		}
	}
}

func (t *sseTap) addData(value string) {
	if t.truncated {
		return
	}
	room := t.maxEvent - t.dataBytes
	if room <= 0 {
		t.truncated = true
		return
	}
	if utf16Len(value) > room {
		t.data = append(t.data, utf16Slice(value, room))
		t.dataBytes += room
		t.truncated = true
		return
	}
	t.data = append(t.data, value)
	t.dataBytes += utf16Len(value) + 1
}

func (t *sseTap) dispatch() {
	if len(t.data) == 0 && t.event == nil && t.id == nil && t.retry == nil {
		return
	}
	event := "message"
	if t.event != nil {
		event = *t.event
	}
	data := strings.Join(t.data, "\n")
	parts := []string{"event: " + event}
	if t.id != nil {
		parts = append(parts, "id: "+*t.id)
	}
	if t.retry != nil {
		parts = append(parts, "retry: "+strconv.FormatInt(*t.retry, 10))
	}
	parts = append(parts, "data: "+data)
	if t.truncated {
		parts = append(parts, "[event truncated at the capture bound]")
	}
	t.onEvent(strings.Join(parts, "\n"), int64(t.dataBytes), t.truncated)
	t.event, t.id, t.retry = nil, nil, nil
	t.data = nil
	t.dataBytes = 0
	t.truncated = false
}

var _ = utf8.RuneError
