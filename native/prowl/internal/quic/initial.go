// Package quic is the daemon's QUIC layer: it reads the connection facts a QUIC
// client exposes before any key is negotiated, decides per connection whether
// the flow is terminated (HTTP/3 with a Roar leaf) or relayed blind with its
// metadata, demultiplexes intercepted connections by destination and by
// connection ID, and correlates the packets of blind flows — including a
// client that migrated to a new address — with the flow they belong to.
//
// Nothing here guesses. A QUIC Initial packet is protected with keys derived
// from its own destination connection ID (RFC 9001 §5.2, RFC 9369 §3.3), so
// the ClientHello it carries is readable by anyone on the path; that is how the
// daemon learns the server name, the offered protocols and whether Encrypted
// Client Hello is in use, without terminating anything. Everything after the
// Initial is opaque unless the daemon terminates the connection.
package quic

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
)

// QUIC versions the daemon can read the Initial of.
const (
	Version1 uint32 = 0x00000001
	Version2 uint32 = 0x6b3343cf
)

var (
	// salt1 is the RFC 9001 §5.2 initial salt for QUIC version 1.
	salt1 = []byte{0x38, 0x76, 0x2c, 0xf7, 0xf5, 0x59, 0x34, 0xb3, 0x4d, 0x17, 0x9a, 0xe6, 0xa4, 0xc8, 0x0c, 0xad, 0xcc, 0xbb, 0x7f, 0x0a}
	// salt2 is the RFC 9369 §3.3.1 initial salt for QUIC version 2.
	salt2 = []byte{0x0d, 0xed, 0xe3, 0xde, 0xf7, 0x00, 0xa6, 0xdb, 0x81, 0x93, 0x81, 0xbe, 0x6e, 0x26, 0x9d, 0xcb, 0xf9, 0xbd, 0x2e, 0xd9}
)

// Errors the parser reports. ErrNotQUIC means the datagram is not shaped like
// QUIC at all; the other failures are QUIC the daemon cannot read.
var (
	ErrNotQUIC        = errors.New("quic: the datagram is not a QUIC packet")
	ErrShortPacket    = errors.New("quic: the packet is truncated")
	ErrUnknownVersion = errors.New("quic: the QUIC version is not one the daemon can read")
	ErrDecrypt        = errors.New("quic: the Initial packet did not decrypt")
)

// VersionName spells a QUIC version the way flows report it.
func VersionName(version uint32) string {
	switch version {
	case Version1:
		return "1"
	case Version2:
		return "2"
	case 0:
		return "negotiation"
	default:
		return fmt.Sprintf("0x%08x", version)
	}
}

// Header is the invariant part of a QUIC packet header (RFC 8999): enough to
// route and correlate a packet without any key.
type Header struct {
	// Long reports a long-header packet; short-header packets carry only a
	// destination connection ID whose length the receiver chose.
	Long    bool
	Version uint32
	// Type is the long-header packet type, already mapped to version 1's
	// numbering (0 Initial, 1 0-RTT, 2 Handshake, 3 Retry) so callers do not
	// care that version 2 permutes them.
	Type int
	DCID []byte
	SCID []byte
}

// Long-header packet types, in version 1's numbering.
const (
	TypeInitial   = 0
	Type0RTT      = 1
	TypeHandshake = 2
	TypeRetry     = 3
)

// ParseHeader reads a packet's invariant header. For a short-header packet
// the destination connection ID's length is not on the wire; dcidLen names the
// length to read (0 reads none).
func ParseHeader(b []byte, dcidLen int) (Header, error) {
	if len(b) < 1 {
		return Header{}, ErrShortPacket
	}
	if b[0]&0x80 == 0 {
		// Short header: the fixed bit must be set (RFC 9000 §17.3).
		if b[0]&0x40 == 0 {
			return Header{}, ErrNotQUIC
		}
		if len(b) < 1+dcidLen {
			return Header{}, ErrShortPacket
		}
		return Header{DCID: append([]byte(nil), b[1:1+dcidLen]...)}, nil
	}
	if len(b) < 7 {
		return Header{}, ErrShortPacket
	}
	h := Header{Long: true, Version: binary.BigEndian.Uint32(b[1:5])}
	dcidLength := int(b[5])
	if dcidLength > 20 && h.Version != 0 {
		return Header{}, ErrNotQUIC
	}
	if len(b) < 6+dcidLength+1 {
		return Header{}, ErrShortPacket
	}
	h.DCID = append([]byte(nil), b[6:6+dcidLength]...)
	scidLength := int(b[6+dcidLength])
	if scidLength > 20 && h.Version != 0 {
		return Header{}, ErrNotQUIC
	}
	if len(b) < 7+dcidLength+scidLength {
		return Header{}, ErrShortPacket
	}
	h.SCID = append([]byte(nil), b[7+dcidLength:7+dcidLength+scidLength]...)
	if h.Version != 0 {
		if b[0]&0x40 == 0 {
			return Header{}, ErrNotQUIC
		}
		h.Type = packetType(h.Version, int(b[0]>>4)&0x03)
	}
	return h, nil
}

