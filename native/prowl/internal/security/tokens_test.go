package security

import (
	"errors"
	"sync"
	"testing"
	"time"
)

type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

func TestATokenIsValidOnceForItsPlanAndHash(t *testing.T) {
	authority := NewAuthority(nil)
	token, expires, err := authority.Mint("plan_1", "hash_1")
	if err != nil {
		t.Fatal(err)
	}
	if time.Until(expires) > TokenTTL || time.Until(expires) < TokenTTL-time.Second {
		t.Fatalf("expiry %v is not the TTL", time.Until(expires))
	}
	if err := authority.Spend(token, "plan_1", "hash_1"); err != nil {
		t.Fatalf("the first spend must succeed: %v", err)
	}
	if err := authority.Spend(token, "plan_1", "hash_1"); !errors.Is(err, ErrTokenUnknown) {
		t.Fatalf("a spent token must be refused, got %v", err)
	}
}

func TestATokenIsSpentEvenWhenItDoesNotMatch(t *testing.T) {
	authority := NewAuthority(nil)
	for _, wrong := range [][2]string{{"plan_2", "hash_1"}, {"plan_1", "hash_2"}} {
		token, _, err := authority.Mint("plan_1", "hash_1")
		if err != nil {
			t.Fatal(err)
		}
		if err := authority.Spend(token, wrong[0], wrong[1]); !errors.Is(err, ErrTokenMismatch) {
			t.Fatalf("%v: got %v, want a mismatch", wrong, err)
		}
		if err := authority.Spend(token, "plan_1", "hash_1"); !errors.Is(err, ErrTokenUnknown) {
			t.Fatalf("a refused token must not be retried against the right plan, got %v", err)
		}
	}
}

func TestATokenExpires(t *testing.T) {
	c := &clock{now: time.Unix(1_700_000_000, 0)}
	authority := NewAuthority(c.Now)
	token, _, err := authority.Mint("plan", "hash")
	if err != nil {
		t.Fatal(err)
	}
	c.Advance(TokenTTL)
	if err := authority.Spend(token, "plan", "hash"); !errors.Is(err, ErrTokenExpired) {
		t.Fatalf("got %v, want expired", err)
	}
	if authority.Outstanding() != 0 {
		t.Fatal("an expired token must not be counted")
	}
}

func TestRevokeForgetsAPlansTokens(t *testing.T) {
	authority := NewAuthority(nil)
	first, _, _ := authority.Mint("plan", "hash")
	other, _, _ := authority.Mint("other", "hash")
	authority.Revoke("plan")
	if err := authority.Spend(first, "plan", "hash"); !errors.Is(err, ErrTokenUnknown) {
		t.Fatalf("a revoked token must be unknown, got %v", err)
	}
	if err := authority.Spend(other, "other", "hash"); err != nil {
		t.Fatalf("revoking one plan must leave another's token: %v", err)
	}
}

func TestAnUnknownTokenIsRefused(t *testing.T) {
	authority := NewAuthority(nil)
	if err := authority.Spend("made-up", "plan", "hash"); !errors.Is(err, ErrTokenUnknown) {
		t.Fatalf("got %v", err)
	}
}

func TestTokensAreBounded(t *testing.T) {
	authority := NewAuthority(nil)
	for i := 0; i < maxTokens; i++ {
		if _, _, err := authority.Mint("plan", "hash"); err != nil {
			t.Fatalf("mint %d: %v", i, err)
		}
	}
	if _, _, err := authority.Mint("plan", "hash"); !errors.Is(err, ErrTokenCapacity) {
		t.Fatalf("got %v, want the capacity refusal", err)
	}
}

func TestTokensAreUnguessable(t *testing.T) {
	authority := NewAuthority(nil)
	seen := map[string]bool{}
	for i := 0; i < 200; i++ {
		token, _, err := authority.Mint("plan", "hash")
		if err != nil {
			t.Fatal(err)
		}
		if len(token) < 32 || seen[token] {
			t.Fatalf("token %q is short or repeated", token)
		}
		seen[token] = true
	}
}
