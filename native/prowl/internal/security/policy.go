package security

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"strings"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/rules"
)

// Credential policies the agent chooses between. Roar never picks one itself.
const (
	PolicyPreserve = "preserve"
	PolicyOmit     = "omit"
	PolicyReplace  = "replace"
)

// Causes: what produced the request being decided.
const (
	CauseSend     = "send"
	CauseRule     = "rule"
	CauseRedirect = "redirect"
)

// Approval reasons, as the person's dialog explains them.
const (
	ReasonUnsafeDestination   = "unsafe-destination"
	ReasonCrossOrigin         = "cross-origin"
	ReasonExplicitCredentials = "explicit-credentials"
	ReasonRuleRewrite         = "rule-rewrite"
	ReasonRedirect            = "redirect"
)

// Settings are the person's send policy: hosts they trust and the classes
// they opened up.
type Settings struct {
	Allowlist      []string
	AllowPrivate   bool
	AllowLinkLocal bool
	AllowMetadata  bool
}

// Resolver looks a host name up, every A and AAAA record in resolver order.
type Resolver func(ctx context.Context, host string) ([]netip.Addr, error)

// Input is one send to decide.
type Input struct {
	Method  string
	URL     *rules.URL
	Headers []ipc.Header
	// BaselineOrigin is where the credentials started; empty means the final
	// address is its own baseline.
	BaselineOrigin string
	// ApprovalBaselineOrigin is, for a redirect hop, the origin the
	// credentials were last approved for; empty means the baseline.
	ApprovalBaselineOrigin string
	Policy                 string
	Justification          string
	// Replacement is the agent's replacement credentials, in the order given.
	Replacement      []ipc.Header
	Settings         Settings
	CredentialSource string
	Cause            string
	// Addresses, when given, are the answer for this host: a redirect hop on
	// the same origin keeps the addresses its previous hop was pinned to.
	Addresses []string
	Resolve   Resolver
}

// Decision is what a send would do: where it goes, which credentials travel,
// and whether a person has to say yes first.
type Decision struct {
	Method           string
	URL              *rules.URL
	Headers          []ipc.Header
	BaselineOrigin   string
	FinalOrigin      string
	OriginChanged    bool
	DestinationClass string
	// Addresses is every address the host resolved to, all classified; the
	// connection is pinned to them.
	Addresses         []string
	PinnedAddress     string
	CredentialHeaders []string
	CredentialPolicy  string
	CredentialSource  string
	Justification     string
	ApprovalReason    string
	RequiresApproval  bool
	HighRisk          bool
	Allowlisted       bool
}

// PolicyError refuses a send whose credential choice is missing or unusable.
// Nothing is sent and nothing is guessed.
type PolicyError struct {
	Message           string
	CredentialHeaders []string
	BaselineOrigin    string
	FinalOrigin       string
}

func (e *PolicyError) Error() string { return e.Message }

// DNSError reports a host that could not be resolved to any address.
type DNSError struct{ Message string }

func (e *DNSError) Error() string { return e.Message }

