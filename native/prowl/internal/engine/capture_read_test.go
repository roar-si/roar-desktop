package engine

import (
	"context"
	"encoding/json"
	"testing"

	"roar.app/prowl/internal/control"
	"roar.app/prowl/internal/ipc"
)

// fakeCaptureReader is a capture sink that can also serve the read side, so the
// method table and the handlers can be exercised without a real file.
type fakeCaptureReader struct {
	fakeCaptures
	readID string
}

func (f *fakeCaptureReader) Read(_ context.Context, params ipc.CaptureReadParams) (ipc.CaptureReadResult, error) {
	f.readID = params.ID
	return ipc.CaptureReadResult{Packets: []ipc.CapturePacket{{Index: 0, Protocol: "tcp"}}, NextOffset: 1, Done: true}, nil
}

func (f *fakeCaptureReader) Query(_ context.Context, params ipc.PacketsQueryParams) (ipc.PacketsQueryResult, error) {
	return ipc.PacketsQueryResult{Packets: []ipc.CapturePacket{}, Done: true, Scanned: 0}, nil
}

func (f *fakeCaptureReader) Export(_ context.Context, params ipc.CaptureExportParams) (ipc.CaptureExportResult, error) {
	return ipc.CaptureExportResult{Data: "", Offset: params.Offset, Total: 0, Done: true}, nil
}

func (f *fakeCaptureReader) Remove(_ context.Context, params ipc.CaptureRemoveParams) (ipc.CaptureRemoveResult, error) {
	return ipc.CaptureRemoveResult{Removed: true}, nil
}

func methodNamed(methods []control.Method, name string) *control.Method {
	for index := range methods {
		if methods[index].Name == name {
			return &methods[index]
		}
	}
	return nil
}

func TestCaptureReadMethodsAreOfferedOnlyWhenReadable(t *testing.T) {
	sinkOnly, _ := newTestEngine(t, testConfig(ipc.CapTun, ipc.CapCapture), Components{Captures: &fakeCaptures{order: &order{}}})
	for _, name := range []string{"capture.read", "capture.export", "capture.remove", "packets.query"} {
		if methodNamed(sinkOnly.Methods(nil), name) != nil {
			t.Fatalf("%s is offered without a reader", name)
		}
	}
	if methodNamed(sinkOnly.Methods(nil), "capture.start") == nil {
		t.Fatal("capture.start is missing")
	}

	reader := &fakeCaptureReader{}
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun, ipc.CapCapture), Components{Captures: reader})
	methods := engine.Methods(nil)
	for _, name := range []string{"capture.read", "capture.export", "capture.remove", "packets.query"} {
		if methodNamed(methods, name) == nil {
			t.Fatalf("%s is not offered with a reader", name)
		}
	}

	read := methodNamed(methods, "capture.read")
	result, rpcErr := read.Handle(context.Background(), json.RawMessage(`{"id":"20260101T000000Z-abcdef-001","offset":0,"limit":1}`))
	if rpcErr != nil {
		t.Fatalf("read handler refused a valid id: %v", rpcErr)
	}
	if reader.readID != "20260101T000000Z-abcdef-001" {
		t.Fatalf("read handler passed id %q", reader.readID)
	}
	if packets := result.(ipc.CaptureReadResult).Packets; len(packets) != 1 {
		t.Fatalf("read result = %+v", result)
	}

	if _, rpcErr := read.Handle(context.Background(), json.RawMessage(`{"id":"../../etc/passwd","offset":0,"limit":1}`)); rpcErr == nil {
		t.Fatal("read handler accepted a path as an id")
	}
	if _, rpcErr := read.Handle(context.Background(), json.RawMessage(`{"id":"20260101T000000Z-abcdef-001","offset":0,"limit":0}`)); rpcErr == nil {
		t.Fatal("read handler accepted a zero limit")
	}
}