// packetType maps a version's long-header type bits onto version 1's.
func packetType(version uint32, bits int) int {
	if version == Version2 {
		// RFC 9369 §3.2: Initial 0b01, 0-RTT 0b10, Handshake 0b11, Retry 0b00.
		return [4]int{TypeRetry, TypeInitial, Type0RTT, TypeHandshake}[bits]
	}
	return bits
}

// LooksLikeQUIC reports a datagram whose first packet carries a long header
// for a version this daemon or the QUIC invariants recognise. It is the cheap
// test the UDP path runs before deciding to read further.
func LooksLikeQUIC(b []byte) bool {
	h, err := ParseHeader(b, 0)
	if err != nil || !h.Long {
		return false
	}
	return h.Version == Version1 || h.Version == Version2 || h.Version == 0 || h.Version&0x0f0f0f0f == 0x0a0a0a0a
}

// keys are one direction's Initial packet protection keys.
type keys struct {
	aead cipher.AEAD
	iv   []byte
	hp   cipher.Block
}

// clientInitialKeys derives the client's Initial keys from the client's first
// destination connection ID (RFC 9001 §5.2; RFC 9369 §3.3).
func clientInitialKeys(version uint32, dcid []byte) (*keys, error) {
	salt, prefix := salt1, "quic "
	switch version {
	case Version1:
	case Version2:
		salt, prefix = salt2, "quicv2 "
	default:
		return nil, ErrUnknownVersion
	}
	initial, err := hkdf.Extract(sha256.New, dcid, salt)
	if err != nil {
		return nil, err
	}
	secret, err := expandLabel(initial, "client in", 32)
	if err != nil {
		return nil, err
	}
	key, err := expandLabel(secret, prefix+"key", 16)
	if err != nil {
		return nil, err
	}
	iv, err := expandLabel(secret, prefix+"iv", 12)
	if err != nil {
		return nil, err
	}
	hpKey, err := expandLabel(secret, prefix+"hp", 16)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	hp, err := aes.NewCipher(hpKey)
	if err != nil {
		return nil, err
	}
	return &keys{aead: aead, iv: iv, hp: hp}, nil
}

// expandLabel is TLS 1.3's HKDF-Expand-Label with an empty context.
func expandLabel(secret []byte, label string, length int) ([]byte, error) {
	full := "tls13 " + label
	info := make([]byte, 0, 4+len(full))
	info = binary.BigEndian.AppendUint16(info, uint16(length))
	info = append(info, byte(len(full)))
	info = append(info, full...)
	info = append(info, 0)
	return hkdf.Expand(sha256.New, secret, string(info), length)
}

// readVarint reads a QUIC variable-length integer (RFC 9000 §16).
func readVarint(b []byte) (uint64, int, error) {
	if len(b) == 0 {
		return 0, 0, ErrShortPacket
	}
	length := 1 << (b[0] >> 6)
	if len(b) < length {
		return 0, 0, ErrShortPacket
	}
	value := uint64(b[0] & 0x3f)
	for i := 1; i < length; i++ {
		value = value<<8 | uint64(b[i])
	}
	return value, length, nil
}

// initialPacket is one decrypted client Initial: its header and its frames.
type initialPacket struct {
	header  Header
	payload []byte
}

// openInitials decrypts every client Initial packet coalesced in one datagram
// and returns them; other packet types in the datagram (0-RTT, Handshake) are
// skipped, since the daemon holds no keys for them. The keys are derived from
// the connection's original destination connection ID, which every client
// Initial carries until the server answers.
func openInitials(datagram []byte) ([]initialPacket, error) {
	var out []initialPacket
	rest := datagram
	for len(rest) > 0 {
		if rest[0]&0x80 == 0 {
			// A short-header packet ends the datagram (RFC 9000 §12.2).
			break
		}
		header, err := ParseHeader(rest, 0)
		if err != nil {
			if len(out) > 0 {
				break
			}
			return nil, err
		}
		if header.Version == 0 {
			return nil, ErrUnknownVersion
		}
		offset := 7 + len(header.DCID) + len(header.SCID)
		if header.Type == TypeRetry {
			break
		}
		if header.Type == TypeInitial {
			tokenLength, n, err := readVarint(rest[offset:])
			if err != nil {
				return nil, err
			}
			offset += n
			if uint64(len(rest)-offset) < tokenLength {
				return nil, ErrShortPacket
			}
			offset += int(tokenLength)
		}
		length, n, err := readVarint(rest[offset:])
		if err != nil {
			return nil, err
		}
		offset += n
		end := offset + int(length)
		if length > uint64(len(rest)) || end > len(rest) {
			return nil, ErrShortPacket
		}
		if header.Type == TypeInitial {
			payload, err := unprotect(rest[:end], offset, header)
			if err != nil {
				return nil, err
			}
			out = append(out, initialPacket{header: header, payload: payload})
		}
		rest = rest[end:]
	}
	if len(out) == 0 {
		return nil, ErrNotQUIC
	}
	return out, nil
}

