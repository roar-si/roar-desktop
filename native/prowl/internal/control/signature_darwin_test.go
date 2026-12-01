//go:build darwin

package control

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// signedSystemExecutable returns a binary macOS has signed with a Developer ID
// or a platform identity, so verifyPeerExecutable has a real signature to check.
// The test binary's own image is a good candidate (the Go toolchain ad-hoc signs
// it), but an ad-hoc signature has no TeamIdentifier; a system binary signed by
// Apple is the shape the daemon's peers will have.
func signedSystemExecutable(t *testing.T) string {
	t.Helper()
	for _, path := range []string{
		"/usr/bin/true",
		"/bin/ls",
		"/usr/bin/ssh",
		"/usr/sbin/networksetup",
	} {
		if info, err := os.Stat(path); err != nil || info.Size() == 0 {
			continue
		}
		if err := exec.Command("codesign", "--verify", "--strict", path).Run(); err == nil {
			return path
		}
	}
	t.Skip("no codesign-verified system binary was found")
	return ""
}

// TestDarwinVerifiesASignedSystemExecutable runs codesign and the team read over
// a real system binary: the signature verifies, which is the path a peer's image
// goes through.
func TestDarwinVerifiesASignedSystemExecutable(t *testing.T) {
	if _, err := exec.LookPath("codesign"); err != nil {
		t.Skip("codesign is not installed on this machine")
	}
	path := signedSystemExecutable(t)
	verdict := verifyPeerExecutable(path)
	if !verdict.Checked {
		t.Fatalf("the verification reported it did not run: %s", verdict.Reason)
	}
	if !verdict.Valid {
		t.Fatalf("%s did not verify: %s", path, verdict.Reason)
	}
	// Apple's own system binaries carry a TeamIdentifier; a third-party or ad-hoc
	// signature may not, and that is reported as a valid signature with no team,
	// which a policy naming a team then refuses.
	t.Logf("%s verified; team %q", filepath.Base(path), verdict.Signer)
}

// TestDarwinRefusesAnUnsignedFile proves the fail-closed branch: a file with no
// code signature is invalid with a reason, and a required policy would refuse
// it.
func TestDarwinRefusesAnUnsignedFile(t *testing.T) {
	if _, err := exec.LookPath("codesign"); err != nil {
		t.Skip("codesign is not installed on this machine")
	}
	path := filepath.Join(t.TempDir(), "unsigned")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"), 0o600); err != nil {
		t.Fatalf("writing the unsigned file: %v", err)
	}
	verdict := verifyPeerExecutable(path)
	if !verdict.Checked {
		t.Fatalf("the verification reported it did not run: %s", verdict.Reason)
	}
	if verdict.Valid {
		t.Fatal("an unsigned file was reported as validly signed")
	}
	if verdict.Reason == "" {
		t.Fatal("an invalid verdict carried no reason to show a support report")
	}
}
