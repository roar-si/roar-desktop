package httpstack

import (
	"bufio"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.org/x/net/http2"

	"roar.app/prowl/internal/ipc"
)

// helloWith captures a real ClientHello from the standard library's client
// configured by configure.
func helloWith(t *testing.T, configure func(*tls.Config)) []byte {
	t.Helper()
	client, server := net.Pipe()
	defer server.Close()
	config := &tls.Config{ServerName: "app.test", InsecureSkipVerify: true}
	configure(config)
	go func() {
		conn := tls.Client(client, config)
		_ = conn.Handshake()
		client.Close()
	}()
	var hello []byte
	buffer := make([]byte, 4096)
	_ = server.SetReadDeadline(time.Now().Add(5 * time.Second))
	for !IsTLSClientHello(hello) {
		n, err := server.Read(buffer)
		hello = append(hello, buffer[:n]...)
		if err != nil {
			t.Fatalf("capturing the hello: %v", err)
		}
	}
	return hello
}

// echConfigList builds a valid ECHConfigList (draft-ietf-tls-esni §4) for a
// fresh X25519 key, so the client really sends encrypted_client_hello.
func echConfigList(t *testing.T, publicName string) []byte {
	t.Helper()
	key, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	var contents []byte
	contents = append(contents, 7)                             // config_id
	contents = binary.BigEndian.AppendUint16(contents, 0x0020) // DHKEM(X25519, HKDF-SHA256)
	public := key.PublicKey().Bytes()
	contents = binary.BigEndian.AppendUint16(contents, uint16(len(public)))
	contents = append(contents, public...)
	contents = binary.BigEndian.AppendUint16(contents, 4) // one suite
	contents = binary.BigEndian.AppendUint16(contents, 0x0001)
	contents = binary.BigEndian.AppendUint16(contents, 0x0001)
	contents = append(contents, 0) // maximum_name_length
	contents = append(contents, byte(len(publicName)))
	contents = append(contents, publicName...)
	contents = binary.BigEndian.AppendUint16(contents, 0) // extensions
	config := binary.BigEndian.AppendUint16(nil, 0xfe0d)
	config = binary.BigEndian.AppendUint16(config, uint16(len(contents)))
	config = append(config, contents...)
	return append(binary.BigEndian.AppendUint16(nil, uint16(len(config))), config...)
}

func serveHello(t *testing.T, h *harness, hello []byte, destination string) (Outcome, error) {
	t.Helper()
	pair := pipePair(t)
	return h.stack.ServeIdentified(context.Background(), WithPrefix(pair.server, hello), hello,
		Connection{Source: ipc.SourceTransparent, Destination: netip.MustParseAddrPort(destination)})
}

func TestEncryptedClientHelloIsRelayedAsMetadataOnly(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	list := echConfigList(t, "public.test")
	hello := helloWith(t, func(c *tls.Config) {
		c.MinVersion = tls.VersionTLS13
		c.NextProtos = []string{"h2", "http/1.1"}
		c.EncryptedClientHelloConfigList = list
	})
	parsed, err := ParseClientHello(hello)
	if err != nil || !parsed.ECH {
		t.Fatalf("the client did not send ECH: %+v %v", parsed, err)
	}
	if names := ECHPublicNames(list); len(names) != 1 || names[0] != "public.test" {
		t.Fatalf("public names %v", names)
	}
	// The extension alone is indistinguishable from GREASE, which Chrome sends
	// on every hello: without knowing the public name, the connection is
	// intercepted like any other (here it falls to the missing leaf).
	h.certs.SetDegraded(true)
	outcome, _ := serveHello(t, h, hello, "192.0.2.10:443")
	if outcome.Inspection == ipc.InspectionMetadataOnly {
		t.Fatalf("an unknown outer name was treated as real ECH: %+v", outcome)
	}
	h.certs.SetDegraded(false)
	// The ECH configuration an HTTPS record carried names public.test.
	h.stack.NoteECHConfigs(list)
	outcome, err = serveHello(t, h, hello, "192.0.2.10:443")
	if !errors.Is(err, ErrPassthrough) || outcome.Inspection != ipc.InspectionMetadataOnly || outcome.Host != "public.test" {
		t.Fatalf("outcome %+v err %v", outcome, err)
	}
	eventually(t, "the ECH diagnostic", func() bool {
		for _, event := range h.recorder.snapshot() {
			if event.Type == ipc.EventDiagnostic && event.Kind == ipc.DiagnosticECH && event.Host == "public.test" {
				return true
			}
		}
		return false
	})
}

