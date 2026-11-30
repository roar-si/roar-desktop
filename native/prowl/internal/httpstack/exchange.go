package httpstack

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"roar.app/prowl/internal/dns"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/rules"
)

// Timeouts, as the reference proxy sets them.
const (
	requestBodyTimeout  = 120 * time.Second
	responseBodyTimeout = 60 * time.Second
	// inlineBodyBytes is the largest body carried inside the finish event;
	// larger ones wait in the body store for the control plane to read.
	inlineBodyBytes = 48 << 10
	// breakpointPreview bounds the body text a breakpoint event carries.
	breakpointPreview = 256 << 10
)

// session is one downstream connection's HTTP service: the server (HTTP/1.1
// or HTTP/2) calls ServeHTTP for each request it reads.
type session struct {
	stack *Stack
	conn  Connection
	// scheme is http or https.
	scheme string
	// host and port fix every request's authority for a tunnel or a
	// transparent connection; host is empty for proxy absolute-form requests.
	host string
	port int
	// protocol is the downstream protocol: http/1.1, http/2 or http/3.
	protocol string
	// downTLS is the client handshake's facts, for a TLS session.
	downTLS *ipc.TLSInfo
	// upstream carries requests; nil for absolute-form requests, which use
	// the listener's shared upstream.
	upstream *upstream
	shared   func() *upstream
	// proxyPort is the listener's own port, to refuse a request to itself.
	proxyPort int
	// upstreamErr is why this session's server cannot be used: every request
	// is answered with it as the upstream failure it is.
	upstreamErr error
	// lazyPlain marks a transparent cleartext connection: each request's
	// authority is its Host header, and the upstream is built for the first
	// request's authority, pinned to the address the client connected to.
	lazyPlain bool
	plainMu   sync.Mutex
	// h3 is the HTTP/3 connection this session serves, for protocol http/3.
	h3 *H3Session
	// hijacked counts upgraded connections still running on this session: a
	// hijack ends the HTTP server's interest in the connection, not the
	// connection, so the session waits for them before it lets go.
	hijacked sync.WaitGroup
}

func (s *session) upstreamFor() *upstream {
	if s.lazyPlain {
		s.plainMu.Lock()
		defer s.plainMu.Unlock()
		return s.upstream
	}
	if s.upstream != nil {
		return s.upstream
	}
	return s.shared()
}

// plainTarget is a transparent cleartext request's address, from its Host
// header and the port the client connected to.
func (s *session) plainTarget(r *http.Request) (*rules.URL, error) {
	host := r.Host
	if host == "" {
		host = s.conn.Destination.Addr().Unmap().String()
		if s.conn.Destination.Addr().Is6() {
			host = "[" + host + "]"
		}
	}
	if _, _, err := net.SplitHostPort(host); err != nil && s.conn.Destination.IsValid() && s.conn.Destination.Port() != 80 {
		host = host + ":" + strconv.Itoa(int(s.conn.Destination.Port()))
	}
	path := r.RequestURI
	if parsed, err := rules.ParseURL(path); err == nil && parsed.IsHTTP() {
		path = parsed.RequestURI()
	} else if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	target, err := rules.ParseHTTPURL("http://" + host + path)
	if err != nil {
		return nil, err
	}
	s.plainMu.Lock()
	if s.upstream == nil {
		authority := net.JoinHostPort(target.HostnameBare(), strconv.Itoa(target.Port()))
		s.upstream = newUpstream(s.stack, authority, s.conn.Destination, s.conn.Upstream, nil, false)
	}
	s.plainMu.Unlock()
	return target, nil
}

// ServeHTTP turns one request into an exchange.
func (s *session) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	method := strings.ToUpper(r.Method)
	if extendedConnectWebSocket(s.protocol, r) {
		// RFC 8441 (HTTP/2) or RFC 9220 (HTTP/3): a WebSocket over an
		// extended CONNECT stream. :protocol is the stream's own framing, not
		// a header the server is sent.
		target := urlForTunnel(s.scheme, s.host, s.port, r.RequestURI)
		headers, _ := rules.RemoveHeader(fromHTTPHeader(r.Header, r.Host), ":protocol")
		s.webSocket(w, r, method, target, headers)
		return
	}
	if (s.protocol == ipc.ProtoHTTP2 || s.protocol == ipc.ProtoHTTP3) && method == http.MethodConnect {
		// A CONNECT inside an HTTP/2 or HTTP/3 tunnel that is not a
		// WebSocket would be a tunnel within the tunnel.
		sendPlain(w, http.StatusNotImplemented, "Roar does not open a CONNECT tunnel inside an HTTP/2 or HTTP/3 connection. Use HTTP/1.1 for that tunnel.", "")
		return
	}
	var target *rules.URL
	if s.lazyPlain {
		parsed, err := s.plainTarget(r)
		if err != nil {
			sendPlain(w, http.StatusBadRequest, "The request's Host header is not a valid address.", "")
			return
		}
		target = parsed
	} else if s.host != "" {
		target = urlForTunnel(s.scheme, s.host, s.port, r.RequestURI)
	} else {
		parsed, err := rules.ParseHTTPURL(r.RequestURI)
		if err != nil {
			sendPlain(w, http.StatusBadRequest, "Roar's proxy expects an absolute http or https address, or a CONNECT tunnel.", "")
			return
		}
		target = parsed
	}
	if s.isSelf(target.HostnameBare(), target.Port()) {
		sendPlain(w, http.StatusLoopDetected, "Roar's proxy received a request addressed to its own listening port, which would forward to itself. The request was not sent.", "")
		return
	}
	headers := fromHTTPHeader(r.Header, r.Host)
	if s.host == "" && !s.lazyPlain {
		// An absolute-form request carries its destination in the request
		// line; the Host header must agree with it before it is forwarded.
		headers = rules.SetHeader(headers, "host", target.Host())
	}
	if s.protocol == ipc.ProtoHTTP1 && isWebSocketUpgrade(headers) {
		s.webSocket(w, r, method, target, headers)
		return
	}
	s.exchange(w, r, method, target, headers)
}

