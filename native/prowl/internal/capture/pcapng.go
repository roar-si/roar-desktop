package capture

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"math/bits"
)

// The pcapng format, as far as this daemon writes and recovers it
// (draft-ietf-opsawg-pcapng). Every file is one section in little-endian byte
// order: a Section Header Block, one Interface Description Block for the
// tunnel with the raw-IP link type and nanosecond timestamps, then one
// Enhanced Packet Block per packet. The writer is in this package rather than
// a dependency because the format the daemon needs is these three blocks, and
// a privileged service carries no code it does not use.
const (
	blockSectionHeader = 0x0A0D0D0A
	blockInterface     = 0x00000001
	blockEnhanced      = 0x00000006

	byteOrderMagic = 0x1A2B3C4D

	// linkTypeRaw is LINKTYPE_RAW: every packet begins with its IPv4 or IPv6
	// header, which is exactly what the tunnel carries.
	linkTypeRaw = 101

	optEndOfOptions = 0
	optEPBComment   = 1
	optSHBOS        = 3
	optSHBUserAppl  = 4
	optIfName       = 2
	optIfTsresol    = 9
	optEPBFlags     = 2

	// tsresolNanoseconds is if_tsresol for 10^-9 seconds.
	tsresolNanoseconds = 9

	// blockOverhead is the block type, the two total-length fields.
	blockOverhead = 12
	// enhancedFixed is an EPB's fixed body: interface, two timestamp words,
	// captured and original lengths.
	enhancedFixed = 20
	// flagsOption is the epb_flags option with its header, plus the end of
	// options marker.
	flagsOption = 4 + 4 + 4

	// maxPacket is the largest packet a block carries: the tunnel's own limit.
	maxPacket = 65535
	// maxComment bounds a packet comment; the meta's JSON is a few hundred
	// bytes, and the ipc package's own raw-bytes bound is the ceiling.
	maxComment = 4096
	// maxBlock bounds a block a reader accepts, so a corrupt length cannot ask
	// for gigabytes. The largest block this writer produces is an EPB around a
	// maxPacket packet with a maxComment comment.
	maxBlock = blockOverhead + enhancedFixed + maxPacket + 3 + flagsOption + maxComment + 8
)

// Direction is which way a packet crossed the tunnel, from the host's side of
// the interface — the way a capture of the tunnel interface reads in any
// packet analyser.
type Direction uint8

const (
	// Inbound is a packet the daemon wrote to the tunnel: the host received
	// it.
	Inbound Direction = 1
	// Outbound is a packet the daemon read from the tunnel: the host sent it.
	Outbound Direction = 2
)

// String names a direction for logs and tests.
func (d Direction) String() string {
	switch d {
	case Inbound:
		return "inbound"
	case Outbound:
		return "outbound"
	default:
		return "unknown"
	}
}

// pcapngWriter writes one pcapng section. It is not safe for concurrent use;
// the recorder's writer goroutine is its only caller.
type pcapngWriter struct {
	w       *bufio.Writer
	written int64
	block   []byte
}

// newPcapngWriter writes the section and interface headers and returns a
// writer for the packets. application and system name the writer and the
// operating system in the section header; iface names the tunnel in the
// interface header. Empty strings are left out.
func newPcapngWriter(w io.Writer, application, system, iface string) (*pcapngWriter, error) {
	p := &pcapngWriter{w: bufio.NewWriterSize(w, 256<<10), block: make([]byte, 0, maxBlock)}

	body := make([]byte, 0, 64)
	body = binary.LittleEndian.AppendUint32(body, byteOrderMagic)
	body = binary.LittleEndian.AppendUint16(body, 1) // major version
	body = binary.LittleEndian.AppendUint16(body, 0) // minor version
	// The section length is unknown while the file is still being written;
	// -1 is the format's own word for that.
	body = binary.LittleEndian.AppendUint64(body, math.MaxUint64)
	body = appendStringOption(body, optSHBOS, system)
	body = appendStringOption(body, optSHBUserAppl, application)
	body = appendEndOfOptions(body)
	if err := p.writeBlock(blockSectionHeader, body); err != nil {
		return nil, err
	}

	body = body[:0]
	body = binary.LittleEndian.AppendUint16(body, linkTypeRaw)
	body = binary.LittleEndian.AppendUint16(body, 0) // reserved
	// A snap length of zero means no limit: every packet is kept whole.
	body = binary.LittleEndian.AppendUint32(body, 0)
	body = appendStringOption(body, optIfName, iface)
	body = appendOption(body, optIfTsresol, []byte{tsresolNanoseconds})
	body = appendEndOfOptions(body)
	if err := p.writeBlock(blockInterface, body); err != nil {
		return nil, err
	}
	return p, nil
}

