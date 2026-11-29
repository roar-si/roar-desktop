//go:build !windows && !darwin

package control

// verifyPeerExecutable reports that this platform has no code-signing identity
// the daemon can check. Linux packages are signed as packages, not per
// executable, so there is nothing here to verify; a policy that requires a
// signature therefore refuses every peer rather than admitting one it cannot
// check.
func verifyPeerExecutable(string) SignatureVerdict {
	return SignatureVerdict{
		Checked: false,
		Reason:  "this platform has no per-executable code signature for the daemon to verify",
	}
}

// SignerName is always "" here: an ELF executable carries no code signature
// to name. Linux packages are signed as packages, which says who shipped the
// package, not which file is running.
func SignerName(string) string { return "" }
