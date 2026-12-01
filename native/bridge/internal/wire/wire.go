// Package wire reads and writes the framing every hop of the bridge speaks:
// a little-endian uint32 byte length followed by that many bytes of JSON.
// It is Chrome's native-messaging framing, used unchanged on the pipe to
// Roar, so the host relays bytes without ever parsing a message.
package wire

import (
	"encoding/binary"
	"fmt"
	"io"
)

// MaxMessage is the largest frame the host will read. Chrome caps a message
// from a native host at 1 MiB, but the direction that matters here — the
// extension relaying DevTools results (screenshots, snapshots) to Roar — is
// Chrome-to-host, whose limit is far larger. The cap only bounds memory.
const MaxMessage = 256 << 20

// ReadMessage reads one length-prefixed message.
func ReadMessage(r io.Reader) ([]byte, error) {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	size := binary.LittleEndian.Uint32(header[:])
	if size > MaxMessage {
		return nil, fmt.Errorf("message of %d bytes exceeds the %d byte limit", size, MaxMessage)
	}
	body := make([]byte, size)
	if _, err := io.ReadFull(r, body); err != nil {
		return nil, err
	}
	return body, nil
}

// WriteMessage writes one length-prefixed message.
func WriteMessage(w io.Writer, message []byte) error {
	var header [4]byte
	if len(message) > MaxMessage {
		return fmt.Errorf("message of %d bytes exceeds the %d byte limit", len(message), MaxMessage)
	}
	binary.LittleEndian.PutUint32(header[:], uint32(len(message)))
	if _, err := w.Write(header[:]); err != nil {
		return err
	}
	_, err := w.Write(message)
	return err
}
