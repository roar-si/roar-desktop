//go:build !linux && !windows && !darwin

package procattr

import (
	"context"
	"errors"

	"roar.app/prowl/internal/ipc"
)

// sourceName is how this platform's non-attributions are labelled on the
// wire: the daemon does not pretend to have tried a mechanism it does not
// have.
const sourceName = ipc.ProcessUnattributed

// nullSource is the platforms this daemon does not ship for. The resolver
// still runs; it just never answers.
type nullSource struct{}

// newSource builds the null source.
func newSource() (Source, error) { return nullSource{}, nil }

// Sockets reports no sockets.
func (nullSource) Sockets(context.Context) ([]SocketRow, error) {
	return nil, errors.New("procattr: this platform has no socket-table reader")
}
