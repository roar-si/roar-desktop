//go:build windows

package procattr

import (
	"context"
	"encoding/binary"
	"net"
	"net/netip"
	"os"
	"sync"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"roar.app/prowl/internal/ipc"
)

// TestETWStructLayouts pins every mirrored struct to the size the Windows
// headers give it on amd64; a wrong field would shift everything after it.
func TestETWStructLayouts(t *testing.T) {
	if unsafe.Sizeof(uintptr(0)) != 8 {
		t.Skip("the layouts are pinned for 64-bit Windows")
	}
	for _, check := range []struct {
		name string
		got  uintptr
		want uintptr
	}{
		{"WNODE_HEADER", unsafe.Sizeof(wnodeHeader{}), 48},
		{"EVENT_TRACE_PROPERTIES", unsafe.Sizeof(eventTraceProperties{}), 120},
		{"EVENT_FILTER_DESCRIPTOR", unsafe.Sizeof(eventFilterDescriptor{}), 16},
		{"ENABLE_TRACE_PARAMETERS", unsafe.Sizeof(enableTraceParameters{}), 48},
		{"EVENT_TRACE_HEADER", unsafe.Sizeof(eventTraceHeader{}), 48},
		{"EVENT_TRACE", unsafe.Sizeof(eventTrace{}), 88},
		{"TIME_ZONE_INFORMATION", unsafe.Sizeof(windows.Timezoneinformation{}), 172},
		{"TRACE_LOGFILE_HEADER", unsafe.Sizeof(traceLogfileHeader{}), 280},
		{"EVENT_TRACE_LOGFILEW", unsafe.Sizeof(eventTraceLogfile{}), 448},
		{"EVENT_DESCRIPTOR", unsafe.Sizeof(eventDescriptor{}), 16},
		{"EVENT_HEADER", unsafe.Sizeof(eventHeader{}), 80},
		{"EVENT_RECORD", unsafe.Sizeof(eventRecord{}), 112},
	} {
		if check.got != check.want {
			t.Errorf("%s is %d bytes, want %d", check.name, check.got, check.want)
		}
	}
	if offset := unsafe.Offsetof(eventTraceLogfile{}.EventRecordCallback); offset != 424 {
		t.Errorf("EVENT_TRACE_LOGFILEW.EventRecordCallback is at %d, want 424", offset)
	}
	if offset := unsafe.Offsetof(eventRecord{}.UserData); offset != 96 {
		t.Errorf("EVENT_RECORD.UserData is at %d, want 96", offset)
	}
}

func kernelPayload(pid uint32, local, remote netip.AddrPort) []byte {
	var payload []byte
	payload = binary.LittleEndian.AppendUint32(payload, pid)
	payload = binary.LittleEndian.AppendUint32(payload, 0)
	payload = append(payload, remote.Addr().AsSlice()...)
	payload = append(payload, local.Addr().AsSlice()...)
	payload = binary.BigEndian.AppendUint16(payload, remote.Port())
	payload = binary.BigEndian.AppendUint16(payload, local.Port())
	return payload
}

func TestParseKernelNetworkEvents(t *testing.T) {
	local4 := netip.MustParseAddrPort("10.0.0.5:51515")
	remote4 := netip.MustParseAddrPort("93.184.216.34:443")
	row, ok := parseKernelNetworkEvent(12, kernelPayload(4242, local4, remote4))
	if !ok || row.PID != 4242 || row.Local != local4 || row.Protocol != ipc.ProtoTCP {
		t.Fatalf("TCPv4 connect parsed as %+v, %v", row, ok)
	}
	local6 := netip.MustParseAddrPort("[2001:db8::5]:40000")
	remote6 := netip.MustParseAddrPort("[2001:db8::1]:53")
	row, ok = parseKernelNetworkEvent(58, kernelPayload(77, local6, remote6))
	if !ok || row.PID != 77 || row.Local != local6 || row.Protocol != ipc.ProtoUDP {
		t.Fatalf("UDPv6 send parsed as %+v, %v", row, ok)
	}
	if _, ok := parseKernelNetworkEvent(10, kernelPayload(1, local4, remote4)); ok {
		t.Fatal("a per-packet TCP send event was accepted")
	}
	if _, ok := parseKernelNetworkEvent(12, []byte{1, 2, 3}); ok {
		t.Fatal("a truncated payload was accepted")
	}
	if _, ok := parseKernelNetworkEvent(12, kernelPayload(0, local4, remote4)); ok {
		t.Fatal("an event without a pid was accepted")
	}
}

