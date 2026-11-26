package flow

import (
	"errors"
	"fmt"
	"io"
	"net"
	"time"
)

// Peek buffers the client's first bytes for protocol identification.
//
// It reads until any of three things happens first:
//
//   - the timeout passes — the answer is whatever arrived, possibly nothing.
//     Nothing within the timeout is the server-first case: protocols such as
//     SSH, SMTP and MySQL have the server speak first, and the caller must
//     relay the upstream direction immediately rather than wait for a client
//     that is correctly waiting for a banner.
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
func Peek(conn net.Conn, limit int, timeout time.Duration) ([]byte, error) {
	if limit <= 0 {
		return nil, fmt.Errorf("%w: the peek limit is %d", ErrConfig, limit)
	}
	if timeout <= 0 {
		return nil, fmt.Errorf("%w: the peek timeout is %s", ErrConfig, timeout)
	}
	deadline := time.Now().Add(timeout)
	// The deadline Peek arms belongs to Peek: whatever reads the connection
	// afterwards — the relay, a protocol stack — sets its own deadlines and
	// must not inherit an expired one.
	defer func() { _ = conn.SetReadDeadline(time.Time{}) }()
	got := make([]byte, 0, 4096)
	for len(got) < limit {
		// Read at most what the limit still allows, so a byte is never read
		// into the buffer and then discarded — the caller relays everything
		// Peek returns, and a dropped byte would corrupt the stream.
		tmp := make([]byte, limit-len(got))
		if err := conn.SetReadDeadline(deadline); err != nil {
			return got, fmt.Errorf("flow: arming the peek deadline: %w", err)
		}
		n, err := conn.Read(tmp)
		if n > 0 {
			got = append(got, tmp[:n]...)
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
