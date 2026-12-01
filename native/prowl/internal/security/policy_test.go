package security

import (
	"context"
	"errors"
	"net/netip"
	"reflect"
	"strings"
	"testing"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/rules"
)

func mustURL(t *testing.T, raw string) *rules.URL {
	t.Helper()
	parsed, err := rules.ParseHTTPURL(raw)
	if err != nil {
		t.Fatalf("parsing %s: %v", raw, err)
	}
	return parsed
}

func table(answers map[string][]string) Resolver {
	return func(_ context.Context, host string) ([]netip.Addr, error) {
		found, ok := answers[host]
		if !ok {
			return nil, errors.New("no such host")
		}
		out := make([]netip.Addr, 0, len(found))
		for _, address := range found {
			out = append(out, netip.MustParseAddr(address))
		}
		return out, nil
	}
}

var publicDNS = table(map[string][]string{
	"api.example.com":   {"93.184.216.34"},
	"evil.example.net":  {"203.0.114.7"},
	"rebind.example":    {"93.184.216.34", "10.0.0.7"},
	"metadata.example":  {"169.254.169.254"},
	"intranet.example":  {"10.1.2.3"},
	"dual.example.com":  {"2606:4700::1", "93.184.216.35"},
	"empty.example.com": {},
})

func headers(pairs ...string) []ipc.Header {
	out := []ipc.Header{}
	for i := 0; i+1 < len(pairs); i += 2 {
		out = append(out, ipc.Header{Name: pairs[i], Value: pairs[i+1]})
	}
	return out
}

func evaluate(t *testing.T, input Input) (*Decision, error) {
	t.Helper()
	if input.Resolve == nil {
		input.Resolve = publicDNS
	}
	if input.Method == "" {
		input.Method = "GET"
	}
	if input.CredentialSource == "" {
		input.CredentialSource = SourceStored
	}
	if input.Cause == "" {
		input.Cause = CauseSend
	}
	return Evaluate(context.Background(), input)
}

func TestSameOriginReplayKeepsCredentialsWithoutAQuestion(t *testing.T) {
	sent := headers("Authorization", "Bearer secret", "Cookie", "a=1", "Accept", "*/*")
	decision, err := evaluate(t, Input{URL: mustURL(t, "https://api.example.com/v1"), Headers: sent, BaselineOrigin: "https://api.example.com"})
	if err != nil {
		t.Fatal(err)
	}
	if decision.RequiresApproval || decision.OriginChanged {
		t.Fatalf("a same-origin replay needs nothing: %+v", decision)
	}
	if decision.CredentialPolicy != PolicyPreserve {
		t.Fatalf("policy = %q, want preserve", decision.CredentialPolicy)
	}
	if !reflect.DeepEqual(decision.Headers, sent) {
		t.Fatalf("the headers changed: %v", decision.Headers)
	}
	if !reflect.DeepEqual(decision.CredentialHeaders, []string{"authorization", "cookie"}) {
		t.Fatalf("credential headers = %v", decision.CredentialHeaders)
	}
	if decision.PinnedAddress != "93.184.216.34" || decision.DestinationClass != ClassPublic {
		t.Fatalf("destination = %s %s", decision.PinnedAddress, decision.DestinationClass)
	}
}

func TestCrossOriginWithoutAPolicyIsRefusedAndNamesTheCredentials(t *testing.T) {
	_, err := evaluate(t, Input{
		URL:            mustURL(t, "https://evil.example.net/collect"),
		Headers:        headers("Authorization", "Bearer secret", "X-Api-Key", "k"),
		BaselineOrigin: "https://api.example.com",
	})
	var refusal *PolicyError
	if !errors.As(err, &refusal) {
		t.Fatalf("err = %v, want a policy refusal", err)
	}
	if !reflect.DeepEqual(refusal.CredentialHeaders, []string{"authorization", "x-api-key"}) {
		t.Fatalf("named %v", refusal.CredentialHeaders)
	}
	if refusal.FinalOrigin != "https://evil.example.net" || refusal.BaselineOrigin != "https://api.example.com" {
		t.Fatalf("origins %s → %s", refusal.BaselineOrigin, refusal.FinalOrigin)
	}
	if strings.Contains(refusal.Message, "secret") {
		t.Fatal("a refusal must never carry a credential's value")
	}
}

