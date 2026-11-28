package control

import (
	"context"
)

// connKey is the private context key that carries the connection a request
// arrived on. Handlers never see the connection itself; they see whether it has
// completed the handshake and who the peer is.
type connKey struct{}

// withConn attaches the connection to a request context.
func withConn(ctx context.Context, conn *serverConn) context.Context {
	return context.WithValue(ctx, connKey{}, conn)
}

// connFrom returns the connection a request arrived on.
func connFrom(ctx context.Context) (*serverConn, bool) {
	conn, ok := ctx.Value(connKey{}).(*serverConn)
	return conn, ok
}

// PeerFrom returns who opened the connection this request arrived on. It is
// how a handler records which process asked, for the audit trail.
func PeerFrom(ctx context.Context) (Peer, bool) {
	conn, ok := connFrom(ctx)
	if !ok {
		return Peer{}, false
	}
	return conn.peer, true
}

// SetAuthenticated marks the connection that carried this request as having
// completed the handshake. Only `system.hello` calls it, and only after the
// token has matched. It returns false outside a request context so a handler
// cannot be reused as an authentication back door in a test.
func SetAuthenticated(ctx context.Context) bool {
	conn, ok := connFrom(ctx)
	if !ok {
		return false
	}
	if conn.authed.Swap(true) {
		return true
	}
	conn.authedOrder.Store(conn.owner.authSeq.Add(1))
	// A completed handshake is the control plane speaking, so it counts as
	// contact. Without this, an app that reconnects after a silence and starts
	// interception before its first heartbeat (two seconds later) is torn down
	// at once by a watchdog still reading the previous connection's silence.
	if liveness := conn.owner.Liveness(); liveness != nil {
		liveness.Touch()
	}
	if conn.owner.onAuthenticated != nil {
		conn.owner.onAuthenticated(conn.peer)
	}
	return true
}

// IsAuthenticated reports whether the connection behind this request has
// completed the handshake.
func IsAuthenticated(ctx context.Context) bool {
	conn, ok := connFrom(ctx)
	return ok && conn.authed.Load()
}
