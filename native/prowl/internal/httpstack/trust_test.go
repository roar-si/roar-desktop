package httpstack

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"roar.app/prowl/internal/ipc"
)

// The TLS trust decisions of trust.go: the protected hosts, the certificate
// refusal memory, and the "trusted" decrypt scope.

// fakeProcesses answers a lookup with the process registered for the client
// address, or with a fallback for every other one, so a test names the
// client's process without a real attribution table.
type fakeProcesses struct {
	mu       sync.Mutex
	entries  map[string]ipc.ProcessInfo
	fallback ipc.ProcessInfo
}

func (f *fakeProcesses) Lookup(_ context.Context, _ string, client netip.AddrPort) ipc.ProcessInfo {
	f.mu.Lock()
	defer f.mu.Unlock()
	if info, ok := f.entries[client.String()]; ok {
		return info
	}
	return f.fallback
}

func resolvedProcess(pid int, path string) ipc.ProcessInfo {
	return ipc.ProcessInfo{PID: pid, Name: "client.exe", Path: path, Status: ipc.StatusResolved}
}

func okUpstream(t *testing.T, http2 bool) (*httptest.Server, *x509.CertPool) {
	t.Helper()
	return tlsUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "ok")
	}), http2)
}

// serveTransparentAs runs the stack's end the way the backend does, naming a
// chosen process for the connection so a test can attribute it.
func serveTransparentAs(t *testing.T, h *harness, pair transparentPair, destination, client string) chan error {
	t.Helper()
	result := make(chan error, 1)
	go func() {
		var peek []byte
		buffer := make([]byte, 4096)
		_ = pair.server.SetReadDeadline(time.Now().Add(5 * time.Second))
		for !Enough(peek) {
			n, err := pair.server.Read(buffer)
			peek = append(peek, buffer[:n]...)
			if err != nil {
				result <- err
				return
			}
		}
		_ = pair.server.SetReadDeadline(time.Time{})
		dest := netip.MustParseAddrPort(destination)
		upstream, err := net.Dial("tcp", destination)
		if err != nil {
			result <- err
			return
		}
		_, err = h.stack.ServeIdentified(context.Background(), WithPrefix(pair.server, peek), peek, Connection{
			Source:      ipc.SourceTransparent,
			Client:      netip.MustParseAddrPort(client),
			Destination: dest,
			Upstream:    upstream,
		})
		result <- err
	}()
	return result
}

func TestProtectedHostIsAlwaysRelayedWithoutDecryption(t *testing.T) {
	upstream, roots := okUpstream(t, true)
	h := newHarness(t, harnessOptions{roots: roots, protected: []string{"provider.test"}})

	// A protected host is relayed even though everything else would decrypt.
	hello := clientHelloBytes(t, "provider.test")
	pair := pipePair(t)
	outcome, err := h.stack.ServeIdentified(context.Background(), WithPrefix(pair.server, hello), hello, Connection{
		Source:      ipc.SourceTransparent,
		Client:      netip.MustParseAddrPort("127.0.0.1:40001"),
		Destination: netip.MustParseAddrPort("192.0.2.10:443"),
	})
	if !errors.Is(err, ErrPassthrough) {
		t.Fatalf("err = %v", err)
	}
	if !strings.Contains(outcome.Reason, "without decryption") || !strings.Contains(outcome.Reason, "providers") {
		t.Fatalf("reason = %q", outcome.Reason)
	}

	// Hosts that are not protected still decrypt for a trusting client.
	if got := h.do(h.client(true), "GET", upstream.URL+"/ok", "", nil); got.status != 200 {
		t.Fatalf("a normal host did not decrypt: %+v", got)
	}
}

