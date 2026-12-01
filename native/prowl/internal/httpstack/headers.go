package httpstack

import (
	"net/http"
	"sort"
	"strconv"
	"strings"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/rules"
)

// Header handling on both sides of the stack, ported from the reference proxy
// (src/main/network/headers.ts) so a flow records the same headers whichever
// path carried it.

// Roar's own headers. The tab header is read and removed before forwarding;
// the flow header names the flow on the response.
const (
	TabHeader  = "x-roar-tab"
	FlowHeader = "x-roar-flow"
)

// hopByHop are the headers that belong to one connection and are never
// forwarded.
var hopByHop = map[string]bool{
	"connection":          true,
	"proxy-connection":    true,
	"keep-alive":          true,
	"proxy-authenticate":  true,
	"proxy-authorization": true,
	"te":                  true,
	"trailer":             true,
	"transfer-encoding":   true,
	"upgrade":             true,
}

// connectionTokens are the header names a Connection header lists, lowercased.
func connectionTokens(headers []ipc.Header) []string {
	var tokens []string
	for _, value := range rules.HeaderValues(headers, "connection") {
		for _, token := range strings.Split(value, ",") {
			if token = strings.ToLower(strings.TrimSpace(token)); token != "" {
				tokens = append(tokens, token)
			}
		}
	}
	return tokens
}

// stripHopByHop removes connection-specific headers and every header the
// Connection header names. keepUpgrade leaves Connection and Upgrade in place
// for a WebSocket handshake.
func stripHopByHop(headers []ipc.Header, keepUpgrade bool) []ipc.Header {
	named := map[string]bool{}
	for _, token := range connectionTokens(headers) {
		named[token] = true
	}
	out := make([]ipc.Header, 0, len(headers))
	for _, header := range headers {
		lower := strings.ToLower(header.Name)
		if keepUpgrade && (lower == "connection" || lower == "upgrade") {
			out = append(out, header)
			continue
		}
		if hopByHop[lower] || named[lower] {
			continue
		}
		out = append(out, header)
	}
	return out
}

// stripRoarHeaders removes Roar's tab and flow headers, returning the tab id.
func stripRoarHeaders(headers []ipc.Header) ([]ipc.Header, string) {
	tab := ""
	out := make([]ipc.Header, 0, len(headers))
	for _, header := range headers {
		switch strings.ToLower(header.Name) {
		case TabHeader:
			if tab == "" {
				tab = header.Value
			}
			continue
		case FlowHeader:
			continue
		}
		out = append(out, header)
	}
	return out, tab
}

// isWebSocketUpgrade reports a WebSocket handshake request.
func isWebSocketUpgrade(headers []ipc.Header) bool {
	upgrade, ok := rules.HeaderValue(headers, "upgrade")
	if !ok || strings.ToLower(strings.TrimSpace(upgrade)) != "websocket" {
		return false
	}
	for _, token := range connectionTokens(headers) {
		if token == "upgrade" {
			return true
		}
	}
	return false
}

// isEventStream reports a Server-Sent Events response.
func isEventStream(headers []ipc.Header) bool {
	value, ok := rules.HeaderValue(headers, "content-type")
	return ok && mimeOf(value) == "text/event-stream"
}

// statusHasBody reports whether a status carries a body by HTTP's rules.
func statusHasBody(status int) bool {
	return status != 204 && status != 205 && status != 304 && !(status >= 100 && status < 200)
}

// contentLengthOf is a valid Content-Length, or -1.
func contentLengthOf(headers []ipc.Header) int64 {
	raw, ok := rules.HeaderValue(headers, "content-length")
	if !ok {
		return -1
	}
	value, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil || value < 0 {
		return -1
	}
	return value
}

// fromHTTPHeader turns Go's header map into a list with lowercase names — the
// form the reference proxy records, because Node lowercases incoming names.
// Go's map has no order, so names are sorted; repeated values keep their
// order. The host comes first, as it does on the wire.
func fromHTTPHeader(header http.Header, host string) []ipc.Header {
	names := make([]string, 0, len(header))
	for name := range header {
		names = append(names, name)
	}
	sort.Slice(names, func(i, j int) bool { return strings.ToLower(names[i]) < strings.ToLower(names[j]) })
	out := make([]ipc.Header, 0, len(header)+1)
	if host != "" {
		out = append(out, ipc.Header{Name: "host", Value: host})
	}
	for _, name := range names {
		lower := strings.ToLower(name)
		if lower == "host" && host != "" {
			continue
		}
		for _, value := range header[name] {
			out = append(out, ipc.Header{Name: lower, Value: value})
		}
	}
	return out
}

// toHTTPHeader turns a list into Go's header map for a message the stack
// writes. Cookie repeats are joined with "; " because servers read one cookie
// header, as the reference does.
func toHTTPHeader(headers []ipc.Header) http.Header {
	out := http.Header{}
	for _, header := range headers {
		lower := strings.ToLower(header.Name)
		if lower == "host" {
			continue
		}
		if lower == "cookie" {
			if existing := out.Get("Cookie"); existing != "" {
				out.Set("Cookie", existing+"; "+header.Value)
				continue
			}
		}
		out.Add(header.Name, header.Value)
	}
	return out
}

// requestHeadersForUpstream are the headers a request is forwarded with: no
// hop-by-hop headers, no Expect (the stack already has the body), and for a
// WebSocket handshake no extensions, so the frames stay readable.
func requestHeadersForUpstream(headers []ipc.Header, keepUpgrade bool) []ipc.Header {
	out := stripHopByHop(headers, keepUpgrade)
	out, _ = rules.RemoveHeader(out, "expect")
	if keepUpgrade {
		out, _ = rules.RemoveHeader(out, "sec-websocket-extensions")
	}
	return out
}

// responseHeadersForDownstream are a response's headers as the client receives
// them: hop-by-hop headers removed, the flow named, and the length stated when
// the stack knows it.
func responseHeadersForDownstream(headers []ipc.Header, flowID string, bodyLength int64) []ipc.Header {
	clean := stripHopByHop(headers, false)
	clean = rules.SetHeader(clean, FlowHeader, flowID)
	if bodyLength >= 0 {
		clean, _ = rules.RemoveHeader(clean, "transfer-encoding")
		clean = rules.SetHeader(clean, "content-length", strconv.FormatInt(bodyLength, 10))
	} else {
		clean, _ = rules.RemoveHeader(clean, "content-length")
	}
	return clean
}

// headersWithoutBody are the headers of a response that carries no body: a
// HEAD response may state its GET length, a 304 keeps its own, a 204 or an
// interim response states none.
func headersWithoutBody(headers []ipc.Header, flowID string, status int, method string, representationLength int64) []ipc.Header {
	clean := stripHopByHop(headers, false)
	clean = rules.SetHeader(clean, FlowHeader, flowID)
	clean, _ = rules.RemoveHeader(clean, "transfer-encoding")
	if method == http.MethodHead {
		if representationLength >= 0 {
			clean = rules.SetHeader(clean, "content-length", strconv.FormatInt(representationLength, 10))
		}
	} else if status == 204 || status == 205 || (status >= 100 && status < 200) {
		clean, _ = rules.RemoveHeader(clean, "content-length")
	}
	return clean
}

// writeHeaders replaces a response writer's headers with a list.
func writeHeaders(target http.Header, headers []ipc.Header) {
	for name := range target {
		delete(target, name)
	}
	for _, header := range headers {
		if strings.EqualFold(header.Name, "host") {
			continue
		}
		target.Add(header.Name, header.Value)
	}
}