// isSelf reports a request to the proxy listener's own port, which would
// forward to itself forever.
func (s *session) isSelf(host string, port int) bool {
	if s.proxyPort == 0 || port != s.proxyPort {
		return false
	}
	switch strings.ToLower(host) {
	case "127.0.0.1", "localhost", "::1":
		return true
	}
	return false
}

// urlForTunnel is a request's address inside a tunnel: it may only address the
// tunnel's own authority, whatever the request line says.
func urlForTunnel(scheme, host string, port int, raw string) *rules.URL {
	authority := host
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		authority = "[" + host + "]"
	}
	base := scheme + "://" + authority + ":" + strconv.Itoa(port)
	path := raw
	if parsed, err := rules.ParseURL(raw); err == nil && parsed.IsHTTP() {
		path = parsed.RequestURI()
	} else if !strings.HasPrefix(raw, "/") {
		path = "/" + raw
	}
	if parsed, err := rules.ParseURL(base + path); err == nil {
		return parsed
	}
	return rules.MustParseURL(base + "/")
}

// exchangeState is everything one exchange's finish event reports.
type exchangeState struct {
	mu              sync.Mutex
	finished        bool
	flowID          string
	status          *int
	statusText      *string
	requestHeaders  []ipc.Header
	responseHeaders []ipc.Header
	requestBody     *capturedBody
	responseBody    *capturedBody
	requestBytes    int64
	responseBytes   int64
	tls             *ipc.TLSInfo
	server          *ipc.Endpoint
	localPort       *int
	trace           []ipc.RuleTraceEntry
	matched         []string
	mocked          bool
	websocket       bool
	sse             bool
	rewritten       bool
	finalURL        string
	messages        *messageCollector
}

// capturedBody is a body as the history keeps it: the bytes as they travelled
// (bounded), or the text a rule wrote.
type capturedBody struct {
	data            []byte
	size            int64
	truncated       bool
	contentType     string
	contentEncoding string
	replaced        bool
}

func textBody(text string, contentType string, limit int) *capturedBody {
	data := []byte(text)
	body := &capturedBody{data: data, size: int64(len(data)), contentType: contentType, replaced: true}
	if len(data) > limit {
		body.data = data[:limit]
		body.truncated = true
	}
	return body
}