// TestResolverAttributesFromTheFeedWhenTheSnapshotMisses drives the resolver
// with a feed that reports a socket no snapshot ever holds — the process that
// opened it is already gone — and expects the lookup to resolve from the feed.
func TestResolverAttributesFromTheFeedWhenTheSnapshotMisses(t *testing.T) {
	client := netip.MustParseAddrPort("10.0.0.9:60001")
	r := New(Config{LookupTimeout: 2 * time.Second})
	r.source = emptySource{}
	r.details = func(pid int) (string, string, string) { return "gone.exe", `C:\gone.exe`, "" }
	r.feed = func(ctx context.Context, record func(SocketRow)) error {
		time.Sleep(50 * time.Millisecond)
		record(SocketRow{Protocol: ipc.ProtoTCP, Local: client, PID: 9001})
		<-ctx.Done()
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go r.Run(ctx)
	info := r.Lookup(ctx, ipc.ProtoTCP, client)
	if info.Status != ipc.StatusResolved || info.PID != 9001 || info.Source != ipc.ProcessETW || info.Name != "gone.exe" {
		t.Fatalf("the lookup gave %+v, want pid 9001 from etw", info)
	}
}

type emptySource struct{}

func (emptySource) Sockets(context.Context) ([]SocketRow, error) { return nil, nil }

// TestEventFeedAgainstTheKernel runs the real ETW session: a TCP connection
// this process makes must be reported with this process's pid and the
// socket's local port. It needs administrator rights.
func TestEventFeedAgainstTheKernel(t *testing.T) {
	if os.Getenv("ROAR_E2E_ALLOW_PRIVILEGED") == "" {
		t.Skip("set ROAR_E2E_ALLOW_PRIVILEGED=1 to run the ETW session against the kernel")
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			conn.Close()
		}
	}()

	var mu sync.Mutex
	var seen []SocketRow
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan error, 1)
	go func() {
		stopped <- eventFeed(ctx, func(row SocketRow) {
			mu.Lock()
			seen = append(seen, row)
			mu.Unlock()
		})
	}()
	// The session needs a moment before its first events flow.
	time.Sleep(1500 * time.Millisecond)

	var local netip.AddrPort
	deadline := time.Now().Add(15 * time.Second)
	found := false
	for !found && time.Now().Before(deadline) {
		conn, err := net.Dial("tcp4", listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		local = conn.LocalAddr().(*net.TCPAddr).AddrPort()
		conn.Close()
		waitUntil := time.Now().Add(2 * time.Second)
		for !found && time.Now().Before(waitUntil) {
			mu.Lock()
			for _, row := range seen {
				if row.Protocol == ipc.ProtoTCP && row.Local.Port() == local.Port() && row.PID == os.Getpid() {
					found = true
				}
			}
			mu.Unlock()
			time.Sleep(50 * time.Millisecond)
		}
	}
	cancel()
	select {
	case err := <-stopped:
		if err != nil {
			t.Fatalf("the feed stopped with %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the feed did not stop")
	}
	if !found {
		mu.Lock()
		count := len(seen)
		mu.Unlock()
		t.Fatalf("no connect event for pid %d port %d among %d events", os.Getpid(), local.Port(), count)
	}
}