// Evaluate decides a send. It resolves the host at most once — an IP literal
// and a caller-supplied address set are their own answers — classifies every
// address, and returns the decision the connection must be held to. A
// missing credential choice is refused, never filled in, except where the
// person's approval is itself the decision (a rule rewrite or a redirect hop).
func Evaluate(ctx context.Context, input Input) (*Decision, error) {
	if input.URL == nil || !input.URL.IsHTTP() {
		return nil, errors.New("security: a send needs an absolute http or https address")
	}
	url := input.URL.Clone()
	finalOrigin := url.Origin()
	baselineOrigin := input.BaselineOrigin
	if baselineOrigin == "" {
		baselineOrigin = finalOrigin
	}
	approvalBaseline := input.ApprovalBaselineOrigin
	if approvalBaseline == "" {
		approvalBaseline = baselineOrigin
	}
	originChanged := baselineOrigin != finalOrigin
	approvalOriginChanged := approvalBaseline != finalOrigin

	headers := rules.CloneHeaders(input.Headers)
	if headers == nil {
		headers = []ipc.Header{}
	}
	headerCredentials := CredentialHeaderNames(headers)
	urlCredentials := url.HasUserinfo()
	carried := append([]string{}, headerCredentials...)
	if urlCredentials {
		carried = append(carried, URLUserinfo)
	}
	carries := len(carried) > 0
	explicitCredentials := input.CredentialSource == SourceExplicit && carries
	needsPolicy := carries && (approvalOriginChanged || explicitCredentials)

	policy := input.Policy
	justification := strings.TrimSpace(input.Justification)
	// A rule rewrite or a redirect hop is decided by the person: the approval
	// is the decision, so a missing policy resolves to preserve and the dialog
	// shows exactly which credentials would travel. An agent-chosen policy
	// still wins, so omit can avoid the question altogether.
	personDecides := input.Cause == CauseRule || input.Cause == CauseRedirect
	if needsPolicy && policy == "" && personDecides {
		policy = PolicyPreserve
	}
	refuse := func(message string) error {
		return &PolicyError{Message: message, CredentialHeaders: carried, BaselineOrigin: baselineOrigin, FinalOrigin: finalOrigin}
	}
	if needsPolicy && policy == "" {
		moved := ""
		if originChanged {
			moved = fmt.Sprintf(", which is not %s", baselineOrigin)
		}
		return nil, refuse(fmt.Sprintf(`This request would send %s to %s%s. Choose credentialPolicy "preserve", "omit" or "replace"; Roar will not choose for you.`,
			describeCredentials(headerCredentials, urlCredentials), finalOrigin, moved))
	}
	if policy == "" && carries {
		policy = PolicyPreserve
	}
	if policy != "" && policy != PolicyPreserve && policy != PolicyOmit && policy != PolicyReplace {
		return nil, refuse(fmt.Sprintf("%q is not a credential policy; choose preserve, omit or replace.", policy))
	}
	if needsPolicy && policy == PolicyPreserve && justification == "" && !personDecides {
		return nil, refuse(fmt.Sprintf(`Preserving %s for %s needs a justification. Pass credentialJustification, or choose "omit" or "replace".`,
			describeCredentials(headerCredentials, urlCredentials), finalOrigin))
	}
	if policy == PolicyReplace {
		if len(input.Replacement) == 0 {
			return nil, refuse("A replace policy needs replacementHeaders.")
		}
		for _, header := range input.Replacement {
			if !isToken(header.Name) {
				return nil, refuse(fmt.Sprintf(`"%s" is not a valid replacement header name.`, header.Name))
			}
			if strings.ContainsAny(header.Value, "\r\n") {
				return nil, refuse(fmt.Sprintf("The replacement value for %s contains a line break.", header.Name))
			}
		}
	}
	if policy == PolicyOmit || policy == PolicyReplace {
		for _, name := range headerCredentials {
			headers, _ = rules.RemoveHeader(headers, name)
		}
		url.ClearUserinfo()
	}
	if policy == PolicyReplace {
		for _, header := range input.Replacement {
			headers = rules.SetHeader(headers, header.Name, header.Value)
		}
	}

	credentialHeaders := append([]string{}, carried...)
	sent := CredentialHeaderNames(headers)
	if url.HasUserinfo() {
		sent = append(sent, URLUserinfo)
	}
	for _, name := range sent {
		if !contains(credentialHeaders, name) {
			credentialHeaders = append(credentialHeaders, name)
		}
	}

	host := url.HostnameBare()
	addresses, err := resolveOnce(ctx, host, input.Addresses, input.Resolve)
	if err != nil {
		return nil, err
	}
	destinationClass := WorstClass(addresses)

	// allowPrivate is the person's "this machine is my test bench" switch, so
	// it covers loopback too. Link-local and cloud metadata stay separate,
	// riskier switches.
	optedIn := ((destinationClass == ClassPrivate || destinationClass == ClassLoopback) && input.Settings.AllowPrivate) ||
		(destinationClass == ClassLinkLocal && input.Settings.AllowLinkLocal) ||
		(destinationClass == ClassMetadata && input.Settings.AllowMetadata)
	highRisk := destinationClass == ClassMetadata || destinationClass == ClassLinkLocal
	// The allowlist never reaches link-local or cloud metadata: a name that
	// points at 169.254.169.254 is an instance-credential endpoint however it
	// is spelled, so listing it must not become a way around the high-risk
	// decision those classes require.
	allowlisted := IsAllowlistedHost(host, input.Settings.Allowlist)
	allowlistCovers := allowlisted && !highRisk
	unsafe := destinationClass != ClassPublic
	destinationNeedsApproval := unsafe && !allowlistCovers && !optedIn
	// Omitting credentials is an explicit choice and needs no approval;
	// preserving them on another origin, or sending replacements there, does.
	credentialNeedsApproval := needsPolicy && (policy == PolicyPreserve || policy == PolicyReplace)

	reason := ""
	switch {
	case destinationNeedsApproval:
		reason = ReasonUnsafeDestination
	case credentialNeedsApproval && input.Cause == CauseRule:
		reason = ReasonRuleRewrite
	case credentialNeedsApproval && input.Cause == CauseRedirect:
		reason = ReasonRedirect
	case credentialNeedsApproval && explicitCredentials:
		reason = ReasonExplicitCredentials
	case credentialNeedsApproval:
		reason = ReasonCrossOrigin
	}

	return &Decision{
		Method:            input.Method,
		URL:               url,
		Headers:           headers,
		BaselineOrigin:    baselineOrigin,
		FinalOrigin:       finalOrigin,
		OriginChanged:     originChanged,
		DestinationClass:  destinationClass,
		Addresses:         addresses,
		PinnedAddress:     addresses[0],
		CredentialHeaders: credentialHeaders,
		CredentialPolicy:  policy,
		CredentialSource:  input.CredentialSource,
		Justification:     justification,
		ApprovalReason:    reason,
		RequiresApproval:  reason != "",
		HighRisk:          highRisk,
		Allowlisted:       allowlisted,
	}, nil
}

