package discovery

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestDefaultPathPerOS(t *testing.T) {
	cases := []struct {
		goos               string
		home, appData, want string
	}{
		{"windows", `C:\Users\u`, `C:\Users\u\AppData\Roaming`, filepath.Join(`C:\Users\u\AppData\Roaming`, "Roar", "bridge.json")},
		{"darwin", "/Users/u", "", filepath.Join("/Users/u", "Library", "Application Support", "Roar", "bridge.json")},
		{"linux", "/home/u", "", filepath.Join("/home/u", ".config", "Roar", "bridge.json")},
		{"windows", `C:\Users\u`, "", ""},
	}
	for _, c := range cases {
		if got := DefaultPath(c.home, c.appData, c.goos); got != c.want {
			t.Errorf("DefaultPath(%s) = %q, want %q", c.goos, got, c.want)
		}
	}
}

func TestPathOverride(t *testing.T) {
	got := Path("/home/u", "", map[string]string{"ROAR_BRIDGE_CONFIG": `/tmp/bridge.json`}, "linux")
	if got != `/tmp/bridge.json` {
		t.Fatalf("Path = %q", got)
	}
}

func TestLoad(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "bridge.json")
	config := Config{Version: 1, Endpoint: `\\.\pipe\roar-bridge-x`, Token: "tok", PID: 42, AppVersion: "1.0.0"}
	raw, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := Load(path, map[string]string{})
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got.Endpoint != config.Endpoint || got.Token != config.Token || got.PID != 42 {
		t.Fatalf("Load came back wrong: %+v", got)
	}

	if _, err := Load(filepath.Join(dir, "missing.json"), map[string]string{}); err != ErrNotFound {
		t.Fatalf("a missing file returned %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "broken.json"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(filepath.Join(dir, "broken.json"), map[string]string{}); err != ErrNotFound {
		t.Fatalf("a malformed file returned %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "future.json"), []byte(`{"version":9,"endpoint":"x"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(filepath.Join(dir, "future.json"), map[string]string{}); err != ErrNotFound {
		t.Fatalf("a future version returned %v", err)
	}
}

func TestLoadEnvEndpoint(t *testing.T) {
	config, err := Load("", map[string]string{"ROAR_BRIDGE_ENDPOINT": "unix:/tmp/x.sock", "ROAR_BRIDGE_TOKEN": "t"})
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if config.Endpoint != "unix:/tmp/x.sock" || config.Token != "t" {
		t.Fatalf("env override not honoured: %+v", config)
	}
}
