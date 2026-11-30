package httpstack

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/quic-go/quic-go/http3"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/rules"
)

// WebSocket handshakes, ported from the reference proxy's handleWebSocket. The
// handshake runs through the rules like any request; a 101 from the server
// turns the connection into a spliced pair whose frames a tap reads in both
// directions, and the messages it reads are reported live while the socket is
// open and in full when it closes.

// messageFlushInterval is how often live messages are reported.
const messageFlushInterval = 250 * time.Millisecond

func (s *session) webSocket(w http.ResponseWriter, r *http.Request, method string, target *rules.URL, rawHeaders []ipc.Header) {
	stack := s.stack
	settings := stack.Settings()
	limit := settings.BodyLimit
	ctx := r.Context()
	initialHeaders, tab := stripRoarHeaders(rawHeaders)
	state := &exchangeState{flowID: stack.newFlowID(), requestHeaders: initialHeaders, messages: newMessageCollector(stack.now), websocket: true}
	start := s.flowStart(state.flowID, method, target, initialHeaders, tab)
	stack.emit(ipc.Event{Type: ipc.EventFlowStarted, Flow: start})
	s.attribute(state.flowID)
	flowID := state.flowID
	switching := http.StatusSwitchingProtocols
	switchingText := "Switching Protocols"
	state.status, state.statusText = &switching, &switchingText
	finish := func(errText string) { s.finish(state, start, errText) }
	rejectHandshake := func(message string) {
		status := http.StatusServiceUnavailable
		text := "Service Unavailable"
		state.status, state.statusText = &status, &text
		state.responseHeaders = []ipc.Header{{Name: "content-type", Value: "text/plain; charset=utf-8"}}
		state.responseBody = textBody(message, "text/plain; charset=utf-8", limit)
		state.websocket = false
		sendPlain(w, status, message, flowID)
		finish(message)
	}
	abort := func(errText string) {
		finish(errText)
		panic(http.ErrAbortHandler)
	}
	fail := func(status int, message, errText string) {
		text := http.StatusText(status)
		state.status, state.statusText = &status, &text
		state.websocket = false
		state.responseHeaders = []ipc.Header{{Name: "content-type", Value: "text/plain; charset=utf-8"}}
		state.responseBody = textBody(message, "text/plain; charset=utf-8", limit)
		sendPlain(w, status, message, flowID)
		finish(errText)
	}
	onFailure := func(err error) {
		var refusal *BreakpointRefusal
		switch {
		case errors.Is(err, ErrBreakpointExpired):
			abort(ErrBreakpointExpired.Error())
		case errors.As(err, &refusal):
			rejectHandshake(refusal.Message)
		default:
			abort(err.Error())
		}
	}

	engine := stack.config.Rules
	request := &rules.Request{Method: method, URL: target.Clone(), Headers: rules.CloneHeaders(initialHeaders)}
	breakpointMocked := false
	onBreakpoint := s.breakpointHandler(flowID, "WebSocket handshake ", func(string) bool { return false }, &breakpointMocked)
	requestContext := &rules.Context{Stage: rules.StageRequest, Protocol: s.protocol, Request: request, OnBreakpoint: onBreakpoint}
	if engine.HasRules(rules.StageRequest) {
		result, err := engine.Run(ctx, requestContext)
		state.trace = append(state.trace, result.Trace...)
		state.matched = append(state.matched, result.Matched...)
		if err != nil {
			onFailure(err)
			return
		}
		if result.Terminal == rules.TerminalAbort {
			abort("Aborted by a network rule.")
			return
		}
	}
	state.requestHeaders = request.Headers

	runResponseRules := func(response *rules.Response) bool {
		if !engine.HasRules(rules.StageResponse) {
			return true
		}
		result, err := engine.Run(ctx, &rules.Context{Stage: rules.StageResponse, Protocol: s.protocol, Request: request, Response: response, OnBreakpoint: onBreakpoint})
		state.trace = append(state.trace, result.Trace...)
		state.matched = append(state.matched, result.Matched...)
		if err != nil {
			onFailure(err)
			return false
		}
		if result.Terminal == rules.TerminalAbort {
			abort("Aborted by a network rule.")
			return false
		}
		return true
	}

	if requestContext.Response != nil {
		state.mocked = true
		answer := requestContext.Response
		response := &rules.Response{Status: answer.Status, StatusText: answer.StatusText, Headers: rules.CloneHeaders(answer.Headers), BodyText: answer.BodyText}
		original := response.BodyText
		if !runResponseRules(response) {
			return
		}
		state.mocked = state.mocked || breakpointMocked
		state.websocket = false
		state.rewritten = !sameText(response.BodyText, original)
		s.sendAnswer(w, state, method, response, limit, finish)
		return
	}

	forwarded, _ := stripRoarHeaders(request.Headers)
	state.requestHeaders = forwarded
	if request.URL.Origin() != target.Origin() {
		state.finalURL = request.URL.String()
		s.warnRuleMovedOrigin(target, request.URL, forwarded, state.matched)
	} else if request.URL.String() != target.String() {
		state.finalURL = request.URL.String()
	}

	upstreamConn, err := s.upstreamFor().dialForUpgrade(stack.ctx, request.URL)
	if err != nil {
		fail(http.StatusBadGateway, fmt.Sprintf("Roar could not reach %s: %s", request.URL.Host(), err), err.Error())
		return
	}
	closeUpstream := true
	defer func() {
		if closeUpstream {
			_ = upstreamConn.Close()
		}
	}()
	tlsInfo, server, localPort := connectionFacts(upstreamConn, false)
	if tlsInfo != nil {
		protocol := ipc.ProtoHTTP1
		tlsInfo.UpstreamProtocol = &protocol
	}
	state.tls, state.server, state.localPort = mergeTLS(s.downTLS, tlsInfo), server, localPort

	handshake, handshakeHeaders := request, forwarded
	if extendedConnectWebSocket(s.protocol, r) {
		// The client spoke RFC 8441 over HTTP/2 or RFC 9220 over HTTP/3; the
		// server is asked with the classic HTTP/1.1 upgrade, which needs a key
		// and a version the extended CONNECT does not carry. The frames are
		// the same bytes.
		handshake = &rules.Request{Method: http.MethodGet, URL: request.URL, Headers: request.Headers}
		if _, ok := rules.HeaderValue(handshakeHeaders, "sec-websocket-key"); !ok {
			handshakeHeaders = rules.SetHeader(handshakeHeaders, "sec-websocket-key", newWebSocketKey())
		}
		if _, ok := rules.HeaderValue(handshakeHeaders, "sec-websocket-version"); !ok {
			handshakeHeaders = rules.SetHeader(handshakeHeaders, "sec-websocket-version", "13")
		}
	}
	if err := writeHandshake(upstreamConn, handshake, handshakeHeaders); err != nil {
		fail(http.StatusBadGateway, fmt.Sprintf("Roar could not reach %s: %s", request.URL.Host(), err), err.Error())
		return
	}
	_ = upstreamConn.SetReadDeadline(stack.now().Add(UpstreamTimeout))
	upstreamReader := bufio.NewReader(upstreamConn)
	upstreamResponse, err := http.ReadResponse(upstreamReader, nil)
	_ = upstreamConn.SetReadDeadline(time.Time{})
	if err != nil {
		fail(http.StatusBadGateway, fmt.Sprintf("Roar could not reach %s: %s", request.URL.Host(), err), err.Error())
		return
	}
	status := upstreamResponse.StatusCode
	statusText := statusTextOf(upstreamResponse)
	responseHeaders := fromHTTPHeader(upstreamResponse.Header, "")
	state.status, state.statusText = &status, &statusText
	state.responseHeaders = responseHeaders
	response := &rules.Response{Status: status, StatusText: statusText, Headers: rules.CloneHeaders(responseHeaders)}

	if status != http.StatusSwitchingProtocols {
		// The server answered the handshake with an ordinary response.
		read := readBody(upstreamResponse.Body, limit)
		_ = upstreamResponse.Body.Close()
		if read.err != nil {
			fail(http.StatusBadGateway, "The response body could not be read.", read.err.Error())
			return
		}
		contentType, _ := rules.HeaderValue(responseHeaders, "content-type")
		encoding, _ := rules.HeaderValue(responseHeaders, "content-encoding")
		size := contentLengthOf(responseHeaders)
		if size < 0 {
			size = read.total
		}
		captured := &capturedBody{data: read.prefix, size: size, truncated: !read.complete, contentType: contentType, contentEncoding: encoding}
		response.BodyText = BodyText(read.prefix, contentType, encoding, !read.complete, limit)
		original := response.BodyText
		if !runResponseRules(response) {
			return
		}
		state.mocked = state.mocked || breakpointMocked
		state.websocket = false
		state.status, state.statusText = &response.Status, &response.StatusText
		state.responseHeaders = response.Headers
		allowBody := statusHasBody(response.Status) && method != http.MethodHead
		if !allowBody {
			state.responseBody = &capturedBody{contentType: contentType}
			s.writeBuffered(w, state, method, nil, false, finish)
			return
		}
		if !sameText(response.BodyText, original) {
			state.rewritten = true
			newType, _ := rules.HeaderValue(response.Headers, "content-type")
			state.responseBody = textBody(derefText(response.BodyText), newType, limit)
			s.writeBuffered(w, state, method, []byte(derefText(response.BodyText)), true, finish)
			return
		}
		state.responseBody = captured
		s.writeBuffered(w, state, method, read.prefix, true, finish)
		return
	}

	if !runResponseRules(response) {
		return
	}
	state.mocked = state.mocked || breakpointMocked
	state.responseHeaders = response.Headers
	if response.Status == http.StatusSwitchingProtocols && response.BodyText != nil {
		message := "A response rule added a body to a WebSocket handshake, which cannot carry one."
		failure := http.StatusInternalServerError
		text := "Internal Server Error"
		state.status, state.statusText = &failure, &text
		state.websocket = false
		state.responseHeaders = []ipc.Header{{Name: "content-type", Value: "text/plain; charset=utf-8"}}
		state.responseBody = textBody(message, "text/plain; charset=utf-8", limit)
		sendPlain(w, failure, message, flowID)
		finish(message)
		return
	}
	if response.Status != http.StatusSwitchingProtocols {
		state.websocket = false
		state.status, state.statusText = &response.Status, &response.StatusText
		text := derefText(response.BodyText)
		contentType, _ := rules.HeaderValue(response.Headers, "content-type")
		state.responseBody = textBody(text, contentType, limit)
		state.rewritten = response.BodyText != nil
		s.writeBuffered(w, state, method, []byte(text), statusHasBody(response.Status) && method != http.MethodHead, finish)
		return
	}

	if s.h3 != nil {
		s.upgradeH3(w, response, state, flowID, finish, upstreamConn, upstreamReader, &closeUpstream)
		return
	}
	if extendedConnectWebSocket(s.protocol, r) {
		s.upgradeH2(w, r, response, state, flowID, finish, upstreamConn, upstreamReader, &closeUpstream)
		return
	}

	// The upgrade: take the client's connection and splice the two.
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		fail(http.StatusInternalServerError, "This connection cannot be upgraded.", "the server connection does not support hijacking")
		return
	}
	s.hijacked.Add(1)
	defer s.hijacked.Done()
	client, clientBuffer, err := hijacker.Hijack()
	if err != nil {
		finish(err.Error())
		return
	}
	defer client.Close()
	head := upgradeResponseHead(response.Headers, flowID)
	if _, err := client.Write([]byte(head)); err != nil {
		finish(err.Error())
		return
	}
	state.messages.push(ipc.DirectionDown, ipc.MessageOpen, "WebSocket open", 0, false)

	var flushMu sync.Mutex
	flushPending := false
	tap := newFrameTap(func(direction, kind, text string, bytes int64, truncated bool) {
		state.messages.push(direction, kind, text, bytes, truncated)
		flushMu.Lock()
		schedule := !flushPending
		flushPending = true
		flushMu.Unlock()
		if schedule {
			time.AfterFunc(messageFlushInterval, func() {
				flushMu.Lock()
				flushPending = false
				flushMu.Unlock()
				state.mu.Lock()
				done := state.finished
				state.mu.Unlock()
				if !done {
					stack.emit(ipc.Event{Type: ipc.EventFlowUpdated, ID: flowID, Messages: state.messages.snapshot()})
				}
			})
		}
	}, func(message string) {
		stack.logger.Debug("httpstack: WebSocket capture", "flow", flowID, "detail", message)
	})

	closeUpstream = false
	splice(stack.ctx, client, clientBuffer.Reader, upstreamConn, upstreamReader, tap, state)
	finish("")
}

