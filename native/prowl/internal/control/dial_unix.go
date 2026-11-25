//go:build !windows

package control

import (
	"context"
	"errors"
	"net"
	"os"
	"syscall"
)

// dialEndpoint connects to a Unix socket. The peer policy is enforced by the
// listener, so the client's only job is to name the right path.
func dialEndpoint(ctx context.Context, path string) (net.Conn, error) {
	var dialer net.Dialer
	return dialer.DialContext(ctx, "unix", path)
}

// isConnectionRefused reports whether a dial failure means the path exists but
// no process is listening, which is the stale-socket case. A missing path is a
// different answer for the same question.
func isConnectionRefused(err error) bool {
	return errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, os.ErrNotExist)
}