// packetBlockSize is the size of the block writePacket produces for a packet
// of length n with a comment of c bytes, which is what rotation compares
// against its limit.
func packetBlockSize(n, comment int) int64 {
	size := int64(blockOverhead + enhancedFixed + pad4(n) + flagsOption)
	if c := pad4(comment); c > 0 {
		size += int64(4 + c) // the option header plus its padded value
	}
	return size
}

// writePacket appends one Enhanced Packet Block. at is the packet's time in
// nanoseconds since the Unix epoch; comment, when not empty, rides in the
// block's opt_comment option as the JSON the packet's meta renders.
func (p *pcapngWriter) writePacket(at int64, direction Direction, packet []byte, comment string) error {
	if len(packet) == 0 || len(packet) > maxPacket {
		return fmt.Errorf("capture: a packet of %d bytes cannot be written; packets are 1 to %d bytes", len(packet), maxPacket)
	}
	if len(comment) > maxComment {
		comment = comment[:maxComment]
	}
	if at < 0 {
		at = 0
	}
	stamp := uint64(at)
	body := p.block[:0]
	body = binary.LittleEndian.AppendUint32(body, 0) // the tunnel's interface
	body = binary.LittleEndian.AppendUint32(body, uint32(stamp>>32))
	body = binary.LittleEndian.AppendUint32(body, uint32(stamp))
	body = binary.LittleEndian.AppendUint32(body, uint32(len(packet)))
	body = binary.LittleEndian.AppendUint32(body, uint32(len(packet)))
	body = append(body, packet...)
	body = appendPadding(body, len(packet))
	var flags [4]byte
	binary.LittleEndian.PutUint32(flags[:], uint32(direction&0x3))
	body = appendOption(body, optEPBFlags, flags[:])
	body = appendStringOption(body, optEPBComment, comment)
	body = appendEndOfOptions(body)
	p.block = body[:0]
	return p.writeBlock(blockEnhanced, body)
}

// Written is how many bytes the writer has produced, including those still
// buffered.
func (p *pcapngWriter) Written() int64 { return p.written }

// Flush hands the buffered blocks to the file.
func (p *pcapngWriter) Flush() error { return p.w.Flush() }

// writeBlock frames body as one block. The header and trailer are written
// around it directly, so a block is never copied twice.
func (p *pcapngWriter) writeBlock(kind uint32, body []byte) error {
	total := uint32(blockOverhead + len(body))
	var header [8]byte
	binary.LittleEndian.PutUint32(header[0:4], kind)
	binary.LittleEndian.PutUint32(header[4:8], total)
	if _, err := p.w.Write(header[:]); err != nil {
		return err
	}
	if _, err := p.w.Write(body); err != nil {
		return err
	}
	if _, err := p.w.Write(header[4:8]); err != nil {
		return err
	}
	p.written += int64(total)
	return nil
}

func appendOption(body []byte, code uint16, value []byte) []byte {
	body = binary.LittleEndian.AppendUint16(body, code)
	body = binary.LittleEndian.AppendUint16(body, uint16(len(value)))
	body = append(body, value...)
	return appendPadding(body, len(value))
}

func appendStringOption(body []byte, code uint16, value string) []byte {
	if value == "" {
		return body
	}
	// An option's length is sixteen bits; a name that long is truncated rather
	// than written with a length that lies.
	if len(value) > 0xFFFF-3 {
		value = value[:0xFFFF-3]
	}
	return appendOption(body, code, []byte(value))
}

func appendEndOfOptions(body []byte) []byte {
	return binary.LittleEndian.AppendUint32(body, optEndOfOptions)
}

func appendPadding(body []byte, n int) []byte {
	for i := n; i < pad4(n); i++ {
		body = append(body, 0)
	}
	return body
}

func pad4(n int) int { return (n + 3) &^ 3 }

// errNotOurs means a file is not a pcapng section this daemon could have
// written, so recovery leaves it alone instead of reporting numbers for it.
var errNotOurs = errors.New("capture: the file is not a little-endian pcapng capture")

