package flow

import (
	"context"
	"errors"
	"fmt"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

// RelayDatagrams shuttles datagrams between client and upstream until the
// tuple goes idle or either side fails.
//
// Each direction runs through a bounded queue: the reader goroutine reads one
// datagram at a time and pushes it, the writer goroutine pops and sends. A
// queue that fills because its writer is blocked — a stalled upstream, a
// client that stopped reading — drops the datagrams that do not fit and counts
// the drops on the manager, rather than blocking the reader and, through it,
// everything that feeds the tunnel. This is the bounded-queue rule: drop under
// load with a counter, never block the packet path.
//
// Datagrams are read into pooled 64 KiB buffers, sized so a maximum UDP
// payload is never truncated by the relay's own buffer. A datagram that a full
// queue refuses is returned to the pool by the reader, so a drop costs no
// allocation churn.
//
// The idle timeout bounds silence in either direction, exactly as the TCP
// relay's does: a UDP 5-tuple holds a real upstream socket, so a tuple nobody
// speaks on again must be reclaimed. The outcome reports the byte totals in
// each direction — datagram counts, since every byte moved as exactly one
// datagram — and the first failure, or ErrIdleTimeout when the tuple went
// quiet and was reclaimed by its idle timeout.
func (m *Manager) RelayDatagrams(ctx context.Context, client, upstream net.Conn, idle time.Duration) Outcome {
	return m.RelayDatagramsWith(ctx, client, upstream, idle, DatagramOptions{})
}

// DatagramOptions extend a datagram relay.
type DatagramOptions struct {
	// Prefix holds client datagrams already read — by a protocol sniffer —
	// which are sent upstream first, in order.
	Prefix [][]byte
	// Observe sees every datagram as it is read, before it is queued:
	// fromClient reports its direction. It must not retain or modify the
	// slice, and must be quick: it runs on the reader.
	Observe func(fromClient bool, datagram []byte)
}

// RelayDatagramsWith is RelayDatagrams with a prefix and an observer.
func (m *Manager) RelayDatagramsWith(ctx context.Context, client, upstream net.Conn, idle time.Duration, options DatagramOptions) Outcome {
	toUpstream := m.newQueue()
	toClient := m.newQueue()

	var sent, received atomic.Int64
	var sentCount, receivedCount, dropped atomic.Int64

	var (
		stopOnce sync.Once
		errOnce  sync.Once
		firstErr error
	)
	// stop tears the relay down from any goroutine: both sockets close, which
	// unblocks the other reader, and both queues close, which ends both
	// writers once they have drained what was pushed.
	stop := func() {
		stopOnce.Do(func() {
			_ = client.Close()
			_ = upstream.Close()
			toUpstream.Close()
			toClient.Close()
		})
	}
	fail := func(err error) {
		if err == nil {
			return
		}
		errOnce.Do(func() { firstErr = err })
	}

	pool := sync.Pool{
		New: func() any { return make([]byte, maxDatagramSize) },
	}

	// reader moves one direction into its queue.
	reader := func(queue *Queue, src net.Conn, total, count *atomic.Int64, fromClient bool) {
		defer func() {
			stop()
			queue.Close()
		}()
		for {
			if idle > 0 {
				// The deadline moves with every datagram, so it bounds
				// silence, not the exchange's lifetime.
				_ = src.SetReadDeadline(time.Now().Add(idle))
			}
			buf := pool.Get().([]byte)
			n, err := src.Read(buf)
			if n > 0 {
				if options.Observe != nil {
					options.Observe(fromClient, buf[:n])
				}
				if queue.Push(buf[:n]) {
					total.Add(int64(n))
					count.Add(1)
				} else {
					// Dropped: the buffer is nobody's business but the pool's.
					dropped.Add(1)
					pool.Put(buf)
				}
			} else {
				pool.Put(buf)
			}
			if err == nil {
				continue
			}
			if isTimeout(err) {
				fail(fmt.Errorf("%w: nothing moved for %s", ErrIdleTimeout, idle))
				return
			}
			if errors.Is(err, net.ErrClosed) {
				// The relay was torn down from the other direction; the first
				// failure is already recorded, or the stop was deliberate.
				fail(ErrClosed)
				return
			}
			fail(fmt.Errorf("flow: reading a datagram: %w", err))
			return
		}
	}

	// writer moves one queue into its socket.
	writer := func(queue *Queue, dst net.Conn) {
		for {
			datagram, ok := queue.Pop()
			if !ok {
				return
			}
			_, err := dst.Write(datagram)
			pool.Put(datagram[:cap(datagram)])
			if err != nil {
				if errors.Is(err, net.ErrClosed) {
					fail(ErrClosed)
				} else {
					fail(fmt.Errorf("flow: sending a datagram: %w", err))
				}
				stop()
				return
			}
		}
	}

	var wg sync.WaitGroup

	// A cancelled context tears the relay down from outside, even though the
	// readers and writers never look at ctx again.
	finished := make(chan struct{})
	if ctx != nil {
		go func() {
			select {
			case <-ctx.Done():
				stop()
			case <-finished:
			}
		}()
	}

	// The sniffed datagrams go first, through the same queue and counters.
	for _, datagram := range options.Prefix {
		if options.Observe != nil {
			options.Observe(true, datagram)
		}
		buf := pool.Get().([]byte)
		n := copy(buf, datagram)
		if toUpstream.Push(buf[:n]) {
			sent.Add(int64(n))
			sentCount.Add(1)
		} else {
			dropped.Add(1)
			pool.Put(buf)
		}
	}

	wg.Add(4)
	go func() { defer wg.Done(); writer(toUpstream, upstream) }()
	go func() { defer wg.Done(); writer(toClient, client) }()
	go func() { defer wg.Done(); reader(toUpstream, client, &sent, &sentCount, true) }()
	go func() { defer wg.Done(); reader(toClient, upstream, &received, &receivedCount, false) }()

	// Every goroutine exits because stop ran — a reader times out or fails,
	// or a writer fails, and stop closes both sockets and both queues — so
	// once all four are done, no socket, queue or buffer is still in use.
	wg.Wait()
	close(finished)

	out := Outcome{
		Sent:              sent.Load(),
		Received:          received.Load(),
		Err:               firstErr,
		DatagramsSent:     sentCount.Load(),
		DatagramsReceived: receivedCount.Load(),
		DatagramsDropped:  dropped.Load(),
	}
	if ctx != nil && ctx.Err() != nil {
		out.Err = ErrClosed
	}
	return out
}
