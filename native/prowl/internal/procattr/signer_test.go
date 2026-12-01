package procattr

import (
	"sync/atomic"
	"testing"
	"time"
)

// TestSignersCheckEachPathOnceInTheBackground pins the cache's contract: the
// first ask never waits for the check, later asks get the answer, and a path
// is checked once however often it is asked about.
func TestSignersCheckEachPathOnceInTheBackground(t *testing.T) {
	var checks atomic.Int32
	release := make(chan struct{})
	signers := NewSigners(func(path string) string {
		checks.Add(1)
		<-release
		if path == "/signed" {
			return "Example Inc"
		}
		return ""
	})
	if got := signers.Signer("/signed"); got != "" {
		t.Fatalf("the first ask answered %q before the check ran", got)
	}
	if got := signers.Signer("/signed"); got != "" {
		t.Fatalf("an ask during the check answered %q", got)
	}
	close(release)
	deadline := time.Now().Add(5 * time.Second)
	for signers.Signer("/signed") != "Example Inc" {
		if time.Now().After(deadline) {
			t.Fatal("the signer never arrived")
		}
		time.Sleep(5 * time.Millisecond)
	}
	signers.Signer("/unsigned")
	for {
		signers.mu.Lock()
		_, done := signers.known["/unsigned"]
		signers.mu.Unlock()
		if done {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the unsigned path was never checked")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if got := signers.Signer("/unsigned"); got != "" {
		t.Fatalf("an unsigned file is signed by %q", got)
	}
	if n := checks.Load(); n != 2 {
		t.Fatalf("%d checks ran for two paths", n)
	}
}

// TestNilSignersRecordNothing covers a resolver built without a signer.
func TestNilSignersRecordNothing(t *testing.T) {
	var signers *Signers
	if got := signers.Signer("/anything"); got != "" {
		t.Fatalf("a nil cache answered %q", got)
	}
}