// scanResult is what recovery learns from a capture file the daemon did not
// close: how many whole packets it holds, the first and last packet times in
// nanoseconds, and the length of the prefix that is whole blocks. A file cut
// off mid-block — the daemon stopped while a block was buffered — keeps every
// packet before the cut.
type scanResult struct {
	packets int64
	first   int64
	last    int64
	valid   int64
}

// scanPcapng reads a capture's block headers and the fixed part of each
// packet block. It reads the file once, front to back, and never holds more
// than one block. Only the little-endian sections this package writes are
// accepted; the interface's timestamp resolution is read from its header
// rather than assumed.
func scanPcapng(r io.Reader) (scanResult, error) {
	reader := bufio.NewReaderSize(r, 256<<10)
	var (
		result     scanResult
		header     [8]byte
		resolution []uint64 // per interface: units per second
		body       = make([]byte, 0, 4096)
		position   int64
	)
	for {
		if _, err := io.ReadFull(reader, header[:]); err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return result, nil
			}
			return result, err
		}
		kind := binary.LittleEndian.Uint32(header[0:4])
		total := binary.LittleEndian.Uint32(header[4:8])
		if position == 0 && kind != blockSectionHeader {
			return result, errNotOurs
		}
		if total < blockOverhead || total%4 != 0 || total > maxBlock {
			// A length the writer cannot have produced ends the readable
			// prefix; everything before it stands.
			return result, nil
		}
		remaining := int(total) - 8
		if cap(body) < remaining {
			body = make([]byte, remaining)
		}
		body = body[:remaining]
		if _, err := io.ReadFull(reader, body); err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return result, nil
			}
			return result, err
		}
		if binary.LittleEndian.Uint32(body[remaining-4:]) != total {
			return result, nil
		}
		content := body[:remaining-4]
		switch kind {
		case blockSectionHeader:
			if len(content) < 16 || binary.LittleEndian.Uint32(content[0:4]) != byteOrderMagic {
				return result, errNotOurs
			}
			resolution = resolution[:0]
		case blockInterface:
			if len(content) < 8 {
				return result, nil
			}
			resolution = append(resolution, interfaceResolution(content[8:]))
		case blockEnhanced:
			if len(content) < enhancedFixed {
				return result, nil
			}
			iface := binary.LittleEndian.Uint32(content[0:4])
			if int(iface) >= len(resolution) {
				return result, nil
			}
			raw := uint64(binary.LittleEndian.Uint32(content[4:8]))<<32 | uint64(binary.LittleEndian.Uint32(content[8:12]))
			at := toNanoseconds(raw, resolution[iface])
			if result.packets == 0 {
				result.first = at
			}
			result.last = at
			result.packets++
		}
		position += int64(total)
		result.valid = position
	}
}

// interfaceResolution reads if_tsresol from an interface block's options and
// returns the timestamp units per second. Without the option the format's
// default is microseconds.
func interfaceResolution(options []byte) uint64 {
	for len(options) >= 4 {
		code := binary.LittleEndian.Uint16(options[0:2])
		length := int(binary.LittleEndian.Uint16(options[2:4]))
		if code == optEndOfOptions || 4+length > len(options) {
			break
		}
		if code == optIfTsresol && length >= 1 {
			value := options[4]
			exponent := uint64(value & 0x7F)
			base := uint64(10)
			if value&0x80 != 0 {
				base = 2
			}
			units := uint64(1)
			for i := uint64(0); i < exponent; i++ {
				if units > math.MaxUint64/base {
					return 1_000_000
				}
				units *= base
			}
			return units
		}
		options = options[4+pad4(length):]
	}
	return 1_000_000
}

// toNanoseconds converts a timestamp in units-per-second to nanoseconds.
func toNanoseconds(raw, units uint64) int64 {
	if units == 0 {
		return 0
	}
	if units == 1_000_000_000 {
		return int64(raw & math.MaxInt64)
	}
	seconds := raw / units
	fraction := raw % units
	// fraction*1e9 can exceed 64 bits for resolutions finer than a
	// nanosecond; the 128-bit product divided by units is below 1e9, so the
	// division cannot overflow (hi < units because fraction < units).
	hi, lo := bits.Mul64(fraction, 1_000_000_000)
	sub, _ := bits.Div64(hi, lo, units)
	ns := seconds*1_000_000_000 + sub
	return int64(ns & math.MaxInt64)
}
