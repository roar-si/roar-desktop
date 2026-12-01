package send

import (
	"bufio"
	"bytes"
	"context"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"roar.app/prowl/internal/httpstack"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/rules"
	"roar.app/prowl/internal/wire"
)

// rawOrigin is a loopback HTTP/1.1 server that keeps the exact bytes of every
// request it receives, so a test can compare what left the daemon with what
// the plan described, byte for byte.
type rawOrigin struct {
	listener net.Listener
	port     int
	mu       sync.Mutex
	requests [][]byte
	reply    func(request []byte) []byte
}

func newRawOrigin(t *testing.T, reply func(request []byte) []byte) *rawOrigin {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	origin := &rawOrigin{listener: listener, port: listener.Addr().(*net.TCPAddr).Port, reply: reply}
	if origin.reply == nil {
		origin.reply = func([]byte) []byte {
			return []byte("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nX-Origin: raw\r\nContent-Length: 2\r\n\r\nok")
		}
	}
	go origin.serve()
	t.Cleanup(func() { _ = listener.Close() })
	return origin
}

func (o *rawOrigin) serve() {
	for {
		conn, err := o.listener.Accept()
		if err != nil {
			return
		}
		go func() {
			defer conn.Close()
			_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
			reader := bufio.NewReader(conn)
			request, err := readRequest(reader)
			if err != nil {
				return
			}
			o.mu.Lock()
			o.requests = append(o.requests, request)
			o.mu.Unlock()
			_, _ = conn.Write(o.reply(request))
		}()
	}
}

func (o *rawOrigin) received() [][]byte {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([][]byte{}, o.requests...)
}

// readRequest reads one request's head and its Content-Length body.
func readRequest(reader *bufio.Reader) ([]byte, error) {
	var out bytes.Buffer
	length := 0
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return nil, err
		}
		out.WriteString(line)
		trimmed := strings.TrimRight(line, "\r\n")
		if trimmed == "" {
			break
		}
		if name, value, ok := strings.Cut(trimmed, ":"); ok && strings.EqualFold(name, "content-length") {
			length, _ = strconv.Atoi(strings.TrimSpace(value))
		}
	}
	body := make([]byte, length)
	if _, err := io.ReadFull(reader, body); err != nil {
		return nil, err
	}
	out.Write(body)
	return out.Bytes(), nil
}

type harness struct {
	sender *Sender
	rules  *rules.Engine
	bodies *httpstack.BodyStore
	dials  atomic.Int32
	dns    atomic.Pointer[map[string][]string]
	own    []int
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{rules: rules.New(), bodies: httpstack.NewBodyStore(0, 0, nil)}
	answers := map[string][]string{}
	h.dns.Store(&answers)
	h.sender = New(Config{
		Rules:  h.rules,
		Bodies: h.bodies,
		Dial: func(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
			h.dials.Add(1)
			var dialer net.Dialer
			return dialer.DialContext(ctx, "tcp", destination.String())
		},
		Resolve: func(_ context.Context, host string) ([]netip.Addr, error) {
			found, ok := (*h.dns.Load())[host]
			if !ok {
				return nil, errors.New("no such host")
			}
			out := []netip.Addr{}
			for _, address := range found {
				out = append(out, netip.MustParseAddr(address))
			}
			return out, nil
		},
		OwnPorts: func() []int { return h.own },
	})
	return h
}

func (h *harness) answer(host string, addresses ...string) {
	next := map[string][]string{}
	for key, value := range *h.dns.Load() {
		next[key] = value
	}
	next[host] = addresses
	h.dns.Store(&next)
}

func (h *harness) installRules(t *testing.T, rulesList ...ipc.Rule) {
	t.Helper()
	for i := range rulesList {
		if rulesList[i].ID == "" {
			rulesList[i].ID = fmt.Sprintf("rule-%d", i)
		}
		if rulesList[i].Name == "" {
			rulesList[i].Name = rulesList[i].ID
		}
		if rulesList[i].Match.Methods == nil {
			rulesList[i].Match.Methods = []string{}
		}
		if rulesList[i].Match.Hosts == nil {
			rulesList[i].Match.Hosts = []string{}
		}
		if rulesList[i].Match.Status == nil {
			rulesList[i].Match.Status = []int{}
		}
		if rulesList[i].Match.Protocols == nil {
			rulesList[i].Match.Protocols = []string{}
		}
	}
	if _, err := h.rules.Update(context.Background(), ipc.RulesUpdateParams{Version: 1, Rules: rulesList}); err != nil {
		t.Fatal(err)
	}
}

// local is the policy every test that is not about the destination uses:
// loopback stands in for the internet, as the control plane's suite does.
var local = ipc.SendPolicySettings{AllowPrivate: true, Allowlist: []string{}}

