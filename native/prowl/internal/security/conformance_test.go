package security

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// corpus is tests/fixtures/send-policy.json, the one description of the send
// boundary's classifications that the control plane's tests read too. The
// daemon and the control plane must agree on every entry, or a destination
// the service would refuse could be one the daemon reaches.
type corpus struct {
	Addresses         [][2]string       `json:"addresses"`
	CredentialHeaders []json.RawMessage `json:"credentialHeaders"`
	Allowlist         []json.RawMessage `json:"allowlist"`
}

func loadCorpus(t *testing.T) corpus {
	t.Helper()
	path := filepath.Join("..", "..", "..", "..", "tests", "fixtures", "send-policy.json")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading the shared corpus: %v", err)
	}
	var parsed corpus
	if err := json.Unmarshal(data, &parsed); err != nil {
		t.Fatalf("parsing the shared corpus: %v", err)
	}
	if len(parsed.Addresses) == 0 || len(parsed.CredentialHeaders) == 0 || len(parsed.Allowlist) == 0 {
		t.Fatal("the shared corpus is missing a section")
	}
	return parsed
}

func TestClassificationMatchesTheSharedCorpus(t *testing.T) {
	for _, entry := range loadCorpus(t).Addresses {
		if got := ClassifyAddress(entry[0]); got != entry[1] {
			t.Errorf("ClassifyAddress(%q) = %s, want %s", entry[0], got, entry[1])
		}
	}
}

func TestCredentialHeadersMatchTheSharedCorpus(t *testing.T) {
	for _, raw := range loadCorpus(t).CredentialHeaders {
		var entry []json.RawMessage
		if err := json.Unmarshal(raw, &entry); err != nil || len(entry) != 2 {
			t.Fatalf("malformed credential entry %s", raw)
		}
		var name string
		var want bool
		_ = json.Unmarshal(entry[0], &name)
		_ = json.Unmarshal(entry[1], &want)
		if got := IsCredentialHeader(name); got != want {
			t.Errorf("IsCredentialHeader(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestAllowlistMatchesTheSharedCorpus(t *testing.T) {
	for _, raw := range loadCorpus(t).Allowlist {
		var entry []json.RawMessage
		if err := json.Unmarshal(raw, &entry); err != nil || len(entry) != 3 {
			t.Fatalf("malformed allowlist entry %s", raw)
		}
		var host string
		var list []string
		var want bool
		_ = json.Unmarshal(entry[0], &host)
		_ = json.Unmarshal(entry[1], &list)
		_ = json.Unmarshal(entry[2], &want)
		if got := IsAllowlistedHost(host, list); got != want {
			t.Errorf("IsAllowlistedHost(%q, %q) = %v, want %v", host, list, got, want)
		}
	}
}

func TestWorstClassIsNeverPublicForAnEmptySet(t *testing.T) {
	if got := WorstClass(nil); got != ClassReserved {
		t.Fatalf("WorstClass(nil) = %s, want reserved", got)
	}
	if got := WorstClass([]string{"8.8.8.8", "10.0.0.1", "1.1.1.1"}); got != ClassPrivate {
		t.Fatalf("one private answer among public ones must make the set private, got %s", got)
	}
	if got := Rank("not-a-class"); got != Rank(ClassMetadata) {
		t.Fatalf("an unknown class must rank as the most sensitive, got %d", got)
	}
}