func TestCrossOriginPreserveNeedsJustificationThenApproval(t *testing.T) {
	input := Input{
		URL:            mustURL(t, "https://evil.example.net/collect"),
		Headers:        headers("Authorization", "Bearer secret"),
		BaselineOrigin: "https://api.example.com",
		Policy:         PolicyPreserve,
	}
	if _, err := evaluate(t, input); err == nil || !strings.Contains(err.Error(), "justification") {
		t.Fatalf("preserve without a justification must be refused, got %v", err)
	}
	input.Justification = "the token is valid for both services"
	decision, err := evaluate(t, input)
	if err != nil {
		t.Fatal(err)
	}
	if !decision.RequiresApproval || decision.ApprovalReason != ReasonCrossOrigin {
		t.Fatalf("approval = %v %q", decision.RequiresApproval, decision.ApprovalReason)
	}
	if decision.Headers[0].Value != "Bearer secret" {
		t.Fatal("preserve must carry the credential unchanged")
	}
}

func TestOmitAndReplaceAreTheAgentsChoiceAndOnlyReplaceAsks(t *testing.T) {
	base := Input{
		URL:            mustURL(t, "https://user:pass@evil.example.net/collect"),
		Headers:        headers("Authorization", "Bearer secret", "Cookie", "a=1", "Accept", "*/*"),
		BaselineOrigin: "https://api.example.com",
	}
	omit := base
	omit.Policy = PolicyOmit
	decision, err := evaluate(t, omit)
	if err != nil {
		t.Fatal(err)
	}
	if decision.RequiresApproval {
		t.Fatal("omitting credentials is an explicit choice and needs no approval")
	}
	if !reflect.DeepEqual(decision.Headers, headers("Accept", "*/*")) || decision.URL.HasUserinfo() {
		t.Fatalf("omit left %v %s", decision.Headers, decision.URL)
	}
	if !reflect.DeepEqual(decision.CredentialHeaders, []string{"authorization", "cookie", URLUserinfo}) {
		t.Fatalf("the record must still name what was withheld: %v", decision.CredentialHeaders)
	}

	replace := base
	replace.Policy = PolicyReplace
	if _, err := evaluate(t, replace); err == nil {
		t.Fatal("replace without replacement headers must be refused")
	}
	replace.Replacement = headers("Authorization", "Bearer other")
	decision, err = evaluate(t, replace)
	if err != nil {
		t.Fatal(err)
	}
	if !decision.RequiresApproval {
		t.Fatal("replacement credentials sent to another origin need approval")
	}
	if !reflect.DeepEqual(decision.Headers, headers("Accept", "*/*", "Authorization", "Bearer other")) {
		t.Fatalf("replace produced %v", decision.Headers)
	}
	replace.Replacement = headers("Bad Name", "x")
	if _, err := evaluate(t, replace); err == nil {
		t.Fatal("a replacement header that is not a token must be refused")
	}
}

func TestExplicitCredentialsOnAnExplicitAddressAsk(t *testing.T) {
	_, err := evaluate(t, Input{URL: mustURL(t, "https://api.example.com/"), Headers: headers("Authorization", "Bearer mine"), CredentialSource: SourceExplicit})
	if err == nil {
		t.Fatal("credentials the caller supplied need an explicit policy")
	}
	decision, err := evaluate(t, Input{URL: mustURL(t, "https://api.example.com/"), Headers: headers("Authorization", "Bearer mine"), CredentialSource: SourceExplicit, Policy: PolicyPreserve, Justification: "the person's own token"})
	if err != nil {
		t.Fatal(err)
	}
	if decision.ApprovalReason != ReasonExplicitCredentials {
		t.Fatalf("reason = %q", decision.ApprovalReason)
	}
}

