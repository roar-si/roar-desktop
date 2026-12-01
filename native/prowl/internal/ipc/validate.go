package ipc

import (
	"encoding/pem"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"
)

// Validation mirrors the control plane's schemas field for field. The control
// plane validates what it sends, but the daemon is the privileged side and never
// trusts that the caller did: every parameter is checked again here, before a
// handler touches it.
//
// The limits are the schema's limits, not looser ones. A value the control plane
// would have refused is refused here too, so there is one description of what a
// message may contain rather than two.

// StartParams limits, matching prowlStartParamsSchema.
const (
	MinBodyLimit = 1_024
	MaxBodyLimit = 16_777_216
	MaxPathRunes = 4_096
)

// Validate checks a start instruction.
func (p StartParams) Validate() error {
	// Zero means the caller did not choose; the engine applies its default.
	if p.BodyLimit != 0 && (p.BodyLimit < MinBodyLimit || p.BodyLimit > MaxBodyLimit) {
		return fmt.Errorf("bodyLimit must be between %d and %d bytes", MinBodyLimit, MaxBodyLimit)
	}
	if p.CaptureDir != nil {
		if err := validateAbsolutePath("captureDir", *p.CaptureDir); err != nil {
			return err
		}
	}
	if p.Proxy != nil {
		switch p.Proxy.Host {
		case "127.0.0.1", "::1":
		default:
			return fmt.Errorf("the proxy listener may only listen on loopback, not %q", p.Proxy.Host)
		}
		if p.Proxy.Port < 0 || p.Proxy.Port > 65_535 {
			return fmt.Errorf("the proxy port %d is not a TCP port", p.Proxy.Port)
		}
	}
	if !p.Transparent && p.Proxy == nil {
		return errors.New("start needs the tunnel, the proxy listener, or both")
	}
	switch p.UpstreamHTTP3 {
	case "", "auto", "always", "never":
	default:
		return fmt.Errorf("upstreamHttp3 %q must be auto, always or never", p.UpstreamHTTP3)
	}
	if len(p.QUICTrust) > 0 {
		if err := (QUICTrustParams{Processes: p.QUICTrust}).Validate(); err != nil {
			return err
		}
	}
	if len(p.TLSTrust) > 0 {
		if err := (TLSTrustParams{Processes: p.TLSTrust}).Validate(); err != nil {
			return err
		}
	}
	switch p.DecryptScope {
	case "", "all", "trusted":
	default:
		return fmt.Errorf("decryptScope %q must be all or trusted", p.DecryptScope)
	}
	for _, host := range p.ProtectedHosts {
		if err := validateProtectedHost(host); err != nil {
			return err
		}
	}
	if len(p.ProtectedHosts) > MaxProtectedHosts {
		return fmt.Errorf("at most %d protected hosts are allowed", MaxProtectedHosts)
	}
	return nil
}

// TrustParams limits, matching prowlTrustParamsSchema.
const MaxCertificateRunes = 64_000

// Validate checks a trust-store instruction. Only a certificate is accepted;
// there is no path, no profile name and no command.
func (p TrustParams) Validate() error {
	if strings.TrimSpace(p.Certificate) == "" {
		return errors.New("certificate is required")
	}
	if utf8.RuneCountInString(p.Certificate) > MaxCertificateRunes {
		return fmt.Errorf("certificate must be at most %d characters", MaxCertificateRunes)
	}
	// A trust instruction that is not a PEM certificate is refused here rather
	// than handed to a platform tool that would decide what to do with it.
	if block, _ := pem.Decode([]byte(p.Certificate)); block == nil || block.Type != "CERTIFICATE" {
		return errors.New("certificate must be a PEM CERTIFICATE block")
	}
	return nil
}

// Rules limits, matching prowlRulesUpdateParamsSchema.
const (
	MaxRules                 = 500
	MaxRuleIDRunes           = 64
	MaxRuleNameRunes         = 200
	MaxRuleActions           = 32
	MaxRuleHosts             = 64
	MaxRuleMethods           = 32
	MaxRuleProtocols         = 16
	MaxRuleStatuses          = 64
	MaxRuleURNRunes          = 8_192
	MaxRuleURLRunes          = 2_000
	MaxRuleBodyRunes         = 2_000_000
	MaxRuleHeaderNameRunes   = 200
	MaxRuleHeaderValue       = 20_000
	MaxRuleBodyContainsRunes = 10_000
)