// dialForUpgrade opens a raw connection for a WebSocket handshake: TLS for
// wss with HTTP/1.1 only, since the handshake is an HTTP/1.1 upgrade.
func (u *upstream) dialForUpgrade(ctx context.Context, target *rules.URL) (net.Conn, error) {
	address := net.JoinHostPort(target.HostnameBare(), strconv.Itoa(target.Port()))
	dialCtx, cancel := context.WithTimeout(ctx, UpstreamTimeout)
	defer cancel()
	if target.Scheme() == "https" {
		if conn := u.takeFirstTLS(address); conn != nil {
			if conn.ConnectionState().NegotiatedProtocol != "h2" {
				return conn, nil
			}
			// An HTTP/2 connection cannot carry an HTTP/1.1 upgrade.
			_ = conn.Close()
		}
		raw, err := u.dialTCP(dialCtx, address)
		if err != nil {
			return nil, err
		}
		conn, err := u.stack.upstreamTLS(dialCtx, raw, target.HostnameBare(), []string{"http/1.1"})
		if err != nil {
			_ = raw.Close()
			return nil, err
		}
		return conn, nil
	}
	if conn := u.takeFirstRaw(address); conn != nil {
		return conn, nil
	}
	return u.dialTCP(dialCtx, address)
}

// writeHandshake sends the WebSocket handshake request upstream.
func writeHandshake(conn net.Conn, request *rules.Request, headers []ipc.Header) error {
	forward := requestHeadersForUpstream(headers, true)
	forward, _ = rules.RemoveHeader(forward, "content-length")
	forward, _ = rules.RemoveHeader(forward, "transfer-encoding")
	forward = rules.SetHeader(forward, "connection", "Upgrade")
	forward = rules.SetHeader(forward, "upgrade", "websocket")
	if _, ok := rules.HeaderValue(forward, "host"); !ok {
		forward = rules.SetHeader(forward, "host", request.URL.Host())
	}
	var builder strings.Builder
	builder.WriteString(request.Method + " " + request.URL.RequestURI() + " HTTP/1.1\r\n")
	for _, header := range forward {
		builder.WriteString(sanitizeHeaderName(header.Name) + ": " + sanitizeHeaderValue(header.Value) + "\r\n")
	}
	builder.WriteString("\r\n")
	_, err := io.WriteString(conn, builder.String())
	return err
}