func (s *session) exchange(w http.ResponseWriter, r *http.Request, method string, target *rules.URL, rawHeaders []ipc.Header) {
	stack := s.stack
	settings := stack.Settings()
	limit := settings.BodyLimit
	controller := http.NewResponseController(w)
	ctx := r.Context()
	// Whether the request arrived in 0-RTT is read before anything waits:
	// reading the body may take long enough for the handshake to finish.
	early := s.h3 != nil && s.h3.early(r)

	initialHeaders, tab := stripRoarHeaders(rawHeaders)
	state := &exchangeState{flowID: stack.newFlowID(), requestHeaders: initialHeaders, messages: newMessageCollector(stack.now)}
	start := s.flowStart(state.flowID, method, target, initialHeaders, tab)
	stack.emit(ipc.Event{Type: ipc.EventFlowStarted, Flow: start})
	s.attribute(state.flowID)
	flowID := state.flowID
	originalURL := target.Clone()

	finish := func(errText string) { s.finish(state, start, errText) }
	fail := func(status int, message, errText string) {
		statusText := http.StatusText(status)
		state.mu.Lock()
		state.status, state.statusText = &status, &statusText
		state.responseHeaders = []ipc.Header{
			{Name: "content-type", Value: "text/plain; charset=utf-8"},
			{Name: "content-length", Value: strconv.Itoa(len(message))},
		}
		state.responseBody = textBody(message, "text/plain; charset=utf-8", limit)
		state.mu.Unlock()
		if ctx.Err() == nil {
			sendPlain(w, status, message, flowID)
		}
		finish(errText)
	}
	abort := func(errText string) {
		finish(errText)
		panic(http.ErrAbortHandler)
	}

	// The request body, up to the capture limit.
	_ = controller.SetReadDeadline(stack.now().Add(requestBodyTimeout))
	read := readBody(r.Body, limit)
	_ = controller.SetReadDeadline(time.Time{})
	if read.err != nil {
		switch {
		case isTimeout(read.err):
			fail(http.StatusRequestTimeout, "The request body did not arrive in time.", "The request body timed out.")
		case ctx.Err() != nil || errors.Is(read.err, io.ErrUnexpectedEOF) || isClosed(read.err):
			finish("The client closed the connection while sending the request body.")
		default:
			fail(http.StatusBadRequest, "The request body could not be read.", read.err.Error())
		}
		return
	}
	requestContentType, _ := rules.HeaderValue(initialHeaders, "content-type")
	requestEncoding, _ := rules.HeaderValue(initialHeaders, "content-encoding")
	requestSize := contentLengthOf(initialHeaders)
	if requestSize < 0 {
		requestSize = read.total
	}
	state.requestBody = &capturedBody{data: read.prefix, size: requestSize, truncated: !read.complete, contentType: requestContentType, contentEncoding: requestEncoding}
	state.requestBytes = read.total

	engine := stack.config.Rules
	request := &rules.Request{Method: method, URL: target.Clone(), Headers: rules.CloneHeaders(initialHeaders)}
	var originalRequestText *string
	if engine.HasRules(rules.StageRequest) {
		originalRequestText = BodyText(read.prefix, requestContentType, requestEncoding, !read.complete, limit)
		request.BodyText = originalRequestText
	}
	breakpointMocked := false
	responseBodyTruncated := false
	onBreakpoint := s.breakpointHandler(flowID, "", func(stage string) bool {
		if stage == rules.StageRequest {
			return !read.complete
		}
		return responseBodyTruncated
	}, &breakpointMocked)

	requestContext := &rules.Context{Stage: rules.StageRequest, Protocol: s.protocol, Request: request, OnBreakpoint: onBreakpoint}
	var requestResult rules.Result
	if engine.HasRules(rules.StageRequest) {
		result, err := engine.Run(ctx, requestContext)
		state.trace = append(state.trace, result.Trace...)
		state.matched = append(state.matched, result.Matched...)
		if err != nil {
			s.ruleFailure(err, ctx, fail, abort, finish, "Roar could not apply the network rules to this request.")
			return
		}
		requestResult = result
	}
	state.requestHeaders = request.Headers
	if requestResult.Terminal == rules.TerminalAbort {
		abort("Aborted by a network rule.")
		return
	}
	bodyReplaced := !sameText(request.BodyText, originalRequestText)
	if bodyReplaced {
		state.rewritten = true
		contentType, _ := rules.HeaderValue(request.Headers, "content-type")
		state.requestBody = textBody(derefText(request.BodyText), contentType, limit)
	}

	// A rule or breakpoint answered without the server.
	if requestContext.Response != nil {
		answer := requestContext.Response
		state.mocked = requestResult.Terminal == rules.TerminalMock || requestResult.Terminal == rules.TerminalRedirect || requestResult.Terminal == rules.TerminalBlock || breakpointMocked
		response := &rules.Response{Status: answer.Status, StatusText: answer.StatusText, Headers: rules.CloneHeaders(answer.Headers), BodyText: answer.BodyText}
		originalText := response.BodyText
		if engine.HasRules(rules.StageResponse) {
			result, err := engine.Run(ctx, &rules.Context{Stage: rules.StageResponse, Protocol: s.protocol, Request: request, Response: response, OnBreakpoint: onBreakpoint})
			state.trace = append(state.trace, result.Trace...)
			state.matched = append(state.matched, result.Matched...)
			if err != nil {
				s.ruleFailure(err, ctx, fail, abort, finish, "Roar could not apply the network rules to this response.")
				return
			}
			if result.Terminal == rules.TerminalAbort {
				abort("Aborted by a network rule.")
				return
			}
		}
		state.mocked = state.mocked || breakpointMocked
		state.rewritten = state.rewritten || !sameText(response.BodyText, originalText)
		s.sendAnswer(w, state, method, response, limit, finish)
		return
	}

	// Early data that is not safe to replay is refused unless a rule took the
	// risk explicitly (RFC 8470).
	if early {
		allowed, _ := rules.HeaderValue(request.Headers, "early-data")
		if !idempotentEarly(method) && strings.TrimSpace(allowed) != "1" {
			s.tooEarly(w, state, method, limit, finish)
			return
		}
		// RFC 8470 §5.1: an intermediary forwarding a request before its
		// client's handshake completed marks it so the origin can decide.
		request.Headers = rules.SetHeader(request.Headers, "early-data", "1")
	}

	// Forward to the server.
	forwarded, _ := stripRoarHeaders(request.Headers)
	state.requestHeaders = forwarded
	if request.URL.Origin() != originalURL.Origin() {
		state.finalURL = request.URL.String()
		s.warnRuleMovedOrigin(originalURL, request.URL, forwarded, state.matched)
	} else if request.URL.String() != originalURL.String() {
		state.finalURL = request.URL.String()
	}
	var body io.Reader
	contentLength := int64(0)
	switch {
	case bodyReplaced:
		data := []byte(derefText(request.BodyText))
		body, contentLength = bytes.NewReader(data), int64(len(data))
	case read.complete:
		body, contentLength = bytes.NewReader(read.prefix), int64(len(read.prefix))
	default:
		body = io.MultiReader(bytes.NewReader(read.consumed), r.Body)
		contentLength = contentLengthOf(forwarded)
	}
	upstreamRequest, err := buildUpstreamRequest(request, forwarded, body, contentLength, false)
	if err != nil {
		fail(http.StatusBadRequest, fmt.Sprintf("Roar could not forward this request: %s", err), err.Error())
		return
	}
	var result *upstreamResult
	if s.upstreamErr != nil && request.URL.Origin() == originalURL.Origin() {
		err = s.upstreamErr
	} else {
		result, err = s.upstreamFor().roundTrip(stack.ctx, upstreamRequest)
	}
	if err != nil {
		host := request.URL.Host()
		if isClientCertRefusal(err) || (request.URL.Scheme() == "https" && stack.askedClientCert(request.URL.HostnameBare())) {
			message := fmt.Sprintf("%s requires a client certificate (mutual TLS). Roar cannot present the application's certificate without its private key, so it cannot decrypt this connection. Pass the host through to let the application authenticate directly.", request.URL.HostnameBare())
			stack.diagnostic(ipc.LevelError, "mtls", request.URL.HostnameBare(), message)
			fail(http.StatusBadGateway, message, err.Error())
		} else if isTLSFailure(err) {
			stack.diagnostic(ipc.LevelError, "tls-upstream", request.URL.HostnameBare(), tlsFailureMessage(err)+" Roar verifies server certificates. It does not disable verification to make an intercepted connection succeed.")
			fail(http.StatusBadGateway, tlsFailureMessage(err), err.Error())
		} else if isTimeout(err) {
			fail(http.StatusGatewayTimeout, fmt.Sprintf("Roar could not reach %s: %s", host, err), err.Error())
		} else {
			fail(http.StatusBadGateway, fmt.Sprintf("Roar could not reach %s: %s", host, err), err.Error())
		}
		return
	}
	defer result.cancel()
	upstreamResponse := result.response
	defer upstreamResponse.Body.Close()
	state.tls, state.server, state.localPort = mergeTLS(s.downTLS, result.tls), result.server, result.localPort
	stopOnClose := context.AfterFunc(ctx, result.cancel)
	defer stopOnClose()

	status := upstreamResponse.StatusCode
	statusText := statusTextOf(upstreamResponse)
	upstreamHeaders := fromHTTPHeader(upstreamResponse.Header, "")
	state.status, state.statusText = &status, &statusText
	state.responseHeaders = rules.CloneHeaders(upstreamHeaders)
	response := &rules.Response{Status: status, StatusText: statusText, Headers: rules.CloneHeaders(upstreamHeaders)}
	responseIsSSE := isEventStream(upstreamHeaders)
	responseHasRules := engine.HasRules(rules.StageResponse)
	responseContentType, _ := rules.HeaderValue(upstreamHeaders, "content-type")
	responseEncoding, _ := rules.HeaderValue(upstreamHeaders, "content-encoding")
	responseLength := contentLengthOf(upstreamHeaders)
	if upstreamResponse.ContentLength >= 0 && responseLength < 0 && upstreamResponse.ProtoMajor >= 2 {
		responseLength = upstreamResponse.ContentLength
	}
	allowsBody := func() bool { return statusHasBody(*state.status) && method != http.MethodHead }

	runResponseRules := func(bodyText *string) (*rules.Result, bool) {
		response.BodyText = bodyText
		result, err := engine.Run(ctx, &rules.Context{Stage: rules.StageResponse, Protocol: s.protocol, Request: request, Response: response, OnBreakpoint: onBreakpoint})
		state.trace = append(state.trace, result.Trace...)
		state.matched = append(state.matched, result.Matched...)
		if err != nil {
			s.ruleFailure(err, ctx, fail, abort, finish, "Roar could not apply the network rules to this response.")
			return nil, false
		}
		if result.Terminal == rules.TerminalAbort {
			abort("Aborted by a network rule.")
			return nil, false
		}
		if !sameText(response.BodyText, bodyText) {
			state.rewritten = true
		}
		return &result, true
	}
	adoptResponse := func() {
		state.status, state.statusText = &response.Status, &response.StatusText
		state.responseHeaders = response.Headers
	}

	if responseHasRules && !responseIsSSE {
		readCtx, cancelRead := context.WithTimeout(ctx, responseBodyTimeout)
		stopRead := context.AfterFunc(readCtx, func() {
			if readCtx.Err() == context.DeadlineExceeded {
				result.cancel()
			}
		})
		readResponse := readBody(upstreamResponse.Body, limit)
		stopRead()
		cancelRead()
		if readResponse.err != nil {
			fail(http.StatusBadGateway, "The response body could not be read.", readResponse.err.Error())
			return
		}
		responseBodyTruncated = !readResponse.complete
		received := responseLength
		if received < 0 {
			received = readResponse.total
		}
		captured := &capturedBody{data: readResponse.prefix, size: received, truncated: !readResponse.complete, contentType: responseContentType, contentEncoding: responseEncoding}
		bodyText := BodyText(readResponse.prefix, responseContentType, responseEncoding, !readResponse.complete, limit)
		if _, ok := runResponseRules(bodyText); !ok {
			return
		}
		adoptResponse()
		if !sameText(response.BodyText, bodyText) {
			state.mocked = state.mocked || breakpointMocked
			contentType, _ := rules.HeaderValue(response.Headers, "content-type")
			state.responseBody = textBody(derefText(response.BodyText), contentType, limit)
			s.writeBuffered(w, state, method, []byte(derefText(response.BodyText)), allowsBody(), finish)
			return
		}
		state.responseBody = captured
		state.mocked = state.mocked || breakpointMocked
		state.responseBytes = readResponse.total
		if !allowsBody() {
			s.writeHead(w, response.Status, headersWithoutBody(response.Headers, flowID, response.Status, method, responseLength))
			finish("")
			return
		}
		if readResponse.complete {
			s.writeBuffered(w, state, method, readResponse.prefix, true, finish)
			return
		}
		s.writeHead(w, response.Status, responseHeadersForDownstream(response.Headers, flowID, responseLength))
		streamed := int64(len(readResponse.consumed))
		if _, err := w.Write(readResponse.consumed); err != nil {
			abort(err.Error())
			return
		}
		_ = controller.Flush()
		err := pipeBody(w, controller, upstreamResponse.Body, func(chunk []byte) { streamed += int64(len(chunk)) })
		state.responseBytes = streamed
		if responseLength < 0 {
			state.responseBody.size = streamed
		}
		if err != nil {
			abort(err.Error())
			return
		}
		finish("")
		return
	}

	if responseHasRules && responseIsSSE {
		if _, ok := runResponseRules(nil); !ok {
			return
		}
		adoptResponse()
		if response.BodyText != nil {
			state.sse = true
			state.mocked = state.mocked || breakpointMocked
			contentType, _ := rules.HeaderValue(response.Headers, "content-type")
			state.responseBody = textBody(*response.BodyText, contentType, limit)
			s.writeBuffered(w, state, method, []byte(*response.BodyText), allowsBody(), finish)
			return
		}
		state.mocked = state.mocked || breakpointMocked
	}

	if !allowsBody() {
		s.writeHead(w, response.Status, headersWithoutBody(response.Headers, flowID, response.Status, method, responseLength))
		state.responseBody = &capturedBody{contentType: responseContentType}
		finish("")
		return
	}

	capture := &streamCapture{limit: limit}
	var tap *sseTap
	if responseIsSSE {
		state.sse = true
		tap = newSSETap(func(text string, bytes int64, truncated bool) {
			state.messages.push(ipc.DirectionDown, ipc.MessageEvent, text, bytes, truncated)
		})
	}
	s.writeHead(w, response.Status, responseHeadersForDownstream(response.Headers, flowID, responseLength))
	_ = controller.Flush()
	err = pipeBody(w, controller, upstreamResponse.Body, func(chunk []byte) {
		capture.push(chunk)
		if tap != nil {
			tap.push(chunk)
		}
	})
	if tap != nil {
		tap.end()
	}
	size := responseLength
	if size < 0 {
		size = capture.total
	}
	state.responseBody = &capturedBody{data: capture.data, size: size, truncated: capture.truncated || err != nil, contentType: responseContentType, contentEncoding: responseEncoding}
	state.responseBytes = capture.total
	if err != nil {
		if ctx.Err() != nil {
			finish("The client closed the connection before the exchange completed.")
			return
		}
		abort(err.Error())
		return
	}
	finish("")
}

