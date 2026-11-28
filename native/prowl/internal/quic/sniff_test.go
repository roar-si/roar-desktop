package quic

import (
	"context"
	"crypto/tls"
	"net"
	"testing"
	"time"

	quicgo "github.com/quic-go/quic-go"
)

// firstFlight dials a real quic-go client at a raw UDP socket and returns the
// datagrams the client sends before giving up — its genuine first flight, not
// a hand-built packet.
func firstFlight(t *testing.T, version quicgo.Version, serverName string, alpn []string) [][]byte {
	t.Helper()
	sink, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer sink.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	go func() {
		_, _ = quicgo.DialAddr(ctx, sink.LocalAddr().String(), &tls.Config{ServerName: serverName, NextProtos: alpn}, &quicgo.Config{Versions: []quicgo.Version{version}})
	}()
	var out [][]byte
	buf := make([]byte, 65536)
	_ = sink.SetReadDeadline(time.Now().Add(1200 * time.Millisecond))
	for {
		n, _, err := sink.ReadFromUDP(buf)
		if err != nil {
			break
		}
		out = append(out, append([]byte(nil), buf[:n]...))
	}
	if len(out) == 0 {
		t.Fatal("the client sent nothing")
	}
	return out
}

func sniffAll(t *testing.T, flight [][]byte) *Hello {
	t.Helper()
	var sniffer Sniffer
	for _, datagram := range flight {
		hello, err := sniffer.Feed(datagram)
		if err != nil {
			t.Fatalf("sniffing: %v", err)
		}
		if hello != nil {
			return hello
		}
	}
	t.Fatal("the flight never completed a ClientHello")
	return nil
}

func TestSnifferReadsARealVersion1ClientHello(t *testing.T) {
	flight := firstFlight(t, quicgo.Version1, "h3.example.test", []string{"h3"})
	if !LooksLikeQUIC(flight[0]) {
		t.Fatal("the first datagram does not look like QUIC")
	}
	hello := sniffAll(t, flight)
	if hello.ServerName != "h3.example.test" {
		t.Fatalf("server name %q", hello.ServerName)
	}
	if len(hello.ALPN) != 1 || hello.ALPN[0] != "h3" {
		t.Fatalf("ALPN %v", hello.ALPN)
	}
	if hello.Version != Version1 || len(hello.DCID) < 8 {
		t.Fatalf("version %x dcid %x", hello.Version, hello.DCID)
	}
	if hello.ECH {
		t.Fatal("ECH reported without the extension")
	}
}

func TestSnifferReadsARealVersion2ClientHello(t *testing.T) {
	flight := firstFlight(t, quicgo.Version2, "v2.example.test", []string{"h3", "doq"})
	hello := sniffAll(t, flight)
	if hello.Version != Version2 || hello.ServerName != "v2.example.test" {
		t.Fatalf("version %x server %q", hello.Version, hello.ServerName)
	}
	if len(hello.ALPN) != 2 || hello.ALPN[1] != "doq" {
		t.Fatalf("ALPN %v", hello.ALPN)
	}
}

func TestSnifferReassemblesReorderedCryptoFrames(t *testing.T) {
	flight := firstFlight(t, quicgo.Version1, "reorder.example.test", []string{"h3"})
	// Deliver the flight backwards: offsets, not arrival order, assemble it.
	reversed := make([][]byte, len(flight))
	for i := range flight {
		reversed[len(flight)-1-i] = flight[i]
	}
	var sniffer Sniffer
	var hello *Hello
	for _, datagram := range reversed {
		got, err := sniffer.Feed(datagram)
		if err != nil {
			t.Fatal(err)
		}
		if got != nil {
			hello = got
			break
		}
	}
	if hello == nil || hello.ServerName != "reorder.example.test" {
		t.Fatalf("hello %+v", hello)
	}
}

func TestSnifferRefusesWhatIsNotQUIC(t *testing.T) {
	var sniffer Sniffer
	if _, err := sniffer.Feed([]byte{0x16, 0xfe, 0xfd, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0}); err == nil {
		t.Fatal("a DTLS record was read as QUIC")
	}
	if LooksLikeQUIC([]byte("hello")) {
		t.Fatal("text looked like QUIC")
	}
}

func TestSnifferIsBounded(t *testing.T) {
	flight := firstFlight(t, quicgo.Version1, "bound.example.test", []string{"h3"})
	var sniffer Sniffer
	// The first datagram alone, repeated: the CRYPTO frames it lacks never
	// arrive, so the sniffer must give up rather than read forever.
	first := flight[0]
	stream := cryptoStream{}
	packets, err := openInitials(first)
	if err != nil {
		t.Fatal(err)
	}
	for _, packet := range packets {
		_ = stream.addFrames(packet.payload)
	}
	if stream.clientHello() != nil {
		t.Skip("this client's ClientHello fits one datagram; the bound is exercised elsewhere")
	}
	var lastErr error
	for i := 0; i < maxSniffDatagrams+2; i++ {
		_, lastErr = sniffer.Feed(first)
		if lastErr != nil {
			break
		}
	}
	if lastErr != ErrSniffLimit {
		t.Fatalf("expected the sniff limit, got %v", lastErr)
	}
}

func TestParseHeaderShortAndLong(t *testing.T) {
	short := append([]byte{0x40}, []byte{1, 2, 3, 4, 5, 6, 7, 8, 9}...)
	h, err := ParseHeader(short, 8)
	if err != nil || h.Long || HexID(h.DCID) != "0102030405060708" {
		t.Fatalf("short header %+v %v", h, err)
	}
	if _, err := ParseHeader([]byte{0x00, 1}, 0); err != ErrNotQUIC {
		t.Fatalf("a packet without the fixed bit: %v", err)
	}
	if VersionName(Version1) != "1" || VersionName(Version2) != "2" {
		t.Fatal("version names")
	}
}