// upgradeResponseHead is the 101 the client receives.
func upgradeResponseHead(headers []ipc.Header, flowID string) string {
	clean := stripHopByHop(headers, true)
	clean, _ = rules.RemoveHeader(clean, "content-length")
	clean, _ = rules.RemoveHeader(clean, "transfer-encoding")
	clean, _ = rules.RemoveHeader(clean, "sec-websocket-extensions")
	clean = rules.SetHeader(clean, FlowHeader, flowID)
	if _, ok := rules.HeaderValue(clean, "connection"); !ok {
		clean = rules.SetHeader(clean, "connection", "Upgrade")
	}
	if _, ok := rules.HeaderValue(clean, "upgrade"); !ok {
		clean = rules.SetHeader(clean, "upgrade", "websocket")
	}
	var builder strings.Builder
	builder.WriteString("HTTP/1.1 101 Switching Protocols\r\n")
	for _, header := range clean {
		builder.WriteString(sanitizeHeaderName(header.Name) + ": " + sanitizeHeaderValue(header.Value) + "\r\n")
	}
	builder.WriteString("\r\n")
	return builder.String()
}

func sanitizeHeaderName(name string) string {
	return strings.NewReplacer("\r", "", "\n", "", ":", "").Replace(name)
}

func sanitizeHeaderValue(value string) string {
	return strings.NewReplacer("\r", " ", "\n", " ").Replace(value)
}