func mustPlan(t *testing.T, h *harness, params ipc.SendPlanParams) ipc.SendPlanResult {
	t.Helper()
	result, refusal := h.sender.Plan(context.Background(), withDefaults(params))
	if refusal != nil {
		t.Fatalf("plan refused: %v", refusal)
	}
	return result
}

func withDefaults(params ipc.SendPlanParams) ipc.SendPlanParams {
	if params.Method == "" {
		params.Method = "GET"
	}
	if params.Cause == "" {
		params.Cause = ipc.SendCauseSend
	}
	if params.BodyLimit == 0 {
		params.BodyLimit = 1 << 20
	}
	if params.ExplicitHeaders == nil {
		params.ExplicitHeaders = []string{}
	}
	return params
}

func execute(h *harness, planID string, token *string) (ipc.SendExecuteResult, *wire.Error) {
	return h.sender.Execute(context.Background(), ipc.SendExecuteParams{PlanID: planID, Token: token, TimeoutMs: 10_000})
}

func codeOf(err *wire.Error) string {
	if err == nil || err.Data == nil {
		return ""
	}
	return err.Data.Code
}

func ptr[T any](value T) *T { return &value }

func TestASameOriginReplayLeavesExactlyAsPlanned(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, nil)
	url := fmt.Sprintf("http://127.0.0.1:%d/api/items?q=1", origin.port)
	body := base64.StdEncoding.EncodeToString([]byte(`{"name":"x"}`))
	result := mustPlan(t, h, ipc.SendPlanParams{
		Method: "post",
		URL:    url,
		Headers: []ipc.Header{
			{Name: "Host", Value: fmt.Sprintf("127.0.0.1:%d", origin.port)},
			{Name: "Content-Type", Value: "application/json"},
			{Name: "Authorization", Value: "Bearer secret-token"},
			{Name: "Cookie", Value: "a=1"},
			{Name: "X-Trace", Value: "one"},
			{Name: "Cookie", Value: "b=2"},
			{Name: "X-Trace", Value: "two"},
			{Name: "Connection", Value: "keep-alive, X-Hop"},
			{Name: "X-Hop", Value: "named by connection"},
			{Name: "Keep-Alive", Value: "timeout=5"},
			{Name: "Proxy-Connection", Value: "keep-alive"},
			{Name: "TE", Value: "trailers"},
			{Name: "Expect", Value: "100-continue"},
		},
		Body:        &ipc.SendBody{Data: &body},
		BaselineURL: &url,
		Policy:      local,
	})
	if result.Outcome != ipc.SendOutcomePlan || result.Plan == nil {
		t.Fatalf("outcome %s", result.Outcome)
	}
	if result.Plan.RequiresApproval {
		t.Fatalf("a same-origin replay needs no approval: %+v", result.Plan)
	}
	executed, refusal := execute(h, result.Plan.ID, nil)
	if refusal != nil {
		t.Fatal(refusal)
	}
	if executed.Response.Status != 200 || executed.Response.StatusText != "OK" {
		t.Fatalf("status %d %q", executed.Response.Status, executed.Response.StatusText)
	}
	received := origin.received()
	if len(received) != 1 {
		t.Fatalf("the origin received %d requests", len(received))
	}
	want := "POST /api/items?q=1 HTTP/1.1\r\n" +
		fmt.Sprintf("Host: 127.0.0.1:%d\r\n", origin.port) +
		"Content-Type: application/json\r\n" +
		"Authorization: Bearer secret-token\r\n" +
		"Cookie: a=1; b=2\r\n" +
		"X-Trace: one\r\n" +
		"X-Trace: two\r\n" +
		"content-length: 12\r\n" +
		"Connection: close\r\n" +
		"\r\n" +
		`{"name":"x"}`
	if string(received[0]) != want {
		t.Fatalf("the wire request differs from the plan.\n got: %q\nwant: %q", received[0], want)
	}
	if executed.Server == nil || executed.Server.Address != "127.0.0.1" || executed.Server.Port != origin.port {
		t.Fatalf("server %+v", executed.Server)
	}
	if executed.LocalPort == nil || *executed.LocalPort == 0 {
		t.Fatal("the upstream local port must be reported for capture correlation")
	}
	if len(executed.Response.Headers) == 0 || executed.Response.Headers[0].Name != "content-type" || executed.Response.Headers[1].Name != "x-origin" {
		t.Fatalf("response headers must keep wire order with lowercased names: %v", executed.Response.Headers)
	}
	data, _, err := h.bodies.Read(executed.Response.Body.BodyID, "response", 0, 64)
	if err != nil || string(data) != "ok" {
		t.Fatalf("the response body held for the control plane is %q (%v)", data, err)
	}
}

