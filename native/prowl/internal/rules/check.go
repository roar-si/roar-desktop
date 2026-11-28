package rules

import (
	"fmt"
	"regexp"
	"strings"

	"roar.app/prowl/internal/ipc"
)

// Check refuses a rule that could not run, with the reference store's words
// (src/main/network/rules.ts). The control plane already refuses these before
// storing a rule; the daemon checks again because it is the privileged side and
// a snapshot is input to it like any other.

var (
	headerName  = regexp.MustCompile("^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$")
	methodToken = regexp.MustCompile("^[A-Za-z!#$%&'*+\\-.^_`|~]+$")
)

var requestOnly = map[string]bool{"rewrite_url": true, "redirect": true, "block": true, "abort": true, "mock": true}

var knownActions = map[string]bool{
	"set_header": true, "remove_header": true, "rewrite_url": true, "redirect": true, "block": true,
	"abort": true, "mock": true, "delay": true, "set_body": true, "breakpoint": true, "passthrough": true,
}

// RuleError is a rule the engine refuses.
type RuleError struct{ Message string }

func (e *RuleError) Error() string { return e.Message }

func ruleErrorf(format string, args ...any) error {
	return &RuleError{Message: fmt.Sprintf(format, args...)}
}

// Check validates one rule of a snapshot.
func Check(rule ipc.Rule) error {
	if rule.Stage != StageRequest && rule.Stage != StageResponse {
		return ruleErrorf("Rule %s has the stage %q, which is neither request nor response.", rule.ID, rule.Stage)
	}
	if err := checkProtocols(rule.Match.Protocols); err != nil {
		return err
	}
	if IsConnectionRule(rule.Match.Protocols) {
		if err := checkConnectionRule(rule); err != nil {
			return err
		}
		for _, host := range rule.Match.Hosts {
			if err := checkPattern(host); err != nil {
				return err
			}
		}
		if rule.Match.URL != "" {
			return checkPattern(rule.Match.URL)
		}
		return nil
	}
	match := rule.Match
	if rule.Stage == StageRequest && len(match.Status) > 0 {
		return ruleErrorf("A request rule cannot match on a response status. Move the rule to the response stage or remove the status condition.")
	}
	if match.URL != "" {
		if err := checkPattern(match.URL); err != nil {
			return err
		}
	}
	for _, host := range match.Hosts {
		if err := checkPattern(host); err != nil {
			return err
		}
	}
	if match.Header != nil {
		if err := checkHeaderName(match.Header.Name, "The matched header name"); err != nil {
			return err
		}
		if match.Header.Value != "" {
			if err := checkPattern(match.Header.Value); err != nil {
				return err
			}
		}
	}
	for _, method := range match.Methods {
		if !methodToken.MatchString(method) {
			return ruleErrorf("%q is not a valid HTTP method.", method)
		}
	}
	for i := range rule.Actions {
		if err := checkAction(&rule.Actions[i], rule.Stage); err != nil {
			return err
		}
	}
	return nil
}

func checkPattern(pattern string) error {
	if _, err := newMatcher(pattern, false); err != nil {
		return err
	}
	return nil
}

func checkHeaderName(name, where string) error {
	if !headerName.MatchString(name) {
		return ruleErrorf("%s %q is not a valid header name.", where, name)
	}
	return nil
}

func checkHeaderValue(value, where string) error {
	if strings.ContainsAny(value, "\r\n") {
		return ruleErrorf("%s contains a line break, which a header value cannot hold.", where)
	}
	return nil
}

func checkAction(action *ipc.RuleAction, stage string) error {
	if !knownActions[action.Type] {
		return ruleErrorf("%q is not a rule action.", action.Type)
	}
	if action.Type == "passthrough" {
		return ruleErrorf("Passthrough applies to connections before any HTTP exists; set the rule's protocols to tcp or quic.")
	}
	if stage == StageResponse && requestOnly[action.Type] {
		return ruleErrorf("A %s action belongs to the request stage.", strings.Replace(action.Type, "_", " ", 1))
	}
	switch action.Type {
	case "set_header":
		if err := checkHeaderName(action.Name, "The header name"); err != nil {
			return err
		}
		return checkHeaderValue(action.Value, "The value for "+action.Name)
	case "remove_header":
		return checkHeaderName(action.Name, "The header name")
	case "rewrite_url":
		if _, err := ParseHTTPURL(action.URL); err != nil {
			return ruleErrorf("The rewritten address %q must be an absolute http or https address.", action.URL)
		}
	case "redirect":
		if _, err := ParseHTTPURL(action.To); err != nil {
			return ruleErrorf("The redirect address %q must be an absolute http or https address.", action.To)
		}
		if action.Status == nil {
			return ruleErrorf("A redirect needs a status.")
		}
		switch *action.Status {
		case 301, 302, 307, 308:
		default:
			return ruleErrorf("A redirect status must be 301, 302, 307 or 308, not %d.", *action.Status)
		}
	case "mock":
		if action.Status == nil || *action.Status < 100 || *action.Status > 599 {
			return ruleErrorf("A mock needs a status between 100 and 599.")
		}
		for _, header := range action.Headers {
			if err := checkHeaderName(header.Name, "The mock header name"); err != nil {
				return err
			}
			if err := checkHeaderValue(header.Value, "The mock header "+header.Name); err != nil {
				return err
			}
		}
		if action.MimeType != "" {
			return checkHeaderValue(action.MimeType, "The mock content type")
		}
	case "set_body":
		if action.MimeType != "" {
			return checkHeaderValue(action.MimeType, "The content type")
		}
	case "delay":
		if action.MS == nil || *action.MS < 0 || *action.MS > 300_000 {
			return ruleErrorf("A delay needs a duration between 0 and 300000 ms.")
		}
	}
	return nil
}
