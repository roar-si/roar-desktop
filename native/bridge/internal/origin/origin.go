// Package origin decides whether Chrome may talk to this host. Chrome starts
// a native-messaging host with the connecting extension's origin as the last
// argument; the host accepts only origins listed in the native-messaging
// manifest that sits beside the host executable — the same list Chrome
// enforces, checked again here so a copied or renamed host binary is inert.
package origin

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// ErrRefused means the origin is missing, malformed, or not allowed.
var ErrRefused = errors.New("the connecting extension is not allowed to use this host")

// Manifest is the slice of a native-messaging manifest the host checks.
type Manifest struct {
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Path           string   `json:"path"`
	Type           string   `json:"type"`
	AllowedOrigins []string `json:"allowed_origins"`
}

// ManifestPath is the native-messaging manifest beside the host executable:
// Chrome's registry (or platform directory) points here, and the manifest's
// own `path` points back at the executable in the same folder.
func ManifestPath(executable string) string {
	return filepath.Join(filepath.Dir(executable), "app.roar.bridge.json")
}

// Load reads the manifest beside the executable.
func Load(executable string) (Manifest, error) {
	raw, err := os.ReadFile(ManifestPath(executable))
	if err != nil {
		return Manifest{}, ErrRefused
	}
	var manifest Manifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return Manifest{}, ErrRefused
	}
	return manifest, nil
}

// Valid reports whether an origin is shaped like an extension origin
// (`chrome-extension://<id>/`; Edge and Brave use the same scheme and shape).
func Valid(origin string) bool {
	const prefix = "chrome-extension://"
	if !strings.HasPrefix(origin, prefix) || !strings.HasSuffix(origin, "/") {
		return false
	}
	id := strings.TrimSuffix(strings.TrimPrefix(origin, prefix), "/")
	if len(id) != 32 {
		return false
	}
	for _, r := range id {
		if r < 'a' || r > 'p' {
			return false
		}
	}
	return true
}

// Allowed reports whether the connecting origin may use this host. An empty
// origin argument is refused: Chrome always passes one for native messaging.
func Allowed(manifest Manifest, origin string) bool {
	if !Valid(origin) {
		return false
	}
	for _, allowed := range manifest.AllowedOrigins {
		if allowed == origin {
			return true
		}
	}
	return false
}
