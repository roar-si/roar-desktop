package flow

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"time"
)

// Outcome is what one relay did: how many bytes moved each way and how it
// ended. A relay never ends silently — Err is nil only when both directions
// ended at their peers' own EOF, and otherwise names the first failure.
type Outcome struct {
	// Sent is the bytes relayed from the client toward the upstream socket.
	Sent int64
	// Received is the bytes relayed from the upstream socket toward the client.
	Received int64
	// Err is why the relay ended, or nil for a clean two-way close. An idle
	// timeout is reported as ErrIdleTimeout; a teardown from outside as
	// ErrClosed.
	Err error
}

// halfCloser is the half-close a relay applies: an EOF in one direction is
// forwarded as a FIN to the other side, not as a close of the whole flow.
type halfCloser interface {
	CloseWrite() error
}

// Relay connects client and upstream until both directions are done.
//
// The rules are the plan's raw-TCP semantics:
//
//   - Half-close is preserved. A FIN from one side half-closes the other
//     direction's write side, so a protocol where the client sends its request
//     and then waits on a half-open connection works exactly as it does
//     without the daemon.
//
//   - A failure closes both. A reset or an error in one direction is a fact
//     about the flow, not about one direction of it; leaving the other side
//     parked on a dead socket would be a silent hang.
//
//   - An idle timeout closes both and is reported as ErrIdleTimeout. The
//     deadline applies per read, so steady traffic never trips it.
//
//   - There is no silent close. The outcome records the byte counts and the
//     first error, and the backend turns that into the flow-finished event.
//
// The relay provides backpressure by not buffering: it reads at most
// relayBufferSize ahead of its writer, so a slow client stops an upstream
// sender at the kernel's window rather than accumulating memory in the daemon.
//
// ctx interrupts the relay from outside: when it is cancelled, both
// connections are closed, the pumps unblock, and the outcome reports
// ErrClosed — the flow was torn down, which is the cause of death that
// matters. A teardown that closes the connections itself gets the same
// behaviour without cancelling.
func Relay(ctx context.Context, client, upstream net.Conn, idle time.Duration) Outcome {
	type pumpResult struct {
		direction int
		sent      int64
		err       error
	}
	const (
		toUpstream = iota
		toClient
	)
	results := make(chan pumpResult, 2)

	closeBoth := func() {
		_ = client.Close()
		_ = upstream.Close()
	}
	pump := func(direction int, dst, src net.Conn) {
		var total int64
		buf := make([]byte, relayBufferSize)
		for {
			if idle > 0 {
				// The deadline moves with every read, so it bounds silence,
				// not transfer time.
				_ = src.SetReadDeadline(time.Now().Add(idle))
			}
			n, readErr := src.Read(buf)
			if n > 0 {
				if _, writeErr := dst.Write(buf[:n]); writeErr != nil {
					closeBoth()
					results <- pumpResult{direction: direction, sent: total, err: writeErr}
					return
				}
				total += int64(n)
			}
			if readErr == nil {
				continue
			}
			if isTimeout(readErr) {
				closeBoth()
				results <- pumpResult{direction: direction, sent: total,
					err: fmt.Errorf("%w: nothing moved for %s", ErrIdleTimeout, idle)}
				return
			}
			if errors.Is(readErr, io.EOF) {
				// The peer is done sending. Forward the FIN, keep the flow's
				// other direction running, and end this one cleanly.
				halfClose(dst)
				results <- pumpResult{direction: direction, sent: total}
				return
			}
			closeBoth()
			results <- pumpResult{direction: direction, sent: total, err: readErr}
			return
		}
	}

	go pump(toUpstream, upstream, client)
	go pump(toClient, client, upstream)

	// A cancelled context tears the relay down from outside, even though the
	// pumps themselves never look at ctx again.
	finished := make(chan struct{})
	if ctx != nil {
		go func() {
			select {
			case <-ctx.Done():
				closeBoth()
			case <-finished:
			}
		}()
	}

	var out Outcome
	for i := 0; i < 2; i++ {
		r := <-results
		switch r.direction {
		case toUpstream:
			out.Sent = r.sent
		case toClient:
			out.Received = r.sent
		}
		if r.err != nil && out.Err == nil {
			out.Err = r.err
		}
	}
	close(finished)
	if ctx != nil && ctx.Err() != nil {
		out.Err = ErrClosed
	}
	return out
}

// halfClose forwards an EOF as a FIN. A connection without a half-close —
// which for TCP relay purposes never happens, but which a test double may not
// implement — is left alone rather than closed, because closing would end the
// flow's other direction.
func halfClose(conn net.Conn) {
	if c, ok := conn.(halfCloser); ok {
		_ = c.CloseWrite()
	}
}

// isTimeout reports whether err is a deadline the relay itself set.
func isTimeout(err error) bool {
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}
