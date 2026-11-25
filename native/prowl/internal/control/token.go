package control

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"strings"
)

// TokenBytes is the entropy of a per-install token. The installer generates
// one and both peers read it from a file only their group can open; the token
// is the second half of the channel's authentication, after the operating
// system's own access control on the pipe or socket.
const TokenBytes = 32

// ErrTokenUnavailable means the daemon could not read its token. It is fatal
// for the control channel rather than a reason to run unauthenticated: without
// a token there is nothing distinguishing Roar's app from any other process
// that can open the endpoint.
var ErrTokenUnavailable = errors.New("control: the install token is unavailable")

// GenerateToken returns a fresh token as the text the installer writes.
func GenerateToken() (string, error) {
	raw := make([]byte, TokenBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("control: generating a token: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

// LoadToken reads the token file. It refuses a file that is readable or
// writable by anyone outside the daemon's group, because a world-readable
// token is not a secret and would make the channel's authentication a formality.
func LoadToken(path string) ([]byte, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("%w: %s: %v", ErrTokenUnavailable, path, err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("%w: %s is a directory", ErrTokenUnavailable, path)
	}
	if err := checkTokenPermissions(path, info); err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("%w: %s: %v", ErrTokenUnavailable, path, err)
	}
	token := []byte(strings.TrimSpace(string(raw)))
	if len(token) < TokenBytes || len(token) > 512 {
		return nil, fmt.Errorf("%w: %s does not hold a token", ErrTokenUnavailable, path)
	}
	return token, nil
}

// WriteToken creates the token file with owner-and-group access only. It is
// used by `roar-prowl install` and by the installer's generated commands.
func WriteToken(path string, token string) error {
	if len(token) < TokenBytes {
		return errors.New("control: refusing to write a token that short")
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o640)
	if err != nil {
		return fmt.Errorf("control: writing the token: %w", err)
	}
	if _, err := file.WriteString(token + "\n"); err != nil {
		file.Close()
		return fmt.Errorf("control: writing the token: %w", err)
	}
	if err := file.Sync(); err != nil {
		file.Close()
		return fmt.Errorf("control: writing the token: %w", err)
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("control: writing the token: %w", err)
	}
	return os.Chmod(path, 0o640)
}

// TokenSet compares a presented token against the install's token in constant
// time, so a peer cannot learn its prefix from timing.
type TokenSet struct {
	want []byte
}

// NewTokenSet wraps the token the daemon was started with.
func NewTokenSet(token []byte) *TokenSet {
	copied := make([]byte, len(token))
	copy(copied, token)
	return &TokenSet{want: copied}
}

// Verify reports whether presented matches the install token.
func (t *TokenSet) Verify(presented string) bool {
	if t == nil || len(t.want) == 0 {
		return false
	}
	got := []byte(presented)
	if len(got) != len(t.want) {
		// Still compare a same-length buffer so a length difference does not
		// short-circuit faster than a mismatch does.
		compensate := make([]byte, len(t.want))
		copy(compensate, got)
		subtle.ConstantTimeCompare(compensate, t.want)
		return false
	}
	return subtle.ConstantTimeCompare(got, t.want) == 1
}

// Empty reports whether the set was built without a token, which means the
// server must refuse to start rather than accept everyone.
func (t *TokenSet) Empty() bool {
	return t == nil || len(t.want) == 0
}