func TestCertificateRefusalIsRememberedAndTheNextConnectionIsRelayed(t *testing.T) {
	upstream, roots := okUpstream(t, true)
	processes := &fakeProcesses{fallback: resolvedProcess(4242, `C:\apps\client.exe`)}
	h := newHarness(t, harnessOptions{roots: roots, processes: processes})
	destination := strings.TrimPrefix(upstream.URL, "https://")

	// First connection: the client does not trust Roar's leaf and aborts with
	// a certificate alert. The stack records the failed connection and
	// closes its end.
	pair := pipePair(t)
	done := serveTransparent(t, h, pair, destination)
	conn := tls.Client(pair.client, &tls.Config{ServerName: "example.com", RootCAs: x509.NewCertPool(), NextProtos: []string{"h2", "http/1.1"}})
	if err := conn.Handshake(); err == nil {
		t.Fatal("a client without Roar's authority accepted the leaf")
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("the refused connection did not end cleanly: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the refused connection did not end in time")
	}

	// Second connection, same process and host: relayed without decryption
	// and recorded, not failed again.
	hello := clientHelloBytes(t, "example.com")
	pair2 := pipePair(t)
	outcome, err := h.stack.ServeIdentified(context.Background(), WithPrefix(pair2.server, hello), hello, Connection{
		Source:      ipc.SourceTransparent,
		Client:      netip.MustParseAddrPort(pair2.client.LocalAddr().String()),
		Destination: netip.MustParseAddrPort(destination),
	})
	if !errors.Is(err, ErrPassthrough) {
		t.Fatalf("the connection after a refusal was not relayed: err = %v, outcome = %+v", err, outcome)
	}
	if !strings.Contains(outcome.Reason, "refused Roar's certificate") {
		t.Fatalf("reason = %q", outcome.Reason)
	}
}

func TestRefusalMemoryIsScopedToTheProcessAndTheHost(t *testing.T) {
	upstream, roots := okUpstream(t, true)
	h := newHarness(t, harnessOptions{
		roots: roots,
		processes: &fakeProcesses{
			entries: map[string]ipc.ProcessInfo{
				"127.0.0.1:41001": resolvedProcess(4242, `C:\apps\client.exe`),
				"127.0.0.1:41002": resolvedProcess(5151, `C:\apps\other.exe`),
			},
			fallback: resolvedProcess(4242, `C:\apps\client.exe`),
		},
	})
	destination := strings.TrimPrefix(upstream.URL, "https://")

	// One process refuses example.com.
	pair := pipePair(t)
	done := serveTransparent(t, h, pair, destination)
	conn := tls.Client(pair.client, &tls.Config{ServerName: "example.com", RootCAs: x509.NewCertPool(), NextProtos: []string{"h2", "http/1.1"}})
	if err := conn.Handshake(); err == nil {
		t.Fatal("a client without Roar's authority accepted the leaf")
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("the refused connection did not end cleanly: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the refused connection did not end in time")
	}

	// Another process decrypts the same host.
	otherPair := pipePair(t)
	otherDone := serveTransparentAs(t, h, otherPair, destination, "127.0.0.1:41002")
	otherConn := tls.Client(otherPair.client, &tls.Config{ServerName: "example.com", RootCAs: h.authority.Pool(), NextProtos: []string{"h2", "http/1.1"}})
	if err := otherConn.Handshake(); err != nil {
		t.Fatalf("a process that never refused was relayed: %v", err)
	}
	otherConn.Close()
	select {
	case err := <-otherDone:
		if err != nil {
			t.Fatalf("the other process's connection did not end cleanly: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the other process's connection did not end in time")
	}

	// The refusing process still decrypts another host it never refused.
	otherHello := clientHelloBytes(t, "other.test")
	pair2 := pipePair(t)
	outcome, err := h.stack.ServeIdentified(context.Background(), WithPrefix(pair2.server, otherHello), otherHello, Connection{
		Source:      ipc.SourceTransparent,
		Client:      netip.MustParseAddrPort("127.0.0.1:41001"),
		Destination: netip.MustParseAddrPort("192.0.2.13:443"),
	})
	if err != nil {
		t.Fatalf("the same process was relayed for a host it never refused: %v (%+v)", err, outcome)
	}
	// The decrypt path serves the connection until it closes.
	_ = pair2.client.Close()
}

func TestTrustedScopeRelaysProcessesOutsideTheTrustedTrees(t *testing.T) {
	upstream, roots := okUpstream(t, true)
	own := resolvedProcess(700, `C:\apps\Roar.exe`)

	// An untrusted process is relayed, even though it would accept the leaf.
	untrusted := newHarness(t, harnessOptions{
		roots:        roots,
		decryptScope: "trusted",
		processes:    &fakeProcesses{fallback: resolvedProcess(999, `C:\apps\untrusted.exe`)},
		tlsTrust:     []ipc.TrustedProcess{{PID: own.PID, Path: own.Path}},
	})
	hello := clientHelloBytes(t, "example.com")
	pair := pipePair(t)
	outcome, err := untrusted.stack.ServeIdentified(context.Background(), WithPrefix(pair.server, hello), hello, Connection{
		Source:      ipc.SourceTransparent,
		Client:      netip.MustParseAddrPort("127.0.0.1:40002"),
		Destination: netip.MustParseAddrPort("192.0.2.11:443"),
	})
	if !errors.Is(err, ErrPassthrough) || !strings.Contains(outcome.Reason, "limited to the applications that trust Roar") {
		t.Fatalf("outcome = %+v, err = %v", outcome, err)
	}

	// A member of the trusted tree — the registered root itself — decrypts.
	trusted := newHarness(t, harnessOptions{
		roots:        roots,
		decryptScope: "trusted",
		processes:    &fakeProcesses{fallback: own},
		tlsTrust:     []ipc.TrustedProcess{{PID: own.PID, Path: own.Path}},
	})
	destination := strings.TrimPrefix(upstream.URL, "https://")
	pair2 := pipePair(t)
	done := serveTransparent(t, trusted, pair2, destination)
	conn := tls.Client(pair2.client, &tls.Config{ServerName: "example.com", RootCAs: trusted.authority.Pool(), NextProtos: []string{"h2", "http/1.1"}})
	if err := conn.Handshake(); err != nil {
		t.Fatalf("a trusted tree member was relayed: %v", err)
	}
	if got := trusted.do(trusted.client(true), "GET", upstream.URL+"/ok", "", nil); got.status != 200 {
		t.Fatalf("the trusted tree's proxy client did not decrypt: %+v", got)
	}
	conn.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("the trusted connection did not end cleanly: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the trusted connection did not end in time")
	}
}