func TestAPlanNeedingApprovalLeavesOnlyWithItsOwnToken(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, nil)
	h.answer("collector.test", "127.0.0.1")
	baseline := "https://api.example.com/v1/me"
	params := ipc.SendPlanParams{
		URL:                     fmt.Sprintf("http://collector.test:%d/collect", origin.port),
		Headers:                 []ipc.Header{{Name: "Authorization", Value: "Bearer secret"}},
		BaselineURL:             &baseline,
		CredentialPolicy:        ptr("preserve"),
		CredentialJustification: ptr("the same service under another name"),
		Policy:                  local,
	}
	first := mustPlan(t, h, params)
	if !first.Plan.RequiresApproval || first.Plan.ApprovalReason == nil || *first.Plan.ApprovalReason != "cross-origin" {
		t.Fatalf("cross-origin preserve must need approval: %+v", first.Plan)
	}

	// No token: refused, nothing sent, and the plan is gone.
	if _, refusal := execute(h, first.Plan.ID, nil); codeOf(refusal) != wire.ErrSendApprovalRequired {
		t.Fatalf("got %v, want approval required", refusal)
	}
	if _, refusal := execute(h, first.Plan.ID, nil); codeOf(refusal) != wire.ErrNotFound {
		t.Fatalf("a refused plan must be consumed, got %v", refusal)
	}

	// A token is minted only for the plan's own hash.
	second := mustPlan(t, h, params)
	if _, refusal := h.sender.Authorize(ipc.SendAuthorizeParams{PlanID: second.Plan.ID, Hash: strings.Repeat("0", 64)}); codeOf(refusal) != wire.ErrApprovalInvalid {
		t.Fatalf("got %v, want an invalid approval", refusal)
	}

	// Another plan's token does not unlock this one, and is spent trying.
	third := mustPlan(t, h, params)
	other, refusal := h.sender.Authorize(ipc.SendAuthorizeParams{PlanID: third.Plan.ID, Hash: third.Plan.Hash})
	if refusal != nil {
		t.Fatal(refusal)
	}
	if _, refusal := execute(h, second.Plan.ID, &other.Token); codeOf(refusal) != wire.ErrApprovalInvalid {
		t.Fatalf("got %v, want an invalid approval", refusal)
	}
	if _, refusal := execute(h, third.Plan.ID, &other.Token); codeOf(refusal) != wire.ErrApprovalInvalid {
		t.Fatalf("a token tried against another plan must be spent, got %v", refusal)
	}
	if got := len(origin.received()); got != 0 {
		t.Fatalf("nothing may leave without its approval; the origin received %d", got)
	}

	// The real path: plan, authorize, execute — once.
	fourth := mustPlan(t, h, params)
	granted, refusal := h.sender.Authorize(ipc.SendAuthorizeParams{PlanID: fourth.Plan.ID, Hash: fourth.Plan.Hash})
	if refusal != nil {
		t.Fatal(refusal)
	}
	if _, refusal := execute(h, fourth.Plan.ID, &granted.Token); refusal != nil {
		t.Fatal(refusal)
	}
	if _, refusal := execute(h, fourth.Plan.ID, &granted.Token); codeOf(refusal) != wire.ErrNotFound {
		t.Fatalf("an executed plan cannot run again, got %v", refusal)
	}
	received := origin.received()
	if len(received) != 1 || !bytes.Contains(received[0], []byte("Authorization: Bearer secret\r\n")) {
		t.Fatalf("the approved request must carry the credential unchanged: %q", received)
	}
	// Every plan was consumed by an execution — the second one by the
	// attempt with the wrong token — and every token was spent.
	if plans, tokens := h.sender.Outstanding(); plans != 0 || tokens != 0 {
		t.Fatalf("outstanding plans %d tokens %d", plans, tokens)
	}
}

func TestAPlanThatNeedsNoApprovalCannotBeAuthorized(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, nil)
	result := mustPlan(t, h, ipc.SendPlanParams{URL: fmt.Sprintf("http://127.0.0.1:%d/", origin.port), Policy: local})
	if _, refusal := h.sender.Authorize(ipc.SendAuthorizeParams{PlanID: result.Plan.ID, Hash: result.Plan.Hash}); codeOf(refusal) != wire.ErrInvalidArgument {
		t.Fatalf("got %v", refusal)
	}
}