// breakpointHandler pauses a stage at a breakpoint and applies the control
// plane's decision to the exchange, exactly as the reference does.
func (s *session) breakpointHandler(flowID, what string, truncated func(stage string) bool, mocked *bool) rules.Breakpoint {
	return func(ctx context.Context, rule *rules.Rule, _ *ipc.RuleTraceEntry, exchange *rules.Context) error {
		stage := exchange.Stage
		detail := ipc.BreakpointDetail{
			FlowID: flowID,
			Method: exchange.Request.Method,
			URL:    exchange.Request.URL.String(),
			Reason: fmt.Sprintf("Rule \"%s\" paused this %s%s.", rule.Name, what, stage),
		}
		var body *string
		if stage == rules.StageRequest {
			detail.Headers = rules.CloneHeaders(exchange.Request.Headers)
			body = exchange.Request.BodyText
		} else if exchange.Response != nil {
			status := exchange.Response.Status
			detail.Status = &status
			detail.Headers = rules.CloneHeaders(exchange.Response.Headers)
			body = exchange.Response.BodyText
		}
		detail.BodyTruncated = truncated(stage)
		if body != nil {
			text := *body
			if len(text) > breakpointPreview {
				text = strings.ToValidUTF8(text[:breakpointPreview], "")
				detail.BodyTruncated = true
			}
			detail.Body = &text
		}
		decision, err := s.stack.config.Breakpoints.Hold(ctx, stage, detail)
		if err != nil {
			return err
		}
		if decision.Drop {
			exchange.Terminal = rules.TerminalAbort
			return nil
		}
		if decision.Mock != nil {
			headers := make([]ipc.Header, 0, len(decision.Mock.Headers)+1)
			headers = append(headers, decision.Mock.Headers...)
			if decision.Mock.MimeType != "" {
				if _, ok := rules.HeaderValue(headers, "content-type"); !ok {
					headers = append(headers, ipc.Header{Name: "content-type", Value: decision.Mock.MimeType})
				}
			}
			text := ""
			if decision.Mock.Body != nil {
				text = *decision.Mock.Body
			}
			if exchange.Response != nil {
				exchange.Response.Status = decision.Mock.Status
				exchange.Response.StatusText = "Answered by a breakpoint"
				exchange.Response.Headers = headers
				exchange.Response.BodyText = &text
			} else {
				exchange.Response = &rules.Response{Status: decision.Mock.Status, StatusText: "Answered by a breakpoint", Headers: headers, BodyText: &text}
			}
			*mocked = true
			if stage == rules.StageRequest {
				exchange.Terminal = rules.TerminalMock
			}
			return nil
		}
		if decision.URL != nil {
			moved, err := rules.ParseHTTPURL(*decision.URL)
			if err != nil {
				return &BreakpointRefusal{Message: fmt.Sprintf("%q is not an absolute http or https address.", *decision.URL)}
			}
			exchange.Request.URL = moved
			exchange.Request.Headers = rules.SetHeader(exchange.Request.Headers, "host", moved.Host())
		}
		apply := func(headers []ipc.Header) []ipc.Header {
			for _, name := range decision.RemoveHeaders {
				headers, _ = rules.RemoveHeader(headers, name)
			}
			for _, header := range decision.Headers {
				headers = rules.SetHeader(headers, header.Name, header.Value)
			}
			return headers
		}
		if stage == rules.StageRequest {
			exchange.Request.Headers = apply(exchange.Request.Headers)
		} else if exchange.Response != nil {
			exchange.Response.Headers = apply(exchange.Response.Headers)
		}
		if decision.Body != nil {
			text := *decision.Body
			if stage == rules.StageRequest && what == "" {
				exchange.Request.BodyText = &text
				exchange.Request.Headers, _ = rules.RemoveHeader(exchange.Request.Headers, "content-encoding")
				exchange.Request.Headers, _ = rules.RemoveHeader(exchange.Request.Headers, "content-length")
			} else if stage == rules.StageResponse && exchange.Response != nil {
				exchange.Response.BodyText = &text
				exchange.Response.Headers, _ = rules.RemoveHeader(exchange.Response.Headers, "content-encoding")
				exchange.Response.Headers, _ = rules.RemoveHeader(exchange.Response.Headers, "content-length")
			}
		}
		return nil
	}
}

