// Package rules is the daemon's rule engine: a port of the control plane's
// reference engine (src/main/network/ruleEngine.ts) that applies the person's
// rules to one request or response, in order, and explains every decision.
//
// The control plane stays the source of truth for authoring, versioning and
// history; the daemon runs the compiled snapshot it is handed. Two engines
// that disagree would make the security boundary ambiguous, so this one is
// held to the reference by a shared conformance corpus
// (testdata/conformance.json): the same rules over the same exchanges must
// produce the same trace, the same actions and the same result, string for
// string. Regular expressions are compiled as ECMAScript, and addresses are
// parsed and serialized as the WHATWG URL standard does, because a rule written
// for the TypeScript engine is a JavaScript regular expression matched against
// a WHATWG-serialized address.
package rules

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/dlclark/regexp2"

	"roar.app/prowl/internal/ipc"
)

// Stages.
const (
	StageRequest  = "request"
	StageResponse = "response"
)

// Terminal outcomes: actions that answer without the server end the stage.
const (
	TerminalMock     = "mock"
	TerminalRedirect = "redirect"
	TerminalBlock    = "block"
	TerminalAbort    = "abort"
)

// Request is the exchange's request as earlier rules left it.
type Request struct {
	Method  string
	URL     *URL
	Headers []ipc.Header
	// BodyText is the decoded body when it is text; nil when it is binary or
	// absent from the evaluation.
	BodyText *string
}

// Response is the exchange's response as earlier rules left it.
type Response struct {
	Status     int
	StatusText string
	Headers    []ipc.Header
	BodyText   *string
}

// Breakpoint is called for a breakpoint action. It may change the context
// before returning, and may set Terminal to end the stage the way a mock or an
// abort would. An error ends the evaluation and is returned to the caller.
type Breakpoint func(ctx context.Context, rule *Rule, trace *ipc.RuleTraceEntry, exchange *Context) error

// Context is one evaluation.
type Context struct {
	Stage    string
	Protocol string
	Request  *Request
	Response *Response
	// OnBreakpoint pauses the stage; nil means the exchange cannot pause.
	OnBreakpoint Breakpoint
	// Terminal is set by a breakpoint callback to end the stage.
	Terminal string
}

// Result is what one evaluation did.
type Result struct {
	Trace []ipc.RuleTraceEntry
	// Matched names the rules that changed something.
	Matched  []string
	Changed  bool
	Terminal string
	Stopped  bool
}

// Rule is one rule of the snapshot, with its conditions compiled.
type Rule struct {
	ipc.Rule
	url       *matcher
	hosts     []*matcher
	header    *headerMatcher
	methods   []string
	statuses  []int
	protocols []string
}

type headerMatcher struct {
	name  string
	value *matcher
}

// Engine holds one compiled snapshot. It is safe for concurrent use: Update
// swaps the snapshot atomically and an evaluation in progress keeps the one it
// started with.
type Engine struct {
	mu      sync.RWMutex
	rules   []*Rule
	version int
	sleep   func(ctx context.Context, d time.Duration) error
}

// New builds an engine with no rules.
func New() *Engine {
	return &Engine{sleep: sleepContext}
}

// SetSleep replaces the delay action's clock, for tests.
func (e *Engine) SetSleep(sleep func(ctx context.Context, d time.Duration) error) {
	e.mu.Lock()
	e.sleep = sleep
	e.mu.Unlock()
}

func sleepContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// ErrStaleVersion refuses a snapshot older than the installed one, so a
// reconnecting control plane cannot roll the engine back.
var ErrStaleVersion = errors.New("rules: the snapshot is older than the one installed")

