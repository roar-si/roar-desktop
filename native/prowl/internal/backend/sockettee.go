// The upstream socket tee: the daemon's own connections to origins bypass the
// tunnel, so the tunnel tap never sees them. This tee wraps the upstream
// dialer and synthesises, from every byte its connections carry, the IP
// packets the machine actually put on the wire — an outbound segment for
// every write, an inbound one for every read, the handshake and the end of
// the connection with them — and hands them to the capture tap.
//
// The synthesised packets are honest about what they are: the transport
// header's checksums are correct, the sequence numbers are consistent within
// the connection, and the comment names them "upstream" with the daemon
// socket's own local port. An analyser reads them as the capture of the
// upstream leg they stand for, and the control plane joins them to their flow
// by that port and the flow-finished event.
package backend

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"net"
	"net/netip"
	"sync"

	"roar.app/prowl/internal/capture"
	"roar.app/prowl/internal/ipc"
)

// segmentSize is the largest payload one synthesised TCP segment carries,
// which is what an ordinary MTU-sized packet on the upstream wire holds.
const segmentSize = 1400

// halfCloseable is the half-close a TCP connection carries. A connection
// without one — which a production dialer never produces — is closed whole
// instead, which is what the relay does with it anyway.
type halfCloseable interface {
	CloseWrite() error
}

// teeDialer wraps an upstream dialer with the capture tap.
type teeDialer struct {
	inner UpstreamDialer
	tap   PacketTap
}

// withTap wraps a dialer with the tap, or returns it unchanged without one.
func withTap(dialer UpstreamDialer, tap PacketTap) UpstreamDialer {
	if dialer == nil || tap == nil {
		return dialer
	}
	return &teeDialer{inner: dialer, tap: tap}
}

// Dial opens one upstream TCP connection whose traffic is captured.
func (d *teeDialer) Dial(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
	conn, err := d.inner.Dial(ctx, destination)
	if err != nil {
		return nil, err
	}
	return d.wrap(conn, destination, ipc.TransportTCP), nil
}

// DialDatagram opens one upstream UDP socket whose datagrams are captured.
func (d *teeDialer) DialDatagram(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
	conn, err := d.inner.DialDatagram(ctx, destination)
	if err != nil {
		return nil, err
	}
	return d.wrap(conn, destination, ipc.TransportUDP), nil
}

// wrap builds the tee connection. The local endpoint is what the socket
// actually bound to; a connection whose local address is not an IP one —
// which a production dialer never produces — is captured without its local
// half rather than invented.
func (d *teeDialer) wrap(conn net.Conn, destination netip.AddrPort, transport string) net.Conn {
	local, ok := localEndpoint(conn)
	if !ok {
		return conn
	}
	tee := &teeConn{
		Conn:      conn,
		tap:       d.tap,
		transport: transport,
		local:     local,
		remote:    destination,
	}
	if transport == ipc.TransportTCP {
		tee.isnLocal = randomSequence()
		tee.isnRemote = randomSequence()
	}
	return tee
}

// localEndpoint reads the endpoint a dialed socket bound to.
func localEndpoint(conn net.Conn) (netip.AddrPort, bool) {
	var (
		ip  net.IP
		port int
	)
	switch addr := conn.LocalAddr().(type) {
	case *net.TCPAddr:
		ip, port = addr.IP, addr.Port
	case *net.UDPAddr:
		ip, port = addr.IP, addr.Port
	default:
		return netip.AddrPort{}, false
	}
	parsed, ok := netip.AddrFromSlice(ip)
	if !ok {
		return netip.AddrPort{}, false
	}
	return netip.AddrPortFrom(parsed.Unmap(), uint16(port)), true
}

// randomSequence draws one initial sequence number.
func randomSequence() uint32 {
	var bytes [4]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		return 1
	}
	return binary.LittleEndian.Uint32(bytes[:])
}

