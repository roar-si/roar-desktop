package ipc

import (
	"encoding/base64"
	"errors"
	"fmt"
	"net/netip"
	"strings"
)

// The send contract (protocol 4). network_send is executed by the daemon when
// one serves the control plane: the control plane assembles the request it was
// asked for, and the daemon applies the rules, decides the credential policy and
// the destination, holds the resulting plan, mints the one-time token a person's
// approval turns into, and executes only a plan it holds. The control plane never
// tells the daemon what to send after the plan exists — send.execute names a plan
// and nothing else.

// CapSend is the capability a daemon that executes sends reports.
const CapSend = "send"

// Send limits, matching the control plane's schemas.
const (
	MaxSendHeaders       = 256
	MaxSendURLRunes      = 8_192
	MaxSendMethodRunes   = 20
	MaxSendAddresses     = 64
	MaxSendAllowlist     = 200
	MaxSendAllowEntry    = 300
	MaxSendJustification = 2_000
	MaxSendRefusePorts   = 16
	// MaxSendInlineBody is the largest request body carried inside send.plan;
	// a larger body travels by send.upload in chunks first.
	MaxSendInlineBody = 1 << 20
	// MaxSendBody is the largest request body a send may carry: the body
	// limit the history can record, which is what a replay starts from.
	MaxSendBody      = MaxBodyLimit
	MinSendTimeoutMs = 1_000
	MaxSendTimeoutMs = 300_000
	MaxSendIDRunes   = 64
)

// Send causes the control plane may name. A rule rewrite is not one of them:
// the daemon recognises it itself, from what its own rules did.
const (
	SendCauseSend     = "send"
	SendCauseRedirect = "redirect"
)

// Send plan outcomes.
const (
	SendOutcomePlan    = "plan"
	SendOutcomeLocal   = "local"
	SendOutcomeAborted = "aborted"
)

// SendPolicySettings is the person's send policy.
type SendPolicySettings struct {
	Allowlist      []string `json:"allowlist"`
	AllowPrivate   bool     `json:"allowPrivate"`
	AllowLinkLocal bool     `json:"allowLinkLocal"`
	AllowMetadata  bool     `json:"allowMetadata"`
}

// SendBody is a request body: inline base64 bytes, or the id of a completed
// upload. Absent means no body.
type SendBody struct {
	Data   *string `json:"data,omitempty"`
	Upload *string `json:"upload,omitempty"`
}

// SendFillHost asks the daemon to fill in the Host header after the rules,
// the way the control plane's own executor does: only when the rules left the
// address alone and the header is missing or still the replayed request's.
type SendFillHost struct {
	ReplayHost *string `json:"replayHost"`
}

// SendPlanParams is a send to decide.
type SendPlanParams struct {
	Method  string    `json:"method"`
	URL     string    `json:"url"`
	Headers []Header  `json:"headers"`
	Body    *SendBody `json:"body,omitempty"`
	// RequestRules runs the request stage, ResponseRules the response stage
	// at execution. A redirect hop runs only the latter, as the control
	// plane's executor does.
	RequestRules  bool `json:"requestRules"`
	ResponseRules bool `json:"responseRules"`
	// BaselineURL is where the credentials started — the replayed flow's
	// address, or the address the caller asked for. ApprovalBaselineURL is,
	// for a redirect hop, the address the credentials were last approved for.
	BaselineURL         *string `json:"baselineUrl,omitempty"`
	ApprovalBaselineURL *string `json:"approvalBaselineUrl,omitempty"`
	// ExplicitHeaders are the lowercased header names the caller supplied
	// itself, which make credentials explicit.
	ExplicitHeaders []string `json:"explicitHeaders"`
	// CredentialSource fixes the credentials' origin for a redirect hop; the
	// first hop's is decided by the daemon from what its rules did.
	CredentialSource        *string            `json:"credentialSource,omitempty"`
	Cause                   string             `json:"cause"`
	CredentialPolicy        *string            `json:"credentialPolicy,omitempty"`
	CredentialJustification *string            `json:"credentialJustification,omitempty"`
	ReplacementHeaders      []Header           `json:"replacementHeaders,omitempty"`
	Policy                  SendPolicySettings `json:"policy"`
	// Addresses pins a redirect hop on the same origin to the addresses its
	// previous hop used. The daemon classifies them itself.
	Addresses []string      `json:"addresses,omitempty"`
	FillHost  *SendFillHost `json:"fillHost,omitempty"`
	BodyLimit int           `json:"bodyLimit"`
	// RefusePorts are loopback ports no send may reach: the control plane's
	// own listeners. The daemon adds its own proxy listener.
	RefusePorts []int `json:"refusePorts,omitempty"`
}

