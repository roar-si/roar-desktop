package rules

import (
	"context"
	"net/netip"
	"strings"
	"testing"

	"roar.app/prowl/internal/ipc"
)

func install(t *testing.T, rules ...ipc.Rule) *Engine {
	t.Helper()
	engine := New()
	if _, err := engine.Update(context.Background(), ipc.RulesUpdateParams{Version: 1, Rules: rules}); err != nil {
		t.Fatalf("installing: %v", err)
	}
	return engine
}

func text(s string) *string { return &s }

func TestConnectionRulesDecideConnections(t *testing.T) {
	engine := install(t,
		ipc.Rule{ID: "a", Name: "pinned app", Order: 1, Stage: StageRequest,
			Match:   ipc.RuleMatch{Hosts: []string{"*.pinned.test"}, Protocols: []string{ConnTCP, ConnQUIC}},
			Actions: []ipc.RuleAction{{Type: "passthrough"}}},
		ipc.Rule{ID: "b", Name: "no telemetry", Order: 2, Stage: StageRequest,
			Match:   ipc.RuleMatch{URL: "udp://*:9999/", Protocols: []string{ConnUDP}},
			Actions: []ipc.RuleAction{{Type: "block", Reason: text("telemetry")}}},
		ipc.Rule{ID: "c", Name: "lab dns", Order: 3, Stage: StageRequest,
			Match:   ipc.RuleMatch{Hosts: []string{"lab.test"}, Protocols: []string{ConnDNS}},
			Actions: []ipc.RuleAction{{Type: "mock", Body: text("192.0.2.7, 2001:db8::7")}}},
		ipc.Rule{ID: "d", Name: "other resolver", Order: 4, Stage: StageRequest,
			Match:   ipc.RuleMatch{URL: "dns://*/TXT", Protocols: []string{ConnDNS}},
			Actions: []ipc.RuleAction{{Type: "redirect", To: "dns://9.9.9.9"}}},
		ipc.Rule{ID: "e", Name: "http only", Order: 5, Stage: StageRequest,
			Match:   ipc.RuleMatch{Protocols: []string{ipc.ProtoHTTP3}},
			Actions: []ipc.RuleAction{{Type: "set_header", Name: "x", Value: "1"}}},
	)
	dest := netip.MustParseAddrPort("203.0.113.5:443")
	if v := engine.Connection(ConnectionQuery{Protocol: ConnQUIC, Host: "app.pinned.test", Destination: dest}); v.Action != VerdictPassthrough || v.Matched[0] != "pinned app" {
		t.Fatalf("quic passthrough %+v", v)
	}
	if v := engine.Connection(ConnectionQuery{Protocol: ConnTCP, Host: "other.test", Destination: dest}); v.Action != VerdictNone {
		t.Fatalf("an unmatched host was decided: %+v", v)
	}
	if v := engine.Connection(ConnectionQuery{Protocol: ConnUDP, Destination: netip.MustParseAddrPort("198.51.100.1:9999")}); v.Action != VerdictBlock || v.Reason != "telemetry" {
		t.Fatalf("udp block %+v", v)
	}
	v := engine.Connection(ConnectionQuery{Protocol: ConnDNS, Host: "lab.test.", QType: "A"})
	if v.Action != VerdictMock || len(v.Answers) != 2 || v.Answers[0].String() != "192.0.2.7" {
		t.Fatalf("dns mock %+v", v)
	}
	v = engine.Connection(ConnectionQuery{Protocol: ConnDNS, Host: "example.test", QType: "TXT"})
	if v.Action != VerdictRedirect || v.Redirect.String() != "9.9.9.9:53" {
		t.Fatalf("dns redirect %+v", v)
	}
	// An HTTP rule never decides a connection, and a connection rule never
	// runs on an exchange.
	result, err := engine.Run(context.Background(), &Context{Stage: StageRequest, Protocol: ipc.ProtoHTTP3,
		Request: &Request{Method: "GET", URL: mustURL(t, "https://app.pinned.test/"), Headers: []ipc.Header{}}})
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range result.Trace {
		if entry.RuleID != "e" {
			t.Fatalf("connection rule %s appeared in an HTTP trace", entry.RuleID)
		}
	}
	if len(result.Matched) != 1 || result.Matched[0] != "http only" {
		t.Fatalf("the h3 rule did not run on an h3 exchange: %+v", result.Matched)
	}
}

func mustURL(t *testing.T, raw string) *URL {
	t.Helper()
	u, err := ParseHTTPURL(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func TestConnectionRuleChecks(t *testing.T) {
	cases := map[string]ipc.Rule{
		"mixed protocols":  {ID: "x", Stage: StageRequest, Match: ipc.RuleMatch{Protocols: []string{"tcp", "http/2"}}, Actions: []ipc.RuleAction{{Type: "block"}}},
		"unknown protocol": {ID: "x", Stage: StageRequest, Match: ipc.RuleMatch{Protocols: []string{"gopher"}}, Actions: []ipc.RuleAction{{Type: "block"}}},
		"response stage":   {ID: "x", Stage: StageResponse, Match: ipc.RuleMatch{Protocols: []string{"udp"}}, Actions: []ipc.RuleAction{{Type: "block"}}},
		"http action":      {ID: "x", Stage: StageRequest, Match: ipc.RuleMatch{Protocols: []string{"tcp"}}, Actions: []ipc.RuleAction{{Type: "set_header", Name: "a", Value: "b"}}},
		"method condition": {ID: "x", Stage: StageRequest, Match: ipc.RuleMatch{Methods: []string{"GET"}, Protocols: []string{"tcp"}}, Actions: []ipc.RuleAction{{Type: "block"}}},
		"mock without dns": {ID: "x", Stage: StageRequest, Match: ipc.RuleMatch{Protocols: []string{"udp"}}, Actions: []ipc.RuleAction{{Type: "mock", Body: text("1.2.3.4")}}},
		"bad mock answer":  {ID: "x", Stage: StageRequest, Match: ipc.RuleMatch{Protocols: []string{"dns"}}, Actions: []ipc.RuleAction{{Type: "mock", Body: text("not-an-ip")}}},
		"bad redirect":     {ID: "x", Stage: StageRequest, Match: ipc.RuleMatch{Protocols: []string{"udp"}}, Actions: []ipc.RuleAction{{Type: "redirect", To: "https://example.test"}}},
		"http passthrough": {ID: "x", Stage: StageRequest, Match: ipc.RuleMatch{}, Actions: []ipc.RuleAction{{Type: "passthrough"}}},
	}
	for name, rule := range cases {
		if err := Check(rule); err == nil {
			t.Errorf("%s: accepted", name)
		} else if !strings.HasSuffix(err.Error(), ".") {
			t.Errorf("%s: %q is not a sentence", name, err)
		}
	}
	if err := Check(ipc.Rule{ID: "ok", Stage: StageRequest, Match: ipc.RuleMatch{Protocols: []string{"udp"}}, Actions: []ipc.RuleAction{{Type: "redirect", To: "192.0.2.1:5353"}}}); err != nil {
		t.Fatalf("a valid udp redirect was refused: %v", err)
	}
}