func TestUnattributableProcessIsRelayedInTheTrustedScope(t *testing.T) {
	_, roots := okUpstream(t, true)
	h := newHarness(t, harnessOptions{
		roots:        roots,
		decryptScope: "trusted",
		processes:    &fakeProcesses{fallback: ipc.ProcessInfo{Status: "timeout"}},
	})
	hello := clientHelloBytes(t, "example.com")
	pair := pipePair(t)
	outcome, err := h.stack.ServeIdentified(context.Background(), WithPrefix(pair.server, hello), hello, Connection{
		Source:      ipc.SourceTransparent,
		Client:      netip.MustParseAddrPort("127.0.0.1:40004"),
		Destination: netip.MustParseAddrPort("192.0.2.12:443"),
	})
	if !errors.Is(err, ErrPassthrough) || !strings.Contains(outcome.Reason, "limited to the applications that trust Roar") {
		t.Fatalf("outcome = %+v, err = %v", outcome, err)
	}
}

func TestCertificateRefusalClassification(t *testing.T) {
	if !certificateRefusal(tls.AlertError(48)) || !certificateRefusal(tls.AlertError(42)) || !certificateRefusal(tls.AlertError(46)) {
		t.Fatal("a certificate-class alert was not counted as a refusal")
	}
	if certificateRefusal(tls.AlertError(40)) || certificateRefusal(tls.AlertError(121)) {
		t.Fatal("a non-certificate alert was counted as a refusal")
	}
	if certificateRefusal(errors.New("read: connection reset")) || certificateRefusal(nil) {
		t.Fatal("a non-alert failure was counted as a refusal")
	}
	// The shape crypto/tls actually delivers a refusing client's alert in:
	// permanentError{net.OpError{Op: "remote error", Err: alert}}.
	for _, name := range []string{"tls: bad certificate", "tls: unknown CA", "tls: unsupported certificate"} {
		if !certificateRefusal(&permanentWrap{inner: remoteErrorOp(name)}) {
			t.Fatalf("the peer alert %q was not counted as a refusal", name)
		}
	}
	if certificateRefusal(remoteErrorOp("tls: handshake failure")) {
		t.Fatal("a non-certificate peer alert was counted as a refusal")
	}
}

// remoteErrorOp builds the net.OpError crypto/tls wraps a peer alert in.
func remoteErrorOp(message string) *net.OpError {
	return &net.OpError{Op: "remote error", Err: alertMessage(message)}
}

type alertMessage string

func (a alertMessage) Error() string { return string(a) }

// permanentWrap mirrors crypto/tls's unexported permanentError wrapper.
type permanentWrap struct{ inner error }

func (w *permanentWrap) Error() string { return w.inner.Error() }
func (w *permanentWrap) Unwrap() error { return w.inner }