// teeConn is one upstream connection whose traffic is captured. Reads and
// writes pass through unchanged; their bytes are the payload of the packets
// the tee synthesises beside them.
type teeConn struct {
	net.Conn
	tap       PacketTap
	transport string
	local     netip.AddrPort
	remote    netip.AddrPort

	// TCP state. seqLocal is the next sequence number the local side sends,
	// seqRemote the next one the remote side has sent; each SYN and FIN
	// consumes one. The mutex orders the two pumps, which read and write
	// concurrently.
	mu         sync.Mutex
	isnLocal   uint32
	isnRemote  uint32
	seqLocal   uint32
	seqRemote  uint32
	synDone    bool
	finLocal   bool
	finRemote  bool
	resetLocal bool
}

// Write sends payload upstream and synthesises the outbound segment for it.
func (t *teeConn) Write(payload []byte) (int, error) {
	if t.transport == ipc.TransportTCP {
		t.open()
	}
	sent, err := t.Conn.Write(payload)
	if t.transport == ipc.TransportTCP {
		t.sentData(payload[:sent], err)
	} else {
		t.datagram(payload[:sent], capture.Outbound)
	}
	return sent, err
}

// Read receives upstream payload and synthesises the inbound segment for it.
// An EOF is the remote's FIN; an error is recorded as one too, since the
// connection's inbound half ended either way.
func (t *teeConn) Read(buffer []byte) (int, error) {
	received, err := t.Conn.Read(buffer)
	if t.transport == ipc.TransportTCP {
		if received > 0 {
			t.open()
			t.receivedData(buffer[:received])
		} else if err != nil && !t.finRemote {
			t.open()
			t.mu.Lock()
			t.finRemote = true
			packet := t.segment(capture.Inbound, t.seqRemote, t.seqLocal, flagFIN|flagACK, nil)
			t.seqRemote++
			t.mu.Unlock()
			t.emit(packet, capture.Inbound, ipc.TransportTCP)
		}
	} else if received > 0 {
		t.datagram(buffer[:received], capture.Inbound)
	}
	return received, err
}

// CloseWrite forwards the local half-close as the outbound FIN it is.
func (t *teeConn) CloseWrite() error {
	if t.transport == ipc.TransportTCP {
		t.open()
		t.mu.Lock()
		if !t.finLocal {
			t.finLocal = true
			packet := t.segment(capture.Outbound, t.seqLocal, t.seqRemote, flagFIN|flagACK, nil)
			t.seqLocal++
			t.mu.Unlock()
			t.emit(packet, capture.Outbound, ipc.TransportTCP)
		}
	}
	if closer, ok := t.Conn.(halfCloseable); ok {
		return closer.CloseWrite()
	}
	return nil
}

// Close ends the connection, and with it the synthesised stream: the local
// FIN, unless a write error already recorded the reset.
func (t *teeConn) Close() error {
	if t.transport == ipc.TransportTCP {
		t.mu.Lock()
		if !t.finLocal && !t.resetLocal && t.synDone {
			t.finLocal = true
			packet := t.segment(capture.Outbound, t.seqLocal, t.seqRemote, flagFIN|flagACK, nil)
			t.seqLocal++
			t.mu.Unlock()
			t.emit(packet, capture.Outbound, ipc.TransportTCP)
		} else {
			t.mu.Unlock()
		}
	}
	return t.Conn.Close()
}

// open emits the handshake the first time anything moves. A dial that
// succeeded carries an established connection, so the tee records the
// three-way handshake as already complete: SYN, SYN-ACK, and the local ACK.
func (t *teeConn) open() {
	t.mu.Lock()
	if t.synDone {
		t.mu.Unlock()
		return
	}
	t.synDone = true
	t.seqLocal = t.isnLocal + 1
	t.seqRemote = t.isnRemote + 1
	syn := t.segment(capture.Outbound, t.isnLocal, 0, flagSYN, nil)
	synAck := t.segment(capture.Inbound, t.isnRemote, t.isnLocal+1, flagSYN|flagACK, nil)
	ack := t.segment(capture.Outbound, t.seqLocal, t.seqRemote, flagACK, nil)
	t.mu.Unlock()
	t.emit(syn, capture.Outbound, ipc.TransportTCP)
	t.emit(synAck, capture.Inbound, ipc.TransportTCP)
	t.emit(ack, capture.Outbound, ipc.TransportTCP)
}

