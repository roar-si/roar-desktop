//go:build !linux && !windows && !darwin

package netmon

import "context"

// nullSource is the platforms this daemon does not ship for: the watcher
// exists, delivers nothing, and says so in the package's construction log
// rather than pretending to watch. The three shipped platforms have real
// sources beside this file.
type nullSource struct{}

// newSource builds the null source.
func newSource() (Source, error) { return nullSource{}, nil }

// Events returns a closed channel: no events, ever.
func (nullSource) Events(context.Context) <-chan Event {
	events := make(chan Event)
	close(events)
	return events
}

// Close does nothing.
func (nullSource) Close() error { return nil }