// ruleFailure ends an exchange whose rules could not run.
func (s *session) ruleFailure(err error, ctx context.Context, fail func(int, string, string), abort func(string), finish func(string), message string) {
	var refusal *BreakpointRefusal
	switch {
	case errors.Is(err, ErrBreakpointExpired):
		abort(ErrBreakpointExpired.Error())
	case errors.As(err, &refusal):
		fail(http.StatusServiceUnavailable, refusal.Message, refusal.Message)
	case ctx.Err() != nil:
		finish("The client closed the connection before the exchange completed.")
	default:
		s.stack.logger.Error("httpstack: a rule could not be applied", "error", err)
		fail(http.StatusInternalServerError, message, err.Error())
	}
}

// sendAnswer writes a response a rule or a breakpoint made.
func (s *session) sendAnswer(w http.ResponseWriter, state *exchangeState, method string, response *rules.Response, limit int, finish func(string)) {
	state.status, state.statusText = &response.Status, &response.StatusText
	state.responseHeaders = response.Headers
	text := derefText(response.BodyText)
	contentType, _ := rules.HeaderValue(response.Headers, "content-type")
	state.responseBody = textBody(text, contentType, limit)
	allowed := statusHasBody(response.Status) && method != http.MethodHead
	s.writeBuffered(w, state, method, []byte(text), allowed, finish)
}

