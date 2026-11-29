//go:build linux

package trust

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// linuxStore is the system CA bundle: a directory of anchor files the
// distribution's tool compiles into the bundle OpenSSL, GnuTLS, curl, Go and
// Python read. Chromium and Firefox on Linux read NSS databases instead, which
// the control plane's per-user trust covers.
type linuxStore struct {
	// dir is the anchors directory.
	dir string
	// refresh rebuilds the bundle from the anchors.
	refresh []string
	label   string
}

// linuxLayout is one distribution family's anchors directory and refresh tool.
type linuxLayout struct {
	dir     string
	refresh []string
	label   string
}

// linuxLayouts are tried in order; the first whose directory's parent exists
// and whose tool is installed is the machine's.
var linuxLayouts = []linuxLayout{
	// Debian, Ubuntu and derivatives.
	{dir: "/usr/local/share/ca-certificates", refresh: []string{"update-ca-certificates"}, label: "ca-certificates (/usr/local/share/ca-certificates)"},
	// Fedora, RHEL, CentOS, Amazon Linux.
	{dir: "/etc/pki/ca-trust/source/anchors", refresh: []string{"update-ca-trust", "extract"}, label: "ca-trust (/etc/pki/ca-trust/source/anchors)"},
	// openSUSE.
	{dir: "/etc/pki/trust/anchors", refresh: []string{"update-ca-certificates"}, label: "ca-certificates (/etc/pki/trust/anchors)"},
	// Arch and derivatives.
	{dir: "/etc/ca-certificates/trust-source/anchors", refresh: []string{"trust", "extract-compat"}, label: "p11-kit (/etc/ca-certificates/trust-source/anchors)"},
}

func platformSystem() system {
	for _, layout := range linuxLayouts {
		if _, err := os.Stat(filepath.Dir(layout.dir)); err != nil {
			continue
		}
		if _, err := exec.LookPath(layout.refresh[0]); err != nil {
			continue
		}
		return linuxStore{dir: layout.dir, refresh: layout.refresh, label: layout.label}
	}
	return unsupportedStore{reason: "no supported system CA layout was found (ca-certificates, ca-trust or p11-kit)"}
}

func (s linuxStore) name() string { return s.label }

// locationFor names the anchor file. The fingerprint makes it unique and makes
// it Roar's: removal touches only files this package names.
func (s linuxStore) locationFor(fingerprint string) string {
	short := fingerprint
	if len(short) > 16 {
		short = short[:16]
	}
	return filepath.Join(s.dir, "roar-network-ca-"+short+".crt")
}

func (s linuxStore) add(ctx context.Context, certificate Certificate) (string, error) {
	if err := os.MkdirAll(s.dir, 0o755); err != nil {
		return "", fmt.Errorf("trust: creating %s: %w", s.dir, err)
	}
	location := s.locationFor(certificate.Fingerprint)
	temp := location + ".tmp"
	if err := os.WriteFile(temp, certificate.PEM, 0o644); err != nil {
		return "", fmt.Errorf("trust: writing %s: %w", temp, err)
	}
	if err := os.Rename(temp, location); err != nil {
		_ = os.Remove(temp)
		return "", fmt.Errorf("trust: placing %s: %w", location, err)
	}
	if err := s.rebuild(ctx); err != nil {
		_ = os.Remove(location)
		_ = s.rebuild(ctx)
		return "", err
	}
	return location, nil
}

func (s linuxStore) remove(ctx context.Context, entry Entry) error {
	location := entry.Location
	if location == "" {
		location = s.locationFor(entry.Fingerprint)
	}
	// Only a file this package named is ever removed: a record edited to point
	// elsewhere must not delete an arbitrary file as root.
	if filepath.Dir(location) != s.dir || !strings.HasPrefix(filepath.Base(location), "roar-network-ca-") {
		return fmt.Errorf("trust: refusing to remove %s, which is not a Roar anchor in %s", location, s.dir)
	}
	if err := os.Remove(location); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("trust: removing %s: %w", location, err)
	}
	return s.rebuild(ctx)
}

func (s linuxStore) contains(_ context.Context, entry Entry) (bool, error) {
	location := entry.Location
	if location == "" {
		location = s.locationFor(entry.Fingerprint)
	}
	data, err := os.ReadFile(location)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("trust: reading %s: %w", location, err)
	}
	parsed, err := Parse(bytes.TrimSpace(data))
	if err != nil {
		return false, nil
	}
	return parsed.Fingerprint == entry.Fingerprint, nil
}

// rebuild runs the distribution's tool. Its output is reported on failure,
// because "the bundle did not rebuild" is useless without the tool's reason.
func (s linuxStore) rebuild(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	output, err := exec.CommandContext(ctx, s.refresh[0], s.refresh[1:]...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("trust: %s failed: %w: %s", strings.Join(s.refresh, " "), err, strings.TrimSpace(string(output)))
	}
	return nil
}
