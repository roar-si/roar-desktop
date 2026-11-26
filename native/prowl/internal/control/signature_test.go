package control

import (
	"errors"
	"testing"
)

// TestSignaturePolicyOffRecordsNothing is the development-build default: no
// identity, no check, and the peer is admitted on its ACL and token alone.
func TestSignaturePolicyOffRecordsNothing(t *testing.T) {
	peer := Peer{PID: 42, Executable: "/opt/roar/roar"}
	out, err := enforceSignature(SignaturePolicy{}, peer)
	if err != nil {
		t.Fatalf("a policy that is off refused a peer: %v", err)
	}
	if out.Signature.Checked {
		t.Fatal("a policy that is off claimed to have checked a signature")
	}
}

// TestSignaturePolicyPermitsRecordsTheVerdict proves an enabled policy records
// what it found on the peer, so the audit trail says the executable was verified.
func TestSignaturePolicyPermitsRecordsTheVerdict(t *testing.T) {
	policy := SignaturePolicy{Require: true, Thumbprints: []string{"ABCDEF0123"}}
	verdict := SignatureVerdict{Checked: true, Valid: true, Signer: "abcdef0123"}
	if !policy.permits(verdict) {
		t.Fatal("a matching thumbprint was refused (comparison must ignore case)")
	}
	if policy.permits(SignatureVerdict{Checked: true, Valid: true, Signer: "other"}) {
		t.Fatal("a verdict signed by another identity was permitted")
	}
	if policy.permits(SignatureVerdict{Checked: true, Valid: false}) {
		t.Fatal("an invalid signature was permitted")
	}
}

// TestSignaturePolicyEmptyIdentityListAcceptsAnyValidSignature pins the meaning
// of "require a signature, from anyone our platform trusts".
func TestSignaturePolicyEmptyIdentityListAcceptsAnyValidSignature(t *testing.T) {
	policy := SignaturePolicy{Require: true}
	if !policy.permits(SignatureVerdict{Checked: true, Valid: true, Signer: "anything"}) {
		t.Fatal("an empty identity list refused a valid signature")
	}
	if policy.permits(SignatureVerdict{Checked: true, Valid: false}) {
		t.Fatal("an empty identity list admitted an invalid signature")
	}
}

// TestSignaturePolicyRefusesWhenVerificationWasNotPossible is the fail-closed
// case: a policy that is on, on a platform that cannot verify, refuses rather
// than admitting a peer it could not check.
func TestSignaturePolicyRefusesWhenVerificationWasNotPossible(t *testing.T) {
	if _, err := enforceSignature(SignaturePolicy{Require: true}, Peer{Executable: ""}); err == nil {
		t.Fatal("a required policy admitted a peer whose signature was not checked")
	} else if !errors.Is(err, ErrPeerRejected) {
		t.Fatalf("the refusal is not ErrPeerRejected: %v", err)
	}
}

// TestPeerSignatureCheckNeededOnlyWhenRequired pins that resolving an executable
// is skipped when no policy will use it.
func TestPeerSignatureCheckNeededOnlyWhenRequired(t *testing.T) {
	if peerSignatureCheckNeeded(SignaturePolicy{}) {
		t.Fatal("a policy that is off asked for the peer's executable")
	}
	if !peerSignatureCheckNeeded(SignaturePolicy{Require: true}) {
		t.Fatal("a required policy did not ask for the peer's executable")
	}
}
