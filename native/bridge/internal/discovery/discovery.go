// Package discovery finds the file Roar writes so its bridge can be found:
// `<userData>/bridge.json`, which names the pipe or socket Roar listens on and
// the token that authenticates the host. Chrome launches the host with the
// user's environment, so the path is derived from the well-known user data
// folder of the app, with overrides for tests.
package discovery

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

// Config is what Roar records about its listener.
type Config struct {
	// Version guards against a layout change; the host requires 1.
	Version int `json:"version"`
	// Endpoint is a Windows named pipe (`\\.\pipe\…`) or a Unix socket path.
	Endpoint string `json:"endpoint"`
	// Token authenticates the handshake; it is not sent to the extension.
	Token string `json:"token"`
	// PID is the Roar process that wrote the file (diagnostics only).
	PID int `json:"pid,omitempty"`
	// AppVersion is the Roar version that wrote the file (diagnostics only).
	AppVersion string `json:"appVersion,omitempty"`
}

// ErrNotFound means no discovery file exists where Roar would have written it.
var ErrNotFound = errors.New("Roar has not published its bridge yet")

// DefaultPath is where Roar's discovery file lives on this machine. Electron's
// default user data folder is `%APPDATA%\<name>` on Windows, `~/Library/
// Application Support/<name>` on macOS, and `~/.config/<name>` elsewhere.
func DefaultPath(home, appData string, goos string) string {
	switch goos {
	case "windows":
		if appData == "" {
			return ""
		}
		return filepath.Join(appData, "Roar", "bridge.json")
	case "darwin":
		if home == "" {
			return ""
		}
		return filepath.Join(home, "Library", "Application Support", "Roar", "bridge.json")
	default:
		if home == "" {
			return ""
		}
		return filepath.Join(home, ".config", "Roar", "bridge.json")
	}
}

// Path returns the discovery file to read: $ROAR_BRIDGE_CONFIG when set
// (tests, portable setups), otherwise DefaultPath.
func Path(home, appData string, env map[string]string, goos string) string {
	if override := env["ROAR_BRIDGE_CONFIG"]; override != "" {
		return override
	}
	return DefaultPath(home, appData, goos)
}

// Load reads and validates the discovery file. An empty or malformed file is
// reported as not found: the host treats both the same way.
func Load(path string, env map[string]string) (Config, error) {
	if endpoint := env["ROAR_BRIDGE_ENDPOINT"]; endpoint != "" {
		return Config{Version: 1, Endpoint: endpoint, Token: env["ROAR_BRIDGE_TOKEN"]}, nil
	}
	if path == "" {
		return Config{}, ErrNotFound
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return Config{}, ErrNotFound
	}
	var config Config
	if err := json.Unmarshal(raw, &config); err != nil {
		return Config{}, ErrNotFound
	}
	if config.Version != 1 || config.Endpoint == "" {
		return Config{}, ErrNotFound
	}
	return config, nil
}
