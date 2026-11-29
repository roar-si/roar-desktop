package control

import (
	"os"
	"path/filepath"
	"testing"
)

// TestSignerNameNamesAWindowsPublisher reads the publisher of a binary Windows
// ships catalog-signed (notepad.exe carries no embedded signature), and names
// nothing for an unsigned file.
func TestSignerNameNamesAWindowsPublisher(t *testing.T) {
	notepad := filepath.Join(os.Getenv("SystemRoot"), "System32", "notepad.exe")
	if _, err := os.Stat(notepad); err != nil {
		t.Skipf("notepad.exe is not present: %v", err)
	}
	got := SignerName(notepad)
	if got == "" {
		t.Fatal("notepad.exe has no signer")
	}
	t.Logf("notepad.exe is signed by %q", got)
	unsigned := filepath.Join(t.TempDir(), "plain.exe")
	if err := os.WriteFile(unsigned, []byte("MZ not a signed image"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := SignerName(unsigned); got != "" {
		t.Fatalf("an unsigned file is signed by %q", got)
	}
}

// TestSignerNameReadsAnEmbeddedSignature covers the embedded path with a
// binary that carries its own signature, when one is present.
func TestSignerNameReadsAnEmbeddedSignature(t *testing.T) {
	for _, candidate := range embeddedSignedCandidates() {
		if _, err := os.Stat(candidate); err != nil {
			continue
		}
		if verdict := verifyPeerExecutable(candidate); !verdict.Valid {
			continue
		}
		got := SignerName(candidate)
		if got == "" {
			t.Fatalf("%s carries a valid embedded signature but no signer was named", candidate)
		}
		t.Logf("%s is signed by %q", candidate, got)
		return
	}
	t.Skip("no embedded-signed binary was found to read")
}

func embeddedSignedCandidates() []string {
	root := os.Getenv("SystemRoot")
	return []string{
		filepath.Join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
		filepath.Join(root, "explorer.exe"),
		filepath.Join(root, "System32", "msiexec.exe"),
	}
}