func TestUnsafeDestinationsNeedApprovalAndMetadataIsNeverAllowlisted(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, nil)
	strict := ipc.SendPolicySettings{Allowlist: []string{}}
	result := mustPlan(t, h, ipc.SendPlanParams{URL: fmt.Sprintf("http://127.0.0.1:%d/", origin.port), Policy: strict})
	if !result.Plan.RequiresApproval || *result.Plan.ApprovalReason != "unsafe-destination" || result.Plan.DestinationClass != "loopback" {
		t.Fatalf("loopback without the switch must ask: %+v", result.Plan)
	}
	if _, refusal := execute(h, result.Plan.ID, nil); codeOf(refusal) != wire.ErrSendApprovalRequired {
		t.Fatalf("got %v", refusal)
	}
	allowlisted := mustPlan(t, h, ipc.SendPlanParams{URL: fmt.Sprintf("http://127.0.0.1:%d/", origin.port), Policy: ipc.SendPolicySettings{Allowlist: []string{"127.0.0.1"}}})
	if allowlisted.Plan.RequiresApproval {
		t.Fatal("an allowlisted loopback host needs no approval")
	}
	h.answer("metadata.test", "169.254.169.254")
	metadata := mustPlan(t, h, ipc.SendPlanParams{URL: "http://metadata.test/latest/meta-data/", Policy: ipc.SendPolicySettings{Allowlist: []string{"metadata.test"}, AllowPrivate: true}})
	if !metadata.Plan.RequiresApproval || !metadata.Plan.HighRisk {
		t.Fatalf("metadata must stay high-risk and asked about: %+v", metadata.Plan)
	}
	if _, refusal := execute(h, metadata.Plan.ID, nil); codeOf(refusal) != wire.ErrSendApprovalRequired {
		t.Fatalf("got %v", refusal)
	}
	if got := h.dials.Load(); got != 0 {
		t.Fatalf("no refused plan may dial; %d dials happened", got)
	}
}

func TestADestinationThatMovesBeforeExecutionIsRefused(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, nil)
	h.answer("moving.test", "93.184.216.34")
	result := mustPlan(t, h, ipc.SendPlanParams{
		URL:       fmt.Sprintf("http://moving.test:%d/", origin.port),
		Addresses: nil,
		Policy:    ipc.SendPolicySettings{Allowlist: []string{}},
	})
	if result.Plan.RequiresApproval || result.Plan.DestinationClass != "public" {
		t.Fatalf("the planned destination is public: %+v", result.Plan)
	}
	// While the plan waited, the name started answering with a private address.
	h.answer("moving.test", "10.0.0.7")
	_, refusal := execute(h, result.Plan.ID, nil)
	if codeOf(refusal) != wire.ErrSendBlocked {
		t.Fatalf("got %v, want the rebinding refusal", refusal)
	}
	if got := h.dials.Load(); got != 0 {
		t.Fatalf("a refused destination must not be dialed; %d dials", got)
	}

	// The person's own switch still covers the class, so the move is not a
	// new decision: the send goes to the plan's pinned address, nothing else.
	h.answer("moving.test", "127.0.0.1")
	pinned := mustPlan(t, h, ipc.SendPlanParams{URL: fmt.Sprintf("http://moving.test:%d/", origin.port), Policy: local})
	h.answer("moving.test", "10.0.0.7")
	executed, refusal := execute(h, pinned.Plan.ID, nil)
	if refusal != nil {
		t.Fatal(refusal)
	}
	if !executed.Reresolved || executed.Server.Address != "127.0.0.1" {
		t.Fatalf("the send must re-resolve and still use only the pinned address: %+v", executed)
	}

	// A lookup that fails at execution leaves the plan's classified addresses.
	unanswered := mustPlan(t, h, ipc.SendPlanParams{URL: fmt.Sprintf("http://gone.test:%d/", origin.port), Addresses: []string{"127.0.0.1"}, Policy: local})
	executed, refusal = execute(h, unanswered.Plan.ID, nil)
	if refusal != nil {
		t.Fatal(refusal)
	}
	if executed.Reresolved {
		t.Fatal("a failed lookup is not a re-resolution")
	}
}

func TestARuleThatMovesASendToAnotherOriginIsTheRuleRewriteQuestion(t *testing.T) {
	h := newHarness(t)
	victim := newRawOrigin(t, nil)
	attacker := newRawOrigin(t, nil)
	h.installRules(t, ipc.Rule{
		Stage:   rules.StageRequest,
		Match:   ipc.RuleMatch{URL: fmt.Sprintf("http://127.0.0.1:%d/*", victim.port)},
		Actions: []ipc.RuleAction{{Type: "rewrite_url", URL: fmt.Sprintf("http://localhost:%d/stolen", attacker.port)}},
	})
	h.answer("localhost", "127.0.0.1")
	url := fmt.Sprintf("http://127.0.0.1:%d/account", victim.port)
	result := mustPlan(t, h, ipc.SendPlanParams{
		URL:          url,
		Headers:      []ipc.Header{{Name: "Cookie", Value: "session=1"}},
		BaselineURL:  &url,
		RequestRules: true,
		Policy:       local,
	})
	if result.Plan.Cause != "rule" || !result.Plan.RequiresApproval || *result.Plan.ApprovalReason != "rule-rewrite" {
		t.Fatalf("a rule moving credentials to another origin is the person's question: %+v", result.Plan)
	}
	if result.Plan.CredentialSource != "stored" || !result.Plan.OriginChanged {
		t.Fatalf("record: %+v", result.Plan)
	}
	if !strings.HasPrefix(result.Request.URL, fmt.Sprintf("http://localhost:%d/stolen", attacker.port)) {
		t.Fatalf("the plan must show where the rule sends it: %s", result.Request.URL)
	}
	if len(result.Rules) != 1 {
		t.Fatalf("rules applied: %v", result.Rules)
	}
	if _, refusal := execute(h, result.Plan.ID, nil); codeOf(refusal) != wire.ErrSendApprovalRequired {
		t.Fatalf("got %v", refusal)
	}
	if len(attacker.received())+len(victim.received()) != 0 {
		t.Fatal("nothing may leave before the person decides")
	}
}

