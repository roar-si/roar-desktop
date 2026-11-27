package flow

import (
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"time"
)

// Enough reports whether the client bytes buffered so far are enough to
// identify the protocol. The identification step stops reading as soon as it
// answers true, so a client that has said what it has to say is never held
// until the timeout.
//
// A protocol stack supplies the check that matches what it parses — a complete
// TLS ClientHello record, a complete HTTP request head. Nil means no check: the
// read continues to the limit, the timeout or the client's EOF.
type Enough func(buffered []byte) bool

// AnyBytes is the identification check of a relay that classifies nothing:
// the first bytes the client sends are all it needs. It is what the data plane
// uses while no protocol stack sits above the peek, so a client-first request
// reaches its upstream with no added wait.
func AnyBytes(buffered []byte) bool { return len(buffered) > 0 }

// Peek buffers the client's first bytes for protocol identification.
//
// It reads until any of four things happens first:
//
//   - enough reports true — the answer is what arrived. A nil enough never
//     reports true.
//
//   - the timeout passes — the answer is whatever arrived, possibly nothing.
//     Nothing within the timeout is the server-first case: protocols such as
//     SSH, SMTP and MySQL have the server speak first. Identify is the
//     variant that watches the upstream as well and ends the moment it
//     speaks, which is what a relay uses.
//
//   - the limit is reached — the answer is exactly limit bytes. A protocol
//     that has not identified itself within that much is relayed blind.
//
//   - the client closes its write side — the answer is what arrived; the EOF
//     is not an error, because a complete request followed by a FIN is a
//     normal way to speak.
//
// The returned bytes are removed from the stream: the caller writes them to
// the upstream socket before relaying, so nothing the client said is lost to
// the identification step. A read error other than a timeout or an EOF is
// returned with whatever bytes arrived; the caller ends the flow, since a
// reset during identification is a fact about the flow.
//
// The read deadline Peek sets does not outlive Peek: the relay sets its own
// deadlines from the first read onward.
func Peek(conn net.Conn, limit int, timeout time.Duration, enough Enough) ([]byte, error) {
	if err := checkPeek(limit, timeout); err != nil {
		return nil, err
	}
	deadline := time.Now().Add(timeout)
	defer func() { _ = conn.SetReadDeadline(time.Time{}) }()
	return readClient(conn, limit, enough, func() error { return conn.SetReadDeadline(deadline) }, func() bool { return false })
}

// Identification is what the identification step learned before the relay
// takes over.
type Identification struct {
	// Client is the client's first bytes, removed from the client's stream.
	// The caller writes them to the upstream socket before relaying.
	Client []byte
	// Upstream is what the upstream sent before the client finished, removed
	// from the upstream's stream. The caller writes it to the client before
	// relaying. Non-empty means the server spoke first.
	Upstream []byte
	// ServerFirst reports that the upstream acted — spoke, or closed — before
	// the client said enough, which ends identification at once: a banner is
	// relayed the moment it arrives, never held behind a client that is
	// correctly waiting for it.
	ServerFirst bool
	// UpstreamEOF reports that the upstream closed its side during
	// identification. The relay that follows reads that EOF again and
	// forwards it.
	UpstreamEOF bool
}

