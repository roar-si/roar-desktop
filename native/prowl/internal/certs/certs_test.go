package certs_test

import (
	"context"
	"errors"
	"net/netip"
	"sync"
	"testing"
	"time"

	"roar.app/prowl/internal/certs"
	"roar.app/prowl/internal/certs/certstest"
	"roar.app/prowl/internal/ipc"
)

func TestLeafIsIssuedOnceAndCached(t *testing.T) {
	authority := certstest.MustNew()
	cache := certs.New(authority, certs.Config{})
	first, err := cache.Get(context.Background(), "Example.COM.", netip.Addr{}, []string{"h2"})
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	second, err := cache.Get(context.Background(), "example.com", netip.Addr{}, nil)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if first != second {
		t.Fatal("the second handshake did not reuse the cached leaf")
	}
	if got := authority.Requests.Load(); got != 1 {
		t.Fatalf("issued %d leaves for one host, want 1", got)
	}
	if err := first.Certificate.Leaf.VerifyHostname("example.com"); err != nil {
		t.Fatalf("leaf does not cover the host: %v", err)
	}
	if first.SPKI != authority.SPKI() {
		t.Fatalf("SPKI = %q, want the shared key's %q", first.SPKI, authority.SPKI())
	}
}

func TestEveryLeafSharesOneSPKI(t *testing.T) {
	authority := certstest.MustNew()
	cache := certs.New(authority, certs.Config{})
	var pins []string
	for _, host := range []string{"a.test", "b.test", "c.example.org"} {
		leaf, err := cache.Get(context.Background(), host, netip.Addr{}, nil)
		if err != nil {
			t.Fatalf("Get(%s): %v", host, err)
		}
		pins = append(pins, leaf.SPKI)
	}
	for _, pin := range pins[1:] {
		if pin != pins[0] {
			t.Fatalf("leaves carry different pins: %v", pins)
		}
	}
}

func TestEmptySNIGetsAnAddressLeaf(t *testing.T) {
	authority := certstest.MustNew()
	cache := certs.New(authority, certs.Config{})
	address := netip.MustParseAddr("::ffff:93.184.216.34")
	leaf, err := cache.Get(context.Background(), "", address, nil)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if err := leaf.Certificate.Leaf.VerifyHostname("93.184.216.34"); err != nil {
		t.Fatalf("leaf has no IP SAN for the address: %v", err)
	}
	if certs.Key("", address) != "93.184.216.34" {
		t.Fatalf("an IPv4-mapped address must key as its IPv4 form, got %q", certs.Key("", address))
	}
}

func TestConcurrentHandshakesShareOneRequest(t *testing.T) {
	authority := certstest.MustNew()
	authority.Delay.Store(int64(50 * time.Millisecond))
	cache := certs.New(authority, certs.Config{})
	var wg sync.WaitGroup
	leaves := make([]*certs.Leaf, 16)
	for i := range leaves {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			leaf, err := cache.Get(context.Background(), "shared.test", netip.Addr{}, nil)
			if err != nil {
				t.Errorf("Get: %v", err)
			}
			leaves[i] = leaf
		}(i)
	}
	wg.Wait()
	if got := authority.Requests.Load(); got != 1 {
		t.Fatalf("16 concurrent handshakes made %d requests, want 1", got)
	}
	for _, leaf := range leaves {
		if leaf != leaves[0] {
			t.Fatal("concurrent handshakes received different leaves")
		}
	}
}