// Update installs a snapshot, replacing the previous one whole. A rule that
// cannot be compiled refuses the whole snapshot: running some of a person's
// rules and not others would be a behavior nobody chose.
func (e *Engine) Update(_ context.Context, params ipc.RulesUpdateParams) (ipc.RulesUpdateResult, error) {
	compiled, err := Compile(params.Rules)
	if err != nil {
		return ipc.RulesUpdateResult{}, err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if params.Version < e.version {
		return ipc.RulesUpdateResult{}, fmt.Errorf("%w (installed %d, offered %d)", ErrStaleVersion, e.version, params.Version)
	}
	e.rules = compiled
	e.version = params.Version
	return ipc.RulesUpdateResult{Version: params.Version, Accepted: len(compiled)}, nil
}

// Reset forgets the snapshot and its version, for a new interception run whose
// control plane will send its rules again.
func (e *Engine) Reset() {
	e.mu.Lock()
	e.rules = nil
	e.version = 0
	e.mu.Unlock()
}

// Version is the installed snapshot's version.
func (e *Engine) Version() int {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.version
}

// Compile validates and compiles a snapshot, ordered as the reference engine
// orders it: by order, then creation time, then id.
func Compile(rules []ipc.Rule) ([]*Rule, error) {
	compiled := make([]*Rule, 0, len(rules))
	for i := range rules {
		rule, err := compile(rules[i])
		if err != nil {
			return nil, fmt.Errorf("A rule could not be prepared: %w", err)
		}
		compiled = append(compiled, rule)
	}
	sort.SliceStable(compiled, func(i, j int) bool {
		left, right := compiled[i], compiled[j]
		if left.Order != right.Order {
			return left.Order < right.Order
		}
		if left.CreatedAt != right.CreatedAt {
			return left.CreatedAt < right.CreatedAt
		}
		return compareJS(left.ID, right.ID) < 0
	})
	return compiled, nil
}

func compile(source ipc.Rule) (*Rule, error) {
	if err := Check(source); err != nil {
		return nil, err
	}
	rule := &Rule{Rule: source}
	if source.Match.URL != "" {
		m, err := newMatcher(source.Match.URL, false)
		if err != nil {
			return nil, err
		}
		rule.url = m
	}
	for _, host := range source.Match.Hosts {
		m, err := newMatcher(host, true)
		if err != nil {
			return nil, err
		}
		rule.hosts = append(rule.hosts, m)
	}
	if source.Match.Header != nil {
		header := &headerMatcher{name: source.Match.Header.Name}
		if source.Match.Header.Value != "" {
			m, err := newMatcher(source.Match.Header.Value, false)
			if err != nil {
				return nil, err
			}
			header.value = m
		}
		rule.header = header
	}
	rule.methods = uniqueStrings(source.Match.Methods, strings.ToUpper)
	rule.statuses = uniqueInts(source.Match.Status)
	rule.protocols = uniqueStrings(source.Match.Protocols, nil)
	return rule, nil
}

// HasRules reports whether any enabled rule applies to a stage, so the HTTP
// stack can stream an untouched body instead of buffering it.
func (e *Engine) HasRules(stage string) bool {
	e.mu.RLock()
	defer e.mu.RUnlock()
	for _, rule := range e.rules {
		if rule.Stage == stage && rule.IsEnabled() && !IsConnectionRule(rule.protocols) {
			return true
		}
	}
	return false
}

// HasConnectionRules reports whether any enabled connection rule names the
// protocol, so the data plane evaluates only when one could decide.
func (e *Engine) HasConnectionRules(protocol string) bool {
	e.mu.RLock()
	defer e.mu.RUnlock()
	for _, rule := range e.rules {
		if rule.IsEnabled() && IsConnectionRule(rule.protocols) && containsString(rule.protocols, protocol) {
			return true
		}
	}
	return false
}

// Run evaluates every rule of the context's stage. The error is a breakpoint
// callback's, or the context's cancellation during a delay or a pause.
func (e *Engine) Run(ctx context.Context, exchange *Context) (Result, error) {
	if exchange.Stage != StageRequest && exchange.Stage != StageResponse {
		return Result{}, errors.New("rules: an evaluation needs the request or the response stage")
	}
	if exchange.Stage == StageResponse && exchange.Response == nil {
		return Result{}, errors.New("A response evaluation needs a response.")
	}
	e.mu.RLock()
	snapshot := e.rules
	sleep := e.sleep
	e.mu.RUnlock()

	result := Result{Trace: []ipc.RuleTraceEntry{}, Matched: []string{}}
	for _, rule := range snapshot {
		if rule.Stage != exchange.Stage || IsConnectionRule(rule.protocols) {
			// A connection rule decides connections, never exchanges.
			continue
		}
		entry := ipc.RuleTraceEntry{RuleID: rule.ID, Name: rule.Name, Reasons: []string{}, Actions: []string{}}
		if !rule.IsEnabled() {
			entry.Reasons = append(entry.Reasons, "Rule is disabled.")
			result.Trace = append(result.Trace, entry)
			continue
		}
		reasons, matches := rule.evaluate(exchange)
		entry.Reasons = reasons
		if !matches {
			result.Trace = append(result.Trace, entry)
			continue
		}
		entry.Matched = true
		applied := false
		for i := range rule.Actions {
			outcome, err := e.apply(ctx, sleep, &rule.Actions[i], rule, exchange, &entry)
			if err != nil {
				result.Trace = append(result.Trace, entry)
				return result, err
			}
			applied = applied || outcome.applied
			result.Changed = result.Changed || outcome.applied
			if outcome.terminal != "" {
				result.Terminal = outcome.terminal
				break
			}
		}
		if applied {
			result.Matched = append(result.Matched, rule.Name)
		}
		result.Trace = append(result.Trace, entry)
		if result.Terminal != "" {
			break
		}
		if rule.Stop {
			result.Stopped = true
			break
		}
	}
	return result, nil
}

// evaluate checks the rule's conditions in the reference engine's order and
// explains each one.
func (r *Rule) evaluate(exchange *Context) ([]string, bool) {
	reasons := []string{}
	matches := true
	note := func(ok bool, reason string) {
		reasons = append(reasons, reason)
		if !ok {
			matches = false
		}
	}
	if len(r.methods) > 0 {
		method := strings.ToUpper(exchange.Request.Method)
		ok := containsString(r.methods, method)
		note(ok, fmt.Sprintf("Method %s %s one of %s.", method, isOrIsNot(ok), strings.Join(r.methods, ", ")))
	}
	if r.url != nil {
		ok := r.url.test(exchange.Request.URL.String())
		note(ok, fmt.Sprintf("Address %s %s.", matchesOrNot(ok), r.url.describe))
	}
	if len(r.hosts) > 0 {
		host := strings.ToLower(exchange.Request.URL.Hostname())
		ok := false
		described := make([]string, 0, len(r.hosts))
		for _, host := range r.hosts {
			described = append(described, host.describe)
		}
		for _, candidate := range r.hosts {
			if candidate.test(host) {
				ok = true
				break
			}
		}
		note(ok, fmt.Sprintf("Host %s %s %s.", host, matchesOrNot(ok), strings.Join(described, " or ")))
	}
	if r.header != nil {
		value, present := HeaderValue(exchange.Request.Headers, r.header.name)
		switch {
		case !present:
			note(false, fmt.Sprintf("Header %s is missing.", r.header.name))
		case r.header.value == nil:
			note(true, fmt.Sprintf("Header %s is present.", r.header.name))
		default:
			ok := r.header.value.test(value)
			note(ok, fmt.Sprintf("Header %s %s %s.", r.header.name, matchesOrNot(ok), r.header.value.describe))
		}
	}
	if len(r.statuses) > 0 {
		if exchange.Response == nil {
			note(false, "A status condition needs a response.")
		} else {
			ok := containsInt(r.statuses, exchange.Response.Status)
			statuses := make([]string, len(r.statuses))
			for i, status := range r.statuses {
				statuses[i] = strconv.Itoa(status)
			}
			note(ok, fmt.Sprintf("Status %d %s one of %s.", exchange.Response.Status, isOrIsNot(ok), strings.Join(statuses, ", ")))
		}
	}
	if r.Match.BodyContains != nil {
		var body *string
		if exchange.Stage == StageRequest {
			body = exchange.Request.BodyText
		} else if exchange.Response != nil {
			body = exchange.Response.BodyText
		}
		if body == nil {
			note(false, fmt.Sprintf("The %s body is not text.", exchange.Stage))
		} else {
			ok := strings.Contains(*body, *r.Match.BodyContains)
			verb := "does not contain"
			if ok {
				verb = "contains"
			}
			note(ok, fmt.Sprintf("The %s body %s the configured text.", exchange.Stage, verb))
		}
	}
	if len(r.protocols) > 0 {
		ok := containsString(r.protocols, exchange.Protocol)
		note(ok, fmt.Sprintf("Protocol %s %s one of %s.", exchange.Protocol, isOrIsNot(ok), strings.Join(r.protocols, ", ")))
	}
	if len(reasons) == 0 {
		reasons = append(reasons, "No conditions; matches every exchange.")
		matches = true
	}
	return reasons, matches
}

type outcome struct {
	applied  bool
	terminal string
}

// apply runs one action. The trace lines are the reference engine's, word for
// word: the person reads them to understand what happened to their traffic.
func (e *Engine) apply(ctx context.Context, sleep func(context.Context, time.Duration) error, action *ipc.RuleAction, rule *Rule, exchange *Context, trace *ipc.RuleTraceEntry) (outcome, error) {
	stage := exchange.Stage
	note := func(format string, args ...any) {
		trace.Actions = append(trace.Actions, fmt.Sprintf(format, args...))
	}
	// headers addresses the list the stage changes; nil when the response
	// stage has no response.
	var headers *[]ipc.Header
	if stage == StageResponse {
		if exchange.Response != nil {
			headers = &exchange.Response.Headers
		}
	} else {
		headers = &exchange.Request.Headers
	}
	switch action.Type {
	case "set_header":
		if headers == nil {
			note("Skipped setting %s: there is no %s.", action.Name, stage)
			return outcome{}, nil
		}
		*headers = SetHeader(*headers, action.Name, action.Value)
		note("Set %s header %s to %s.", stage, action.Name, action.Value)
		return outcome{applied: true}, nil
	case "remove_header":
		if headers == nil {
			note("Skipped removing %s: there is no %s.", action.Name, stage)
			return outcome{}, nil
		}
		var removed bool
		*headers, removed = RemoveHeader(*headers, action.Name)
		if removed {
			note("Removed %s header %s.", stage, action.Name)
		} else {
			note("%s header %s was already absent.", stage, action.Name)
		}
		return outcome{applied: removed}, nil
	case "rewrite_url":
		if stage != StageRequest {
			note("Skipped rewriting the address: that action belongs to the request stage.")
			return outcome{}, nil
		}
		target, err := ParseHTTPURL(action.URL)
		if err != nil {
			note("Skipped rewriting the address: %s.", err.Error())
			return outcome{}, nil
		}
		exchange.Request.URL = target
		exchange.Request.Headers = SetHeader(exchange.Request.Headers, "host", target.Host())
		note("Rewrote the address to %s%s.", target.Origin(), target.Pathname())
		return outcome{applied: true}, nil
	case "redirect":
		if stage != StageRequest {
			note("Skipped the redirect: that action belongs to the request stage.")
			return outcome{}, nil
		}
		status := intOr(action.Status, 302)
		empty := ""
		exchange.Response = &Response{
			Status:     status,
			StatusText: "Redirect",
			Headers:    []ipc.Header{{Name: "location", Value: action.To}},
			BodyText:   &empty,
		}
		note("Answered with a %d redirect to %s.", status, action.To)
		return outcome{applied: true, terminal: TerminalRedirect}, nil
	case "block":
		if stage != StageRequest {
			note("Skipped the block: that action belongs to the request stage.")
			return outcome{}, nil
		}
		reason := ""
		if action.Reason != nil {
			reason = trimJS(*action.Reason)
		}
		if reason == "" {
			reason = "Blocked by a Roar rule."
		}
		exchange.Response = &Response{
			Status:     403,
			StatusText: "Blocked by Roar",
			Headers:    []ipc.Header{{Name: "content-type", Value: "text/plain; charset=utf-8"}},
			BodyText:   &reason,
		}
		note("Blocked the request with a 403 response.")
		return outcome{applied: true, terminal: TerminalBlock}, nil
	case "abort":
		if stage != StageRequest {
			note("Skipped the abort: that action belongs to the request stage.")
			return outcome{}, nil
		}
		note("Aborted the connection without a response.")
		return outcome{applied: true, terminal: TerminalAbort}, nil
	case "mock":
		if stage != StageRequest {
			note("Skipped the mock: that action belongs to the request stage.")
			return outcome{}, nil
		}
		status := intOr(action.Status, 200)
		mockHeaders := make([]ipc.Header, 0, len(action.Headers)+1)
		mockHeaders = append(mockHeaders, action.Headers...)
		if action.MimeType != "" {
			if _, present := HeaderValue(mockHeaders, "content-type"); !present {
				mockHeaders = append(mockHeaders, ipc.Header{Name: "content-type", Value: action.MimeType})
			}
		}
		body := ""
		if action.Body != nil {
			body = *action.Body
		}
		exchange.Response = &Response{Status: status, StatusText: "Mocked by Roar", Headers: mockHeaders, BodyText: &body}
		note("Answered with a mock %d response.", status)
		return outcome{applied: true, terminal: TerminalMock}, nil
	case "delay":
		ms := intOr(action.MS, 0)
		if err := sleep(ctx, time.Duration(ms)*time.Millisecond); err != nil {
			return outcome{}, err
		}
		note("Delayed the %s by %d ms.", stage, ms)
		return outcome{applied: true}, nil
	case "set_body":
		body := ""
		if action.Body != nil {
			body = *action.Body
		}
		if stage == StageResponse {
			if exchange.Response == nil {
				note("Skipped replacing the response body: there is no response.")
				return outcome{}, nil
			}
			exchange.Response.BodyText = &body
			exchange.Response.Headers, _ = RemoveHeader(exchange.Response.Headers, "content-encoding")
			exchange.Response.Headers, _ = RemoveHeader(exchange.Response.Headers, "content-length")
			if action.MimeType != "" {
				exchange.Response.Headers = SetHeader(exchange.Response.Headers, "content-type", action.MimeType)
			}
		} else {
			exchange.Request.BodyText = &body
			exchange.Request.Headers, _ = RemoveHeader(exchange.Request.Headers, "content-encoding")
			exchange.Request.Headers, _ = RemoveHeader(exchange.Request.Headers, "content-length")
			if action.MimeType != "" {
				exchange.Request.Headers = SetHeader(exchange.Request.Headers, "content-type", action.MimeType)
			}
		}
		note("Replaced the %s body with %d bytes.", stage, len(body))
		return outcome{applied: true}, nil
	case "breakpoint":
		if exchange.OnBreakpoint == nil {
			note("Skipped the breakpoint: this exchange cannot pause.")
			return outcome{}, nil
		}
		note("Paused at the %s breakpoint.", stage)
		exchange.Terminal = ""
		if err := exchange.OnBreakpoint(ctx, rule, trace, exchange); err != nil {
			return outcome{}, err
		}
		return outcome{applied: true, terminal: exchange.Terminal}, nil
	}
	// Check refuses an unknown type before a snapshot is installed, so this is
	// unreachable for an installed rule.
	return outcome{}, fmt.Errorf("rules: %q is not an action this engine knows", action.Type)
}

func intOr(value *int, fallback int) int {
	if value == nil {
		return fallback
	}
	return *value
}

func isOrIsNot(ok bool) string {
	if ok {
		return "is"
	}
	return "is not"
}

func matchesOrNot(ok bool) string {
	if ok {
		return "matches"
	}
	return "does not match"
}

func containsString(values []string, value string) bool {
	for _, candidate := range values {
		if candidate == value {
			return true
		}
	}
	return false
}

func containsInt(values []int, value int) bool {
	for _, candidate := range values {
		if candidate == value {
			return true
		}
	}
	return false
}

// uniqueStrings is a JavaScript Set's insertion-ordered, de-duplicated view.
func uniqueStrings(values []string, transform func(string) string) []string {
	out := make([]string, 0, len(values))
	for _, value := range values {
		if transform != nil {
			value = transform(value)
		}
		if !containsString(out, value) {
			out = append(out, value)
		}
	}
	return out
}

func uniqueInts(values []int) []int {
	out := make([]int, 0, len(values))
	for _, value := range values {
		if !containsInt(out, value) {
			out = append(out, value)
		}
	}
	return out
}

// trimJS trims what String.prototype.trim trims: Unicode white space, line
// terminators and the byte order mark.
func trimJS(value string) string {
	return strings.TrimFunc(value, func(r rune) bool {
		return unicode.IsSpace(r) || r == '\uFEFF' || r == '\u2028' || r == '\u2029'
	})
}

// compareJS orders two strings as String.prototype.localeCompare does for the
// ASCII identifiers rule ids are made of.
func compareJS(left, right string) int {
	return strings.Compare(left, right)
}

/* ───────────── Matchers ───────────── */

// matcher is one compiled pattern: a `/regular expression/flags` or a glob in
// which `*` is any run of characters and `?` is one.
type matcher struct {
	regex    *regexp2.Regexp
	sticky   bool
	describe string
}

// matchTimeout bounds one match. JavaScript has no such bound, but this engine
// runs with the daemon's privileges on traffic an attacker can shape, so a
// pattern that backtracks catastrophically must not stall a flow forever.
const matchTimeout = 250 * time.Millisecond

func (m *matcher) test(value string) bool {
	if m.sticky {
		match, err := m.regex.FindStringMatch(value)
		return err == nil && match != nil && match.Index == 0
	}
	ok, err := m.regex.MatchString(value)
	return err == nil && ok
}

// regexSource splits `/source/flags`, reporting false for a glob — including
// `/api/*`, a URL glob rather than a regular expression with an invalid flag.
func regexSource(pattern string) (source, flags string, ok bool) {
	if len(pattern) < 2 || !strings.HasPrefix(pattern, "/") {
		return "", "", false
	}
	end := strings.LastIndex(pattern, "/")
	if end <= 0 {
		return "", "", false
	}
	flags = pattern[end+1:]
	for _, flag := range flags {
		if !strings.ContainsRune("dgimsuvy", flag) {
			return "", "", false
		}
	}
	return pattern[1:end], flags, true
}

// RegexError is a pattern the engine cannot compile, reported in the reference
// engine's words.
type RegexError struct {
	Pattern string
	Cause   error
}

func (e *RegexError) Error() string {
	return fmt.Sprintf("%q is not a valid regular expression: %s", e.Pattern, e.Cause)
}

func newMatcher(pattern string, ignoreCase bool) (*matcher, error) {
	if source, flags, ok := regexSource(pattern); ok {
		options := regexp2.RegexOptions(regexp2.ECMAScript)
		sticky := false
		for _, flag := range flags {
			switch flag {
			case 'i':
				options |= regexp2.IgnoreCase
			case 'm':
				options |= regexp2.Multiline
			case 's':
				options |= regexp2.Singleline
			case 'u', 'v':
				options |= regexp2.Unicode
			case 'y':
				sticky = true
			}
		}
		regex, err := regexp2.Compile(source, options)
		if err != nil {
			return nil, &RegexError{Pattern: pattern, Cause: err}
		}
		regex.MatchTimeout = matchTimeout
		return &matcher{regex: regex, sticky: sticky, describe: pattern}, nil
	}
	options := regexp2.RegexOptions(regexp2.ECMAScript)
	if ignoreCase {
		options |= regexp2.IgnoreCase
	}
	regex, err := regexp2.Compile(globSource(pattern), options)
	if err != nil {
		return nil, &RegexError{Pattern: pattern, Cause: err}
	}
	regex.MatchTimeout = matchTimeout
	return &matcher{regex: regex, describe: pattern}, nil
}

// globSource is the reference engine's glob translation. A JavaScript `.`
// matches anything but a line terminator and `$` only the end of the input;
// the translation spells both out so the backtracking engine's own readings of
// those two tokens cannot differ from JavaScript's.
func globSource(pattern string) string {
	var out strings.Builder
	out.WriteString("^")
	for _, r := range pattern {
		switch r {
		case '.', '+', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\':
			out.WriteByte('\\')
			out.WriteRune(r)
		case '*':
			out.WriteString(`[^\n\r\u2028\u2029]*`)
		case '?':
			out.WriteString(`[^\n\r\u2028\u2029]`)
		default:
			out.WriteRune(r)
		}
	}
	out.WriteString(`(?![\s\S])`)
	return out.String()
}