// splice relays both directions of an upgraded connection through the frame
// tap until either side closes, preserving half-close.
func splice(ctx context.Context, client net.Conn, clientReader *bufio.Reader, upstream net.Conn, upstreamReader *bufio.Reader, tap *frameTap, state *exchangeState) {
	var wg sync.WaitGroup
	copyDirection := func(dst net.Conn, src io.Reader, direction string, count *int64) {
		defer wg.Done()
		buffer := make([]byte, 32<<10)
		for {
			n, err := src.Read(buffer)
			if n > 0 {
				tap.push(direction, buffer[:n])
				*count += int64(n)
				if _, werr := dst.Write(buffer[:n]); werr != nil {
					break
				}
			}
			if err != nil {
				break
			}
		}
		if closer, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = closer.CloseWrite()
		} else {
			_ = dst.Close()
		}
	}
	stop := context.AfterFunc(ctx, func() {
		_ = client.Close()
		_ = upstream.Close()
	})
	defer stop()
	var up, down int64
	wg.Add(2)
	go copyDirection(upstream, clientReader, ipc.DirectionUp, &up)
	go copyDirection(client, upstreamReader, ipc.DirectionDown, &down)
	wg.Wait()
	_ = client.Close()
	_ = upstream.Close()
	state.requestBytes += up
	state.responseBytes += down
}

