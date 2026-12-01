package capture

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"roar.app/prowl/internal/ipc"
)

const testCaptureID = "20260101T000000Z-abcdef-001"

// writeTestCapture writes a real capture file with the package's own writer:
// one TCP packet, one DNS packet and one QUIC long header, in that order.
func writeTestCapture(t *testing.T, dir string) (string, [][]byte) {
	t.Helper()
	path := capturePath(dir, testCaptureID)
	file, err := os.Create(path)
	if err != nil {
		t.Fatalf("creating the capture: %v", err)
	}
	writer, err := newPcapngWriter(file, "test", "linux/amd64", "roar-test")
	if err != nil {
		t.Fatalf("new writer: %v", err)
	}
	tcp := ipv4Packet(6, [4]byte{192, 0, 2, 10}, [4]byte{203, 0, 113, 7}, tcpHeader(50123, 443, []byte("hello")))
	dns := ipv4Packet(17, [4]byte{10, 0, 0, 2}, [4]byte{10, 0, 0, 53}, udpHeader(55000, 53, dnsQuery([]byte{192, 0, 2, 1})))
	quicBody := []byte{0xc0, 0, 0, 0, 1, 4, 1, 2, 3, 4, 2, 9, 10, 0}
	quic := ipv4Packet(17, [4]byte{192, 0, 2, 20}, [4]byte{203, 0, 113, 9}, udpHeader(50000, 443, quicBody))
	packets := [][]byte{tcp, dns, quic}
	directions := []Direction{Inbound, Outbound, Outbound}
	for index, packet := range packets {
		if err := writer.writePacket(int64(index+1)*int64(time.Millisecond), directions[index], packet, ""); err != nil {
			t.Fatalf("writing packet %d: %v", index, err)
		}
	}
	if err := writer.Flush(); err != nil {
		t.Fatalf("flush: %v", err)
	}
	if err := file.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	return path, packets
}

func testRecorder(dir string) *Recorder {
	return New(Config{Dir: dir, Now: func() time.Time { return time.Unix(0, 0) }})
}

func TestRecorderReadsDecodedPacketsInWindows(t *testing.T) {
	dir := t.TempDir()
	writeTestCapture(t, dir)
	recorder := testRecorder(dir)

	first, err := recorder.Read(context.Background(), ipc.CaptureReadParams{ID: testCaptureID, Offset: 0, Limit: 2})
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if len(first.Packets) != 2 || first.Done {
		t.Fatalf("first window = %d packets, done %v", len(first.Packets), first.Done)
	}
	if first.Packets[0].Protocol != CaptureProtoTCP || first.Packets[0].Index != 0 {
		t.Fatalf("first packet = %+v", first.Packets[0])
	}
	if first.Packets[1].Protocol != CaptureProtoDNS || first.Packets[1].DNS == nil || first.Packets[1].DNS.QName != "example.com" {
		t.Fatalf("second packet = %+v", first.Packets[1])
	}
	if first.NextOffset != 2 {
		t.Fatalf("next offset = %d", first.NextOffset)
	}
	if first.Packets[0].Direction != "inbound" || first.Packets[1].Direction != "outbound" {
		t.Fatalf("directions = %q, %q", first.Packets[0].Direction, first.Packets[1].Direction)
	}

	second, err := recorder.Read(context.Background(), ipc.CaptureReadParams{ID: testCaptureID, Offset: first.NextOffset, Limit: 2})
	if err != nil {
		t.Fatalf("second read: %v", err)
	}
	if len(second.Packets) != 1 || !second.Done || second.Packets[0].Protocol != CaptureProtoQUIC {
		t.Fatalf("second window = %+v done %v", second.Packets, second.Done)
	}
	if second.Packets[0].QUIC == nil || second.Packets[0].QUIC.DCID != "01020304" {
		t.Fatalf("quic = %+v", second.Packets[0].QUIC)
	}
}

