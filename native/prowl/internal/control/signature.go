package control

import (
	"fmt"
	"strings"
)

// This file holds the platform-independent half of executable-signature
// enforcement. The platform half — how a signature is actually verified — lives
// in signature_windows.go, signature_darwin.go and signature_other.go, so the
// policy and its refusals are one implementation while the mechanism is the
// operating system's.

// equalFoldTrim compares two identities ignoring case and surrounding space.
// Thumbprints are hexadecimal and case is not significant; a TeamIdentifier is
// case-sensitive in principle, but comparing case-insensitively is the safer
// direction for a value an operator pastes from a signing tool.
func equalFoldTrim(a, b string) bool {
	return strings.EqualFold(strings.TrimSpace(a), strings.TrimSpace(b))
}

// enforceSignature applies the endpoint's signature policy to an accepted peer.
// It records the verdict on the peer for the audit trail and refuses the
// connection when the policy requires a signature the executable does not carry.
//
// A policy that is off records nothing: an unsigned development build has no
// identity to compare against, and pretending to check would be worse than
// saying so.
func enforceSignature(policy SignaturePolicy, peer Peer) (Peer, error) {
	if !policy.enabled() {
		return peer, nil
	}
	verdict := verifyPeerExecutable(peer.Executable)
	peer.Signature = verdict
	if !verdict.Checked {
		reason := verdict.Reason
		if reason == "" {
			reason = "the executable's signature could not be verified"
		}
		return peer, fmt.Errorf("%w: %s", ErrPeerRejected, reason)
	}
	if !policy.permits(verdict) {
		reason := verdict.Reason
		if reason == "" {
			reason = fmt.Sprintf("the executable is signed by %q, which is not an identity this daemon accepts", verdict.Signer)
		}
		return peer, fmt.Errorf("%w: %s", ErrPeerRejected, reason)
	}
	return peer, nil
}

// peerSignatureCheckNeeded reports whether a connection needs its executable
// resolved at all. Reading a process's executable is measurable work, so it is
// done only when a policy will use the answer.
func peerSignatureCheckNeeded(policy SignaturePolicy) bool { return policy.enabled() }
