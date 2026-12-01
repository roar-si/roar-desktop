package quic

import (
	"errors"

	"roar.app/prowl/internal/httpstack"
)

// Hello is what a QUIC client's first flight says about the connection before
// any key is negotiated: the facts a metadata-only flow reports, and the facts
// the interception decision is made on.
type Hello struct {
	Version uint32
	// DCID is the client's original destination connection ID; SCID its own.
	DCID []byte
	SCID []byte
	// ServerName is the SNI the ClientHello carries. With Encrypted Client
	// Hello it is the outer, public name.
	ServerName string
	ALPN       []string
	// ECH reports an encrypted_client_hello extension.
	ECH bool
	// ZeroRTT reports a 0-RTT packet coalesced with or following the Initial.
	ZeroRTT bool
	// OwnerPID is the client process, when the data plane attributed it; a
	// refused leaf is remembered against it.
	OwnerPID int
}

// Sniffer reads a client's first datagrams until its ClientHello is complete.
// It is fed datagrams in arrival order and is bounded: a flight that does not
// produce a ClientHello within maxSniffDatagrams datagrams is not one the
// daemon can read.
type Sniffer struct {
	stream    cryptoStream
	header    Header
	have      bool
	datagrams int
	zeroRTT   bool
}

// maxSniffDatagrams bounds how many datagrams the sniffer reads. Chrome's
// ClientHello with a post-quantum key share spans two or three Initials.
const maxSniffDatagrams = 8

// ErrSniffLimit reports a first flight that never completed a ClientHello.
var ErrSniffLimit = errors.New("quic: the client's first flight did not complete a ClientHello")

// Feed adds one client datagram. It returns the Hello once the ClientHello is
// complete, nil while more is needed, or an error for a flight the daemon
// cannot read — which the caller relays blind.
func (s *Sniffer) Feed(datagram []byte) (*Hello, error) {
	s.datagrams++
	if s.datagrams > maxSniffDatagrams {
		return nil, ErrSniffLimit
	}
	if containsZeroRTT(datagram) {
		s.zeroRTT = true
	}
	packets, err := openInitials(datagram)
	if err != nil {
		if errors.Is(err, ErrNotQUIC) && s.have {
			// A datagram with no Initial (a lone 0-RTT packet) after the
			// first: nothing to add.
			return nil, nil
		}
		return nil, err
	}
	for _, packet := range packets {
		if !s.have {
			s.header, s.have = packet.header, true
		}
		if err := s.stream.addFrames(packet.payload); err != nil {
			return nil, err
		}
	}
	message := s.stream.clientHello()
	if message == nil {
		return nil, nil
	}
	parsed, err := httpstack.ParseClientHello(asRecords(message))
	if err != nil {
		return nil, err
	}
	return &Hello{
		Version:    s.header.Version,
		DCID:       s.header.DCID,
		SCID:       s.header.SCID,
		ServerName: parsed.ServerName,
		ALPN:       parsed.ALPN,
		ECH:        parsed.ECH,
		ZeroRTT:    s.zeroRTT,
	}, nil
}

// asRecords frames a handshake message as TLS records, the shape the standard
// library's parser reads: QUIC carries TLS handshake messages without the
// record layer (RFC 9001 §4).
func asRecords(message []byte) []byte {
	out := make([]byte, 0, len(message)+5*(len(message)/16384+1))
	for len(message) > 0 {
		n := len(message)
		if n > 16384 {
			n = 16384
		}
		out = append(out, 0x16, 0x03, 0x01, byte(n>>8), byte(n))
		out = append(out, message[:n]...)
		message = message[n:]
	}
	return out
}

// containsZeroRTT reports a 0-RTT long-header packet anywhere among the
// datagram's coalesced packets.
func containsZeroRTT(datagram []byte) bool {
	rest := datagram
	for len(rest) > 0 && rest[0]&0x80 != 0 {
		header, err := ParseHeader(rest, 0)
		if err != nil || header.Version == 0 || header.Type == TypeRetry {
			return false
		}
		if header.Type == Type0RTT {
			return true
		}
		offset := 7 + len(header.DCID) + len(header.SCID)
		if header.Type == TypeInitial {
			tokenLength, n, err := readVarint(rest[offset:])
			if err != nil {
				return false
			}
			offset += n + int(tokenLength)
			if offset > len(rest) {
				return false
			}
		}
		length, n, err := readVarint(rest[offset:])
		if err != nil {
			return false
		}
		end := offset + n + int(length)
		if end > len(rest) || end <= 0 {
			return false
		}
		rest = rest[end:]
	}
	return false
}