// NeedsApproval re-decides only the destination half of a decision for a new
// address set: whether the class those addresses fall in still needs nothing
// beyond what the decision already required. It is the execution-time check
// against a destination that moved after it was planned.
func NeedsApproval(decision *Decision, class string, settings Settings) bool {
	optedIn := ((class == ClassPrivate || class == ClassLoopback) && settings.AllowPrivate) ||
		(class == ClassLinkLocal && settings.AllowLinkLocal) ||
		(class == ClassMetadata && settings.AllowMetadata)
	highRisk := class == ClassMetadata || class == ClassLinkLocal
	allowlistCovers := decision.Allowlisted && !highRisk
	return class != ClassPublic && !allowlistCovers && !optedIn
}

// resolveOnce returns the address set a send is pinned to.
func resolveOnce(ctx context.Context, host string, supplied []string, resolve Resolver) ([]string, error) {
	if len(supplied) > 0 {
		out := make([]string, 0, len(supplied))
		for _, address := range supplied {
			addr, err := parseLiteral(address)
			if err != nil {
				return nil, &DNSError{Message: fmt.Sprintf("The pinned address %q is not an IP address.", address)}
			}
			out = append(out, addr.String())
		}
		return out, nil
	}
	if addr, err := parseLiteral(host); err == nil {
		// An IP literal is its own answer; no resolver can map it elsewhere.
		return []string{addr.String()}, nil
	}
	if resolve == nil {
		return nil, &DNSError{Message: fmt.Sprintf("The address %s could not be resolved: no resolver is available.", host)}
	}
	found, err := resolve(ctx, host)
	if err != nil {
		return nil, &DNSError{Message: fmt.Sprintf("The address %s could not be resolved: %v", host, err)}
	}
	if len(found) == 0 {
		return nil, &DNSError{Message: fmt.Sprintf("The address %s did not resolve to any IP address.", host)}
	}
	out := make([]string, 0, len(found))
	for _, addr := range found {
		out = append(out, addr.Unmap().String())
	}
	return out, nil
}

// parseLiteral reads an IP literal, with or without brackets; a zone is kept
// so a link-local address still names its interface.
func parseLiteral(value string) (netip.Addr, error) {
	bare := strings.TrimSpace(value)
	if strings.HasPrefix(bare, "[") && strings.HasSuffix(bare, "]") {
		bare = bare[1 : len(bare)-1]
	}
	addr, err := netip.ParseAddr(bare)
	if err != nil {
		return netip.Addr{}, err
	}
	return addr.Unmap(), nil
}

// ParseAddress reads a pinned address for dialing.
func ParseAddress(value string) (netip.Addr, error) { return parseLiteral(value) }

func describeCredentials(names []string, urlCredentials bool) string {
	parts := append([]string{}, names...)
	if urlCredentials {
		parts = append(parts, "URL userinfo")
	}
	if len(parts) == 0 {
		return "no credentials"
	}
	return "credentials (" + strings.Join(parts, ", ") + ")"
}

func isToken(name string) bool {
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

// PlanFacts is everything a plan's hash covers: the exact request that will
// leave the daemon, where it may connect, and the decision behind it. An
// approval token is bound to this hash, so a plan that differs in any of these
// is a different plan.
type PlanFacts struct {
	Method           string      `json:"method"`
	URL              string      `json:"url"`
	Headers          [][2]string `json:"headers"`
	BodySHA256       string      `json:"body"`
	Addresses        []string    `json:"addresses"`
	BaselineOrigin   string      `json:"baselineOrigin"`
	FinalOrigin      string      `json:"finalOrigin"`
	CredentialPolicy string      `json:"policy"`
	DestinationClass string      `json:"class"`
	ApprovalReason   string      `json:"reason"`
}

// Hash is the SHA-256 of a plan's facts, hex-encoded.
func Hash(decision *Decision, body []byte) string {
	headers := make([][2]string, 0, len(decision.Headers))
	for _, header := range decision.Headers {
		headers = append(headers, [2]string{strings.ToLower(header.Name), header.Value})
	}
	digest := sha256.Sum256(body)
	facts := PlanFacts{
		Method:           strings.ToUpper(decision.Method),
		URL:              decision.URL.String(),
		Headers:          headers,
		BodySHA256:       hex.EncodeToString(digest[:]),
		Addresses:        decision.Addresses,
		BaselineOrigin:   decision.BaselineOrigin,
		FinalOrigin:      decision.FinalOrigin,
		CredentialPolicy: decision.CredentialPolicy,
		DestinationClass: decision.DestinationClass,
		ApprovalReason:   decision.ApprovalReason,
	}
	encoded, err := json.Marshal(facts)
	if err != nil {
		// The facts are strings and slices of strings; Marshal cannot fail on
		// them, and a plan that could not be hashed must never be approvable.
		panic("security: a plan's facts could not be encoded: " + err.Error())
	}
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:])
}