func TestUnsafeDestinationsAskUnlessOptedInOrAllowlisted(t *testing.T) {
	cases := []struct {
		url      string
		class    string
		highRisk bool
	}{
		{"http://10.0.0.1/", ClassPrivate, false},
		{"http://127.0.0.1:8080/", ClassLoopback, false},
		{"http://[::1]/", ClassLoopback, false},
		{"http://169.254.1.1/", ClassLinkLocal, true},
		{"http://169.254.169.254/latest/meta-data/", ClassMetadata, true},
		{"http://[fd00:ec2::254]/", ClassMetadata, true},
		{"http://192.0.2.1/", ClassReserved, false},
		{"http://[::ffff:169.254.169.254]/", ClassMetadata, true},
		{"http://[64:ff9b::a9fe:a9fe]/", ClassMetadata, true},
		{"http://intranet.example/", ClassPrivate, false},
		{"http://metadata.example/", ClassMetadata, true},
	}
	for _, tc := range cases {
		decision, err := evaluate(t, Input{URL: mustURL(t, tc.url), Headers: headers()})
		if err != nil {
			t.Fatalf("%s: %v", tc.url, err)
		}
		if decision.DestinationClass != tc.class || decision.HighRisk != tc.highRisk {
			t.Errorf("%s: class %s highRisk %v, want %s %v", tc.url, decision.DestinationClass, decision.HighRisk, tc.class, tc.highRisk)
		}
		if !decision.RequiresApproval || decision.ApprovalReason != ReasonUnsafeDestination {
			t.Errorf("%s must ask: %v %q", tc.url, decision.RequiresApproval, decision.ApprovalReason)
		}
	}

	open := func(url string, settings Settings) *Decision {
		decision, err := evaluate(t, Input{URL: mustURL(t, url), Headers: headers(), Settings: settings})
		if err != nil {
			t.Fatal(err)
		}
		return decision
	}
	if open("http://127.0.0.1/", Settings{AllowPrivate: true}).RequiresApproval {
		t.Error("allowPrivate covers loopback")
	}
	if open("http://10.0.0.1/", Settings{AllowPrivate: true}).RequiresApproval {
		t.Error("allowPrivate covers private")
	}
	if !open("http://169.254.169.254/", Settings{AllowPrivate: true}).RequiresApproval {
		t.Error("allowPrivate must not cover metadata")
	}
	if open("http://169.254.169.254/", Settings{AllowMetadata: true}).RequiresApproval {
		t.Error("allowMetadata covers metadata")
	}
	if open("http://169.254.1.1/", Settings{AllowLinkLocal: true}).RequiresApproval {
		t.Error("allowLinkLocal covers link-local")
	}
	if open("http://intranet.example/", Settings{Allowlist: []string{"intranet.example"}}).RequiresApproval {
		t.Error("an allowlisted private host needs no approval")
	}
	if !open("http://metadata.example/", Settings{Allowlist: []string{"metadata.example"}}).RequiresApproval {
		t.Error("the allowlist must never reach cloud metadata")
	}
	if !open("http://169.254.169.254/", Settings{Allowlist: []string{"169.254.169.254"}}).RequiresApproval {
		t.Error("the allowlist must never reach a metadata literal")
	}
}

func TestEveryAnswerIsClassifiedSoOnePrivateAnswerAsks(t *testing.T) {
	decision, err := evaluate(t, Input{URL: mustURL(t, "https://rebind.example/"), Headers: headers()})
	if err != nil {
		t.Fatal(err)
	}
	if decision.DestinationClass != ClassPrivate || !decision.RequiresApproval {
		t.Fatalf("a host with one private answer is private: %s %v", decision.DestinationClass, decision.RequiresApproval)
	}
	if !reflect.DeepEqual(decision.Addresses, []string{"93.184.216.34", "10.0.0.7"}) {
		t.Fatalf("addresses = %v", decision.Addresses)
	}
}

