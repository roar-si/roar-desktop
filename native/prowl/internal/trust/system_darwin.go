//go:build darwin

package trust

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

// systemKeychain is the keychain every account on the machine reads roots
// from, with admin trust settings (`-d`) rather than one user's.
const systemKeychain = "/Library/Keychains/System.keychain"

// darwinStore is the System keychain with admin-domain trust settings: what
// Safari, Chrome and the system TLS stack consult on macOS.
type darwinStore struct {
	keychain string
	security string
}

func platformSystem() system {
	return darwinStore{keychain: systemKeychain, security: "/usr/bin/security"}
}

func (s darwinStore) name() string { return "System keychain (admin trust settings)" }

func (s darwinStore) add(ctx context.Context, certificate Certificate) (string, error) {
	path, cleanup, err := writeTemp(certificate.PEM)
	if err != nil {
		return "", err
	}
	defer cleanup()
	// -d: admin trust settings, which apply to every account. -r trustRoot:
	// trusted as a root for every policy.
	if _, err := s.run(ctx, "add-trusted-cert", "-d", "-r", "trustRoot", "-k", s.keychain, path); err != nil {
		return "", err
	}
	return "", nil
}

func (s darwinStore) remove(ctx context.Context, entry Entry) error {
	present, err := s.contains(ctx, entry)
	if err != nil {
		return err
	}
	if !present {
		return nil
	}
	// Clear the trust setting first, then delete the certificate by its exact
	// thumbprint; a name match could take someone else's certificate.
	if entry.Certificate != "" {
		path, cleanup, err := writeTemp([]byte(entry.Certificate))
		if err != nil {
			return err
		}
		defer cleanup()
		if _, err := s.run(ctx, "remove-trusted-cert", "-d", path); err != nil && !strings.Contains(err.Error(), "not found") {
			return err
		}
	}
	if _, err := s.run(ctx, "delete-certificate", "-Z", entry.Thumbprint, s.keychain); err != nil {
		return err
	}
	return nil
}

func (s darwinStore) contains(ctx context.Context, entry Entry) (bool, error) {
	output, err := s.run(ctx, "find-certificate", "-a", "-Z", "-c", AuthorityName, s.keychain)
	if err != nil {
		// find-certificate exits non-zero when nothing matches the name.
		if strings.Contains(err.Error(), "could not be found") {
			return false, nil
		}
		return false, err
	}
	return strings.Contains(strings.ToUpper(output), "SHA-1 HASH: "+strings.ToUpper(entry.Thumbprint)), nil
}

func (s darwinStore) run(ctx context.Context, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	output, err := exec.CommandContext(ctx, s.security, args...).CombinedOutput()
	text := strings.TrimSpace(string(output))
	if err != nil {
		return text, fmt.Errorf("trust: security %s: %w: %s", args[0], err, text)
	}
	return text, nil
}

// writeTemp writes a certificate for a tool that takes a path.
func writeTemp(data []byte) (string, func(), error) {
	file, err := os.CreateTemp("", "roar-ca-*.pem")
	if err != nil {
		return "", nil, fmt.Errorf("trust: creating a temporary file: %w", err)
	}
	name := file.Name()
	_, writeErr := file.Write(data)
	closeErr := file.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		_ = os.Remove(name)
		return "", nil, fmt.Errorf("trust: writing %s: %w", name, err)
	}
	return name, func() { _ = os.Remove(name) }, nil
}
