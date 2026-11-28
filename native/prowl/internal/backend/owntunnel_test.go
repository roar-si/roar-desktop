package backend

import (
	"testing"
	"time"
)

func TestOwnTunnelCoversTheLiveTunnelAndTheGraceAfterClose(t *testing.T) {
	b := New(Config{Logger: quietLogger()})
	if b.OwnTunnel("utun4") || b.OwnTunnel("") {
		t.Fatal("a backend that opened nothing owns a tunnel")
	}
	b.recordTunnel("utun4", false)
	if !b.OwnTunnel("utun4") {
		t.Fatal("the open tunnel is not owned")
	}
	b.recordTunnel("utun4", true)
	if !b.OwnTunnel("utun4") {
		t.Fatal("a tunnel closed a moment ago is not owned during the grace window")
	}
	// Past the window the name may be another program's tunnel.
	b.tunnelsMu.Lock()
	b.tunnels["utun4"] = time.Now().Add(-ownTunnelGrace - time.Second)
	b.tunnelsMu.Unlock()
	if b.OwnTunnel("utun4") {
		t.Fatal("a tunnel closed beyond the grace window is still claimed")
	}
	if b.OwnTunnel("utun9") {
		t.Fatal("a tunnel the backend never opened is claimed")
	}
}

func TestStartAndStopRecordTheTunnelAsOwned(t *testing.T) {
	backend, device, _ := startedBackend(t, Config{})
	name := device.Name()
	if !backend.OwnTunnel(name) {
		t.Fatalf("the running tunnel %q is not owned", name)
	}
	if err := backend.Stop(t.Context()); err != nil {
		t.Fatal(err)
	}
	if !backend.OwnTunnel(name) {
		t.Fatalf("the just-stopped tunnel %q is not owned during the grace window", name)
	}
}