// Validate checks a rule snapshot.
func (p RulesUpdateParams) Validate() error {
	if p.Version < 0 {
		return errors.New("version cannot be negative")
	}
	if len(p.Rules) > MaxRules {
		return fmt.Errorf("a snapshot may carry at most %d rules", MaxRules)
	}
	seen := make(map[string]struct{}, len(p.Rules))
	for i, rule := range p.Rules {
		if err := rule.validate(); err != nil {
			return fmt.Errorf("rule %d: %w", i, err)
		}
		if _, duplicate := seen[rule.ID]; duplicate {
			return fmt.Errorf("rule %d: id %q appears twice", i, rule.ID)
		}
		seen[rule.ID] = struct{}{}
	}
	return nil
}

func (r Rule) validate() error {
	if err := requireRunes("id", r.ID, 1, MaxRuleIDRunes); err != nil {
		return err
	}
	if err := maxRunes("name", r.Name, MaxRuleNameRunes); err != nil {
		return err
	}
	switch r.Stage {
	case "request", "response":
	default:
		return fmt.Errorf("stage %q must be request or response", r.Stage)
	}
	if err := r.Match.validate(); err != nil {
		return err
	}
	if len(r.Actions) > MaxRuleActions {
		return fmt.Errorf("at most %d actions are allowed", MaxRuleActions)
	}
	for i, action := range r.Actions {
		if err := action.validate(); err != nil {
			return fmt.Errorf("action %d: %w", i, err)
		}
	}
	return nil
}

func (m RuleMatch) validate() error {
	if len(m.Methods) > MaxRuleMethods {
		return fmt.Errorf("at most %d methods are allowed", MaxRuleMethods)
	}
	for _, method := range m.Methods {
		if err := maxRunes("method", method, 20); err != nil {
			return err
		}
	}
	if m.URL != "" {
		if err := maxRunes("url", m.URL, MaxRuleURNRunes); err != nil {
			return err
		}
	}
	if len(m.Hosts) > MaxRuleHosts {
		return fmt.Errorf("at most %d hosts are allowed", MaxRuleHosts)
	}
	for _, host := range m.Hosts {
		if err := maxRunes("host", host, 300); err != nil {
			return err
		}
	}
	if m.Header != nil {
		if err := requireRunes("header name", m.Header.Name, 1, MaxRuleHeaderNameRunes); err != nil {
			return err
		}
		if err := maxRunes("header value", m.Header.Value, MaxRuleHeaderValue); err != nil {
			return err
		}
	}
	if len(m.Status) > MaxRuleStatuses {
		return fmt.Errorf("at most %d statuses are allowed", MaxRuleStatuses)
	}
	if m.BodyContains != nil {
		if err := maxRunes("bodyContains", *m.BodyContains, MaxRuleBodyContainsRunes); err != nil {
			return err
		}
	}
	if len(m.Protocols) > MaxRuleProtocols {
		return fmt.Errorf("at most %d protocols are allowed", MaxRuleProtocols)
	}
	for _, protocol := range m.Protocols {
		if err := maxRunes("protocol", protocol, 20); err != nil {
			return err
		}
	}
	return nil
}

func (a RuleAction) validate() error {
	if err := requireRunes("type", a.Type, 1, 32); err != nil {
		return err
	}
	if err := maxRunes("name", a.Name, MaxRuleNameRunes); err != nil {
		return err
	}
	if err := maxRunes("value", a.Value, MaxRuleHeaderValue); err != nil {
		return err
	}
	if a.URL != "" {
		if err := maxRunes("url", a.URL, MaxRuleURNRunes); err != nil {
			return err
		}
	}
	if a.To != "" {
		if err := maxRunes("to", a.To, MaxRuleURNRunes); err != nil {
			return err
		}
	}
	for _, header := range a.Headers {
		if err := requireRunes("header name", header.Name, 1, MaxRuleHeaderNameRunes); err != nil {
			return err
		}
		if err := maxRunes("header value", header.Value, MaxRuleHeaderValue); err != nil {
			return err
		}
	}
	if a.Body != nil {
		if err := maxRunes("body", *a.Body, MaxRuleBodyRunes); err != nil {
			return err
		}
	}
	if err := maxRunes("mimeType", a.MimeType, 200); err != nil {
		return err
	}
	if a.Reason != nil {
		if err := maxRunes("reason", *a.Reason, MaxRuleURLRunes); err != nil {
			return err
		}
	}
	return nil
}