// writeBuffered writes a whole response whose body is in hand.
func (s *session) writeBuffered(w http.ResponseWriter, state *exchangeState, method string, body []byte, allowBody bool, finish func(string)) {
	status := *state.status
	var headers []ipc.Header
	if allowBody {
		headers = responseHeadersForDownstream(state.responseHeaders, state.flowID, int64(len(body)))
	} else {
		headers = headersWithoutBody(state.responseHeaders, state.flowID, status, method, int64(len(body)))
	}
	s.writeHead(w, status, headers)
	if allowBody && len(body) > 0 {
		if _, err := w.Write(body); err != nil {
			finish(err.Error())
			return
		}
	}
	state.responseBytes = int64(len(body))
	finish("")
}

// writeHead sends a response's status and headers.
func (s *session) writeHead(w http.ResponseWriter, status int, headers []ipc.Header) {
	writeHeaders(w.Header(), headers)
	if status < 200 || status > 999 {
		// An interim status cannot end an exchange; the reference would write
		// it as is, but a server cannot, so it is reported as a bad gateway.
		status = http.StatusBadGateway
	}
	w.WriteHeader(status)
}

// warnRuleMovedOrigin reports that a rule sent a captured request to another
// origin. The rule is the person's decision and is applied; the warning names
// the credentials that went with it so the move is never silent.
func (s *session) warnRuleMovedOrigin(original, moved *rules.URL, headers []ipc.Header, matched []string) {
	credentials := credentialHeaderNames(headers)
	if moved.HasUserinfo() {
		credentials = append(credentials, "url-userinfo")
	}
	message := fmt.Sprintf("A rule sent a request for %s to %s", original.Origin(), moved.Origin())
	if len(credentials) > 0 {
		message += ", carrying " + strings.Join(credentials, ", ")
	}
	message += "."
	if len(matched) > 0 {
		message += " Rules: " + strings.Join(matched, ", ") + "."
	}
	s.stack.diagnostic(ipc.LevelWarning, "rule-origin", moved.HostnameBare()+"|"+original.Origin(), message)
}

// credentialHeaderNames lists credential-shaped headers by name, matching the
// control plane's send policy closely enough for a warning; the control plane
// records the authoritative security section from the finished flow.
func credentialHeaderNames(headers []ipc.Header) []string {
	var out []string
	seen := map[string]bool{}
	for _, header := range headers {
		lower := strings.ToLower(header.Name)
		credential := lower == "authorization" || lower == "proxy-authorization" || lower == "cookie" ||
			strings.Contains(lower, "api-key") || strings.Contains(lower, "apikey") || strings.Contains(lower, "token") ||
			strings.Contains(lower, "secret") || strings.Contains(lower, "session")
		if credential && !seen[lower] {
			seen[lower] = true
			out = append(out, lower)
		}
	}
	return out
}

// flowStart is the flow-started event for an exchange.
func (s *session) flowStart(flowID, method string, target *rules.URL, headers []ipc.Header, tab string) *ipc.FlowStart {
	server := ipc.Endpoint{Port: target.Port()}
	if s.conn.Destination.IsValid() {
		server = ipc.Endpoint{Address: s.conn.Destination.Addr().Unmap().String(), Port: int(s.conn.Destination.Port())}
	} else if s.host != "" {
		server = ipc.Endpoint{Address: s.host, Port: s.port}
	} else {
		server.Address = target.HostnameBare()
	}
	transport := ipc.TransportTCP
	if s.h3 != nil {
		transport = ipc.TransportQUIC
	}
	start := &ipc.FlowStart{
		ID:             flowID,
		Source:         s.conn.Source,
		Protocol:       s.protocol,
		Transport:      transport,
		Scheme:         target.Scheme(),
		Method:         method,
		URL:            target.String(),
		Host:           target.Hostname(),
		Port:           target.Port(),
		Client:         ipc.Endpoint{Address: s.conn.Client.Addr().Unmap().String(), Port: int(s.conn.Client.Port())},
		Server:         server,
		StartedAt:      s.stack.now().UnixMilli(),
		Inspection:     ipc.InspectionDecrypted,
		RequestHeaders: rules.CloneHeaders(headers),
	}
	if !s.conn.Client.IsValid() {
		start.Client = ipc.Endpoint{}
	}
	if s.h3 != nil {
		client := s.h3.currentClient()
		start.Client = ipc.Endpoint{Address: client.Addr().Unmap().String(), Port: int(client.Port())}
		start.QUIC = s.h3.conn.QUIC()
		s.h3.track(flowID, true)
	}
	if tab != "" {
		start.TabID = &tab
	}
	return start
}

