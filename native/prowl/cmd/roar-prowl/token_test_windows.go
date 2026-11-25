//go:build windows

package main

import (
	"os"
	"testing"

	"golang.org/x/sys/windows"

	"roar.app/prowl/internal/control"
)

// applyTestPeer admits this test process to the pipe it creates. The pipe's ACL
// is expressed in SIDs, so the account is named by the SID the process runs as.
func applyTestPeer(t *testing.T, config *runConfig) {
	t.Helper()
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatalf("reading the test process's account: %v", err)
	}
	config.PeerAccounts = []string{user.User.Sid.String()}
}

// writeTestToken puts a real token where the daemon will look for it and
// returns it, so the test authenticates with the value the daemon loaded.
func writeTestToken(t *testing.T, path string) string {
	t.Helper()
	token, err := control.GenerateToken()
	if err != nil {
		t.Fatalf("generating a token: %v", err)
	}
	// WriteToken creates the file 0640, but Windows has no POSIX owner bit, so a
	// second CI run under the same account finds a file that is not writable and
	// should be. Remove it first: this is the daemon's own state directory.
	_ = os.Remove(path)
	if err := control.WriteToken(path, token); err != nil {
		t.Fatalf("writing the token: %v", err)
	}
	return token
}