// Identify buffers whichever side of a new connection speaks first.
//
// The client is read the way Peek reads it — until enough, the limit, the
// timeout or its EOF. Concurrently, the upstream is watched with one read: if
// the upstream speaks or closes before the client is done, identification
// ends immediately with the upstream's bytes, so a server-first protocol's
// banner reaches the client without waiting for the peek's timeout. If the
// client finishes first, the upstream read is interrupted, and anything it had
// already received is returned rather than lost.
//
// Neither connection is left with a deadline. An upstream read error other
// than the step's own interruption or an EOF is returned as the error, with
// what both sides had sent; the caller ends the flow.
func Identify(client, upstream net.Conn, limit int, timeout time.Duration, enough Enough) (Identification, error) {
	if err := checkPeek(limit, timeout); err != nil {
		return Identification{}, err
	}
	deadline := time.Now().Add(timeout)

	// spoke is set once the upstream acted. The client's deadline is armed
	// under the same lock, so the watcher's interruption can never be
	// overwritten by a re-arm that races it.
	var (
		mu    sync.Mutex
		spoke bool
	)
	arm := func() error {
		mu.Lock()
		defer mu.Unlock()
		if spoke {
			return client.SetReadDeadline(time.Now())
		}
		return client.SetReadDeadline(deadline)
	}
	interrupted := func() bool {
		mu.Lock()
		defer mu.Unlock()
		return spoke
	}

	type upstreamResult struct {
		data []byte
		err  error
	}
	watched := make(chan upstreamResult, 1)
	go func() {
		buf := make([]byte, relayBufferSize)
		n, err := upstream.Read(buf)
		if n > 0 || (err != nil && !isTimeout(err)) {
			// The upstream spoke or closed: the client's peek ends now.
			mu.Lock()
			spoke = true
			_ = client.SetReadDeadline(time.Now())
			mu.Unlock()
		}
		watched <- upstreamResult{data: buf[:n], err: err}
	}()

	got, clientErr := readClient(client, limit, enough, arm, interrupted)
	// Whether the upstream acted before the client finished is decided here,
	// not after the watcher is stopped: bytes the interruption itself shakes
	// loose arrived after the client was done.
	serverFirst := interrupted()

	// Stop the watcher if it is still waiting, and collect whatever it read:
	// bytes that arrived in the instant the client finished are still the
	// upstream's, and the caller relays them. Both deadlines are cleared only
	// once the watcher has returned, because it may arm the client's on its
	// way out.
	_ = upstream.SetReadDeadline(time.Now())
	result := <-watched
	_ = upstream.SetReadDeadline(time.Time{})
	_ = client.SetReadDeadline(time.Time{})

	out := Identification{Client: got, Upstream: result.data, ServerFirst: serverFirst}
	if clientErr != nil {
		return out, clientErr
	}
	switch {
	case result.err == nil, isTimeout(result.err):
	case errors.Is(result.err, io.EOF):
		out.UpstreamEOF = true
	default:
		return out, fmt.Errorf("flow: reading the upstream's first bytes: %w", result.err)
	}
	return out, nil
}

// checkPeek refuses an identification step that could not mean anything.
func checkPeek(limit int, timeout time.Duration) error {
	if limit <= 0 {
		return fmt.Errorf("%w: the peek limit is %d", ErrConfig, limit)
	}
	if timeout <= 0 {
		return fmt.Errorf("%w: the peek timeout is %s", ErrConfig, timeout)
	}
	return nil
}

// readClient is the client side of Peek and Identify. arm sets the read
// deadline before each read; stop reports that a timeout was an interruption
// from outside rather than the step's own deadline — both end the read with
// what arrived, which is why the distinction only matters to the caller.
func readClient(conn net.Conn, limit int, enough Enough, arm func() error, stop func() bool) ([]byte, error) {
	got := make([]byte, 0, 4096)
	for len(got) < limit {
		if stop() {
			return got, nil
		}
		// Read at most what the limit still allows, so a byte is never read
		// into the buffer and then discarded — the caller relays everything
		// the step returns, and a dropped byte would corrupt the stream.
		tmp := make([]byte, limit-len(got))
		if err := arm(); err != nil {
			return got, fmt.Errorf("flow: arming the peek deadline: %w", err)
		}
		n, err := conn.Read(tmp)
		if n > 0 {
			got = append(got, tmp[:n]...)
			if enough != nil && enough(got) {
				return got, nil
			}
		}
		if err == nil {
			continue
		}
		if isTimeout(err) || errors.Is(err, io.EOF) {
			return got, nil
		}
		return got, fmt.Errorf("flow: reading the client's first bytes: %w", err)
	}
	return got, nil
}