func TestDegradedUsesOnlyCachedLeaves(t *testing.T) {
	authority := certstest.MustNew()
	cache := certs.New(authority, certs.Config{})
	if _, err := cache.Get(context.Background(), "cached.test", netip.Addr{}, nil); err != nil {
		t.Fatalf("Get: %v", err)
	}
	cache.SetDegraded(true)
	if _, err := cache.Get(context.Background(), "cached.test", netip.Addr{}, nil); err != nil {
		t.Fatalf("a cached leaf must keep working while degraded: %v", err)
	}
	if _, err := cache.Get(context.Background(), "new.test", netip.Addr{}, nil); !errors.Is(err, certs.ErrNotCached) {
		t.Fatalf("err = %v, want ErrNotCached for an uncached host while degraded", err)
	}
	if got := authority.Requests.Load(); got != 1 {
		t.Fatalf("a degraded cache asked the control plane: %d requests", got)
	}
	cache.SetDegraded(false)
	if _, err := cache.Get(context.Background(), "new.test", netip.Addr{}, nil); err != nil {
		t.Fatalf("after the control plane returned: %v", err)
	}
}

func TestIssuerFailureIsReportedAndNotCached(t *testing.T) {
	authority := certstest.MustNew()
	failure := errors.New("the authority is not ready")
	authority.Fail.Store(&failure)
	cache := certs.New(authority, certs.Config{})
	if _, err := cache.Get(context.Background(), "x.test", netip.Addr{}, nil); !errors.Is(err, certs.ErrUnavailable) {
		t.Fatalf("err = %v, want ErrUnavailable", err)
	}
	authority.Fail.Store(nil)
	if _, err := cache.Get(context.Background(), "x.test", netip.Addr{}, nil); err != nil {
		t.Fatalf("a failure must not be cached: %v", err)
	}
}

func TestSlowIssuerIsBounded(t *testing.T) {
	authority := certstest.MustNew()
	authority.Delay.Store(int64(time.Second))
	cache := certs.New(authority, certs.Config{Timeout: 50 * time.Millisecond})
	start := time.Now()
	if _, err := cache.Get(context.Background(), "slow.test", netip.Addr{}, nil); err == nil {
		t.Fatal("a control plane slower than the timeout produced a leaf")
	}
	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		t.Fatalf("the handshake waited %s, beyond the timeout", elapsed)
	}
}

func TestLRUEvictsTheLeastRecentlyUsed(t *testing.T) {
	authority := certstest.MustNew()
	cache := certs.New(authority, certs.Config{Capacity: 2})
	ctx := context.Background()
	for _, host := range []string{"a.test", "b.test"} {
		if _, err := cache.Get(ctx, host, netip.Addr{}, nil); err != nil {
			t.Fatal(err)
		}
	}
	// Touch a.test so b.test is the oldest, then add a third.
	if cache.Cached("a.test", netip.Addr{}) == nil {
		t.Fatal("a.test should be cached")
	}
	if _, err := cache.Get(ctx, "c.test", netip.Addr{}, nil); err != nil {
		t.Fatal(err)
	}
	if cache.Len() != 2 {
		t.Fatalf("Len = %d, want 2", cache.Len())
	}
	if cache.Cached("b.test", netip.Addr{}) != nil {
		t.Fatal("the least recently used leaf was kept")
	}
	if cache.Cached("a.test", netip.Addr{}) == nil || cache.Cached("c.test", netip.Addr{}) == nil {
		t.Fatal("a recently used leaf was evicted")
	}
}

func TestParseRefusesUnusableAnswers(t *testing.T) {
	authority := certstest.MustNew()
	good, err := authority.Leaf(context.Background(), ipc.LeafRequest{Host: "ok.test"})
	if err != nil {
		t.Fatal(err)
	}
	other := certstest.MustNew()
	foreign, _ := other.Leaf(context.Background(), ipc.LeafRequest{Host: "ok.test"})
	cases := map[string]ipc.LeafResult{
		"garbage":           {Certificate: "not pem", Key: "not pem"},
		"mismatched key":    {Certificate: good.Certificate, Key: foreign.Key},
		"authority as leaf": {Certificate: authority.PEM(), Key: good.Key},
	}
	for name, result := range cases {
		if _, err := certs.Parse(result); err == nil {
			t.Errorf("%s: Parse accepted an unusable leaf", name)
		}
	}
	if _, err := certs.Parse(good); err != nil {
		t.Fatalf("a good leaf was refused: %v", err)
	}
}
