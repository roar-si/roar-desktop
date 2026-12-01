//go:build darwin

package control

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// signatureCommandTimeout bounds one codesign invocation. Verification runs as a
// connection is admitted, so it must not be able to stall the accept loop.
const signatureCommandTimeout = 3 * time.Second

// verifyPeerExecutable asks the platform's own code-signing tool whether the
// peer executable carries a signature macOS accepts, and reads the signing team.
//
// Security.framework's SecStaticCodeCheckValidity would answer the same
// question inside the process, but it is a C library and this module keeps cgo
// out of every package that must cross-build (see docs/status.md §4E). `codesign`
// is the supported command-line front end to that same check, and it is what an
// operator would run by hand; the resolver above this cannot tell the
// difference.
func verifyPeerExecutable(path string) SignatureVerdict {
	if strings.TrimSpace(path) == "" {
		return SignatureVerdict{Checked: true, Reason: "the connecting process's executable path could not be read"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), signatureCommandTimeout)
	defer cancel()
	// --strict also validates the sealed resources, so a binary whose code is
	// signed but whose bundle was altered is refused.
	if err := exec.CommandContext(ctx, "codesign", "--verify", "--strict", path).Run(); err != nil {
		if errors.Is(err, exec.ErrNotFound) {
			return SignatureVerdict{Checked: false, Reason: "codesign is not installed, so the executable's signature cannot be verified"}
		}
		return SignatureVerdict{Checked: true, Reason: fmt.Sprintf("codesign refused %s: %v", path, err)}
	}
	team, err := signingTeam(path, ctx)
	if err != nil {
		return SignatureVerdict{Checked: true, Valid: true, Reason: "the signature is valid, but its signing team could not be read: " + err.Error()}
	}
	return SignatureVerdict{Checked: true, Valid: true, Signer: team}
}

// signingTeam reads the TeamIdentifier codesign reports. The identifier is what
// a policy names, because it identifies the developer account that owns the
// signing certificate rather than a certificate instance that can be rotated.
func signingTeam(path string, ctx context.Context) (string, error) {
	output, err := exec.CommandContext(ctx, "codesign", "-d", "--verbose=4", path).CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("codesign -d: %w", err)
	}
	for _, line := range strings.Split(string(output), "\n") {
		key, value, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok {
			continue
		}
		if key == "TeamIdentifier" && value != "" && value != "not set" {
			return value, nil
		}
	}
	return "", errors.New("the signature names no TeamIdentifier")
}

// SignerName names the authority whose valid signature an executable carries
// — the signing certificate's name codesign reports first, such as
// "Developer ID Application: Example Inc (ABCDE12345)" — or "" for an
// unsigned or invalidly signed file. It is what process attribution records
// as a process's signer.
func SignerName(path string) string {
	if strings.TrimSpace(path) == "" {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), signatureCommandTimeout)
	defer cancel()
	if err := exec.CommandContext(ctx, "codesign", "--verify", path).Run(); err != nil {
		return ""
	}
	output, err := exec.CommandContext(ctx, "codesign", "-d", "--verbose=2", path).CombinedOutput()
	if err != nil {
		return ""
	}
	return authorityOf(string(output))
}

// authorityOf reads the first Authority line of `codesign -d --verbose=2`.
func authorityOf(output string) string {
	for _, line := range strings.Split(output, "\n") {
		key, value, ok := strings.Cut(strings.TrimSpace(line), "=")
		if ok && key == "Authority" && strings.TrimSpace(value) != "" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}
