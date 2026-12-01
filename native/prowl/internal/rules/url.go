package rules

import (
	"errors"
	"strconv"
	"strings"

	whatwg "github.com/nationallibraryofnorway/whatwg-url/url"
)

// URL is an address parsed and serialized the way the WHATWG URL standard —
// and so the reference engine's `new URL(...)` — parses and serializes it.
//
// Matching a rule against an address compares strings, so the string has to be
// the same one the TypeScript engine sees: a lowercased host, an elided default
// port, `/` for an empty path, percent-encoding normalized by the standard's
// rules. net/url serializes differently in each of those places, which would
// make a rule match in one engine and not the other.
type URL struct {
	parsed *whatwg.Url
}

// ErrInvalidURL is the reference engine's TypeError message for an address it
// cannot parse.
var ErrInvalidURL = errors.New("Invalid URL")

// ParseURL parses an absolute address.
func ParseURL(raw string) (*URL, error) {
	parsed, err := whatwg.Parse(raw)
	if err != nil || parsed == nil {
		return nil, ErrInvalidURL
	}
	return &URL{parsed: parsed}, nil
}

// ParseHTTPURL parses an absolute http or https address.
func ParseHTTPURL(raw string) (*URL, error) {
	parsed, err := ParseURL(raw)
	if err != nil {
		return nil, err
	}
	if !parsed.IsHTTP() {
		return nil, errors.New("only http and https are accepted")
	}
	return parsed, nil
}

// MustParseURL parses an address known to be valid. It is for addresses the
// daemon builds itself from parts it has already checked.
func MustParseURL(raw string) *URL {
	parsed, err := ParseURL(raw)
	if err != nil {
		panic("rules: an address the daemon built is not valid: " + raw)
	}
	return parsed
}

// String is the serialized address, `href` in the standard.
func (u *URL) String() string { return u.parsed.Href(false) }

// Protocol is the scheme followed by a colon, such as `https:`.
func (u *URL) Protocol() string { return u.parsed.Protocol() }

// Scheme is the scheme without its colon.
func (u *URL) Scheme() string { return strings.TrimSuffix(u.parsed.Protocol(), ":") }

// IsHTTP reports an http or https address.
func (u *URL) IsHTTP() bool {
	protocol := u.parsed.Protocol()
	return protocol == "http:" || protocol == "https:"
}

// Hostname is the serialized host; an IPv6 literal keeps its brackets.
func (u *URL) Hostname() string { return u.parsed.Hostname() }

// HostnameBare is the hostname without IPv6 brackets, for dialing and SNI.
func (u *URL) HostnameBare() string {
	return strings.TrimSuffix(strings.TrimPrefix(u.parsed.Hostname(), "["), "]")
}

// Host is the hostname plus a non-default port.
func (u *URL) Host() string { return u.parsed.Host() }

// Port is the effective port: the explicit one, or the scheme's default.
func (u *URL) Port() int {
	if raw := u.parsed.Port(); raw != "" {
		if port, err := strconv.Atoi(raw); err == nil {
			return port
		}
	}
	if u.parsed.Protocol() == "https:" {
		return 443
	}
	return 80
}

// Origin is the scheme, host and non-default port, as `URL.origin` reports it
// for an http or https address.
func (u *URL) Origin() string { return u.parsed.Protocol() + "//" + u.parsed.Host() }

// Pathname is the path, `/` at the least for an http or https address.
func (u *URL) Pathname() string { return u.parsed.Pathname() }

// Search is the query with its leading `?`, or empty.
func (u *URL) Search() string { return u.parsed.Search() }

// RequestURI is the origin-form request target: path and query.
func (u *URL) RequestURI() string {
	path := u.parsed.Pathname()
	if path == "" {
		path = "/"
	}
	return path + u.parsed.Search()
}

// HasUserinfo reports a username or password in the address, which is
// credential material.
func (u *URL) HasUserinfo() bool { return u.parsed.Username() != "" || u.parsed.Password() != "" }

// Username is the address's username, percent-encoded as serialized.
func (u *URL) Username() string { return u.parsed.Username() }

// Password is the address's password, percent-encoded as serialized.
func (u *URL) Password() string { return u.parsed.Password() }

// ClearUserinfo removes the username and password, as setting both to the
// empty string does in the standard.
func (u *URL) ClearUserinfo() {
	u.parsed.SetUsername("")
	u.parsed.SetPassword("")
}

// Clone copies the address.
func (u *URL) Clone() *URL { return &URL{parsed: u.parsed.Clone()} }
