// Package send executes network_send inside the daemon.
//
// The control plane asks for a send; this package decides it and, once it is
// decided, carries it out — and nothing else carries it out. send.plan applies
// the person's rules to the request, decides the credential policy and the
// destination (internal/security), and holds the result as a plan. send.execute
// runs a plan the daemon holds, by id: the control plane cannot change what is
// sent after the plan exists. A plan that needs a person's approval runs only
// with the one-time token send.authorize minted for its exact hash, and the
// destination is looked up again immediately before the connection opens, so a
// host that moved to a more sensitive address while the person was deciding is
// refused rather than reached.
//
// The request leaves the daemon exactly as planned: the headers in order, with
// only the hop-by-hop fields HTTP requires removed and the framing headers HTTP
// requires written — the same wire behavior as the control plane's own
// executor, so a replay is byte-for-byte the request the plan describes.
package send

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"roar.app/prowl/internal/httpstack"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/rules"
	"roar.app/prowl/internal/security"
	"roar.app/prowl/internal/wire"
)

const (
	// PlanTTL is how long a plan waits to be executed: the longest approval
	// wait the control plane allows, with room for the request to follow.
	PlanTTL = 11 * time.Minute
	// maxPlans bounds the plans held at once.
	maxPlans = 256
	// uploadTTL bounds how long an unfinished upload is kept.
	uploadTTL = 5 * time.Minute
	// maxUploads and maxUploadBytes bound the bodies held for plans.
	maxUploads     = 8
	maxUploadBytes = 64 << 20
	// dialTimeout bounds one connection attempt; the plan's addresses are
	// tried in order within the send's own timeout.
	dialTimeout = 10 * time.Second
	// tlsTimeout bounds the upstream TLS handshake.
	tlsTimeout = 15 * time.Second
	// reresolveTimeout bounds the execution-time lookup. A lookup that does
	// not answer in time leaves the plan's own, classified addresses.
	reresolveTimeout = 5 * time.Second
	// maxResponseHeader bounds the response's status line and headers, as the
	// control plane's executor bounds them.
	maxResponseHeader = 64 << 10
)

// Config is what the sender needs.
type Config struct {
	Logger *slog.Logger
	// Rules is the person's rule snapshot, the one intercepted traffic uses.
	Rules *rules.Engine
	// Bodies holds response bodies until the control plane reads them.
	Bodies *httpstack.BodyStore
	// Dial opens an upstream TCP connection to an address. The daemon passes
	// its data plane's dialer, which is bound to the bypass interface while
	// interception runs, so a send never re-enters the tunnel.
	Dial func(ctx context.Context, destination netip.AddrPort) (net.Conn, error)
	// Resolve looks a host up. Nil is the system resolver.
	Resolve security.Resolver
	// OwnPorts names the loopback ports the daemon itself listens on; a send
	// to one would loop back into the daemon.
	OwnPorts func() []int
	// RootCAs verifies servers. Nil is the system pool.
	RootCAs *x509.CertPool
	Now     func() time.Time
}

// Sender holds plans and uploads and executes plans.
type Sender struct {
	config    Config
	logger    *slog.Logger
	now       func() time.Time
	authority *security.Authority

	mu      sync.Mutex
	plans   map[string]*plan
	uploads map[string]*upload
}

type plan struct {
	id            string
	hash          string
	expiresAt     time.Time
	decision      *security.Decision
	body          []byte
	settings      security.Settings
	refusePorts   []int
	responseRules bool
	bodyLimit     int
	cause         string
}

type upload struct {
	data      []byte
	received  int
	expiresAt time.Time
}

