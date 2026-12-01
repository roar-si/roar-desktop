package origin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const manifest = `{"name":"app.roar.bridge","description":"Roar","path":"roar-bridge.exe","type":"stdio","allowed_origins":["chrome-extension://abcdefghijklmnopabcdefghijklmnop/"]}`

func writeManifest(t *testing.T, dir, body string) string {
	t.Helper()
	path := filepath.Join(dir, "app.roar.bridge.json")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return filepath.Join(dir, "roar-bridge.exe")
}

func TestAllowed(t *testing.T) {
	dir := t.TempDir()
	executable := writeManifest(t, dir, manifest)
	loaded, err := Load(executable)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	good := "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
	if !Allowed(loaded, good) {
		t.Fatal("the allowed origin was refused")
	}
	for _, bad := range []string{
		"",
		good[:len(good)-1],
		"chrome-extension://bcdefghijklmnopabcdefghijklmnopqrstuv/", // right shape, wrong id
		"chrome-extension://ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP/",      // uppercase ids do not exist
		"https://example.com/",
	} {
		if Allowed(loaded, bad) {
			t.Fatalf("a disallowed origin was accepted: %q", bad)
		}
	}
}

func TestLoadMissingManifest(t *testing.T) {
	if _, err := Load(filepath.Join(t.TempDir(), "nowhere.exe")); err == nil {
		t.Fatal("a missing manifest was accepted")
	}
}

func TestValidShapes(t *testing.T) {
	ids := []string{
		strings.Repeat("a", 32),
		strings.Repeat("p", 32),
	}
	for _, id := range ids {
		if !Valid("chrome-extension://" + id + "/") {
			t.Fatalf("a valid origin was refused: %s", id)
		}
	}
	for _, bad := range []string{"chrome-extension://short/", "chrome-extension://" + strings.Repeat("q", 32) + "/", "chrome-extension://" + strings.Repeat("a", 32)} {
		if Valid(bad) {
			t.Fatalf("an invalid origin was accepted: %s", bad)
		}
	}
	if !json.Valid([]byte(manifest)) {
		t.Fatal("the test manifest is not valid JSON")
	}
}