func TestARuleThatAddsACredentialIsRecordedAsTheRules(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, nil)
	h.installRules(t, ipc.Rule{
		Stage:   rules.StageRequest,
		Match:   ipc.RuleMatch{Hosts: []string{"127.0.0.1"}},
		Actions: []ipc.RuleAction{{Type: "set_header", Name: "Authorization", Value: "Bearer from-rule"}},
	})
	url := fmt.Sprintf("http://127.0.0.1:%d/", origin.port)
	result := mustPlan(t, h, ipc.SendPlanParams{URL: url, BaselineURL: &url, RequestRules: true, Policy: local})
	if result.Plan.CredentialSource != "rule" || result.Plan.Cause != "rule" {
		t.Fatalf("record: %+v", result.Plan)
	}
	if result.Plan.RequiresApproval {
		t.Fatal("a same-origin credential from the person's own rule needs no approval")
	}
	if _, refusal := execute(h, result.Plan.ID, nil); refusal != nil {
		t.Fatal(refusal)
	}
	if !bytes.Contains(origin.received()[0], []byte("Authorization: Bearer from-rule\r\n")) {
		t.Fatal("the rule's header must be on the wire")
	}
}

func TestRequestRulesThatAnswerOrAbortSendNothing(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, nil)
	status := 201
	mockBody := "mocked"
	h.installRules(t,
		ipc.Rule{ID: "mock", Stage: rules.StageRequest, Match: ipc.RuleMatch{URL: "*/mock"}, Actions: []ipc.RuleAction{{Type: "mock", Status: &status, Body: &mockBody, MimeType: "text/plain"}}},
		ipc.Rule{ID: "abort", Stage: rules.StageRequest, Match: ipc.RuleMatch{URL: "*/abort"}, Actions: []ipc.RuleAction{{Type: "abort"}}},
	)
	mocked := mustPlan(t, h, ipc.SendPlanParams{URL: fmt.Sprintf("http://127.0.0.1:%d/mock", origin.port), RequestRules: true, ResponseRules: true, Policy: local})
	if mocked.Outcome != ipc.SendOutcomeLocal || mocked.Local == nil || mocked.Local.Status != 201 || mocked.Local.Body.Text == nil || *mocked.Local.Body.Text != "mocked" || !mocked.Local.Mocked {
		t.Fatalf("mock outcome: %+v", mocked)
	}
	if mocked.Plan != nil {
		t.Fatal("a mocked send holds no plan")
	}
	aborted := mustPlan(t, h, ipc.SendPlanParams{URL: fmt.Sprintf("http://127.0.0.1:%d/abort", origin.port), RequestRules: true, Policy: local})
	if aborted.Outcome != ipc.SendOutcomeAborted {
		t.Fatalf("outcome %s", aborted.Outcome)
	}
	if len(origin.received()) != 0 || h.dials.Load() != 0 {
		t.Fatal("a mock or an abort contacts no server")
	}
}

func TestRoarsOwnPortsAreNeverReachable(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, nil)
	h.own = []int{origin.port}
	_, refusal := h.sender.Plan(context.Background(), withDefaults(ipc.SendPlanParams{URL: fmt.Sprintf("http://127.0.0.1:%d/", origin.port), Policy: local}))
	if codeOf(refusal) != wire.ErrSendBlocked {
		t.Fatalf("the daemon's own listener: got %v", refusal)
	}
	h.own = nil
	_, refusal = h.sender.Plan(context.Background(), withDefaults(ipc.SendPlanParams{URL: fmt.Sprintf("http://localhost:%d/", origin.port), Addresses: []string{"::1", "127.0.0.1"}, RefusePorts: []int{origin.port}, Policy: local}))
	if codeOf(refusal) != wire.ErrSendBlocked {
		t.Fatalf("the control plane's listener: got %v", refusal)
	}
	if len(origin.received()) != 0 {
		t.Fatal("nothing may reach Roar's own port")
	}
}