// sentData synthesises the outbound segments for a write, segment-sized. A
// failed write is the connection's reset.
func (t *teeConn) sentData(payload []byte, writeErr error) {
	if writeErr != nil {
		t.mu.Lock()
		if !t.resetLocal && t.synDone {
			t.resetLocal = true
			packet := t.segment(capture.Outbound, t.seqLocal, t.seqRemote, flagRST|flagACK, nil)
			t.mu.Unlock()
			t.emit(packet, capture.Outbound, ipc.TransportTCP)
			return
		}
		t.mu.Unlock()
		return
	}
	t.mu.Lock()
	packets := make([][]byte, 0, len(payload)/segmentSize+1)
	for sent := 0; sent < len(payload); {
		end := sent + segmentSize
		if end > len(payload) {
			end = len(payload)
		}
		flags := flagACK
		if end == len(payload) {
			flags |= flagPSH
		}
		packets = append(packets, t.segment(capture.Outbound, t.seqLocal, t.seqRemote, flags, payload[sent:end]))
		t.seqLocal += uint32(end - sent)
		sent = end
	}
	t.mu.Unlock()
	for _, packet := range packets {
		t.emit(packet, capture.Outbound, ipc.TransportTCP)
	}
}

// receivedData synthesises the inbound segments for a read, segment-sized.
func (t *teeConn) receivedData(payload []byte) {
	t.mu.Lock()
	packets := make([][]byte, 0, len(payload)/segmentSize+1)
	for received := 0; received < len(payload); {
		end := received + segmentSize
		if end > len(payload) {
			end = len(payload)
		}
		packets = append(packets, t.segment(capture.Inbound, t.seqRemote, t.seqLocal, flagPSH|flagACK, payload[received:end]))
		t.seqRemote += uint32(end - received)
		received = end
	}
	t.mu.Unlock()
	for _, packet := range packets {
		t.emit(packet, capture.Inbound, ipc.TransportTCP)
	}
}

// datagram synthesises one UDP packet.
func (t *teeConn) datagram(payload []byte, direction capture.Direction) {
	t.emit(t.udpPacket(direction, payload), direction, ipc.TransportUDP)
}

// emit hands one synthesised packet to the tap. The tee never slows the
// connection for the capture's sake: Tap is non-blocking by contract.
func (t *teeConn) emit(packet []byte, direction capture.Direction, transport string) {
	if packet == nil {
		return
	}
	meta := capture.PacketMeta{
		Source:    capture.SourceUpstream,
		Protocol:  transport,
		LocalPort: int(t.local.Port()),
	}
	t.tap.Tap(direction, packet, meta)
}

// The TCP header's flags, as the wire spells them.
const (
	flagFIN uint8 = 0x01
	flagSYN uint8 = 0x02
	flagRST uint8 = 0x04
	flagPSH uint8 = 0x08
	flagACK uint8 = 0x10
)

// segment builds one IPv4 or IPv6 packet carrying a TCP header with the
// given flags and payload, between the connection's own endpoints and with
// correct checksums.
func (t *teeConn) segment(direction capture.Direction, sequence, ack uint32, flags uint8, payload []byte) []byte {
	source, destination := t.local, t.remote
	if direction == capture.Inbound {
		source, destination = t.remote, t.local
	}
	header := make([]byte, 20)
	binary.BigEndian.PutUint16(header[0:2], source.Port())
	binary.BigEndian.PutUint16(header[2:4], destination.Port())
	binary.BigEndian.PutUint32(header[4:8], sequence)
	binary.BigEndian.PutUint32(header[8:12], ack)
	header[12] = 5 << 4 // data offset: 20 bytes, no options
	header[13] = flags
	binary.BigEndian.PutUint16(header[14:16], 0xffff) // window
	return t.ipPacket(direction, 6, header, payload, 16)
}

