//go:build !windows

package relay

import (
	"context"
	"net"
)

// dialPipe is unreachable off Windows; the name keeps Dial's branching simple.
func dialPipe(ctx context.Context, endpoint string) (net.Conn, error) {
	return (&net.Dialer{}).DialContext(ctx, "unix", endpoint)
}