func TestNonHTTPApplicationProtocolsArePassedThrough(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	hello := helloWith(t, func(c *tls.Config) { c.NextProtos = []string{"imap"} })
	outcome, err := serveHello(t, h, hello, "192.0.2.10:993")
	if !errors.Is(err, ErrPassthrough) || !strings.Contains(outcome.Reason, "imap") || outcome.Inspection != "" {
		t.Fatalf("outcome %+v err %v", outcome, err)
	}
	// No ALPN at all, on a port that is not HTTPS's: not known to be HTTP.
	hello = helloWith(t, func(c *tls.Config) {})
	outcome, err = serveHello(t, h, hello, "192.0.2.10:5061")
	if !errors.Is(err, ErrPassthrough) || !strings.Contains(outcome.Reason, "port 5061") {
		t.Fatalf("no-ALPN outcome %+v err %v", outcome, err)
	}
}

func TestPassthroughRuleRelaysAHostBlind(t *testing.T) {
	h := newHarness(t, harnessOptions{rules: []ipc.Rule{{
		ID: "p", Name: "bank app", Stage: "request",
		Match:   ipc.RuleMatch{Hosts: []string{"*.bank.test"}, Protocols: []string{"tcp", "quic"}},
		Actions: []ipc.RuleAction{{Type: "passthrough"}},
	}}})
	hello := helloWith(t, func(c *tls.Config) { c.ServerName = "api.bank.test"; c.NextProtos = []string{"h2"} })
	outcome, err := serveHello(t, h, hello, "192.0.2.10:443")
	if !errors.Is(err, ErrPassthrough) || len(outcome.Rules) != 1 || outcome.Rules[0] != "bank app" {
		t.Fatalf("outcome %+v err %v", outcome, err)
	}
	hello = helloWith(t, func(c *tls.Config) { c.ServerName = "other.test"; c.NextProtos = []string{"h2"} })
	h.certs.SetDegraded(true) // keep the other host from dialing anything
	outcome, _ = serveHello(t, h, hello, "192.0.2.10:443")
	if len(outcome.Rules) != 0 {
		t.Fatalf("the rule applied to another host: %+v", outcome)
	}
}

func mtlsUpstream(t *testing.T, version uint16, http2 bool) (*httptest.Server, *x509.CertPool) {
	t.Helper()
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "authenticated") }))
	server.EnableHTTP2 = http2
	server.TLS = &tls.Config{ClientAuth: tls.RequireAnyClientCert, MinVersion: version, MaxVersion: version}
	server.StartTLS()
	t.Cleanup(server.Close)
	pool := x509.NewCertPool()
	pool.AddCert(server.Certificate())
	return server, pool
}