// Validate checks a breakpoint release. The control plane validated the
// decision against its own rules first; this is the privileged side's check
// that the message is one it can apply safely.
func (p BreakpointResumeParams) Validate() error {
	if err := requireRunes("id", p.ID, 1, MaxRuleIDRunes); err != nil {
		return err
	}
	switch p.Stage {
	case "request", "response":
	default:
		return fmt.Errorf("stage %q must be request or response", p.Stage)
	}
	if p.URL != nil {
		if p.Stage != "request" {
			return errors.New("only a request breakpoint can change the address")
		}
		if err := requireRunes("url", *p.URL, 1, MaxRuleURNRunes); err != nil {
			return err
		}
	}
	if len(p.Headers) > MaxRules { // the same 500-header ceiling the schema uses
		return fmt.Errorf("at most %d headers are allowed", MaxRules)
	}
	for _, header := range p.Headers {
		if err := checkHeaderField(header.Name, header.Value); err != nil {
			return err
		}
	}
	if len(p.RemoveHeaders) > MaxRules {
		return fmt.Errorf("at most %d header removals are allowed", MaxRules)
	}
	for _, name := range p.RemoveHeaders {
		if err := checkHeaderField(name, ""); err != nil {
			return err
		}
	}
	if p.Body != nil {
		if err := maxRunes("body", *p.Body, MaxRuleBodyRunes); err != nil {
			return err
		}
	}
	if p.Reject != nil {
		if err := requireRunes("reject", *p.Reject, 1, MaxRuleURLRunes); err != nil {
			return err
		}
	}
	edits := p.URL != nil || p.Headers != nil || p.RemoveHeaders != nil || p.Body != nil
	if p.Mock != nil {
		if p.Mock.Status < 100 || p.Mock.Status > 599 {
			return fmt.Errorf("mock status %d is not an HTTP status", p.Mock.Status)
		}
		for _, header := range p.Mock.Headers {
			if err := checkHeaderField(header.Name, header.Value); err != nil {
				return err
			}
		}
		if p.Mock.Body != nil {
			if err := maxRunes("mock body", *p.Mock.Body, MaxRuleBodyRunes); err != nil {
				return err
			}
		}
		if strings.ContainsAny(p.Mock.MimeType, "\r\n") {
			return errors.New("the mock content type contains a line break")
		}
		if edits {
			return errors.New("a mock already supplies the response; do not combine it with header, address or body changes")
		}
	}
	outcomes := 0
	for _, set := range []bool{p.Mock != nil, p.Drop, p.Expired, p.Reject != nil} {
		if set {
			outcomes++
		}
	}
	if outcomes > 1 {
		return errors.New("a breakpoint release names more than one outcome")
	}
	if (p.Drop || p.Expired || p.Reject != nil) && edits {
		return errors.New("drop the exchange or change it, not both")
	}
	return nil
}

// headerName is the RFC 9110 token a header name must be.
func isHeaderToken(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		switch {
		case c >= '0' && c <= '9', c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z':
		case strings.IndexByte("!#$%&'*+-.^_`|~", c) >= 0:
		default:
			return false
		}
	}
	return true
}

// checkHeaderField refuses a header the wire could not carry: a name that is
// not a token, or a value with a line break that would split the message.
func checkHeaderField(name, value string) error {
	if utf8.RuneCountInString(name) > MaxRuleHeaderNameRunes || !isHeaderToken(name) {
		return fmt.Errorf("%q is not a valid header name", name)
	}
	if utf8.RuneCountInString(value) > MaxRuleHeaderValue {
		return fmt.Errorf("the value for %s must be at most %d characters", name, MaxRuleHeaderValue)
	}
	if strings.ContainsAny(value, "\r\n") {
		return fmt.Errorf("the value for %s contains a line break, which a header value cannot hold", name)
	}
	return nil
}

// MaxBodyChunk is the largest chunk one flows.body read returns.
const MaxBodyChunk = 256 << 10

// Validate checks a body read.
func (p FlowBodyParams) Validate() error {
	if err := requireRunes("id", p.ID, 1, MaxRuleIDRunes); err != nil {
		return err
	}
	if p.Part != "request" && p.Part != "response" {
		return fmt.Errorf("part %q must be request or response", p.Part)
	}
	if p.Offset < 0 {
		return errors.New("offset cannot be negative")
	}
	if p.Length < 1 || p.Length > MaxBodyChunk {
		return fmt.Errorf("length must be between 1 and %d", MaxBodyChunk)
	}
	return nil
}

// CaptureStartParams limits, matching prowlCaptureStartParamsSchema.
const (
	MaxRotateMb      = 1_048_576
	MaxRotateMinutes = 10_080
)

