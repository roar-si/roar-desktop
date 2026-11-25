package control

import (
	"sync"
	"time"
)

// Liveness tracks how long the control plane has been silent. The daemon uses
// it to decide when a privileged interception has outlived the app that asked
// for it. It is deliberately independent of connections: the control plane may
// reconnect, and a reconnect that does not resume heartbeats is still silence.
type Liveness struct {
	lostAfter time.Duration
	grace     time.Duration
	now       func() time.Time

	mu      sync.Mutex
	last    time.Time
	touched bool
}

// NewLiveness builds a monitor with the given thresholds.
func NewLiveness(lostAfter, grace time.Duration) *Liveness {
	if lostAfter <= 0 {
		lostAfter = DefaultHeartbeatLost
	}
	if grace <= 0 {
		grace = DefaultDegradedGrace
	}
	return &Liveness{lostAfter: lostAfter, grace: grace, now: time.Now}
}

// Touch records contact from the control plane.
func (l *Liveness) Touch() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.last = l.now()
	l.touched = true
}

// Last returns when the control plane last spoke, and whether it ever has.
func (l *Liveness) Last() (time.Time, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.last, l.touched
}

// Phase is where the channel is in its life.
type Phase int

const (
	// PhaseNever means the control plane has not spoken since the daemon
	// started, so capture must not begin.
	PhaseNever Phase = iota
	// PhaseLive means contact is recent.
	PhaseLive
	// PhaseLost means the loss threshold has passed but the grace window has
	// not, so existing decrypted flows may continue.
	PhaseLost
	// PhaseExpired means the grace window has passed and the daemon must fail
	// open rather than keep intercepting without its control plane.
	PhaseExpired
)

// String names a phase for a diagnostic.
func (p Phase) String() string {
	switch p {
	case PhaseNever:
		return "never"
	case PhaseLive:
		return "live"
	case PhaseLost:
		return "lost"
	case PhaseExpired:
		return "expired"
	default:
		return "unknown"
	}
}

// Phase reports the channel's current state.
func (l *Liveness) Phase() Phase {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.touched {
		return PhaseNever
	}
	silent := l.now().Sub(l.last)
	switch {
	case silent >= l.lostAfter+l.grace:
		return PhaseExpired
	case silent >= l.lostAfter:
		return PhaseLost
	default:
		return PhaseLive
	}
}

// SilentFor is how long the control plane has been quiet, and whether it ever
// spoke at all.
func (l *Liveness) SilentFor() (time.Duration, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.touched {
		return 0, false
	}
	return l.now().Sub(l.last), true
}
