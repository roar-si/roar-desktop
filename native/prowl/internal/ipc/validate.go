package ipc

import (
	"encoding/pem"
	"errors"
	"fmt"
	"path/filepath"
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
	MaxRules               = 500
	MaxRuleIDRunes         = 64
	MaxRuleNameRunes       = 200
	MaxRuleActions         = 32
	MaxRuleHosts           = 64
	MaxRuleMethods         = 32
	MaxRuleProtocols       = 16
	MaxRuleStatuses        = 64
	MaxRuleURNRunes        = 8_192
	MaxRuleURLRunes        = 2_000
	MaxRuleBodyRunes       = 2_000_000
	MaxRuleHeaderNameRunes = 200
	MaxRuleHeaderValue     = 20_000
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
		if err := maxRunes("url", m.URL, MaxRuleURLRunes); err != nil {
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
	if m.BodyContains != "" {
		if err := maxRunes("bodyContains", m.BodyContains, MaxRuleURLRunes); err != nil {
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
	for name, value := range a.Headers {
		if err := requireRunes("header name", name, 1, MaxRuleHeaderNameRunes); err != nil {
			return err
		}
		if err := maxRunes("header value", value, MaxRuleHeaderValue); err != nil {
			return err
		}
	}
	if err := maxRunes("body", a.Body, MaxRuleBodyRunes); err != nil {
		return err
	}
	if err := maxRunes("mimeType", a.MimeType, 200); err != nil {
		return err
	}
	if err := maxRunes("reason", a.Reason, MaxRuleURLRunes); err != nil {
		return err
	}
	return nil
}

// Validate checks a breakpoint release.
func (p BreakpointResumeParams) Validate() error {
	if err := requireRunes("id", p.ID, 1, MaxRuleIDRunes); err != nil {
		return err
	}
	switch p.Stage {
	case "request", "response":
	default:
		return fmt.Errorf("stage %q must be request or response", p.Stage)
	}
	if len(p.Headers) > MaxRules { // the same 500-header ceiling the schema uses
		return fmt.Errorf("at most %d headers are allowed", MaxRules)
	}
	for _, header := range p.Headers {
		if err := requireRunes("header name", header.Name, 1, MaxRuleHeaderNameRunes); err != nil {
			return err
		}
		if err := maxRunes("header value", header.Value, MaxRuleHeaderValue); err != nil {
			return err
		}
	}
	if p.Body != nil {
		if err := maxRunes("body", *p.Body, MaxRuleBodyRunes); err != nil {
			return err
		}
	}
	if p.Mock != nil {
		if p.Mock.Status < 100 || p.Mock.Status > 599 {
			return fmt.Errorf("mock status %d is not an HTTP status", p.Mock.Status)
		}
		for name, value := range p.Mock.Headers {
			if err := requireRunes("header name", name, 1, MaxRuleHeaderNameRunes); err != nil {
				return err
			}
			if err := maxRunes("header value", value, MaxRuleHeaderValue); err != nil {
				return err
			}
		}
		if p.Mock.Body != nil {
			if err := maxRunes("mock body", *p.Mock.Body, MaxRuleBodyRunes); err != nil {
				return err
			}
		}
	}
	if p.Abort && p.Mock != nil {
		return errors.New("a breakpoint cannot both abort the exchange and answer it")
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