// SendRequestView is a request as the daemon will send it.
type SendRequestView struct {
	Method  string   `json:"method"`
	URL     string   `json:"url"`
	Headers []Header `json:"headers"`
}

// SendReplacedBody is a body a rule rewrote; it is UTF-8 text.
type SendReplacedBody struct {
	Text string `json:"text"`
}

// SendPlanView describes a plan the daemon holds, for the person's dialog and
// the flow's security record.
type SendPlanView struct {
	ID                string   `json:"id"`
	Hash              string   `json:"hash"`
	ExpiresAt         int64    `json:"expiresAt"`
	Cause             string   `json:"cause"`
	BaselineOrigin    string   `json:"baselineOrigin"`
	FinalOrigin       string   `json:"finalOrigin"`
	OriginChanged     bool     `json:"originChanged"`
	DestinationClass  string   `json:"destinationClass"`
	Addresses         []string `json:"addresses"`
	PinnedAddress     string   `json:"pinnedAddress"`
	CredentialHeaders []string `json:"credentialHeaders"`
	CredentialPolicy  *string  `json:"credentialPolicy"`
	CredentialSource  string   `json:"credentialSource"`
	Justification     *string  `json:"justification"`
	ApprovalReason    *string  `json:"approvalReason"`
	RequiresApproval  bool     `json:"requiresApproval"`
	HighRisk          bool     `json:"highRisk"`
}

// SendResponseBody is a response body. The bytes are as they arrived; the
// control plane reads them with flows.body under BodyID, or takes Text when a
// rule replaced the body.
type SendResponseBody struct {
	// Size is the number of bytes the server sent, read or not.
	Size int64 `json:"size"`
	// Stored is how many of them are held under BodyID.
	Stored    int     `json:"stored"`
	Truncated bool    `json:"truncated"`
	BodyID    string  `json:"bodyId,omitempty"`
	Text      *string `json:"text,omitempty"`
	// Error is a read that failed partway; what was read is still stored.
	Error *string `json:"error,omitempty"`
}

// SendResponse is a response a send produced, from the server or a rule.
type SendResponse struct {
	Status     int              `json:"status"`
	StatusText string           `json:"statusText"`
	Headers    []Header         `json:"headers"`
	Body       SendResponseBody `json:"body"`
	Mocked     bool             `json:"mocked"`
	// RuleTrace and Rules are what the response stage added.
	RuleTrace []RuleTraceEntry `json:"ruleTrace"`
	Rules     []string         `json:"rules"`
	Rewritten bool             `json:"rewritten"`
	Aborted   bool             `json:"aborted"`
}

// SendPlanResult is the outcome of send.plan.
type SendPlanResult struct {
	Outcome     string            `json:"outcome"`
	Request     SendRequestView   `json:"request"`
	RequestBody *SendReplacedBody `json:"requestBody,omitempty"`
	RuleTrace   []RuleTraceEntry  `json:"ruleTrace"`
	Rules       []string          `json:"rules"`
	Plan        *SendPlanView     `json:"plan,omitempty"`
	Local       *SendResponse     `json:"local,omitempty"`
}

// SendAuthorizeParams turns a person's approval of a plan into a token.
type SendAuthorizeParams struct {
	PlanID string `json:"planId"`
	Hash   string `json:"hash"`
}

// SendAuthorizeResult is the one-time token and when it stops being valid.
type SendAuthorizeResult struct {
	Token     string `json:"token"`
	ExpiresAt int64  `json:"expiresAt"`
}

// SendExecuteParams executes a plan the daemon holds.
type SendExecuteParams struct {
	PlanID string  `json:"planId"`
	Token  *string `json:"token,omitempty"`
	// TimeoutMs bounds the wait for the response and for its body.
	TimeoutMs int `json:"timeoutMs"`
	// FollowRedirects says the control plane will follow a redirect, so a
	// redirect response is not the final one and its response rules wait for
	// the hop that answers last.
	FollowRedirects bool `json:"followRedirects"`
}