// New builds a sender.
func New(config Config) *Sender {
	if config.Logger == nil {
		config.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if config.Now == nil {
		config.Now = time.Now
	}
	if config.Rules == nil {
		config.Rules = rules.New()
	}
	if config.Bodies == nil {
		config.Bodies = httpstack.NewBodyStore(0, 0, config.Now)
	}
	if config.Resolve == nil {
		config.Resolve = func(ctx context.Context, host string) ([]netip.Addr, error) {
			return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		}
	}
	if config.Dial == nil {
		config.Dial = func(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
			var dialer net.Dialer
			return dialer.DialContext(ctx, "tcp", destination.String())
		}
	}
	return &Sender{
		config:    config,
		logger:    config.Logger,
		now:       config.Now,
		authority: security.NewAuthority(config.Now),
		plans:     map[string]*plan{},
		uploads:   map[string]*upload{},
	}
}

// Outstanding reports the plans and tokens held, for tests and the status.
func (s *Sender) Outstanding() (plans, tokens int) {
	s.mu.Lock()
	s.pruneLocked()
	plans = len(s.plans)
	s.mu.Unlock()
	return plans, s.authority.Outstanding()
}

/* ───────────── Uploads ───────────── */

// Upload receives one chunk of a request body. Chunks arrive in order; a chunk
// at the wrong offset is refused, so a body is never assembled with a gap.
func (s *Sender) Upload(params ipc.SendUploadParams) (ipc.SendUploadResult, *wire.Error) {
	data, err := base64.StdEncoding.DecodeString(params.Data)
	if err != nil {
		return ipc.SendUploadResult{}, wire.InvalidParams("data is not base64")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneLocked()
	var id string
	var entry *upload
	if params.Upload == nil {
		if len(s.uploads) >= maxUploads {
			return ipc.SendUploadResult{}, wire.Errorf(wire.ErrUnavailable, "Too many request bodies are being uploaded at once.")
		}
		held := 0
		for _, other := range s.uploads {
			held += len(other.data)
		}
		if held+params.Total > maxUploadBytes {
			return ipc.SendUploadResult{}, wire.Errorf(wire.ErrUnavailable, "The daemon is already holding as many request bodies as it allows.")
		}
		id = newID("up")
		entry = &upload{data: make([]byte, params.Total)}
		s.uploads[id] = entry
	} else {
		id = *params.Upload
		entry = s.uploads[id]
		if entry == nil {
			return ipc.SendUploadResult{}, wire.Errorf(wire.ErrNotFound, "Upload %s is unknown or expired.", id)
		}
		if len(entry.data) != params.Total {
			return ipc.SendUploadResult{}, wire.InvalidParams("the total does not match the upload's")
		}
	}
	if params.Offset != entry.received {
		return ipc.SendUploadResult{}, wire.InvalidParams(fmt.Sprintf("the next chunk starts at %d, not %d", entry.received, params.Offset))
	}
	copy(entry.data[params.Offset:], data)
	entry.received += len(data)
	entry.expiresAt = s.now().Add(uploadTTL)
	return ipc.SendUploadResult{Upload: id, Received: entry.received, Complete: entry.received == len(entry.data)}, nil
}

func (s *Sender) takeUpload(id string) ([]byte, *wire.Error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entry := s.uploads[id]
	if entry == nil {
		return nil, wire.Errorf(wire.ErrNotFound, "Upload %s is unknown or expired.", id)
	}
	if entry.received != len(entry.data) {
		return nil, wire.InvalidParams(fmt.Sprintf("upload %s is incomplete: %d of %d bytes", id, entry.received, len(entry.data)))
	}
	delete(s.uploads, id)
	return entry.data, nil
}

/* ───────────── Planning ───────────── */

// Plan decides a send: the person's request rules, then the credential policy
// and the destination. It contacts nothing but the resolver.
func (s *Sender) Plan(ctx context.Context, params ipc.SendPlanParams) (ipc.SendPlanResult, *wire.Error) {
	var body []byte
	if params.Body != nil {
		if params.Body.Upload != nil {
			data, refusal := s.takeUpload(*params.Body.Upload)
			if refusal != nil {
				return ipc.SendPlanResult{}, refusal
			}
			body = data
		} else if params.Body.Data != nil {
			data, err := base64.StdEncoding.DecodeString(*params.Body.Data)
			if err != nil {
				return ipc.SendPlanResult{}, wire.InvalidParams("the inline body is not base64")
			}
			body = data
		}
	}
	hasBody := params.Body != nil
	target, err := rules.ParseHTTPURL(params.URL)
	if err != nil {
		return ipc.SendPlanResult{}, wire.InvalidParams(fmt.Sprintf("%q is not an absolute http or https address", params.URL))
	}
	baselineOrigin, refusal := originOf("baselineUrl", params.BaselineURL)
	if refusal != nil {
		return ipc.SendPlanResult{}, refusal
	}
	approvalBaseline, refusal := originOf("approvalBaselineUrl", params.ApprovalBaselineURL)
	if refusal != nil {
		return ipc.SendPlanResult{}, refusal
	}

	method := strings.ToUpper(strings.TrimSpace(params.Method))
	original := rules.CloneHeaders(params.Headers)
	if original == nil {
		original = []ipc.Header{}
	}
	request := &rules.Request{Method: method, URL: target.Clone(), Headers: rules.CloneHeaders(original)}
	contentType, _ := rules.HeaderValue(original, "content-type")
	contentEncoding, _ := rules.HeaderValue(original, "content-encoding")
	var originalText *string
	if hasBody {
		originalText = httpstack.BodyText(body, contentType, contentEncoding, false, params.BodyLimit)
	}
	request.BodyText = originalText

	result := ipc.SendPlanResult{RuleTrace: []ipc.RuleTraceEntry{}, Rules: []string{}}
	engine := s.config.Rules
	exchange := &rules.Context{Stage: rules.StageRequest, Protocol: ipc.ProtoHTTP1, Request: request}
	if params.RequestRules && engine.HasRules(rules.StageRequest) {
		ruleResult, err := engine.Run(ctx, exchange)
		result.RuleTrace = append(result.RuleTrace, ruleResult.Trace...)
		result.Rules = append(result.Rules, ruleResult.Matched...)
		if err != nil {
			return ipc.SendPlanResult{}, wire.Errorf(wire.ErrInvalidArgument, "The network rules could not be applied: %s", err.Error())
		}
		if ruleResult.Terminal == rules.TerminalAbort {
			result.Outcome = ipc.SendOutcomeAborted
			result.Request = viewOf(request.Method, request.URL, request.Headers)
			return result, nil
		}
	}

	// A rule or a breakpoint answered without the server.
	if exchange.Response != nil {
		answer := exchange.Response
		response := &rules.Response{Status: answer.Status, StatusText: answer.StatusText, Headers: rules.CloneHeaders(answer.Headers), BodyText: answer.BodyText}
		local := ipc.SendResponse{Mocked: true, RuleTrace: []ipc.RuleTraceEntry{}, Rules: []string{}}
		if params.ResponseRules && engine.HasRules(rules.StageResponse) {
			ruleResult, err := engine.Run(ctx, &rules.Context{Stage: rules.StageResponse, Protocol: ipc.ProtoHTTP1, Request: request, Response: response})
			local.RuleTrace = append(local.RuleTrace, ruleResult.Trace...)
			local.Rules = append(local.Rules, ruleResult.Matched...)
			if err != nil {
				return ipc.SendPlanResult{}, wire.Errorf(wire.ErrInvalidArgument, "The network response rules could not be applied: %s", err.Error())
			}
			local.Aborted = ruleResult.Terminal == rules.TerminalAbort
		}
		local.Status = response.Status
		local.StatusText = response.StatusText
		local.Headers = nonNilHeaders(response.Headers)
		text := ""
		if response.BodyText != nil {
			text = *response.BodyText
		}
		local.Body = ipc.SendResponseBody{Size: int64(len(text)), Text: &text}
		local.Rewritten = !sameText(response.BodyText, answer.BodyText)
		result.Outcome = ipc.SendOutcomeLocal
		result.Request = viewOf(request.Method, request.URL, request.Headers)
		if !sameText(request.BodyText, originalText) {
			result.RequestBody = &ipc.SendReplacedBody{Text: derefText(request.BodyText)}
		}
		result.Local = &local
		return result, nil
	}

	headers := request.Headers
	if !sameText(request.BodyText, originalText) {
		text := derefText(request.BodyText)
		body = []byte(text)
		hasBody = true
		headers, _ = rules.RemoveHeader(headers, "content-encoding")
		result.RequestBody = &ipc.SendReplacedBody{Text: text}
	}
	headers = stripRoarHeaders(headers)
	// A rule that rewrote the address already replaced the host header, and
	// a later rule may have set it deliberately; only a stale host from a
	// replay, or a missing one, is filled in when the address is the caller's.
	urlUnchanged := request.URL.String() == target.String()
	if params.FillHost != nil && urlUnchanged {
		current, present := rules.HeaderValue(headers, "host")
		replayHost := params.FillHost.ReplayHost
		if !present || (replayHost != nil && current == *replayHost) {
			headers = rules.SetHeader(headers, "host", request.URL.Host())
		}
	}
	headers, _ = rules.RemoveHeader(headers, "content-length")
	headers, _ = rules.RemoveHeader(headers, "transfer-encoding")

	explicit := map[string]bool{}
	for _, name := range params.ExplicitHeaders {
		explicit[name] = true
	}
	credentialSource := ""
	if params.CredentialSource != nil {
		credentialSource = *params.CredentialSource
	} else {
		credentialSource = security.CredentialSourceOf(security.CredentialSourceInput{
			Original:         original,
			Final:            headers,
			ExplicitNames:    explicit,
			OriginalUser:     target.Username(),
			OriginalPassword: target.Password(),
			FinalUser:        request.URL.Username(),
			FinalPassword:    request.URL.Password(),
		})
	}
	cause := security.CauseSend
	switch {
	case params.Cause == ipc.SendCauseRedirect:
		cause = security.CauseRedirect
	case !urlUnchanged || !security.SameCredentialHeaders(headers, original):
		cause = security.CauseRule
	}

	// Supplied addresses are the answer for the host they were supplied for.
	// A rule that moved the request to another host makes them the answer
	// for the wrong name, so the new host is resolved on its own.
	addresses := params.Addresses
	if !strings.EqualFold(request.URL.HostnameBare(), target.HostnameBare()) {
		addresses = nil
	}

	settings := security.Settings{
		Allowlist:      params.Policy.Allowlist,
		AllowPrivate:   params.Policy.AllowPrivate,
		AllowLinkLocal: params.Policy.AllowLinkLocal,
		AllowMetadata:  params.Policy.AllowMetadata,
	}
	input := security.Input{
		Method:                 request.Method,
		URL:                    request.URL,
		Headers:                headers,
		BaselineOrigin:         baselineOrigin,
		ApprovalBaselineOrigin: approvalBaseline,
		Replacement:            params.ReplacementHeaders,
		Settings:               settings,
		CredentialSource:       credentialSource,
		Cause:                  cause,
		Addresses:              addresses,
		Resolve:                s.config.Resolve,
	}
	if params.CredentialPolicy != nil {
		input.Policy = *params.CredentialPolicy
	}
	if params.CredentialJustification != nil {
		input.Justification = *params.CredentialJustification
	}
	decision, err := security.Evaluate(ctx, input)
	if err != nil {
		return ipc.SendPlanResult{}, decisionRefusal(err)
	}
	refusePorts := append([]int{}, params.RefusePorts...)
	if refusal := s.refusedPort(decision, refusePorts); refusal != nil {
		return ipc.SendPlanResult{}, refusal
	}
	if !hasBody {
		body = nil
	}

	held := &plan{
		id:            newID("plan"),
		hash:          security.Hash(decision, body),
		expiresAt:     s.now().Add(PlanTTL),
		decision:      decision,
		body:          body,
		settings:      settings,
		refusePorts:   refusePorts,
		responseRules: params.ResponseRules,
		bodyLimit:     params.BodyLimit,
		cause:         cause,
	}
	if hasBody && held.body == nil {
		held.body = []byte{}
	}
	s.mu.Lock()
	s.pruneLocked()
	if len(s.plans) >= maxPlans {
		s.mu.Unlock()
		return ipc.SendPlanResult{}, wire.Errorf(wire.ErrUnavailable, "Too many sends are waiting to be executed.")
	}
	s.plans[held.id] = held
	s.mu.Unlock()

	result.Outcome = ipc.SendOutcomePlan
	result.Request = viewOf(decision.Method, decision.URL, decision.Headers)
	result.Plan = viewOfPlan(held)
	return result, nil
}

// Authorize turns a person's approval of a plan into the one-time token its
// execution must present. Only a plan this daemon made and still holds, named
// with its own hash, can be authorized; the token covers it and nothing else.
func (s *Sender) Authorize(params ipc.SendAuthorizeParams) (ipc.SendAuthorizeResult, *wire.Error) {
	s.mu.Lock()
	s.pruneLocked()
	held := s.plans[params.PlanID]
	s.mu.Unlock()
	if held == nil {
		return ipc.SendAuthorizeResult{}, wire.Errorf(wire.ErrNotFound, "Send plan %s is unknown or expired.", params.PlanID)
	}
	if held.hash != params.Hash {
		return ipc.SendAuthorizeResult{}, wire.Errorf(wire.ErrApprovalInvalid, "The approval names a different request than plan %s holds. Nothing was authorized.", params.PlanID)
	}
	if !held.decision.RequiresApproval {
		return ipc.SendAuthorizeResult{}, wire.Errorf(wire.ErrInvalidArgument, "Send plan %s needs no approval.", params.PlanID)
	}
	token, expires, err := s.authority.Mint(held.id, held.hash)
	if err != nil {
		return ipc.SendAuthorizeResult{}, wire.Errorf(wire.ErrUnavailable, "The approval could not be recorded: %s", err.Error())
	}
	return ipc.SendAuthorizeResult{Token: token, ExpiresAt: expires.UnixMilli()}, nil
}

/* ───────────── Execution ───────────── */

// Execute runs a plan the daemon holds. The plan is consumed whatever happens:
// a refused or failed send must be planned again.
func (s *Sender) Execute(ctx context.Context, params ipc.SendExecuteParams) (ipc.SendExecuteResult, *wire.Error) {
	s.mu.Lock()
	s.pruneLocked()
	held := s.plans[params.PlanID]
	delete(s.plans, params.PlanID)
	s.mu.Unlock()
	if held == nil {
		if params.Token != nil {
			_ = s.authority.Spend(*params.Token, params.PlanID, "")
		}
		return ipc.SendExecuteResult{}, wire.Errorf(wire.ErrNotFound, "Send plan %s is unknown, expired or already used. Nothing was sent.", params.PlanID)
	}
	decision := held.decision

	if decision.RequiresApproval {
		if params.Token == nil {
			s.authority.Revoke(held.id)
			return ipc.SendExecuteResult{}, wire.ErrorWithDetail(wire.ErrSendApprovalRequired,
				fmt.Sprintf("Sending to %s needs a person's approval, and none was presented. Nothing was sent.", decision.FinalOrigin),
				map[string]any{"reason": decision.ApprovalReason, "finalOrigin": decision.FinalOrigin, "destinationClass": decision.DestinationClass})
		}
		if err := s.authority.Spend(*params.Token, held.id, held.hash); err != nil {
			s.authority.Revoke(held.id)
			return ipc.SendExecuteResult{}, wire.Errorf(wire.ErrApprovalInvalid, "The approval for this send is not valid: %s. Nothing was sent.", err.Error())
		}
	} else if params.Token != nil {
		// A token for a plan that needs none is spent, not honoured: it has
		// nothing to unlock and must not survive to unlock something else.
		_ = s.authority.Spend(*params.Token, held.id, held.hash)
	}
	s.authority.Revoke(held.id)

	if refusal := s.refusedPort(decision, held.refusePorts); refusal != nil {
		return ipc.SendExecuteResult{}, refusal
	}

	timeout := time.Duration(params.TimeoutMs) * time.Millisecond
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	class, reresolved, refusal := s.recheckDestination(ctx, held)
	if refusal != nil {
		return ipc.SendExecuteResult{}, refusal
	}

	conn, server, localPort, tlsInfo, refusal := s.connect(ctx, decision)
	if refusal != nil {
		return ipc.SendExecuteResult{}, refusal
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	_ = conn.SetDeadline(deadline)

	wireRequest := requestBytes(decision, held.body)
	if _, err := conn.Write(wireRequest); err != nil {
		return ipc.SendExecuteResult{}, upstreamFailure(err, false)
	}

	response, statusText, headers, err := readResponse(conn, decision.Method)
	if err != nil {
		return ipc.SendExecuteResult{}, upstreamFailure(err, false)
	}
	defer response.Body.Close()

	// The body is read under a fresh bound, as the control plane's executor
	// reads it: the response's arrival does not use up the body's time.
	_ = conn.SetDeadline(s.now().Add(timeout))
	data, total, truncated, readErr := readBounded(response.Body, held.bodyLimit)

	result := ipc.SendExecuteResult{
		Response: ipc.SendResponse{
			Status:     response.StatusCode,
			StatusText: statusText,
			Headers:    headers,
			RuleTrace:  []ipc.RuleTraceEntry{},
			Rules:      []string{},
		},
		TLS:              tlsInfo,
		Server:           server,
		LocalPort:        localPort,
		DestinationClass: class,
		Reresolved:       reresolved,
	}
	result.Response.Body = ipc.SendResponseBody{Size: total, Stored: len(data), Truncated: truncated}
	if readErr != nil {
		message := readErr.Error()
		if isTimeout(readErr) {
			message = fmt.Sprintf("The response body did not finish within %d seconds.", params.TimeoutMs/1000)
		}
		result.Response.Body.Error = &message
	}

	location, _ := rules.HeaderValue(headers, "location")
	followed := params.FollowRedirects && isRedirect(response.StatusCode) && location != ""
	engine := s.config.Rules
	if held.responseRules && !followed && engine.HasRules(rules.StageResponse) && readErr == nil {
		contentType, _ := rules.HeaderValue(headers, "content-type")
		contentEncoding, _ := rules.HeaderValue(headers, "content-encoding")
		originalText := httpstack.BodyText(data, contentType, contentEncoding, truncated, held.bodyLimit)
		ruleRequest := &rules.Request{Method: decision.Method, URL: decision.URL.Clone(), Headers: rules.CloneHeaders(decision.Headers)}
		ruleResponse := &rules.Response{Status: response.StatusCode, StatusText: statusText, Headers: rules.CloneHeaders(headers), BodyText: originalText}
		ruleResult, err := engine.Run(ctx, &rules.Context{Stage: rules.StageResponse, Protocol: ipc.ProtoHTTP1, Request: ruleRequest, Response: ruleResponse})
		result.Response.RuleTrace = append(result.Response.RuleTrace, ruleResult.Trace...)
		result.Response.Rules = append(result.Response.Rules, ruleResult.Matched...)
		if err != nil {
			return ipc.SendExecuteResult{}, wire.Errorf(wire.ErrInvalidArgument, "The network response rules could not be applied: %s", err.Error())
		}
		result.Response.Aborted = ruleResult.Terminal == rules.TerminalAbort
		result.Response.Status = ruleResponse.Status
		result.Response.StatusText = ruleResponse.StatusText
		result.Response.Headers = nonNilHeaders(ruleResponse.Headers)
		if !sameText(ruleResponse.BodyText, originalText) {
			text := derefText(ruleResponse.BodyText)
			result.Response.Rewritten = true
			result.Response.Body.Text = &text
		}
	}
	if result.Response.Body.Text == nil && len(data) > 0 {
		bodyID := newID("sendbody")
		s.config.Bodies.Put(bodyID, "response", data)
		result.Response.Body.BodyID = bodyID
	}
	return result, nil
}

// recheckDestination looks the host up again immediately before the
// connection opens. The connection still goes only to the plan's own
// addresses; what the new answer decides is whether the destination as a whole
// became more sensitive than the one that was decided — DNS rebinding while the
// person was deciding — in which case the send is refused.
func (s *Sender) recheckDestination(ctx context.Context, held *plan) (string, bool, *wire.Error) {
	decision := held.decision
	host := decision.URL.HostnameBare()
	if _, err := security.ParseAddress(host); err == nil {
		return decision.DestinationClass, false, nil
	}
	lookupCtx, cancel := context.WithTimeout(ctx, reresolveTimeout)
	defer cancel()
	found, err := s.config.Resolve(lookupCtx, host)
	if err != nil || len(found) == 0 {
		// No new answer is not a new destination: the plan's addresses were
		// classified when it was made, and they are all that will be dialed.
		return decision.DestinationClass, false, nil
	}
	fresh := make([]string, 0, len(found))
	for _, addr := range found {
		fresh = append(fresh, addr.Unmap().String())
	}
	class := security.Worse(decision.DestinationClass, security.WorstClass(fresh))
	if security.Rank(class) > security.Rank(decision.DestinationClass) && security.NeedsApproval(decision, class, held.settings) {
		return "", true, wire.ErrorWithDetail(wire.ErrSendBlocked,
			fmt.Sprintf("%s now resolves to a %s address, not the %s destination that was decided. Nothing was sent.", host, class, decision.DestinationClass),
			map[string]any{"destinationClass": class, "decidedClass": decision.DestinationClass, "addresses": fresh})
	}
	return class, true, nil
}

// refusedPort refuses a destination that is one of Roar's own loopback
// listeners: a send there would loop into Roar itself, which no approval
// makes sensible.
func (s *Sender) refusedPort(decision *security.Decision, refusePorts []int) *wire.Error {
	ports := append([]int{}, refusePorts...)
	if s.config.OwnPorts != nil {
		ports = append(ports, s.config.OwnPorts()...)
	}
	port := decision.URL.Port()
	loopback := false
	for _, address := range decision.Addresses {
		if security.ClassifyAddress(address) == security.ClassLoopback {
			loopback = true
			break
		}
	}
	if !loopback {
		return nil
	}
	for _, refused := range ports {
		if refused == port {
			return wire.ErrorWithDetail(wire.ErrSendBlocked,
				fmt.Sprintf("Sending to Roar's own proxy port (%d) is not allowed.", port),
				map[string]any{"port": port})
		}
	}
	return nil
}

// connect dials the plan's addresses in order and opens TLS for https.
func (s *Sender) connect(ctx context.Context, decision *security.Decision) (net.Conn, *ipc.Endpoint, *int, *ipc.TLSInfo, *wire.Error) {
	port := decision.URL.Port()
	var failures []error
	var raw net.Conn
	for _, address := range decision.Addresses {
		addr, err := security.ParseAddress(address)
		if err != nil {
			failures = append(failures, err)
			continue
		}
		attemptCtx, cancel := context.WithTimeout(ctx, dialTimeout)
		conn, err := s.config.Dial(attemptCtx, netip.AddrPortFrom(addr, uint16(port)))
		cancel()
		if err == nil {
			raw = conn
			break
		}
		failures = append(failures, err)
		if ctx.Err() != nil {
			break
		}
	}
	if raw == nil {
		err := errors.Join(failures...)
		if err == nil {
			err = errors.New("no address to connect to")
		}
		return nil, nil, nil, nil, upstreamFailure(err, false)
	}
	var server *ipc.Endpoint
	var localPort *int
	if addr, ok := raw.RemoteAddr().(*net.TCPAddr); ok {
		ip, _ := netip.AddrFromSlice(addr.IP)
		server = &ipc.Endpoint{Address: ip.Unmap().String(), Port: addr.Port}
	}
	if addr, ok := raw.LocalAddr().(*net.TCPAddr); ok {
		value := addr.Port
		localPort = &value
	}
	if decision.URL.Scheme() != "https" {
		protocol := ipc.ProtoHTTP1
		return raw, server, localPort, &ipc.TLSInfo{UpstreamProtocol: &protocol}, nil
	}
	name := decision.URL.HostnameBare()
	config := &tls.Config{
		RootCAs:    s.config.RootCAs,
		ServerName: name,
		NextProtos: []string{"http/1.1"},
		MinVersion: tls.VersionTLS12,
	}
	conn := tls.Client(raw, config)
	handshakeCtx, cancel := context.WithTimeout(ctx, tlsTimeout)
	defer cancel()
	if err := conn.HandshakeContext(handshakeCtx); err != nil {
		_ = raw.Close()
		return nil, nil, nil, nil, upstreamFailure(err, true)
	}
	state := conn.ConnectionState()
	version := tlsVersionName(state.Version)
	cipher := tls.CipherSuiteName(state.CipherSuite)
	protocol := ipc.ProtoHTTP1
	info := &ipc.TLSInfo{Version: &version, Cipher: &cipher, UpstreamProtocol: &protocol}
	if len(state.PeerCertificates) > 0 && state.PeerCertificates[0].Subject.CommonName != "" {
		subject := state.PeerCertificates[0].Subject.CommonName
		info.UpstreamSubject = &subject
	}
	return conn, server, localPort, info, nil
}

/* ───────────── The wire ───────────── */

// hopByHop are the fields that belong to one connection. HTTP requires them
// removed before a request is forwarded; they are the only fields the
// executor removes.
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

// requestBytes writes the plan's request as HTTP/1.1, the way the control
// plane's executor writes it: hop-by-hop fields and Expect removed, the
// framing written for the body, a missing Host filled in, URL userinfo as
// Basic credentials when no Authorization was given, repeated Cookie fields
// joined, and the connection closed after the exchange.
func requestBytes(decision *security.Decision, body []byte) []byte {
	named := map[string]bool{}
	for _, header := range decision.Headers {
		if strings.EqualFold(header.Name, "connection") {
			for _, token := range strings.Split(header.Value, ",") {
				named[strings.ToLower(strings.TrimSpace(token))] = true
			}
		}
	}
	headers := make([]ipc.Header, 0, len(decision.Headers)+4)
	for _, header := range decision.Headers {
		lower := strings.ToLower(header.Name)
		if hopByHop[lower] || named[lower] || lower == "expect" {
			continue
		}
		headers = append(headers, header)
	}
	if body != nil {
		headers, _ = rules.RemoveHeader(headers, "transfer-encoding")
		headers = rules.SetHeader(headers, "content-length", strconv.Itoa(len(body)))
	} else {
		headers, _ = rules.RemoveHeader(headers, "content-length")
	}
	if _, ok := rules.HeaderValue(headers, "host"); !ok {
		headers = rules.SetHeader(headers, "host", decision.URL.Host())
	}

	// Group repeats under their first spelling, in first-appearance order.
	type group struct {
		name   string
		values []string
	}
	var order []string
	groups := map[string]*group{}
	for _, header := range headers {
		lower := strings.ToLower(header.Name)
		entry := groups[lower]
		if entry == nil {
			entry = &group{name: header.Name}
			groups[lower] = entry
			order = append(order, lower)
		}
		entry.values = append(entry.values, header.Value)
	}
	if _, ok := groups["authorization"]; !ok && decision.URL.HasUserinfo() {
		credentials := unescape(decision.URL.Username()) + ":" + unescape(decision.URL.Password())
		groups["authorization"] = &group{name: "Authorization", values: []string{"Basic " + base64.StdEncoding.EncodeToString([]byte(credentials))}}
		order = append(order, "authorization")
	}

	var out bytes.Buffer
	out.WriteString(strings.ToUpper(decision.Method))
	out.WriteByte(' ')
	out.WriteString(decision.URL.RequestURI())
	out.WriteString(" HTTP/1.1\r\n")
	for _, lower := range order {
		entry := groups[lower]
		if lower == "cookie" {
			writeField(&out, entry.name, strings.Join(entry.values, "; "))
			continue
		}
		for _, value := range entry.values {
			writeField(&out, entry.name, value)
		}
	}
	writeField(&out, "Connection", "close")
	out.WriteString("\r\n")
	out.Write(body)
	return out.Bytes()
}

func writeField(out *bytes.Buffer, name, value string) {
	out.WriteString(name)
	out.WriteString(": ")
	out.WriteString(value)
	out.WriteString("\r\n")
}

// unescape decodes a percent-encoded userinfo part, keeping it as written when
// it is not valid percent-encoding, as the control plane's executor does.
func unescape(value string) string {
	decoded, err := url.PathUnescape(value)
	if err != nil {
		return value
	}
	return decoded
}

// readResponse reads the final response's head, skipping interim 1xx
// responses other than 101. Its headers are returned in wire order with
// lowercased names, exactly as the server sent them; the body is left for the
// caller.
func readResponse(conn net.Conn, method string) (*http.Response, string, []ipc.Header, error) {
	reader := bufio.NewReaderSize(conn, 32<<10)
	for {
		head, err := readHead(reader)
		if err != nil {
			return nil, "", nil, err
		}
		status, statusText, headers, err := parseHead(head)
		if err != nil {
			return nil, "", nil, err
		}
		if status >= 100 && status < 200 && status != 101 {
			continue
		}
		response, err := http.ReadResponse(bufio.NewReader(io.MultiReader(bytes.NewReader(head), reader)), &http.Request{Method: method})
		if err != nil {
			return nil, "", nil, err
		}
		return response, statusText, headers, nil
	}
}

// readHead reads a status line and its header block, bounded.
func readHead(reader *bufio.Reader) ([]byte, error) {
	var head bytes.Buffer
	for {
		line, err := reader.ReadSlice('\n')
		if err != nil && !errors.Is(err, bufio.ErrBufferFull) {
			if head.Len() == 0 && errors.Is(err, io.EOF) {
				return nil, errors.New("the server closed the connection without a response")
			}
			return nil, err
		}
		head.Write(line)
		if head.Len() > maxResponseHeader {
			return nil, fmt.Errorf("the response headers exceed %d bytes", maxResponseHeader)
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		trimmed := bytes.TrimRight(line, "\r\n")
		if len(trimmed) == 0 && head.Len() > len(line) {
			return head.Bytes(), nil
		}
	}
}

// parseHead reads the status and the header fields from a response head.
func parseHead(head []byte) (int, string, []ipc.Header, error) {
	lines := strings.Split(strings.TrimRight(string(head), "\r\n"), "\n")
	statusLine := strings.TrimRight(lines[0], "\r")
	parts := strings.SplitN(statusLine, " ", 3)
	if len(parts) < 2 || !strings.HasPrefix(parts[0], "HTTP/") {
		return 0, "", nil, fmt.Errorf("the server answered with %q, which is not an HTTP response", truncate(statusLine, 80))
	}
	status, err := strconv.Atoi(parts[1])
	if err != nil || status < 100 || status > 999 {
		return 0, "", nil, fmt.Errorf("the server answered with status %q", truncate(parts[1], 16))
	}
	statusText := ""
	if len(parts) == 3 {
		statusText = parts[2]
	}
	headers := []ipc.Header{}
	for _, raw := range lines[1:] {
		line := strings.TrimRight(raw, "\r")
		if line == "" {
			continue
		}
		if (line[0] == ' ' || line[0] == '\t') && len(headers) > 0 {
			// An obsolete folded continuation joins the field before it.
			headers[len(headers)-1].Value += " " + strings.TrimSpace(line)
			continue
		}
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		headers = append(headers, ipc.Header{Name: strings.ToLower(strings.TrimSpace(line[:colon])), Value: strings.TrimSpace(line[colon+1:])})
	}
	return status, statusText, headers, nil
}

// readBounded reads a body up to limit bytes; it reports whether more arrived
// and how many bytes were read in all.
func readBounded(body io.Reader, limit int) ([]byte, int64, bool, error) {
	var kept bytes.Buffer
	buffer := make([]byte, 32<<10)
	var total int64
	truncated := false
	for {
		n, err := body.Read(buffer)
		if n > 0 {
			total += int64(n)
			room := limit - kept.Len()
			if room > 0 {
				take := n
				if take > room {
					take = room
				}
				kept.Write(buffer[:take])
				if take < n {
					truncated = true
				}
			} else {
				truncated = true
			}
			if truncated {
				return kept.Bytes(), total, true, nil
			}
		}
		if errors.Is(err, io.EOF) {
			return kept.Bytes(), total, false, nil
		}
		if err != nil {
			return kept.Bytes(), total, truncated, err
		}
	}
}

/* ───────────── Helpers ───────────── */

func (s *Sender) pruneLocked() {
	now := s.now()
	for id, held := range s.plans {
		if !now.Before(held.expiresAt) {
			delete(s.plans, id)
			s.authority.Revoke(id)
		}
	}
	for id, entry := range s.uploads {
		if !entry.expiresAt.IsZero() && !now.Before(entry.expiresAt) {
			delete(s.uploads, id)
		}
	}
}

func originOf(field string, raw *string) (string, *wire.Error) {
	if raw == nil {
		return "", nil
	}
	parsed, err := rules.ParseHTTPURL(*raw)
	if err != nil {
		return "", wire.InvalidParams(fmt.Sprintf("%s is not an absolute http or https address", field))
	}
	return parsed.Origin(), nil
}

func decisionRefusal(err error) *wire.Error {
	var policy *security.PolicyError
	if errors.As(err, &policy) {
		return wire.ErrorWithDetail(wire.ErrSendPolicyRequired, policy.Message, map[string]any{
			"credentialHeaders": policy.CredentialHeaders,
			"baselineOrigin":    policy.BaselineOrigin,
			"finalOrigin":       policy.FinalOrigin,
		})
	}
	var dns *security.DNSError
	if errors.As(err, &dns) {
		return wire.Errorf(wire.ErrSendDNS, "%s", dns.Message)
	}
	return wire.Errorf(wire.ErrInvalidArgument, "The send could not be evaluated: %s", err.Error())
}

func upstreamFailure(err error, tlsFailure bool) *wire.Error {
	message := err.Error()
	if tlsFailure {
		message = "Roar could not verify the server's certificate: " + message
	} else if isTimeout(err) {
		message = "The server did not answer in time."
	}
	return wire.ErrorWithDetail(wire.ErrSendUpstream, message, map[string]any{"tls": tlsFailure})
}

func viewOf(method string, target *rules.URL, headers []ipc.Header) ipc.SendRequestView {
	return ipc.SendRequestView{Method: method, URL: target.String(), Headers: nonNilHeaders(headers)}
}

func viewOfPlan(held *plan) *ipc.SendPlanView {
	decision := held.decision
	view := &ipc.SendPlanView{
		ID:                held.id,
		Hash:              held.hash,
		ExpiresAt:         held.expiresAt.UnixMilli(),
		Cause:             held.cause,
		BaselineOrigin:    decision.BaselineOrigin,
		FinalOrigin:       decision.FinalOrigin,
		OriginChanged:     decision.OriginChanged,
		DestinationClass:  decision.DestinationClass,
		Addresses:         append([]string{}, decision.Addresses...),
		PinnedAddress:     decision.PinnedAddress,
		CredentialHeaders: append([]string{}, decision.CredentialHeaders...),
		CredentialSource:  decision.CredentialSource,
		RequiresApproval:  decision.RequiresApproval,
		HighRisk:          decision.HighRisk,
	}
	if decision.CredentialPolicy != "" {
		policy := decision.CredentialPolicy
		view.CredentialPolicy = &policy
	}
	if decision.Justification != "" {
		justification := decision.Justification
		view.Justification = &justification
	}
	if decision.ApprovalReason != "" {
		reason := decision.ApprovalReason
		view.ApprovalReason = &reason
	}
	return view
}

func stripRoarHeaders(headers []ipc.Header) []ipc.Header {
	kept := make([]ipc.Header, 0, len(headers))
	for _, header := range headers {
		lower := strings.ToLower(header.Name)
		if lower == httpstack.TabHeader || lower == httpstack.FlowHeader {
			continue
		}
		kept = append(kept, header)
	}
	return kept
}

func nonNilHeaders(headers []ipc.Header) []ipc.Header {
	if headers == nil {
		return []ipc.Header{}
	}
	return headers
}

func sameText(left, right *string) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return *left == *right
}

func derefText(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func isRedirect(status int) bool {
	switch status {
	case 301, 302, 303, 307, 308:
		return true
	}
	return false
}

func isTimeout(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func tlsVersionName(version uint16) string {
	switch version {
	case tls.VersionTLS13:
		return "TLSv1.3"
	case tls.VersionTLS12:
		return "TLSv1.2"
	default:
		return fmt.Sprintf("0x%04x", version)
	}
}

func truncate(value string, n int) string {
	if len(value) <= n {
		return value
	}
	return value[:n] + "…"
}

func newID(prefix string) string {
	var raw [12]byte
	if _, err := rand.Read(raw[:]); err != nil {
		// crypto/rand does not fail on a supported platform; an id that
		// could collide is worse than a panic the control channel reports.
		panic("send: no randomness for an id: " + err.Error())
	}
	return prefix + "_" + hex.EncodeToString(raw[:])
}
