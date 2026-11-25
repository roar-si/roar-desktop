//go:build !windows

package main

import (
	"os"
	"testing"

	"roar.app/prowl/internal/control"
)

// applyTestPeer admits this test process to the endpoint it creates, the way the
// installer admits the app's account.
func applyTestPeer(_ *testing.T, config *runConfig) {
	config.PeerUIDs = []uint32{uint32(os.Getuid())}
	config.PeerGIDs = []uint32{uint32(os.Getgid())}
}

// writeTestToken puts a real token where the daemon will look for it and
// returns it, so the test authenticates with the value the daemon loaded.
//
// It writes 0600 rather than the installer's 0640 root-owned form because
// handing a file to root:group needs root, and this test also has to run as an
// ordinary user. 0600 is a shape LoadToken accepts, and the installer's own
// ownership rules are covered by install's tests rather than pretended here.
func writeTestToken(t *testing.T, path string) string {
	t.Helper()
	token, err := control.GenerateToken()
	if err != nil {
		t.Fatalf("generating a token: %v", err)
	}
	// The umask can only clear bits, so this cannot come out wider than 0600.
	if err := os.WriteFile(path, []byte(token+"\n"), 0o600); err != nil {
		t.Fatalf("writing the token: %v", err)
	}
	return token
}