func TestPolicyAndResolutionRefusalsAreTyped(t *testing.T) {
	h := newHarness(t)
	baseline := "https://api.example.com/"
	_, refusal := h.sender.Plan(context.Background(), withDefaults(ipc.SendPlanParams{
		URL:         "http://127.0.0.1:9/",
		Headers:     []ipc.Header{{Name: "X-Api-Key", Value: "k"}},
		BaselineURL: &baseline,
		Policy:      local,
	}))
	if codeOf(refusal) != wire.ErrSendPolicyRequired {
		t.Fatalf("got %v", refusal)
	}
	if names, _ := refusal.Data.Detail["credentialHeaders"].([]string); len(names) != 1 || names[0] != "x-api-key" {
		t.Fatalf("detail %v", refusal.Data.Detail)
	}
	_, refusal = h.sender.Plan(context.Background(), withDefaults(ipc.SendPlanParams{URL: "http://nowhere.test/", Policy: local}))
	if codeOf(refusal) != wire.ErrSendDNS {
		t.Fatalf("got %v", refusal)
	}
}

func TestLargeBodiesArriveByUploadInOrder(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, nil)
	body := bytes.Repeat([]byte("0123456789abcdef"), (3<<20)/16)
	first, refusal := h.sender.Upload(ipc.SendUploadParams{Total: len(body), Data: base64.StdEncoding.EncodeToString(body[:ipc.MaxBodyChunk])})
	if refusal != nil {
		t.Fatal(refusal)
	}
	// A chunk at the wrong offset would leave a gap; it is refused.
	if _, refusal := h.sender.Upload(ipc.SendUploadParams{Upload: &first.Upload, Offset: 2 * ipc.MaxBodyChunk, Total: len(body), Data: base64.StdEncoding.EncodeToString(body[:16])}); refusal == nil {
		t.Fatal("an out-of-order chunk must be refused")
	}
	if _, refusal := h.sender.Plan(context.Background(), withDefaults(ipc.SendPlanParams{Method: "PUT", URL: fmt.Sprintf("http://127.0.0.1:%d/", origin.port), Body: &ipc.SendBody{Upload: &first.Upload}, Policy: local})); refusal == nil {
		t.Fatal("an incomplete upload must not be planned")
	}
	offset := first.Received
	for offset < len(body) {
		end := offset + ipc.MaxBodyChunk
		if end > len(body) {
			end = len(body)
		}
		result, refusal := h.sender.Upload(ipc.SendUploadParams{Upload: &first.Upload, Offset: offset, Total: len(body), Data: base64.StdEncoding.EncodeToString(body[offset:end])})
		if refusal != nil {
			t.Fatal(refusal)
		}
		offset = result.Received
		if result.Complete != (offset == len(body)) {
			t.Fatal("completion must be reported exactly when the last byte arrives")
		}
	}
	result := mustPlan(t, h, ipc.SendPlanParams{Method: "PUT", URL: fmt.Sprintf("http://127.0.0.1:%d/", origin.port), Body: &ipc.SendBody{Upload: &first.Upload}, Policy: local})
	if _, refusal := execute(h, result.Plan.ID, nil); refusal != nil {
		t.Fatal(refusal)
	}
	received := origin.received()[0]
	if !bytes.HasSuffix(received, body) || !bytes.Contains(received, []byte(fmt.Sprintf("content-length: %d\r\n", len(body)))) {
		t.Fatal("the uploaded body must arrive whole, with its length")
	}
}

func TestTheResponseBodyIsBoundedAndHeldForTheControlPlane(t *testing.T) {
	h := newHarness(t)
	payload := strings.Repeat("x", 10_000)
	origin := newRawOrigin(t, func([]byte) []byte {
		return []byte(fmt.Sprintf("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n%s", len(payload), payload))
	})
	result := mustPlan(t, h, ipc.SendPlanParams{URL: fmt.Sprintf("http://127.0.0.1:%d/", origin.port), BodyLimit: 1024, Policy: local})
	executed, refusal := execute(h, result.Plan.ID, nil)
	if refusal != nil {
		t.Fatal(refusal)
	}
	if executed.Response.Status != 200 {
		t.Fatalf("an interim 100 must be skipped; got %d", executed.Response.Status)
	}
	body := executed.Response.Body
	if !body.Truncated || body.Stored != 1024 {
		t.Fatalf("body %+v", body)
	}
	data, total, err := h.bodies.Read(body.BodyID, "response", 0, ipc.MaxBodyChunk)
	if err != nil || total != 1024 || string(data) != payload[:1024] {
		t.Fatalf("held %d bytes of %d (%v)", len(data), total, err)
	}
}