func TestRecorderQueriesWithFilters(t *testing.T) {
	dir := t.TempDir()
	writeTestCapture(t, dir)
	recorder := testRecorder(dir)

	result, err := recorder.Query(context.Background(), ipc.PacketsQueryParams{CaptureID: testCaptureID, Protocol: CaptureProtoDNS, Limit: 10})
	if err != nil {
		t.Fatalf("query: %v", err)
	}
	if len(result.Packets) != 1 || result.Packets[0].DNS == nil || !result.Done {
		t.Fatalf("dns query = %+v done %v", result.Packets, result.Done)
	}
	if result.Scanned != 3 {
		t.Fatalf("scanned = %d, want 3", result.Scanned)
	}

	byAddress, err := recorder.Query(context.Background(), ipc.PacketsQueryParams{CaptureID: testCaptureID, Address: "203.0.113.7", Limit: 10})
	if err != nil || len(byAddress.Packets) != 1 {
		t.Fatalf("address query = %+v, %v", byAddress, err)
	}
	byPort, err := recorder.Query(context.Background(), ipc.PacketsQueryParams{CaptureID: testCaptureID, Port: 443, Limit: 10})
	if err != nil || len(byPort.Packets) != 2 {
		t.Fatalf("port query = %d packets, %v", len(byPort.Packets), err)
	}
	byDirection, err := recorder.Query(context.Background(), ipc.PacketsQueryParams{CaptureID: testCaptureID, Direction: "outbound", Limit: 10})
	if err != nil || len(byDirection.Packets) != 2 {
		t.Fatalf("direction query = %d packets, %v", len(byDirection.Packets), err)
	}
	none, err := recorder.Query(context.Background(), ipc.PacketsQueryParams{CaptureID: testCaptureID, Protocol: CaptureProtoICMP, Limit: 10})
	if err != nil || len(none.Packets) != 0 || !none.Done {
		t.Fatalf("icmp query = %+v, %v", none, err)
	}

	// Offset and limit apply to the matching packets, not the scanned ones.
	paged, err := recorder.Query(context.Background(), ipc.PacketsQueryParams{CaptureID: testCaptureID, Transport: ipc.TransportUDP, Offset: 1, Limit: 1})
	if err != nil || len(paged.Packets) != 1 || paged.Packets[0].Protocol != CaptureProtoQUIC {
		t.Fatalf("paged query = %+v, %v", paged, err)
	}
}

func TestRecorderExportAndRemove(t *testing.T) {
	dir := t.TempDir()
	path, _ := writeTestCapture(t, dir)
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading the file: %v", err)
	}
	recorder := testRecorder(dir)

	chunk, err := recorder.Export(context.Background(), ipc.CaptureExportParams{ID: testCaptureID, Offset: 0, Length: int64(len(raw) - 1)})
	if err != nil {
		t.Fatalf("export: %v", err)
	}
	if chunk.Done || chunk.Total != int64(len(raw)) {
		t.Fatalf("chunk done %v total %d", chunk.Done, chunk.Total)
	}
	first, _ := base64.StdEncoding.DecodeString(chunk.Data)
	if string(first) != string(raw[:len(raw)-1]) {
		t.Fatal("exported bytes do not match the file")
	}
	last, err := recorder.Export(context.Background(), ipc.CaptureExportParams{ID: testCaptureID, Offset: int64(len(raw) - 1), Length: 1})
	if err != nil || !last.Done {
		t.Fatalf("last chunk = %+v, %v", last, err)
	}
	beyond, err := recorder.Export(context.Background(), ipc.CaptureExportParams{ID: testCaptureID, Offset: int64(len(raw)), Length: 1})
	if err != nil || !beyond.Done || beyond.Data != "" {
		t.Fatalf("beyond = %+v, %v", beyond, err)
	}

	removed, err := recorder.Remove(context.Background(), ipc.CaptureRemoveParams{ID: testCaptureID})
	if err != nil || !removed.Removed {
		t.Fatalf("remove = %+v, %v", removed, err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("file still exists: %v", err)
	}
	again, err := recorder.Remove(context.Background(), ipc.CaptureRemoveParams{ID: testCaptureID})
	if err != nil || again.Removed {
		t.Fatalf("second remove = %+v, %v", again, err)
	}
}

func TestRecorderRefusesUnknownAndForeignIDs(t *testing.T) {
	dir := t.TempDir()
	recorder := testRecorder(dir)
	if _, err := recorder.Read(context.Background(), ipc.CaptureReadParams{ID: "20260101T000000Z-abcdef-001", Offset: 0, Limit: 1}); err == nil {
		t.Fatal("a missing capture must be refused")
	}
	if _, err := recorder.Read(context.Background(), ipc.CaptureReadParams{ID: filepath.Join("..", "etc"), Offset: 0, Limit: 1}); err == nil {
		t.Fatal("a path must not be accepted as an id")
	}
	if _, err := (&Recorder{}).Read(context.Background(), ipc.CaptureReadParams{ID: testCaptureID, Offset: 0, Limit: 1}); err == nil {
		t.Fatal("an uninitialised recorder must refuse rather than panic")
	}
}
