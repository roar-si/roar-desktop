//go:build windows

package control

import (
	"context"
	"errors"
	"net"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

// dialEndpoint connects to the daemon's named pipe. The pipe's DACL is enforced
// by the kernel when the connection is opened, so a peer the installer did not
// name is refused before it can send a handshake.
func dialEndpoint(ctx context.Context, path string) (net.Conn, error) {
	return winio.DialPipeContext(ctx, path)
}

// isConnectionRefused reports whether a dial failure means the pipe exists but
// no process is listening. On Windows a pipe with no instance reports
// ERROR_PIPE_BUSY or FILE_NOT_FOUND depending on how long it waited, and both
// mean the same thing to a caller deciding whether an endpoint is live.
func isConnectionRefused(err error) bool {
	return errors.Is(err, winio.ErrTimeout) ||
		errors.Is(err, windows.ERROR_FILE_NOT_FOUND) ||
		errors.Is(err, windows.ERROR_PIPE_BUSY)
}
