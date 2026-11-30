//go:build !windows

package procattr

import "context"

// eventFeedSource labels feed attributions; there is no feed here.
const eventFeedSource = ""

// eventFeed is absent on this platform: the snapshots, the bounded lookup
// and its retry are the attribution mechanism. (Linux's eBPF feed is the
// plan's optional enhancement; its /proc snapshot plus the on-miss refresh
// already attributes short-lived sockets in the privileged suite.)
func eventFeed(context.Context, func(SocketRow)) error { return errNoEventFeed }