var _ = tls.VersionTLS12

// newWebSocketKey is a fresh Sec-WebSocket-Key (RFC 6455 §4.1).
func newWebSocketKey() string {
	key := make([]byte, 16)
	_, _ = rand.Read(key)
	return base64.StdEncoding.EncodeToString(key)
}

// upgradeH3 completes an RFC 9220 WebSocket: the client is answered 200 on
// its extended CONNECT stream, which then carries the frames, spliced with
// the server's upgraded connection through the same frame tap.
func (s *session) upgradeH3(w http.ResponseWriter, response *rules.Response, state *exchangeState, flowID string, finish func(string), upstreamConn net.Conn, upstreamReader *bufio.Reader, closeUpstream *bool) {
	streamer, ok := w.(http3.HTTPStreamer)
	if !ok {
		finish("the HTTP/3 stream cannot be taken over")
		return
	}
	headers := stripHopByHop(response.Headers, true)
	for _, name := range []string{"content-length", "transfer-encoding", "sec-websocket-accept", "sec-websocket-extensions", "upgrade", "connection"} {
		headers, _ = rules.RemoveHeader(headers, name)
	}
	headers = rules.SetHeader(headers, FlowHeader, flowID)
	writeHeaders(w.Header(), headers)
	status := http.StatusOK
	statusText := "OK"
	state.status, state.statusText = &status, &statusText
	w.WriteHeader(http.StatusOK)
	// v0.66's HTTPStream no longer sends the response header: flush the 200
	// the way the h2 upgrade does, so the client sees it before the frames.
	if err := http.NewResponseController(w).Flush(); err != nil {
		finish(err.Error())
		return
	}
	stream := streamer.HTTPStream()
	client := &h3StreamConn{stream: stream}
	defer client.Close()
	state.messages.push(ipc.DirectionDown, ipc.MessageOpen, "WebSocket open", 0, false)
	tap := s.liveFrameTap(state, flowID)
	*closeUpstream = false
	splice(s.stack.ctx, client, bufio.NewReader(client), upstreamConn, upstreamReader, tap, state)
	finish("")
}

