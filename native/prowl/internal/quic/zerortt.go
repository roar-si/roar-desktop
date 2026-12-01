package quic

import (
	"context"
	"sync"

	quicgo "github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/qlog"
	"github.com/quic-go/quic-go/qlogwriter"
)

// Which request streams arrived in 0-RTT.
//
// The replay rule needs to know, per request, whether its bytes arrived in
// early data. Checking "has the handshake completed yet?" when the handler
// runs is a race: a request sent in 0-RTT can be handled after the client's
// Finished arrived, and would then be forwarded as if it were safe. The exact
// answer is in the packets: quic-go reports every received packet with its
// type and frames to a connection's trace, so the daemon records the stream
// IDs that appeared in 0-RTT packets. The handler reads its own stream ID from
// the request body and asks.
//
// Ordering makes the combination exact: a stream's 0-RTT packet is processed
// (and recorded) before the client's Finished can be, so a handler that finds
// the handshake complete and its stream unrecorded did not arrive early.

// earlyStreams is one connection's record.
type earlyStreams struct {
	mu  sync.Mutex
	ids map[quicgo.StreamID]struct{}
}

func (e *earlyStreams) add(id quicgo.StreamID) {
	e.mu.Lock()
	if e.ids == nil {
		e.ids = map[quicgo.StreamID]struct{}{}
	}
	if len(e.ids) < 4096 {
		e.ids[id] = struct{}{}
	}
	e.mu.Unlock()
}

func (e *earlyStreams) has(id quicgo.StreamID) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	_, ok := e.ids[id]
	return ok
}

type earlyKey struct{}

// withEarlyStreams is the transport's ConnContext: every connection gets its
// own record before its trace is created.
func withEarlyStreams(ctx context.Context, _ *quicgo.ClientInfo) (context.Context, error) {
	return context.WithValue(ctx, earlyKey{}, &earlyStreams{}), nil
}

func earlyStreamsOf(ctx context.Context) *earlyStreams {
	streams, _ := ctx.Value(earlyKey{}).(*earlyStreams)
	return streams
}

// earlyTracer is the connection trace factory quic-go calls with the context
// withEarlyStreams built.
func earlyTracer(ctx context.Context, _ bool, _ quicgo.ConnectionID) qlogwriter.Trace {
	streams := earlyStreamsOf(ctx)
	if streams == nil {
		return nil
	}
	return earlyTrace{streams: streams}
}

type earlyTrace struct{ streams *earlyStreams }

func (t earlyTrace) AddProducer() qlogwriter.Recorder { return earlyRecorder(t) }

type earlyRecorder struct{ streams *earlyStreams }

func (r earlyRecorder) RecordEvent(event qlogwriter.Event) {
	received, ok := event.(qlog.PacketReceived)
	if !ok || received.Header.PacketType != qlog.PacketType0RTT {
		return
	}
	for _, frame := range received.Frames {
		if stream, ok := frame.Frame.(*qlog.StreamFrame); ok {
			r.streams.add(stream.StreamID)
		}
	}
}

func (r earlyRecorder) Close() error { return nil }

// requestStreamID reads an HTTP/3 request's stream ID from its body, which
// quic-go's request body exposes.
func requestStreamID(body any) (quicgo.StreamID, bool) {
	if withID, ok := body.(interface{ StreamID() quicgo.StreamID }); ok {
		return withID.StreamID(), true
	}
	return 0, false
}