func TestMutualTLSUpstreamIsDiagnosed(t *testing.T) {
	for _, tc := range []struct {
		name    string
		version uint16
		http2   bool
	}{{"TLS 1.2", tls.VersionTLS12, false}, {"TLS 1.3 HTTP/1.1", tls.VersionTLS13, false}, {"TLS 1.3 HTTP/2", tls.VersionTLS13, true}} {
		t.Run(tc.name, func(t *testing.T) {
			upstream, roots := mtlsUpstream(t, tc.version, tc.http2)
			h := newHarness(t, harnessOptions{roots: roots})
			pair := pipePair(t)
			destination := strings.TrimPrefix(upstream.URL, "https://")
			serveTransparent(t, h, pair, destination)
			protos := []string{"http/1.1"}
			if tc.http2 {
				protos = []string{"h2", "http/1.1"}
			}
			conn := tls.Client(pair.client, &tls.Config{ServerName: "example.com", RootCAs: h.authority.Pool(), NextProtos: protos})
			if err := conn.Handshake(); err != nil {
				t.Fatalf("the client handshake failed: %v", err)
			}
			if conn.ConnectionState().NegotiatedProtocol == "h2" {
				clientConn, err := (&http2.Transport{}).NewClientConn(conn)
				if err != nil {
					t.Fatal(err)
				}
				request, _ := http.NewRequest(http.MethodGet, "https://example.com/secret", nil)
				response, err := clientConn.RoundTrip(request)
				if err != nil {
					t.Fatal(err)
				}
				_, _ = io.ReadAll(response.Body)
				if response.StatusCode != http.StatusBadGateway {
					t.Fatalf("status %d", response.StatusCode)
				}
			} else {
				fmt.Fprint(conn, "GET /secret HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n")
				response, err := http.ReadResponse(bufio.NewReader(conn), nil)
				if err != nil {
					t.Fatal(err)
				}
				body, _ := io.ReadAll(response.Body)
				if response.StatusCode != http.StatusBadGateway {
					t.Fatalf("status %d body %q", response.StatusCode, body)
				}
			}
			defer func() {
				for _, e := range h.recorder.snapshot() {
					if e.Finish != nil && e.Finish.Error != nil {
						t.Logf("finish error: %s", *e.Finish.Error)
					}
					if e.Type == ipc.EventDiagnostic {
						t.Logf("diag %s: %s", e.Kind, e.Message)
					}
				}
			}()
			eventually(t, "the mutual TLS diagnostic", func() bool {
				for _, event := range h.recorder.snapshot() {
					if event.Type == ipc.EventDiagnostic && event.Kind == ipc.DiagnosticMTLS && strings.Contains(event.Message, "client certificate") {
						return true
					}
				}
				return false
			})
		})
	}
}

func TestDNSOverHTTPSIsDescribed(t *testing.T) {
	answer := dnsmessage.Message{Header: dnsmessage.Header{ID: 0, Response: true},
		Questions: []dnsmessage.Question{{Name: dnsmessage.MustNewName("doh.example.test."), Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET}},
		Answers: []dnsmessage.Resource{{Header: dnsmessage.ResourceHeader{Name: dnsmessage.MustNewName("doh.example.test."), Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60},
			Body: &dnsmessage.AResource{A: [4]byte{203, 0, 113, 9}}}}}
	packed, _ := answer.Pack()
	upstream, roots := tlsUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/dns-message")
		_, _ = w.Write(packed)
	}), true)
	h := newHarness(t, harnessOptions{roots: roots})
	client := h.client(true)
	response, err := client.Post(upstream.URL+"/dns-query", "application/dns-message", strings.NewReader("query"))
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.ReadAll(response.Body)
	response.Body.Close()
	_, finish := h.recorder.finishedURL(t, "/dns-query")
	if finish.DNS == nil || !finish.DNS.DoH || finish.DNS.QName != "doh.example.test" || finish.DNS.Answers[0] != "A 203.0.113.9" {
		t.Fatalf("dns %+v", finish.DNS)
	}
}

func TestGREASEECHFromARealClientIsStillDecrypted(t *testing.T) {
	// A Go client without an ECH configuration sends no ECH extension; a
	// GREASE hello is simulated by learning an unrelated public name and
	// checking that a hello for a real host is not affected by it.
	h := newHarness(t, harnessOptions{})
	h.stack.NoteECHConfigs(echConfigList(t, "cover.test"))
	if h.stack.RealECH("www.example.test") || !h.stack.RealECH("cover.test") || h.stack.RealECH("") {
		t.Fatal("real ECH is judged by anything but a known public name")
	}
	h.stack.NoteECHRequired("insisted.test")
	if !h.stack.RealECH("insisted.test") {
		t.Fatal("an ech_required refusal was not remembered")
	}
}