// udpPacket builds one IPv4 or IPv6 packet carrying a UDP header.
func (t *teeConn) udpPacket(direction capture.Direction, payload []byte) []byte {
	source, destination := t.local, t.remote
	if direction == capture.Inbound {
		source, destination = t.remote, t.local
	}
	header := make([]byte, 8)
	binary.BigEndian.PutUint16(header[0:2], source.Port())
	binary.BigEndian.PutUint16(header[2:4], destination.Port())
	binary.BigEndian.PutUint16(header[4:6], uint16(8+len(payload)))
	return t.ipPacket(direction, 17, header, payload, 6)
}

// ipPacket wraps a transport header and payload in the IP header the
// connection's address family needs. checksumOffset is the checksum field's
// position inside the transport header.
func (t *teeConn) ipPacket(direction capture.Direction, protocol byte, transportHeader, payload []byte, checksumOffset int) []byte {
	source, destination := t.local, t.remote
	if direction == capture.Inbound {
		source, destination = t.remote, t.local
	}
	if destination.Addr().Is4() || destination.Addr().Is4In6() {
		return ipv4Packet(source.Addr(), destination.Addr(), protocol, transportHeader, payload, checksumOffset)
	}
	return ipv6Packet(source.Addr(), destination.Addr(), protocol, transportHeader, payload, checksumOffset)
}

// ipv4Packet builds one IPv4 packet with its header checksum and the
// transport checksum's pseudo-header.
func ipv4Packet(source, destination netip.Addr, protocol byte, transportHeader, payload []byte, checksumOffset int) []byte {
	total := 20 + len(transportHeader) + len(payload)
	packet := make([]byte, total)
	packet[0] = 0x45 // version 4, IHL 5
	packet[2] = byte(total >> 8)
	packet[3] = byte(total)
	packet[8] = 64 // TTL
	packet[9] = protocol
	copy(packet[12:16], source.AsSlice())
	copy(packet[16:20], destination.AsSlice())
	copy(packet[20:], transportHeader)
	copy(packet[20+len(transportHeader):], payload)
	binary.BigEndian.PutUint16(packet[10:12], checksumOf(packet[:20]))
	body := make([]byte, 0, 12+len(transportHeader)+len(payload))
	body = append(body, packet[12:20]...)
	body = append(body, 0, 0, protocol, 0)
	body = append(body, transportHeader...)
	body = append(body, payload...)
	sum := checksumOf(body)
	if protocol == 17 && sum == 0 {
		sum = 0xffff
	}
	start := 20 + checksumOffset
	binary.BigEndian.PutUint16(packet[start:start+2], sum)
	return packet
}

// ipv6Packet builds one IPv6 packet. IPv6 has no header checksum; the
// transport checksum's pseudo-header carries the addresses instead.
func ipv6Packet(source, destination netip.Addr, protocol byte, transportHeader, payload []byte, checksumOffset int) []byte {
	total := len(transportHeader) + len(payload)
	packet := make([]byte, 40+total)
	packet[0] = 0x60 // version 6
	packet[4] = byte(total >> 8)
	packet[5] = byte(total)
	packet[6] = protocol
	copy(packet[8:24], source.AsSlice())
	copy(packet[24:40], destination.AsSlice())
	copy(packet[40:], transportHeader)
	copy(packet[40+len(transportHeader):], payload)
	body := make([]byte, 0, 40+len(transportHeader)+len(payload))
	body = append(body, packet[8:40]...)
	body = append(body, byte(total>>8), byte(total), 0, 0, 0, 0, 0, protocol)
	body = append(body, transportHeader...)
	body = append(body, payload...)
	sum := checksumOf(body)
	if protocol == 17 && sum == 0 {
		sum = 0xffff
	}
	start := 40 + checksumOffset
	binary.BigEndian.PutUint16(packet[start:start+2], sum)
	return packet
}

// checksumOf is the internet checksum of the even-padded buffer.
func checksumOf(buffer []byte) uint16 {
	var total uint32
	for i := 0; i+1 < len(buffer); i += 2 {
		total += uint32(buffer[i])<<8 | uint32(buffer[i+1])
	}
	if len(buffer)%2 == 1 {
		total += uint32(buffer[len(buffer)-1]) << 8
	}
	for total>>16 != 0 {
		total = (total >> 16) + (total & 0xffff)
	}
	return ^uint16(total)
}
