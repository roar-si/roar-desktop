package wire

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestRoundTrip(t *testing.T) {
	messages := [][]byte{
		[]byte(`{"type":"host-hello"}`),
		[]byte(""),
		bytes.Repeat([]byte("x"), 1<<20),
	}
	var buf bytes.Buffer
	for _, message := range messages {
		if err := WriteMessage(&buf, message); err != nil {
			t.Fatalf("WriteMessage: %v", err)
		}
	}
	for i, want := range messages {
		got, err := ReadMessage(&buf)
		if err != nil {
			t.Fatalf("ReadMessage %d: %v", i, err)
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("message %d came back different: %d bytes vs %d", i, len(got), len(want))
		}
	}
	if _, err := ReadMessage(&buf); err == nil {
		t.Fatal("reading past the end succeeded")
	}
}

func TestReadRejectsOversize(t *testing.T) {
	var buf bytes.Buffer
	var header [4]byte
	binary.LittleEndian.PutUint32(header[:], MaxMessage+1)
	buf.Write(header[:])
	if _, err := ReadMessage(&buf); err == nil {
		t.Fatal("an oversize length was accepted")
	}
}

func TestWriteRejectsOversize(t *testing.T) {
	if err := WriteMessage(&bytes.Buffer{}, make([]byte, MaxMessage+1)); err == nil {
		t.Fatal("an oversize message was accepted")
	}
}

func TestFramingIsLittleEndian(t *testing.T) {
	var buf bytes.Buffer
	if err := WriteMessage(&buf, []byte("hi")); err != nil {
		t.Fatalf("WriteMessage: %v", err)
	}
	frame := buf.Bytes()
	if frame[0] != 2 || frame[1] != 0 || frame[2] != 0 || frame[3] != 0 {
		t.Fatalf("length header is not little-endian: %v", frame[:4])
	}
}
