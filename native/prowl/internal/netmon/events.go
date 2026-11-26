package netmon

import "context"

// Kind is the class of a raw platform event.
type Kind int

// The kinds of change a platform source reports. Sleep and wake are the
// machine's power transitions; everything else is a change to the network
// configuration the kernel holds.
const (
	KindInterface Kind = iota
	KindAddress
	KindRoute
	KindSleep
	KindWake
)

func (k Kind) String() string {
	switch k {
	case KindInterface:
		return "interface"
	case KindAddress:
		return "address"
	case KindRoute:
		return "route"
	case KindSleep:
		return "sleep"
	case KindWake:
		return "wake"
	default:
		return "unknown"
	}
}

// Event is one raw change as the platform reported it. Interface is the
// affected interface's name when the platform carries one, and Reason is a
// short human description in the platform's own words. Events are hints, not
// facts: the monitor decides what a change means by reading the routing
// table, never by trusting the event's wording alone.
type Event struct {
	Kind      Kind
	Interface string
	Reason    string
}

// Source streams a platform's raw network events. Events returns the channel
// the source delivers on; the source closes the channel when it stops, and
// Close stops it. A source that cannot deliver fast enough drops events
// rather than blocking the kernel's notification thread — the monitor
// coalesces whatever arrives.
type Source interface {
	Events(ctx context.Context) <-chan Event
	Close() error
}

// Reactor is the running data plane the monitor keeps aligned with the
// machine. The production implementation adapts the interception backend; the
// interface is what makes the monitor's decisions testable without a kernel.
type Reactor interface {
	// NetworkChanged re-establishes the route set and the upstream binding
	// against the machine's new topology. The reason names what moved.
	NetworkChanged(ctx context.Context, reason string)
	// RouteLost fails open: the machine has no default route left, so the
	// daemon cannot keep its own traffic out of its own tunnel. It tears
	// interception down and reports the reason.
	RouteLost(ctx context.Context, reason string)
	// Suspended tears down what does not survive sleep — the route set.
	Suspended(ctx context.Context)
	// Resumed reinstates what sleep removed and re-checks the topology the
	// machine woke onto.
	Resumed(ctx context.Context)
	// VPNDetected reports a VPN the machine now runs, with what it claims.
	VPNDetected(ctx context.Context, detection Detection)
}
