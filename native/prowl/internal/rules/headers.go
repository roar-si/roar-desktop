package rules

import (
	"strings"

	"roar.app/prowl/internal/ipc"
)

// Header handling shared by the rule engine and the HTTP stack. These are the
// reference implementation's helpers (src/main/network/headers.ts), ported so a
// header the TypeScript engine would set, find or remove is set, found or
// removed here in exactly the same position.

// HeaderValue is the first value of a header, case-insensitively, and whether
// the header is present at all.
func HeaderValue(headers []ipc.Header, name string) (string, bool) {
	for _, header := range headers {
		if strings.EqualFold(header.Name, name) {
			return header.Value, true
		}
	}
	return "", false
}

// HeaderValues is every value of a header, in order.
func HeaderValues(headers []ipc.Header, name string) []string {
	var out []string
	for _, header := range headers {
		if strings.EqualFold(header.Name, name) {
			out = append(out, header.Value)
		}
	}
	return out
}

// SetHeader replaces the first occurrence of a header in place and removes the
// rest, or appends it when it is absent. The name is written as given.
func SetHeader(headers []ipc.Header, name, value string) []ipc.Header {
	first := -1
	for i, header := range headers {
		if strings.EqualFold(header.Name, name) {
			first = i
			break
		}
	}
	if first < 0 {
		return append(headers, ipc.Header{Name: name, Value: value})
	}
	headers[first] = ipc.Header{Name: name, Value: value}
	out := headers[:first+1]
	for _, header := range headers[first+1:] {
		if !strings.EqualFold(header.Name, name) {
			out = append(out, header)
		}
	}
	return out
}

// RemoveHeader removes every occurrence of a header and reports whether any
// was present.
func RemoveHeader(headers []ipc.Header, name string) ([]ipc.Header, bool) {
	out := headers[:0]
	removed := false
	for _, header := range headers {
		if strings.EqualFold(header.Name, name) {
			removed = true
			continue
		}
		out = append(out, header)
	}
	return out, removed
}

// CloneHeaders copies a header list so a mutation of one exchange's view cannot
// reach another's.
func CloneHeaders(headers []ipc.Header) []ipc.Header {
	if headers == nil {
		return nil
	}
	out := make([]ipc.Header, len(headers))
	copy(out, headers)
	return out
}