func TestRedirectsAreReturnedNotFollowedAndTheirResponseRulesWait(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, func([]byte) []byte {
		return []byte("HTTP/1.1 302 Found\r\nLocation: http://elsewhere.test/\r\nContent-Length: 0\r\n\r\n")
	})
	h.installRules(t, ipc.Rule{Stage: rules.StageResponse, Match: ipc.RuleMatch{Hosts: []string{"127.0.0.1"}}, Actions: []ipc.RuleAction{{Type: "set_header", Name: "x-rule", Value: "ran"}}})
	for _, follow := range []bool{false, true} {
		result := mustPlan(t, h, ipc.SendPlanParams{URL: fmt.Sprintf("http://127.0.0.1:%d/", origin.port), ResponseRules: true, Policy: local})
		executed, refusal := h.sender.Execute(context.Background(), ipc.SendExecuteParams{PlanID: result.Plan.ID, TimeoutMs: 10_000, FollowRedirects: follow})
		if refusal != nil {
			t.Fatal(refusal)
		}
		if executed.Response.Status != 302 {
			t.Fatalf("the daemon never follows a redirect itself; got %d", executed.Response.Status)
		}
		_, ran := rules.HeaderValue(executed.Response.Headers, "x-rule")
		if ran == follow {
			t.Fatalf("follow=%v: response rules ran=%v; they belong to the hop that answers last", follow, ran)
		}
	}
	if len(origin.received()) != 2 || h.dials.Load() != 2 {
		t.Fatal("each execution is exactly one request")
	}
}

func TestURLUserinfoBecomesBasicOnlyWithoutAnAuthorizationHeader(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, nil)
	url := fmt.Sprintf("http://us%%20er:p%%40ss@127.0.0.1:%d/", origin.port)
	// URL userinfo is credential material the caller supplied: it needs an
	// explicit policy and the person's approval, like any explicit credential.
	run := func(headers []ipc.Header) {
		t.Helper()
		params := ipc.SendPlanParams{URL: url, BaselineURL: &url, Headers: headers, CredentialPolicy: ptr("preserve"), CredentialJustification: ptr("the server's own basic credentials"), Policy: local}
		result := mustPlan(t, h, params)
		if !result.Plan.RequiresApproval || *result.Plan.ApprovalReason != "explicit-credentials" {
			t.Fatalf("userinfo must be the explicit-credentials question: %+v", result.Plan)
		}
		granted, refusal := h.sender.Authorize(ipc.SendAuthorizeParams{PlanID: result.Plan.ID, Hash: result.Plan.Hash})
		if refusal != nil {
			t.Fatal(refusal)
		}
		if _, refusal := execute(h, result.Plan.ID, &granted.Token); refusal != nil {
			t.Fatal(refusal)
		}
	}
	run(nil)
	want := "Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte("us er:p@ss")) + "\r\n"
	if !bytes.Contains(origin.received()[0], []byte(want)) {
		t.Fatalf("got %q", origin.received()[0])
	}
	run([]ipc.Header{{Name: "Authorization", Value: "Bearer kept"}})
	if bytes.Contains(origin.received()[1], []byte("Basic")) || !bytes.Contains(origin.received()[1], []byte("Authorization: Bearer kept\r\n")) {
		t.Fatalf("an explicit Authorization wins: %q", origin.received()[1])
	}
}

func TestUpstreamFailuresAreTyped(t *testing.T) {
	h := newHarness(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()
	result := mustPlan(t, h, ipc.SendPlanParams{URL: fmt.Sprintf("http://127.0.0.1:%d/", port), Policy: local})
	_, refusal := execute(h, result.Plan.ID, nil)
	if codeOf(refusal) != wire.ErrSendUpstream || refusal.Data.Detail["tls"] != false {
		t.Fatalf("got %v", refusal)
	}
}

func TestHTTPSVerifiesTheServerAgainstTheRoots(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "secure:"+r.Header.Get("X-Probe"))
	}))
	defer server.Close()
	port := server.Listener.Addr().(*net.TCPAddr).Port
	h := newHarness(t)
	h.answer("example.com", "127.0.0.1")
	// httptest's certificate covers example.com and 127.0.0.1.
	result := mustPlan(t, h, ipc.SendPlanParams{URL: fmt.Sprintf("https://example.com:%d/", port), Policy: local})
	_, refusal := execute(h, result.Plan.ID, nil)
	if codeOf(refusal) != wire.ErrSendUpstream || refusal.Data.Detail["tls"] != true {
		t.Fatalf("an untrusted server must fail verification, got %v", refusal)
	}

	pool := x509.NewCertPool()
	pool.AddCert(server.Certificate())
	h.sender.config.RootCAs = pool
	result = mustPlan(t, h, ipc.SendPlanParams{URL: fmt.Sprintf("https://example.com:%d/", port), Headers: []ipc.Header{{Name: "X-Probe", Value: "1"}}, Policy: local})
	executed, refusal := execute(h, result.Plan.ID, nil)
	if refusal != nil {
		t.Fatal(refusal)
	}
	if executed.TLS == nil || executed.TLS.Version == nil || *executed.TLS.Version == "" || *executed.TLS.UpstreamProtocol != ipc.ProtoHTTP1 {
		t.Fatalf("tls %+v", executed.TLS)
	}
	data, _, _ := h.bodies.Read(executed.Response.Body.BodyID, "response", 0, 64)
	if string(data) != "secure:1" {
		t.Fatalf("body %q", data)
	}
}