// finish publishes the flow-finished event once.
func (s *session) finish(state *exchangeState, start *ipc.FlowStart, errText string) {
	state.mu.Lock()
	if state.finished {
		state.mu.Unlock()
		return
	}
	state.finished = true
	state.mu.Unlock()
	if s.h3 != nil {
		s.h3.track(state.flowID, false)
	}
	finish := ipc.FlowFinish{
		ID:                state.flowID,
		EndedAt:           s.stack.now().UnixMilli(),
		Status:            state.status,
		StatusText:        state.statusText,
		RequestHeaders:    nonNilHeaders(state.requestHeaders),
		ResponseHeaders:   nonNilHeaders(state.responseHeaders),
		RequestBytes:      state.requestBytes,
		ResponseBytes:     state.responseBytes,
		TLS:               state.tls,
		Server:            state.server,
		UpstreamLocalPort: state.localPort,
		Rules:             nonNilStrings(state.matched),
		RuleTrace:         state.trace,
		Mocked:            state.mocked,
		WebSocket:         state.websocket,
		SSE:               state.sse,
		Rewritten:         state.rewritten,
		Messages:          state.messages.finish(),
	}
	if finish.RuleTrace == nil {
		finish.RuleTrace = []ipc.RuleTraceEntry{}
	}
	if finish.TLS == nil && s.downTLS != nil {
		copied := *s.downTLS
		finish.TLS = &copied
	}
	if state.finalURL != "" {
		final := state.finalURL
		finish.FinalURL = &final
	}
	if contentType, ok := rules.HeaderValue(state.responseHeaders, "content-type"); ok {
		mime := mediaType(contentType)
		if mime != "" {
			finish.MimeType = &mime
		}
	}
	if errText != "" {
		finish.Error = &errText
	}
	finish.Bodies.Request = s.describeBody(state.flowID, PartRequest, state.requestBody)
	finish.Bodies.Response = s.describeBody(state.flowID, PartResponse, state.responseBody)
	finish.DNS = dnsOverHTTPS(state.responseBody)
	if s.h3 != nil {
		if s.h3.conn.Observe != nil {
			s.h3.conn.Observe()
		}
		finish.QUIC = s.h3.conn.QUIC()
		if client := s.h3.currentClient(); client.IsValid() {
			finish.Client = &ipc.Endpoint{Address: client.Addr().Unmap().String(), Port: int(client.Port())}
		}
	}
	s.stack.emit(ipc.Event{Type: ipc.EventFlowFinished, Finish: &finish})
}

// describeBody turns a captured body into its finish-event description, inline
// when small and held in the body store otherwise.
func (s *session) describeBody(flowID, part string, body *capturedBody) *ipc.BodyChunk {
	if body == nil {
		return nil
	}
	chunk := &ipc.BodyChunk{Size: body.size, Truncated: body.truncated, Replaced: body.replaced, Encoding: "base64"}
	if body.contentType != "" {
		contentType := body.contentType
		chunk.ContentType = &contentType
	}
	if body.contentEncoding != "" && !body.replaced {
		encoding := body.contentEncoding
		chunk.ContentEncoding = &encoding
	}
	switch {
	case len(body.data) == 0:
	case body.replaced && utf8.Valid(body.data) && len(body.data) <= inlineBodyBytes:
		chunk.Encoding = "utf8"
		chunk.Data = string(body.data)
	case len(body.data) <= inlineBodyBytes:
		chunk.Data = base64.StdEncoding.EncodeToString(body.data)
	default:
		s.stack.config.Bodies.Put(flowID, part, body.data)
		chunk.Stored = int64(len(body.data))
	}
	return chunk
}

func nonNilHeaders(headers []ipc.Header) []ipc.Header {
	if headers == nil {
		return []ipc.Header{}
	}
	return headers
}

func nonNilStrings(values []string) []string {
	if values == nil {
		return []string{}
	}
	return values
}

// mergeTLS combines the client handshake's facts with the upstream's.
func mergeTLS(downstream, upstream *ipc.TLSInfo) *ipc.TLSInfo {
	if downstream == nil && upstream == nil {
		return nil
	}
	out := &ipc.TLSInfo{}
	if downstream != nil {
		out.Version, out.Cipher, out.ALPN = downstream.Version, downstream.Cipher, downstream.ALPN
	}
	if upstream != nil {
		if out.Version == nil {
			out.Version = upstream.Version
		}
		if out.Cipher == nil {
			out.Cipher = upstream.Cipher
		}
		out.UpstreamProtocol = upstream.UpstreamProtocol
		out.UpstreamReused = upstream.UpstreamReused
		out.UpstreamSubject = upstream.UpstreamSubject
		out.VerificationError = upstream.VerificationError
	}
	return out
}

// buildUpstreamRequest is the request as it is forwarded.
func buildUpstreamRequest(request *rules.Request, headers []ipc.Header, body io.Reader, contentLength int64, keepUpgrade bool) (*http.Request, error) {
	parsed, err := url.Parse(request.URL.String())
	if err != nil {
		return nil, err
	}
	parsed.Fragment = ""
	parsed.RawFragment = ""
	parsed.User = nil
	if request.URL.HasUserinfo() {
		parsed.User = userinfoOf(request.URL.String())
	}
	upstreamRequest, err := http.NewRequest(request.Method, parsed.String(), body)
	if err != nil {
		return nil, err
	}
	forward := requestHeadersForUpstream(headers, keepUpgrade)
	forward, _ = rules.RemoveHeader(forward, "content-length")
	if !keepUpgrade {
		forward, _ = rules.RemoveHeader(forward, "transfer-encoding")
	}
	upstreamRequest.Header = toHTTPHeader(forward)
	if host, ok := rules.HeaderValue(headers, "host"); ok && host != "" {
		upstreamRequest.Host = host
	} else {
		upstreamRequest.Host = request.URL.Host()
	}
	if _, ok := upstreamRequest.Header["User-Agent"]; !ok {
		// The client sent none; neither does Roar.
		upstreamRequest.Header["User-Agent"] = nil
	}
	upstreamRequest.ContentLength = contentLength
	if contentLength == 0 {
		upstreamRequest.Body = http.NoBody
	}
	return upstreamRequest, nil
}

