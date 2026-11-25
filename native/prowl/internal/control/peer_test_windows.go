//go:build windows

package control

import (
	"fmt"
	"os"
	"testing"

	"golang.org/x/sys/windows"
)

// testPeer is the policy that admits the account running the test. The test
// process is its own peer, so its token's user SID is exactly what the pipe's
// ACL must grant.
func testPeer(t *testing.T) (PeerPolicy, func()) {
	t.Helper()
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatalf("reading the test process's account: %v", err)
	}
	return PeerPolicy{AllowedAccounts: []string{user.User.Sid.String()}}, func() {}
}

// testEndpoint returns a pipe name unique to this test process. A named pipe is
// created by nothing but the daemon, so a fresh name is how a test gets an
// endpoint that is genuinely absent.
func testEndpoint(t *testing.T) string {
	t.Helper()
	return fmt.Sprintf(`\\.\pipe\roar-prowl-test-%d-%p`, os.Getpid(), t)
}