// upgradeH2 completes an RFC 8441 WebSocket: the client is answered 200 on
// its extended CONNECT stream, whose request and response bodies then carry
// the frames, spliced with the server's upgraded connection through the same
// frame tap as every other WebSocket.
func (s *session) upgradeH2(w http.ResponseWriter, r *http.Request, response *rules.Response, state *exchangeState, flowID string, finish func(string), upstreamConn net.Conn, upstreamReader *bufio.Reader, closeUpstream *bool) {
	headers := stripHopByHop(response.Headers, true)
	for _, name := range []string{"content-length", "transfer-encoding", "sec-websocket-accept", "upgrade", "connection"} {
		headers, _ = rules.RemoveHeader(headers, name)
	}
	headers = rules.SetHeader(headers, FlowHeader, flowID)
	writeHeaders(w.Header(), headers)
	status := http.StatusOK
	statusText := "OK"
	state.status, state.statusText = &status, &statusText
	w.WriteHeader(http.StatusOK)
	client := newH2StreamConn(w, r)
	if err := client.controller.Flush(); err != nil {
		finish(err.Error())
		return
	}
	defer client.Close()
	state.messages.push(ipc.DirectionDown, ipc.MessageOpen, "WebSocket open", 0, false)
	tap := s.liveFrameTap(state, flowID)
	*closeUpstream = false
	splice(s.stack.ctx, client, bufio.NewReader(client), upstreamConn, upstreamReader, tap, state)
	finish("")
}

// liveFrameTap taps WebSocket frames and publishes the messages so far at
// most every messageFlushInterval while the socket is open.
func (s *session) liveFrameTap(state *exchangeState, flowID string) *frameTap {
	stack := s.stack
	var flushMu sync.Mutex
	flushPending := false
	return newFrameTap(func(direction, kind, text string, bytes int64, truncated bool) {
		state.messages.push(direction, kind, text, bytes, truncated)
		flushMu.Lock()
		schedule := !flushPending
		flushPending = true
		flushMu.Unlock()
		if schedule {
			time.AfterFunc(messageFlushInterval, func() {
				flushMu.Lock()
				flushPending = false
				flushMu.Unlock()
				state.mu.Lock()
				done := state.finished
				state.mu.Unlock()
				if !done {
					stack.emit(ipc.Event{Type: ipc.EventFlowUpdated, ID: flowID, Messages: state.messages.snapshot()})
				}
			})
		}
	}, func(message string) {
		stack.logger.Debug("httpstack: WebSocket capture", "flow", flowID, "detail", message)
	})
}

// h3StreamConn presents a taken-over HTTP/3 stream as the connection the
// splice relays: CloseWrite ends the send side (a FIN), Close abandons both.
type h3StreamConn struct {
	stream *http3.Stream
	once   sync.Once
}

func (c *h3StreamConn) Read(b []byte) (int, error)  { return c.stream.Read(b) }
func (c *h3StreamConn) Write(b []byte) (int, error) { return c.stream.Write(b) }
func (c *h3StreamConn) CloseWrite() error           { return c.stream.Close() }
func (c *h3StreamConn) Close() error {
	c.once.Do(func() {
		c.stream.CancelRead(0x10c) // H3_REQUEST_CANCELLED
		_ = c.stream.Close()
	})
	return nil
}
func (c *h3StreamConn) LocalAddr() net.Addr                { return &net.UDPAddr{} }
func (c *h3StreamConn) RemoteAddr() net.Addr               { return &net.UDPAddr{} }
func (c *h3StreamConn) SetDeadline(t time.Time) error      { return c.stream.SetDeadline(t) }
func (c *h3StreamConn) SetReadDeadline(t time.Time) error  { return c.stream.SetReadDeadline(t) }
func (c *h3StreamConn) SetWriteDeadline(t time.Time) error { return c.stream.SetWriteDeadline(t) }