// SendExecuteResult is what the executed plan produced.
type SendExecuteResult struct {
	Response         SendResponse `json:"response"`
	TLS              *TLSInfo     `json:"tls,omitempty"`
	Server           *Endpoint    `json:"server,omitempty"`
	LocalPort        *int         `json:"localPort,omitempty"`
	DestinationClass string       `json:"destinationClass"`
	// Reresolved reports that the daemon looked the host up again at
	// execution and the answer did not move the destination.
	Reresolved bool `json:"reresolved"`
}

// SendUploadParams carries one chunk of a request body.
type SendUploadParams struct {
	Upload *string `json:"upload,omitempty"`
	Offset int     `json:"offset"`
	Total  int     `json:"total"`
	Data   string  `json:"data"`
}

// SendUploadResult names the upload and how much of it has arrived.
type SendUploadResult struct {
	Upload   string `json:"upload"`
	Received int    `json:"received"`
	Complete bool   `json:"complete"`
}

// Validate checks a send to decide.
func (p SendPlanParams) Validate() error {
	method := strings.TrimSpace(p.Method)
	if err := requireRunes("method", method, 1, MaxSendMethodRunes); err != nil {
		return err
	}
	if !isHeaderToken(method) {
		return fmt.Errorf("%q is not a valid HTTP method", p.Method)
	}
	if err := requireRunes("url", p.URL, 1, MaxSendURLRunes); err != nil {
		return err
	}
	if err := validateSendHeaders("headers", p.Headers); err != nil {
		return err
	}
	if p.Body != nil {
		if (p.Body.Data == nil) == (p.Body.Upload == nil) {
			return errors.New("a body is inline data or an upload, exactly one")
		}
		if p.Body.Data != nil {
			if base64.StdEncoding.DecodedLen(len(*p.Body.Data)) > MaxSendInlineBody+3 {
				return fmt.Errorf("an inline body must be at most %d bytes; upload a larger one", MaxSendInlineBody)
			}
			if _, err := base64.StdEncoding.DecodeString(*p.Body.Data); err != nil {
				return errors.New("the inline body is not base64")
			}
		}
		if p.Body.Upload != nil {
			if err := requireRunes("upload", *p.Body.Upload, 1, MaxSendIDRunes); err != nil {
				return err
			}
		}
	}
	for _, field := range []struct {
		name  string
		value *string
	}{{"baselineUrl", p.BaselineURL}, {"approvalBaselineUrl", p.ApprovalBaselineURL}} {
		if field.value != nil {
			if err := requireRunes(field.name, *field.value, 1, MaxSendURLRunes); err != nil {
				return err
			}
		}
	}
	if len(p.ExplicitHeaders) > MaxSendHeaders {
		return fmt.Errorf("at most %d explicit header names are allowed", MaxSendHeaders)
	}
	for _, name := range p.ExplicitHeaders {
		if !isHeaderToken(name) || name != strings.ToLower(name) {
			return fmt.Errorf("%q is not a lowercased header name", name)
		}
	}
	if p.CredentialSource != nil {
		switch *p.CredentialSource {
		case "none", "stored", "explicit", "rule":
		default:
			return fmt.Errorf("credentialSource %q is not one Roar records", *p.CredentialSource)
		}
	}
	if p.Cause != SendCauseSend && p.Cause != SendCauseRedirect {
		return fmt.Errorf("cause must be %s or %s", SendCauseSend, SendCauseRedirect)
	}
	if p.CredentialPolicy != nil {
		switch *p.CredentialPolicy {
		case "preserve", "omit", "replace":
		default:
			return fmt.Errorf("credentialPolicy %q must be preserve, omit or replace", *p.CredentialPolicy)
		}
	}
	if p.CredentialJustification != nil {
		if err := maxRunes("credentialJustification", *p.CredentialJustification, MaxSendJustification); err != nil {
			return err
		}
	}
	if err := validateSendHeaders("replacementHeaders", p.ReplacementHeaders); err != nil {
		return err
	}
	if len(p.Policy.Allowlist) > MaxSendAllowlist {
		return fmt.Errorf("the allowlist holds at most %d entries", MaxSendAllowlist)
	}
	for _, entry := range p.Policy.Allowlist {
		if err := requireRunes("allowlist entry", strings.TrimSpace(entry), 1, MaxSendAllowEntry); err != nil {
			return err
		}
	}
	if len(p.Addresses) > MaxSendAddresses {
		return fmt.Errorf("at most %d pinned addresses are allowed", MaxSendAddresses)
	}
	for _, address := range p.Addresses {
		bare := strings.TrimSuffix(strings.TrimPrefix(address, "["), "]")
		if _, err := netip.ParseAddr(bare); err != nil {
			return fmt.Errorf("pinned address %q is not an IP address", address)
		}
	}
	if p.FillHost != nil && p.FillHost.ReplayHost != nil {
		if err := maxRunes("replayHost", *p.FillHost.ReplayHost, MaxRuleHeaderValue); err != nil {
			return err
		}
	}
	if p.BodyLimit < MinBodyLimit || p.BodyLimit > MaxBodyLimit {
		return fmt.Errorf("bodyLimit must be between %d and %d bytes", MinBodyLimit, MaxBodyLimit)
	}
	if len(p.RefusePorts) > MaxSendRefusePorts {
		return fmt.Errorf("at most %d refused ports are allowed", MaxSendRefusePorts)
	}
	for _, port := range p.RefusePorts {
		if port < 1 || port > 65535 {
			return fmt.Errorf("refused port %d is not a TCP port", port)
		}
	}
	return nil
}

