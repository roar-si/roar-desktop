//go:build windows

package relay

import (
	"context"
	"net"

	"github.com/Microsoft/go-winio"
)

// dialPipe connects to Roar's named pipe. go-winio is the same library the
// prowl daemon uses for the other side of this arrangement.
func dialPipe(ctx context.Context, endpoint string) (net.Conn, error) {
	return winio.DialPipeContext(ctx, endpoint)
}