// unprotect removes header protection and decrypts one Initial packet whose
// packet number starts at pnOffset (RFC 9001 §5.3, §5.4).
func unprotect(packet []byte, pnOffset int, header Header) ([]byte, error) {
	k, err := clientInitialKeys(header.Version, header.DCID)
	if err != nil {
		return nil, err
	}
	if len(packet) < pnOffset+4+16 {
		return nil, ErrShortPacket
	}
	mask := make([]byte, 16)
	k.hp.Encrypt(mask, packet[pnOffset+4:pnOffset+4+16])
	work := append([]byte(nil), packet...)
	work[0] ^= mask[0] & 0x0f
	pnLength := int(work[0]&0x03) + 1
	var pn uint64
	for i := 0; i < pnLength; i++ {
		work[pnOffset+i] ^= mask[1+i]
		pn = pn<<8 | uint64(work[pnOffset+i])
	}
	nonce := append([]byte(nil), k.iv...)
	for i := 0; i < 8; i++ {
		nonce[len(nonce)-1-i] ^= byte(pn >> (8 * i))
	}
	header0 := work[:pnOffset+pnLength]
	plaintext, err := k.aead.Open(nil, nonce, work[pnOffset+pnLength:], header0)
	if err != nil {
		return nil, ErrDecrypt
	}
	return plaintext, nil
}

// cryptoStream reassembles the CRYPTO frames of the client's Initial packets
// by offset. Clients split and reorder the ClientHello across frames and
// packets on purpose (Chrome's "chaos protection"), so arrival order means
// nothing; only offsets do.
type cryptoStream struct {
	chunks map[uint64][]byte
	size   int
}

// maxCryptoBytes bounds the reassembly: a ClientHello is a few kilobytes even
// with post-quantum key shares, and the sniffer must stay bounded.
const maxCryptoBytes = 64 << 10

func (s *cryptoStream) addFrames(payload []byte) error {
	if s.chunks == nil {
		s.chunks = map[uint64][]byte{}
	}
	rest := payload
	for len(rest) > 0 {
		frameType, n, err := readVarint(rest)
		if err != nil {
			return err
		}
		rest = rest[n:]
		switch {
		case frameType == 0x00 || frameType == 0x01: // PADDING, PING
		case frameType == 0x02 || frameType == 0x03: // ACK
			count := 4
			values := make([]uint64, 0, 4)
			for i := 0; i < count; i++ {
				v, n, err := readVarint(rest)
				if err != nil {
					return err
				}
				rest = rest[n:]
				values = append(values, v)
				if i == 2 {
					// Each further ACK range is a gap and a length.
					count += int(2 * v)
					if count > 1024 {
						return ErrShortPacket
					}
				}
			}
			if frameType == 0x03 {
				for i := 0; i < 3; i++ {
					_, n, err := readVarint(rest)
					if err != nil {
						return err
					}
					rest = rest[n:]
				}
			}
		case frameType == 0x06: // CRYPTO
			offset, n, err := readVarint(rest)
			if err != nil {
				return err
			}
			rest = rest[n:]
			length, n, err := readVarint(rest)
			if err != nil {
				return err
			}
			rest = rest[n:]
			if length > uint64(len(rest)) {
				return ErrShortPacket
			}
			if offset+length > maxCryptoBytes {
				return fmt.Errorf("quic: the ClientHello exceeds %d bytes", maxCryptoBytes)
			}
			if _, seen := s.chunks[offset]; !seen {
				s.chunks[offset] = append([]byte(nil), rest[:length]...)
				s.size += int(length)
			}
			rest = rest[length:]
		case frameType == 0x1c || frameType == 0x1d: // CONNECTION_CLOSE
			return errors.New("quic: the client closed the connection in its Initial")
		default:
			// No other frame is allowed in an Initial (RFC 9000 §12.4).
			return fmt.Errorf("quic: frame type 0x%x in an Initial packet", frameType)
		}
	}
	return nil
}

// contiguous is the stream's bytes from offset 0 up to the first gap.
func (s *cryptoStream) contiguous() []byte {
	var out []byte
	for {
		chunk, ok := s.chunks[uint64(len(out))]
		if !ok {
			// A chunk may overlap what is already assembled: find one that
			// starts inside it and extends it.
			extended := false
			for offset, data := range s.chunks {
				end := offset + uint64(len(data))
				if offset < uint64(len(out)) && end > uint64(len(out)) {
					out = append(out, data[uint64(len(out))-offset:]...)
					extended = true
					break
				}
			}
			if !extended {
				return out
			}
			continue
		}
		if len(chunk) == 0 {
			return out
		}
		out = append(out, chunk...)
	}
}

// clientHello returns the complete ClientHello handshake message once it has
// fully arrived, or nil.
func (s *cryptoStream) clientHello() []byte {
	data := s.contiguous()
	if len(data) < 4 || data[0] != 0x01 {
		return nil
	}
	need := int(data[1])<<16 | int(data[2])<<8 | int(data[3])
	if len(data) < 4+need {
		return nil
	}
	return data[:4+need]
}

// HexID renders a connection ID the way flows report it.
func HexID(id []byte) string { return hex.EncodeToString(id) }
