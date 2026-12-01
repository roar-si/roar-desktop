package security

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"sync"
	"time"
)

// TokenTTL is how long a minted approval token stays valid before it must be
// spent: long enough for the control plane to hand it straight to
// send.execute, short enough that a leaked token is useless almost at once.
const TokenTTL = 60 * time.Second

// maxTokens bounds the outstanding tokens. Each needs a plan the daemon made
// and a person's decision, so this is far above any real workload and keeps a
// misbehaving peer from growing the table without limit.
const maxTokens = 1024

// Token refusals. They are distinct so the record says why, but each one means
// the same thing to the caller: nothing was sent, and the token is gone.
var (
	ErrTokenUnknown  = errors.New("the approval token is not one this daemon issued, or it was already used")
	ErrTokenExpired  = errors.New("the approval token expired before the send")
	ErrTokenMismatch = errors.New("the approval token was issued for a different request")
	ErrTokenCapacity = errors.New("too many approvals are outstanding")
)

type tokenEntry struct {
	planID    string
	hash      string
	expiresAt time.Time
}

// Authority mints and spends the one-time tokens that let an approved plan
// leave the daemon. The token is bound to the plan's id and to the hash of
// exactly what the plan will send; it is valid once, for TokenTTL.
type Authority struct {
	mu     sync.Mutex
	now    func() time.Time
	tokens map[string]tokenEntry
}

// NewAuthority builds an authority. A nil clock is time.Now.
func NewAuthority(now func() time.Time) *Authority {
	if now == nil {
		now = time.Now
	}
	return &Authority{now: now, tokens: map[string]tokenEntry{}}
}

// Mint issues a token for one plan.
func (a *Authority) Mint(planID, hash string) (string, time.Time, error) {
	var raw [24]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", time.Time{}, err
	}
	token := base64.RawURLEncoding.EncodeToString(raw[:])
	a.mu.Lock()
	defer a.mu.Unlock()
	a.pruneLocked()
	if len(a.tokens) >= maxTokens {
		return "", time.Time{}, ErrTokenCapacity
	}
	expires := a.now().Add(TokenTTL)
	a.tokens[token] = tokenEntry{planID: planID, hash: hash, expiresAt: expires}
	return token, expires, nil
}

// Spend consumes a token. It is spent whether or not it matched, so a refused
// token cannot be retried against another plan.
func (a *Authority) Spend(token, planID, hash string) error {
	a.mu.Lock()
	entry, ok := a.tokens[token]
	delete(a.tokens, token)
	a.mu.Unlock()
	if !ok {
		return ErrTokenUnknown
	}
	if !a.now().Before(entry.expiresAt) {
		return ErrTokenExpired
	}
	// Both comparisons run whatever the first one found, in constant time.
	samePlan := subtle.ConstantTimeCompare([]byte(entry.planID), []byte(planID))
	sameHash := subtle.ConstantTimeCompare([]byte(entry.hash), []byte(hash))
	if samePlan&sameHash != 1 {
		return ErrTokenMismatch
	}
	return nil
}

// Revoke forgets every token issued for a plan, when the plan is discarded.
func (a *Authority) Revoke(planID string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for token, entry := range a.tokens {
		if entry.planID == planID {
			delete(a.tokens, token)
		}
	}
}

// Outstanding is the number of unspent, unexpired tokens.
func (a *Authority) Outstanding() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.pruneLocked()
	return len(a.tokens)
}

func (a *Authority) pruneLocked() {
	now := a.now()
	for token, entry := range a.tokens {
		if !now.Before(entry.expiresAt) {
			delete(a.tokens, token)
		}
	}
}