// Validate checks an authorization.
func (p SendAuthorizeParams) Validate() error {
	if err := requireRunes("planId", p.PlanID, 1, MaxSendIDRunes); err != nil {
		return err
	}
	if len(p.Hash) != 64 || strings.Trim(p.Hash, "0123456789abcdef") != "" {
		return errors.New("hash must be a hex SHA-256")
	}
	return nil
}

// Validate checks an execution.
func (p SendExecuteParams) Validate() error {
	if err := requireRunes("planId", p.PlanID, 1, MaxSendIDRunes); err != nil {
		return err
	}
	if p.Token != nil {
		if err := requireRunes("token", *p.Token, 1, 128); err != nil {
			return err
		}
	}
	if p.TimeoutMs < MinSendTimeoutMs || p.TimeoutMs > MaxSendTimeoutMs {
		return fmt.Errorf("timeoutMs must be between %d and %d", MinSendTimeoutMs, MaxSendTimeoutMs)
	}
	return nil
}

// Validate checks an upload chunk.
func (p SendUploadParams) Validate() error {
	if p.Upload != nil {
		if err := requireRunes("upload", *p.Upload, 1, MaxSendIDRunes); err != nil {
			return err
		}
	} else if p.Offset != 0 {
		return errors.New("a new upload starts at offset 0")
	}
	if p.Total < 1 || p.Total > MaxSendBody {
		return fmt.Errorf("total must be between 1 and %d bytes", MaxSendBody)
	}
	if p.Offset < 0 || p.Offset >= p.Total {
		return errors.New("offset must be inside the body")
	}
	decoded, err := base64.StdEncoding.DecodeString(p.Data)
	if err != nil {
		return errors.New("data is not base64")
	}
	if len(decoded) == 0 || len(decoded) > MaxBodyChunk {
		return fmt.Errorf("a chunk carries between 1 and %d bytes", MaxBodyChunk)
	}
	if p.Offset+len(decoded) > p.Total {
		return errors.New("the chunk runs past the body's total")
	}
	return nil
}

// A send replays captured headers, which the capture accepted up to its 64 KiB
// header limit; a send header is bounded by that, not by a rule's shorter one.
const (
	MaxSendHeaderValue = 64 << 10
	MaxSendHeaderBytes = 256 << 10
)

func validateSendHeaders(field string, headers []Header) error {
	if len(headers) > MaxSendHeaders {
		return fmt.Errorf("%s holds at most %d headers", field, MaxSendHeaders)
	}
	total := 0
	for _, header := range headers {
		if len(header.Name) > MaxRuleHeaderNameRunes || !isHeaderToken(header.Name) {
			return fmt.Errorf("%q is not a valid header name", header.Name)
		}
		if len(header.Value) > MaxSendHeaderValue {
			return fmt.Errorf("the value for %s must be at most %d bytes", header.Name, MaxSendHeaderValue)
		}
		if strings.ContainsAny(header.Value, "\r\n\x00") {
			return fmt.Errorf("the value for %s contains a line break or a null byte, which a header value cannot hold", header.Name)
		}
		total += len(header.Name) + len(header.Value)
	}
	if total > MaxSendHeaderBytes {
		return fmt.Errorf("%s exceed %d bytes", field, MaxSendHeaderBytes)
	}
	return nil
}