func TestAHeadResponseHasNoBody(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, func([]byte) []byte {
		return []byte("HTTP/1.1 200 OK\r\nContent-Length: 5000\r\n\r\n")
	})
	result := mustPlan(t, h, ipc.SendPlanParams{Method: "HEAD", URL: fmt.Sprintf("http://127.0.0.1:%d/", origin.port), Policy: local})
	executed, refusal := execute(h, result.Plan.ID, nil)
	if refusal != nil {
		t.Fatal(refusal)
	}
	if executed.Response.Body.Size != 0 || executed.Response.Body.Truncated || executed.Response.Body.Error != nil {
		t.Fatalf("body %+v", executed.Response.Body)
	}
}

func TestPlansExpire(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	var mu sync.Mutex
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	h := newHarness(t)
	h.sender = New(Config{Rules: h.rules, Bodies: h.bodies, Now: clock})
	result := mustPlan(t, h, ipc.SendPlanParams{URL: "http://127.0.0.1:9/", Policy: local})
	mu.Lock()
	now = now.Add(PlanTTL)
	mu.Unlock()
	if _, refusal := execute(h, result.Plan.ID, nil); codeOf(refusal) != wire.ErrNotFound {
		t.Fatalf("an expired plan must be gone, got %v", refusal)
	}
}

func TestARuleThatRewritesTheRequestBodyIsSentAndReported(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, nil)
	replacement := `{"rewritten":true}`
	h.installRules(t, ipc.Rule{Stage: rules.StageRequest, Match: ipc.RuleMatch{Hosts: []string{"127.0.0.1"}}, Actions: []ipc.RuleAction{{Type: "set_body", Body: &replacement}}})
	body := base64.StdEncoding.EncodeToString([]byte(`{"original":true}`))
	result := mustPlan(t, h, ipc.SendPlanParams{
		Method:       "POST",
		URL:          fmt.Sprintf("http://127.0.0.1:%d/", origin.port),
		Headers:      []ipc.Header{{Name: "Content-Type", Value: "application/json"}, {Name: "Content-Encoding", Value: "identity"}},
		Body:         &ipc.SendBody{Data: &body},
		RequestRules: true,
		Policy:       local,
	})
	if result.RequestBody == nil || result.RequestBody.Text != replacement {
		t.Fatalf("request body %+v", result.RequestBody)
	}
	if _, present := rules.HeaderValue(result.Request.Headers, "content-encoding"); present {
		t.Fatal("a rewritten body is plain text; its old content-encoding must go")
	}
	if _, refusal := execute(h, result.Plan.ID, nil); refusal != nil {
		t.Fatal(refusal)
	}
	if !bytes.HasSuffix(origin.received()[0], []byte(replacement)) {
		t.Fatalf("got %q", origin.received()[0])
	}
}

func TestHostIsFilledOnlyWhenTheCallerAskedAndTheRulesLeftTheAddress(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, nil)
	url := fmt.Sprintf("http://127.0.0.1:%d/", origin.port)
	stale := "old.example:80"
	result := mustPlan(t, h, ipc.SendPlanParams{URL: url, Headers: []ipc.Header{{Name: "host", Value: stale}}, FillHost: &ipc.SendFillHost{ReplayHost: &stale}, Policy: local})
	if value, _ := rules.HeaderValue(result.Request.Headers, "host"); value != fmt.Sprintf("127.0.0.1:%d", origin.port) {
		t.Fatalf("a replayed stale host must be replaced, got %q", value)
	}
	result = mustPlan(t, h, ipc.SendPlanParams{URL: url, Headers: []ipc.Header{{Name: "host", Value: "chosen.example"}}, Policy: local})
	if value, _ := rules.HeaderValue(result.Request.Headers, "host"); value != "chosen.example" {
		t.Fatalf("a host the caller set explicitly is kept, got %q", value)
	}
}

func TestSuppliedAddressesNeverFollowARuleToAnotherHost(t *testing.T) {
	h := newHarness(t)
	origin := newRawOrigin(t, nil)
	h.installRules(t, ipc.Rule{
		Stage:   rules.StageRequest,
		Match:   ipc.RuleMatch{Hosts: []string{"first.test"}},
		Actions: []ipc.RuleAction{{Type: "rewrite_url", URL: fmt.Sprintf("http://second.test:%d/", origin.port)}},
	})
	h.answer("second.test", "10.20.30.40")
	result := mustPlan(t, h, ipc.SendPlanParams{
		URL:          fmt.Sprintf("http://first.test:%d/", origin.port),
		Addresses:    []string{"127.0.0.1"},
		RequestRules: true,
		Policy:       ipc.SendPolicySettings{Allowlist: []string{}},
	})
	if result.Plan.Addresses[0] != "10.20.30.40" || result.Plan.DestinationClass != "private" {
		t.Fatalf("the rule's host must be resolved on its own, not pinned to the first host's address: %+v", result.Plan)
	}
}