// CaptureStartParams starts a live capture. It is separate from StartParams
// because capturing packets and intercepting them are separate decisions: a
// person can watch the device without changing how its traffic flows.
type CaptureStartParams struct {
	// Dir is inside the directory the installer created for the daemon.
	Dir *string `json:"dir,omitempty"`
	// Lan includes on-link LAN unicast, not only internet destinations.
	Lan bool `json:"lan"`
	// Mode is how packets are read: through the tunnel or from the device.
	Mode string `json:"mode"`
	// RotateMb and RotateMinutes rotate the file at whichever comes first.
	RotateMb      int `json:"rotateMb"`
	RotateMinutes int `json:"rotateMinutes"`
}

// Capture modes.
const (
	CaptureModeTun    = "tun"
	CaptureModeDevice = "device"
)

// Validate checks a capture instruction.
func (p CaptureStartParams) Validate() error {
	switch p.Mode {
	case CaptureModeTun, CaptureModeDevice:
	default:
		return fmt.Errorf("mode %q must be %q or %q", p.Mode, CaptureModeTun, CaptureModeDevice)
	}
	if p.Dir != nil {
		if err := validateAbsolutePath("dir", *p.Dir); err != nil {
			return err
		}
	}
	if p.RotateMb < 0 || p.RotateMb > MaxRotateMb {
		return fmt.Errorf("rotateMb must be between 0 and %d", MaxRotateMb)
	}
	if p.RotateMinutes < 0 || p.RotateMinutes > MaxRotateMinutes {
		return fmt.Errorf("rotateMinutes must be between 0 and %d", MaxRotateMinutes)
	}
	return nil
}

// Capture read limits, matching prowlCaptureReadParamsSchema and
// prowlCaptureExportParamsSchema.
const (
	// MaxCaptureReadLimit is the most packets one read returns.
	MaxCaptureReadLimit = 1_000
	// MaxCaptureOffset bounds a packet index, so a caller cannot ask the
	// daemon to scan an absurd range.
	MaxCaptureOffset = 100_000_000
	// MaxExportChunk is the most raw file bytes one export chunk returns.
	MaxExportChunk = 1 << 20
	// MaxCaptureRawBytes is the most of one packet a read or query returns
	// as raw bytes. The hex/ASCII view needs the headers and a sample of the
	// payload, not the whole frame.
	MaxCaptureRawBytes = 4_096
	// MaxFlowIDLength bounds a flow id in a query; the daemon's own ids are
	// "tcp-<n>" and "udp-<n>".
	MaxFlowIDLength = 64
)

// captureIDPattern is exactly how this package names capture files: a UTC
// start second, six random hex digits, and an optional segment number. It is
// the same shape read.go and recorder.go use, so a caller cannot name a file
// the daemon did not write.
var captureIDPattern = regexp.MustCompile(`^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}(-[0-9]{3,6})?$`)

func validateCaptureID(id string) error {
	if id == "" {
		return errors.New("id is required")
	}
	if !captureIDPattern.MatchString(id) {
		return fmt.Errorf("id %q is not a capture this daemon wrote", id)
	}
	return nil
}

func validateCaptureWindow(offset, limit int) error {
	if offset < 0 || offset > MaxCaptureOffset {
		return fmt.Errorf("offset must be between 0 and %d packets", MaxCaptureOffset)
	}
	if limit < 1 || limit > MaxCaptureReadLimit {
		return fmt.Errorf("limit must be between 1 and %d packets", MaxCaptureReadLimit)
	}
	return nil
}

// Validate checks a read request.
func (p CaptureReadParams) Validate() error {
	if err := validateCaptureID(p.ID); err != nil {
		return err
	}
	return validateCaptureWindow(p.Offset, p.Limit)
}

// Validate checks a filtered query.
func (p PacketsQueryParams) Validate() error {
	if err := validateCaptureID(p.CaptureID); err != nil {
		return err
	}
	switch p.Protocol {
	case "", ProtoHTTP1, ProtoHTTP2, ProtoHTTP3, ProtoWebSocket, ProtoSSE, ProtoTCP, ProtoUDP, ProtoDNS, ProtoICMP, "quic":
	default:
		return fmt.Errorf("protocol %q is not one this capture can report", p.Protocol)
	}
	switch p.Transport {
	case "", TransportTCP, TransportUDP, TransportQUIC, TransportICMP:
	default:
		return fmt.Errorf("transport %q must be tcp, udp, quic or icmp", p.Transport)
	}
	switch p.Direction {
	case "", "inbound", "outbound":
	default:
		return fmt.Errorf("direction %q must be inbound or outbound", p.Direction)
	}
	if p.Port < 0 || p.Port > 65_535 {
		return fmt.Errorf("port %d is not a TCP or UDP port", p.Port)
	}
	if p.SinceMs < 0 || p.UntilMs < 0 {
		return errors.New("sinceMs and untilMs must not be negative")
	}
	if p.UntilMs != 0 && p.SinceMs > p.UntilMs {
		return errors.New("sinceMs must not be later than untilMs")
	}
	if p.MinLength < 0 || p.MinLength > 65_535 {
		return errors.New("minLength must be between 0 and 65535 bytes")
	}
	if utf8.RuneCountInString(p.FlowID) > MaxFlowIDLength {
		return fmt.Errorf("flowId must be at most %d characters", MaxFlowIDLength)
	}
	for _, r := range p.FlowID {
		if r != '-' && (r < 'a' || r > 'z') && (r < '0' || r > '9') {
			return fmt.Errorf("flowId %q is not a flow id this daemon writes", p.FlowID)
		}
	}
	return validateCaptureWindow(p.Offset, p.Limit)
}