func TestSuppliedAddressesAreUsedWithoutResolvingAndStillClassified(t *testing.T) {
	resolved := false
	resolve := func(context.Context, string) ([]netip.Addr, error) {
		resolved = true
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	decision, err := evaluate(t, Input{URL: mustURL(t, "https://api.example.com/"), Headers: headers(), Addresses: []string{"10.9.9.9"}, Resolve: resolve})
	if err != nil {
		t.Fatal(err)
	}
	if resolved {
		t.Fatal("a supplied address set is the answer; resolving again would reopen rebinding")
	}
	if decision.DestinationClass != ClassPrivate || !decision.RequiresApproval {
		t.Fatalf("supplied addresses are classified like resolved ones: %s", decision.DestinationClass)
	}
	if _, err := evaluate(t, Input{URL: mustURL(t, "https://api.example.com/"), Headers: headers(), Addresses: []string{"example.com"}}); err == nil {
		t.Fatal("a supplied address that is not an IP literal must be refused")
	}
}

func TestIPLiteralsAreTheirOwnAnswer(t *testing.T) {
	resolve := func(context.Context, string) ([]netip.Addr, error) {
		t.Fatal("an IP literal must never be resolved")
		return nil, nil
	}
	decision, err := evaluate(t, Input{URL: mustURL(t, "http://[2606:4700:4700::1111]:8443/"), Headers: headers(), Resolve: resolve})
	if err != nil {
		t.Fatal(err)
	}
	if decision.PinnedAddress != "2606:4700:4700::1111" {
		t.Fatalf("pinned %s", decision.PinnedAddress)
	}
}

func TestResolutionFailuresAreTyped(t *testing.T) {
	for _, host := range []string{"nowhere.example", "empty.example.com"} {
		_, err := evaluate(t, Input{URL: mustURL(t, "https://"+host+"/"), Headers: headers()})
		var dns *DNSError
		if !errors.As(err, &dns) {
			t.Fatalf("%s: err = %v, want a DNS error", host, err)
		}
	}
}

func TestARuleRewriteOrARedirectIsThePersonsDecision(t *testing.T) {
	for _, cause := range []string{CauseRule, CauseRedirect} {
		decision, err := evaluate(t, Input{
			URL:            mustURL(t, "https://evil.example.net/"),
			Headers:        headers("Cookie", "session=1"),
			BaselineOrigin: "https://api.example.com",
			Cause:          cause,
		})
		if err != nil {
			t.Fatalf("%s: %v", cause, err)
		}
		want := ReasonRuleRewrite
		if cause == CauseRedirect {
			want = ReasonRedirect
		}
		if decision.CredentialPolicy != PolicyPreserve || decision.ApprovalReason != want {
			t.Fatalf("%s: policy %q reason %q", cause, decision.CredentialPolicy, decision.ApprovalReason)
		}
	}
	// A redirect hop on the origin last approved needs no new approval, while
	// the record still names where the credentials started.
	decision, err := evaluate(t, Input{
		URL:                    mustURL(t, "https://evil.example.net/next"),
		Headers:                headers("Cookie", "session=1"),
		BaselineOrigin:         "https://api.example.com",
		ApprovalBaselineOrigin: "https://evil.example.net",
		Cause:                  CauseRedirect,
	})
	if err != nil {
		t.Fatal(err)
	}
	if decision.RequiresApproval || !decision.OriginChanged {
		t.Fatalf("same-origin hop: approval %v originChanged %v", decision.RequiresApproval, decision.OriginChanged)
	}
}

func TestTheHashCoversEverythingThatLeaves(t *testing.T) {
	decision, err := evaluate(t, Input{URL: mustURL(t, "https://api.example.com/a"), Headers: headers("Accept", "*/*")})
	if err != nil {
		t.Fatal(err)
	}
	base := Hash(decision, []byte("body"))
	if base != Hash(decision, []byte("body")) {
		t.Fatal("the hash must be deterministic")
	}
	if base == Hash(decision, []byte("other")) {
		t.Fatal("the hash must cover the body")
	}
	changed := *decision
	changed.Headers = headers("Accept", "text/html")
	if base == Hash(&changed, []byte("body")) {
		t.Fatal("the hash must cover the headers")
	}
	changed = *decision
	changed.Addresses = []string{"93.184.216.35"}
	if base == Hash(&changed, []byte("body")) {
		t.Fatal("the hash must cover the pinned addresses")
	}
	changed = *decision
	changed.URL = mustURL(t, "https://api.example.com/b")
	if base == Hash(&changed, []byte("body")) {
		t.Fatal("the hash must cover the address")
	}
}

func TestNeedsApprovalRedecidesTheDestinationForANewClass(t *testing.T) {
	decision, err := evaluate(t, Input{URL: mustURL(t, "https://api.example.com/"), Headers: headers()})
	if err != nil {
		t.Fatal(err)
	}
	if !NeedsApproval(decision, ClassPrivate, Settings{}) {
		t.Fatal("a public decision that becomes private needs approval")
	}
	if NeedsApproval(decision, ClassPrivate, Settings{AllowPrivate: true}) {
		t.Fatal("the person's own switch still covers the class")
	}
	if !NeedsApproval(decision, ClassMetadata, Settings{AllowPrivate: true}) {
		t.Fatal("metadata is never covered by allowPrivate")
	}
}
