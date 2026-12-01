package security

import (
	"regexp"
	"strings"

	"roar.app/prowl/internal/ipc"
)

// Credential sources: where the credentials a request carries came from.
const (
	SourceNone     = "none"
	SourceStored   = "stored"
	SourceExplicit = "explicit"
	SourceRule     = "rule"
)

// URLUserinfo is how a record names credentials carried in the address.
const URLUserinfo = "url-userinfo"

// credentialHeaders always carry credentials, however they are spelled.
var credentialHeaders = map[string]bool{
	"authorization":        true,
	"proxy-authorization":  true,
	"cookie":               true,
	"x-api-key":            true,
	"api-key":              true,
	"apikey":               true,
	"x-auth-token":         true,
	"x-auth-key":           true,
	"x-access-token":       true,
	"x-access-key":         true,
	"x-refresh-token":      true,
	"x-session-token":      true,
	"x-csrf-token":         true,
	"x-xsrf-token":         true,
	"csrf-token":           true,
	"x-amz-security-token": true,
	"x-goog-api-key":       true,
	"x-api-token":          true,
	"x-secret":             true,
	"x-secret-key":         true,
}

// credentialPattern is a conservative second net for names that read like
// credentials. A false positive only asks for an explicit policy; a false
// negative would leak one. `sec-websocket-key` is a handshake nonce and
// deliberately does not match.
var credentialPattern = regexp.MustCompile(`(?i)(^|-)(auth|authorization|token|secret|password|passwd|credential|api-?key|cookie)(-|$)`)

// IsCredentialHeader reports a header name that carries credentials.
func IsCredentialHeader(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	return credentialHeaders[lower] || credentialPattern.MatchString(lower)
}

// CredentialHeaderNames lists the credential-shaped header names present,
// lowercased and unique, in first-appearance order.
func CredentialHeaderNames(headers []ipc.Header) []string {
	names := []string{}
	seen := map[string]bool{}
	for _, header := range headers {
		lower := strings.ToLower(header.Name)
		if IsCredentialHeader(lower) && !seen[lower] {
			seen[lower] = true
			names = append(names, lower)
		}
	}
	return names
}

// SameCredentialHeaders reports whether two header lists carry the same
// credential headers with the same values, in order.
func SameCredentialHeaders(left, right []ipc.Header) bool {
	names := CredentialHeaderNames(left)
	for _, name := range CredentialHeaderNames(right) {
		if !contains(names, name) {
			names = append(names, name)
		}
	}
	for _, name := range names {
		leftValues := valuesOf(left, name)
		rightValues := valuesOf(right, name)
		if len(leftValues) != len(rightValues) {
			return false
		}
		for i := range leftValues {
			if leftValues[i] != rightValues[i] {
				return false
			}
		}
	}
	return true
}

// CredentialSourceInput is what decides where a request's credentials came
// from: the headers before and after the rules ran, and the names the caller
// supplied itself.
type CredentialSourceInput struct {
	Original      []ipc.Header
	Final         []ipc.Header
	ExplicitNames map[string]bool
	// Userinfo is the address's username and password before and after the
	// rules ran.
	OriginalUser, OriginalPassword string
	FinalUser, FinalPassword       string
}

// CredentialSourceOf names where the credentials a request is about to carry
// came from. The caller's own credentials win, then a rule that added or
// changed them, then the captured request.
func CredentialSourceOf(input CredentialSourceInput) string {
	names := CredentialHeaderNames(input.Final)
	originalUserinfo := input.OriginalUser != "" || input.OriginalPassword != ""
	finalUserinfo := input.FinalUser != "" || input.FinalPassword != ""
	if len(names) == 0 && !finalUserinfo {
		return SourceNone
	}
	explicit := finalUserinfo && originalUserinfo
	for _, name := range names {
		if input.ExplicitNames[name] {
			explicit = true
		}
	}
	if explicit {
		return SourceExplicit
	}
	ruleUserinfo := finalUserinfo && (input.FinalUser != input.OriginalUser || input.FinalPassword != input.OriginalPassword)
	if ruleUserinfo || !SameCredentialHeaders(input.Original, input.Final) {
		return SourceRule
	}
	return SourceStored
}

func valuesOf(headers []ipc.Header, lowerName string) []string {
	values := []string{}
	for _, header := range headers {
		if strings.ToLower(header.Name) == lowerName {
			values = append(values, header.Value)
		}
	}
	return values
}

func contains(values []string, value string) bool {
	for _, candidate := range values {
		if candidate == value {
			return true
		}
	}
	return false
}