// Validate checks an export chunk request.
func (p CaptureExportParams) Validate() error {
	if err := validateCaptureID(p.ID); err != nil {
		return err
	}
	if p.Offset < 0 {
		return errors.New("offset must not be negative")
	}
	if p.Length < 1 || p.Length > MaxExportChunk {
		return fmt.Errorf("length must be between 1 and %d bytes", MaxExportChunk)
	}
	return nil
}

// Validate checks a remove request.
func (p CaptureRemoveParams) Validate() error { return validateCaptureID(p.ID) }

// validateAbsolutePath refuses a path the daemon would have to resolve against
// a working directory it does not control.
func validateAbsolutePath(field, value string) error {
	if value == "" {
		return fmt.Errorf("%s cannot be empty", field)
	}
	if utf8.RuneCountInString(value) > MaxPathRunes {
		return fmt.Errorf("%s must be at most %d characters", field, MaxPathRunes)
	}
	// A relative path would depend on the daemon's working directory, which an
	// administrator may change without meaning to. Refuse it instead of guessing.
	if !filepath.IsAbs(value) {
		return fmt.Errorf("%s must be an absolute path", field)
	}
	if strings.ContainsRune(value, 0) {
		return fmt.Errorf("%s contains a null byte", field)
	}
	return nil
}

func requireRunes(field, value string, min, max int) error {
	count := utf8.RuneCountInString(value)
	if count < min {
		return fmt.Errorf("%s is required", field)
	}
	if count > max {
		return fmt.Errorf("%s must be at most %d characters", field, max)
	}
	return nil
}

func maxRunes(field, value string, max int) error {
	if utf8.RuneCountInString(value) > max {
		return fmt.Errorf("%s must be at most %d characters", field, max)
	}
	return nil
}

// MaxQUICTrust bounds the trusted QUIC client entries.
const MaxQUICTrust = 64

// MaxTLSTrust bounds the trusted TLS tree entries.
const MaxTLSTrust = 64

// MaxProtectedHosts bounds the protected host list.
const MaxProtectedHosts = 64

// Validate checks a QUIC trust replacement.
func (p QUICTrustParams) Validate() error {
	if len(p.Processes) > MaxQUICTrust {
		return fmt.Errorf("at most %d trusted processes are allowed", MaxQUICTrust)
	}
	for _, process := range p.Processes {
		if process.PID <= 0 {
			return errors.New("a trusted process needs a positive pid")
		}
		if err := requireRunes("path", process.Path, 1, 4096); err != nil {
			return err
		}
	}
	return nil
}

// Validate checks a TLS trusted-tree replacement.
func (p TLSTrustParams) Validate() error {
	if len(p.Processes) > MaxTLSTrust {
		return fmt.Errorf("at most %d trusted process trees are allowed", MaxTLSTrust)
	}
	for _, process := range p.Processes {
		if process.PID <= 0 {
			return errors.New("a trusted process tree needs a positive pid")
		}
		if err := requireRunes("path", process.Path, 1, 4096); err != nil {
			return err
		}
	}
	return nil
}

// validateProtectedHost checks one protected host: a bare host name (or IP
// literal), lowercased and bounded, never a URL, a wildcard or a path.
func validateProtectedHost(host string) error {
	if err := requireRunes("protected host", host, 1, 253); err != nil {
		return err
	}
	name := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
	if name == "" {
		return errors.New("a protected host needs a name")
	}
	name = strings.TrimPrefix(name, "[")
	name = strings.TrimSuffix(name, "]")
	if strings.ContainsAny(name, "/\\ ?#%@:*") {
		return fmt.Errorf("%q is not a host name", host)
	}
	return nil
}
