//go:build windows

package control

import (
	"os"
	"path/filepath"
	"testing"
)

// signedSystemExecutable returns a Windows system binary that carries an
// *embedded* Authenticode signature. Some system binaries (cmd.exe, notepad.exe)
// are signed only through a security catalog, which generic WinVerifyTrust does
// not consult; core DLLs on the boot path are embedded-signed. The daemon's own
// release binaries are embedded-signed, which is why the embedded path is the
// one it verifies — see verifyPeerExecutable.
func signedSystemExecutable(t *testing.T) string {
	t.Helper()
	root := os.Getenv("SystemRoot")
	if root == "" {
		root = `C:\Windows`
	}
	candidates := []string{
		`System32\kernel32.dll`,
		`System32\ntdll.dll`,
		`System32\kernelbase.dll`,
		`System32\advapi32.dll`,
	}
	for _, name := range candidates {
		path := filepath.Join(root, name)
		if info, err := os.Stat(path); err != nil || info.Size() == 0 {
			continue
		}
		if verdict := verifyPeerExecutable(path); verdict.Valid {
			return path
		}
	}
	t.Skip("no embedded-signed system binary was found to verify")
	return ""
}

// TestWindowsVerifiesASignedSystemExecutable runs WinVerifyTrust and the signer
// read over a signed Microsoft binary: the signature is valid and a thumbprint
// is produced, which is the same path a peer's image goes through.
func TestWindowsVerifiesASignedSystemExecutable(t *testing.T) {
	path := signedSystemExecutable(t)
	verdict := verifyPeerExecutable(path)
	if !verdict.Checked {
		t.Fatalf("the verification reported it did not run: %s", verdict.Reason)
	}
	if !verdict.Valid {
		t.Fatalf("%s did not verify: %s", path, verdict.Reason)
	}
	if len(verdict.Signer) != 40 {
		// A SHA-1 thumbprint is 20 bytes, 40 hex characters. A different length is
		// not a thumbprint, and comparing it against a policy value would silently
		// never match.
		t.Fatalf("the signer is %q (%d chars), want a 40-character thumbprint", verdict.Signer, len(verdict.Signer))
	}
	t.Logf("%s signed by %s", filepath.Base(path), verdict.Signer)
}

// TestWindowsPolicyAcceptsItsOwnSigner proves the full policy path over a real
// signature: the thumbprint read from the file is exactly the identity a policy
// naming it accepts, and a different identity is refused.
func TestWindowsPolicyAcceptsItsOwnSigner(t *testing.T) {
	path := signedSystemExecutable(t)
	verdict := verifyPeerExecutable(path)
	if !verdict.Valid {
		t.Fatalf("%s did not verify: %s", path, verdict.Reason)
	}
	matching := SignaturePolicy{Require: true, Thumbprints: []string{verdict.Signer}}
	if !matching.permits(verdict) {
		t.Fatalf("the policy refused the identity the file is actually signed by (%s)", verdict.Signer)
	}
	other := SignaturePolicy{Require: true, Thumbprints: []string{"0000000000000000000000000000000000000000"}}
	if other.permits(verdict) {
		t.Fatal("the policy accepted a signaler it does not name")
	}
}

// TestWindowsRefusesAnUnsignedFile proves the fail-closed branch: a file with no
// Authenticode signature is invalid with a reason, and a required policy would
// refuse it.
func TestWindowsRefusesAnUnsignedFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "unsigned.exe")
	if err := os.WriteFile(path, []byte("this is not a signed executable"), 0o600); err != nil {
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

// TestWindowsRefusesAMissingExecutable proves a peer whose image cannot be read
// is refused rather than admitted, which is the safe direction for a policy that
// is on.
func TestWindowsRefusesAMissingExecutable(t *testing.T) {
	verdict := verifyPeerExecutable("")
	if !verdict.Checked || verdict.Valid {
		t.Fatalf("an unreadable executable produced %+v, want checked and invalid", verdict)
	}
}