func userinfoOf(raw string) *url.Userinfo {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.User == nil {
		return nil
	}
	return parsed.User
}

// readResult is a bounded read of a body.
type readResult struct {
	prefix   []byte
	consumed []byte
	complete bool
	total    int64
	err      error
}

// readBody reads up to limit bytes and reports whether the body ended. When it
// did not, consumed holds every byte already read — the prefix and the bytes
// beyond the limit — so the rest can be streamed without losing any.
func readBody(body io.Reader, limit int) readResult {
	var result readResult
	if body == nil || body == http.NoBody {
		result.complete = true
		return result
	}
	chunk := make([]byte, 32<<10)
	buffer := make([]byte, 0, min(limit, 64<<10))
	for {
		n, err := body.Read(chunk)
		if n > 0 {
			result.total += int64(n)
			if len(buffer)+n <= limit {
				buffer = append(buffer, chunk[:n]...)
			} else {
				room := limit - len(buffer)
				buffer = append(buffer, chunk[:room]...)
				result.prefix = buffer
				result.consumed = append(append([]byte(nil), buffer...), chunk[room:n]...)
				return result
			}
		}
		if errors.Is(err, io.EOF) {
			result.prefix = buffer
			result.complete = true
			return result
		}
		if err != nil {
			result.prefix = buffer
			result.err = err
			return result
		}
	}
}

// streamCapture keeps the first limit bytes of a streamed body.
type streamCapture struct {
	limit     int
	data      []byte
	total     int64
	truncated bool
}

func (c *streamCapture) push(chunk []byte) {
	c.total += int64(len(chunk))
	room := c.limit - len(c.data)
	if room <= 0 {
		c.truncated = true
		return
	}
	if len(chunk) > room {
		c.data = append(c.data, chunk[:room]...)
		c.truncated = true
		return
	}
	c.data = append(c.data, chunk...)
}

// pipeBody streams a body to the client, flushing each chunk so a streaming
// response (SSE, a long poll) reaches it as the server sends it.
func pipeBody(w io.Writer, controller *http.ResponseController, body io.Reader, onChunk func([]byte)) error {
	buffer := make([]byte, 32<<10)
	for {
		n, err := body.Read(buffer)
		if n > 0 {
			onChunk(buffer[:n])
			if _, writeErr := w.Write(buffer[:n]); writeErr != nil {
				return writeErr
			}
			_ = controller.Flush()
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return errors.New("The upstream response ended before its body was complete.")
		}
	}
}

// sendPlain answers with a short text response.
func sendPlain(w http.ResponseWriter, status int, message, flowID string) {
	header := w.Header()
	for name := range header {
		delete(header, name)
	}
	header.Set("Content-Type", "text/plain; charset=utf-8")
	header.Set("Content-Length", strconv.Itoa(len(message)))
	if flowID != "" {
		header.Set(FlowHeader, flowID)
	}
	w.WriteHeader(status)
	_, _ = io.WriteString(w, message)
}

func statusTextOf(response *http.Response) string {
	text := strings.TrimSpace(strings.TrimPrefix(response.Status, strconv.Itoa(response.StatusCode)))
	if text == "" {
		text = http.StatusText(response.StatusCode)
	}
	return text
}

func sameText(left, right *string) bool {
	if left == nil || right == nil {
		return left == right
	}
	return *left == *right
}

func derefText(text *string) string {
	if text == nil {
		return ""
	}
	return *text
}

// isClosed reports an error from a connection the peer closed.
func isClosed(err error) bool {
	return errors.Is(err, net.ErrClosed) || errors.Is(err, io.EOF) ||
		strings.Contains(err.Error(), "connection reset") || strings.Contains(err.Error(), "broken pipe") ||
		strings.Contains(err.Error(), "forcibly closed")
}

// tooEarly answers a non-idempotent request that arrived in 0-RTT with 425
// Too Early, which the client retries once its handshake has completed.
func (s *session) tooEarly(w http.ResponseWriter, state *exchangeState, method string, limit int, finish func(string)) {
	message := "This request arrived in TLS early data (0-RTT), where it could be replayed. Roar forwards only GET, HEAD and OPTIONS from early data; retry once the handshake has completed."
	status := http.StatusTooEarly
	statusText := "Too Early"
	state.mu.Lock()
	state.status, state.statusText = &status, &statusText
	state.responseHeaders = []ipc.Header{
		{Name: "content-type", Value: "text/plain; charset=utf-8"},
		{Name: "content-length", Value: strconv.Itoa(len(message))},
	}
	state.responseBody = textBody(message, "text/plain; charset=utf-8", limit)
	state.mu.Unlock()
	sendPlain(w, status, message, state.flowID)
	finish("")
}

// dnsOverHTTPS reads a DNS-over-HTTPS answer (RFC 8484), so the exchange
// reports its question and answer like a plain DNS flow.
func dnsOverHTTPS(body *capturedBody) *ipc.DNSInfo {
	if body == nil || body.replaced || body.truncated || body.contentEncoding != "" {
		return nil
	}
	if !strings.EqualFold(mediaType(body.contentType), "application/dns-message") {
		return nil
	}
	info := dns.DescribeMessage(body.data)
	if info == nil {
		return nil
	}
	info.DoH = true
	return info
}
