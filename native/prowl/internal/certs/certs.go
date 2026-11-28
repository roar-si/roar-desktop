// Package certs is the daemon's side of certificate custody: it obtains leaf
// certificates from the control plane, which alone holds the authority's
// private key, and caches them so a TLS handshake rarely waits for one.
//
// The plan's rules for a leaf, implemented here:
//
//   - The daemon never signs anything. It asks the control plane (`ca.leaf`
//     over the authenticated channel) and caches the answer by host: an LRU of
//     2,000 leaves, refreshed before expiry.
//   - A client that sends no SNI gets a leaf for the address it connected to,
//     with an IP SAN.
//   - Concurrent handshakes for one host share one request.
//   - While the control plane is silent (degraded), only cached leaves are
//     used. A flow whose leaf is not cached is relayed blind — passthrough —
//     never blackholed and never held waiting for an app that is not there.
package certs

import (
	"container/list"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"roar.app/prowl/internal/ipc"
)

// DefaultCapacity is the plan's cache size.
const DefaultCapacity = 2_000

// DefaultTimeout bounds one request to the control plane. A handshake that
// waits longer than this is better relayed blind than held.
const DefaultTimeout = 10 * time.Second

// refreshMargin renews a cached leaf this long before it expires, so a
// long-lived cache never hands out a certificate that lapses mid-handshake.
const refreshMargin = time.Hour

// Issuer obtains a leaf from the control plane.
type Issuer interface {
	Leaf(ctx context.Context, request ipc.LeafRequest) (ipc.LeafResult, error)
}

// IssuerFunc adapts a function to Issuer.
type IssuerFunc func(ctx context.Context, request ipc.LeafRequest) (ipc.LeafResult, error)

// Leaf calls the function.
func (f IssuerFunc) Leaf(ctx context.Context, request ipc.LeafRequest) (ipc.LeafResult, error) {
	return f(ctx, request)
}

// ErrNotCached reports that the cache holds no leaf for the host and may not
// ask for one, because the control plane is silent.
var ErrNotCached = errors.New("certs: no cached leaf, and the control plane is unavailable to issue one")

// ErrUnavailable wraps a control plane that could not issue a leaf.
var ErrUnavailable = errors.New("certs: the control plane could not issue a leaf")

// Leaf is a cached certificate, ready for a TLS server.
type Leaf struct {
	Certificate *tls.Certificate
	// SPKI is base64(SHA-256(SubjectPublicKeyInfo)), the pin Chrome's SPKI
	// switch takes. Every Roar leaf shares one key, so every leaf has the same.
	SPKI      string
	ExpiresAt time.Time
	Serial    string
}

type entry struct {
	key  string
	leaf *Leaf
}

type inflight struct {
	done chan struct{}
	leaf *Leaf
	err  error
}

// Cache is the leaf cache. It is safe for concurrent use.
type Cache struct {
	issuer   Issuer
	capacity int
	timeout  time.Duration
	now      func() time.Time

	mu      sync.Mutex
	order   *list.List
	entries map[string]*list.Element
	pending map[string]*inflight

	degraded atomic.Bool
	issued   atomic.Int64
	hits     atomic.Int64
}

// Config tunes a cache. Zero values take the defaults.
type Config struct {
	Capacity int
	Timeout  time.Duration
	Now      func() time.Time
}

// New builds a cache over an issuer.
func New(issuer Issuer, config Config) *Cache {
	if config.Capacity <= 0 {
		config.Capacity = DefaultCapacity
	}
	if config.Timeout <= 0 {
		config.Timeout = DefaultTimeout
	}
	if config.Now == nil {
		config.Now = time.Now
	}
	return &Cache{
		issuer:   issuer,
		capacity: config.Capacity,
		timeout:  config.Timeout,
		now:      config.Now,
		order:    list.New(),
		entries:  make(map[string]*list.Element),
		pending:  make(map[string]*inflight),
	}
}

// SetDegraded switches to cached-only operation while the control plane is
// silent, and back.
func (c *Cache) SetDegraded(degraded bool) { c.degraded.Store(degraded) }

// Degraded reports cached-only operation.
func (c *Cache) Degraded() bool { return c.degraded.Load() }

// Stats is how many leaves were issued and how many handshakes the cache
// served without asking.
func (c *Cache) Stats() (issued, hits int64) { return c.issued.Load(), c.hits.Load() }

// Clear forgets every leaf, as when the authority was replaced.
func (c *Cache) Clear() {
	c.mu.Lock()
	c.order.Init()
	c.entries = make(map[string]*list.Element)
	c.mu.Unlock()
}

// Key is the cache key for a handshake: the SNI, lowercased, or the address
// the client connected to when it sent none.
func Key(serverName string, address netip.Addr) string {
	name := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(serverName)), ".")
	if name != "" {
		return name
	}
	if address.IsValid() {
		return address.Unmap().String()
	}
	return ""
}

// Get returns the leaf for a handshake, from the cache or from the control
// plane. alpn is what the client offered, passed through for the record.
func (c *Cache) Get(ctx context.Context, serverName string, address netip.Addr, alpn []string) (*Leaf, error) {
	key := Key(serverName, address)
	if key == "" {
		return nil, errors.New("certs: a handshake with neither a server name nor an address cannot be given a leaf")
	}
	if leaf := c.cached(key); leaf != nil {
		c.hits.Add(1)
		return leaf, nil
	}
	if c.degraded.Load() {
		return nil, ErrNotCached
	}

	c.mu.Lock()
	if waiting, ok := c.pending[key]; ok {
		c.mu.Unlock()
		select {
		case <-waiting.done:
			return waiting.leaf, waiting.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	call := &inflight{done: make(chan struct{})}
	c.pending[key] = call
	c.mu.Unlock()

	// The request outlives the handshake that started it: a second handshake
	// for the same host may be waiting on it, and a leaf obtained after the
	// first client gave up is still worth caching.
	issueCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), c.timeout)
	request := ipc.LeafRequest{Host: strings.TrimSuffix(strings.ToLower(serverName), ".")}
	if address.IsValid() {
		request.Address = address.Unmap().String()
	}
	if len(alpn) > 0 {
		request.ALPN = append([]string(nil), alpn...)
		if len(request.ALPN) > 8 {
			request.ALPN = request.ALPN[:8]
		}
	}
	go func() {
		defer cancel()
		leaf, err := c.issue(issueCtx, request)
		call.leaf, call.err = leaf, err
		c.mu.Lock()
		delete(c.pending, key)
		if err == nil {
			c.store(key, leaf)
		}
		c.mu.Unlock()
		close(call.done)
	}()

	select {
	case <-call.done:
		return call.leaf, call.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Cached returns the leaf for a handshake only if it is cached.
func (c *Cache) Cached(serverName string, address netip.Addr) *Leaf {
	return c.cached(Key(serverName, address))
}

func (c *Cache) cached(key string) *Leaf {
	c.mu.Lock()
	defer c.mu.Unlock()
	element, ok := c.entries[key]
	if !ok {
		return nil
	}
	leaf := element.Value.(*entry).leaf
	if c.now().Add(refreshMargin).After(leaf.ExpiresAt) && !c.degraded.Load() {
		// Close to expiry: drop it so the next handshake asks again. While
		// degraded a nearly expired leaf is still better than none, until it
		// actually lapses.
		c.order.Remove(element)
		delete(c.entries, key)
		return nil
	}
	if !c.now().Before(leaf.ExpiresAt) {
		c.order.Remove(element)
		delete(c.entries, key)
		return nil
	}
	c.order.MoveToFront(element)
	return leaf
}

// store records a leaf, evicting the least recently used beyond capacity.
// Called with c.mu held.
func (c *Cache) store(key string, leaf *Leaf) {
	if element, ok := c.entries[key]; ok {
		element.Value.(*entry).leaf = leaf
		c.order.MoveToFront(element)
		return
	}
	c.entries[key] = c.order.PushFront(&entry{key: key, leaf: leaf})
	for c.order.Len() > c.capacity {
		oldest := c.order.Back()
		c.order.Remove(oldest)
		delete(c.entries, oldest.Value.(*entry).key)
	}
}

// Len is how many leaves are cached.
func (c *Cache) Len() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.order.Len()
}

func (c *Cache) issue(ctx context.Context, request ipc.LeafRequest) (*Leaf, error) {
	result, err := c.issuer.Leaf(ctx, request)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	leaf, err := Parse(result)
	if err != nil {
		return nil, err
	}
	c.issued.Add(1)
	return leaf, nil
}

// Parse turns the control plane's PEM answer into a TLS certificate and checks
// it is usable: the key matches the certificate, the certificate is a leaf, and
// it has not expired.
func Parse(result ipc.LeafResult) (*Leaf, error) {
	pair, err := tls.X509KeyPair([]byte(result.Certificate), []byte(result.Key))
	if err != nil {
		return nil, fmt.Errorf("certs: the control plane's leaf is not usable: %w", err)
	}
	if len(pair.Certificate) == 0 {
		return nil, errors.New("certs: the control plane's leaf has no certificate")
	}
	parsed, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil {
		return nil, fmt.Errorf("certs: the control plane's leaf cannot be parsed: %w", err)
	}
	if parsed.IsCA {
		return nil, errors.New("certs: the control plane answered with an authority, not a leaf")
	}
	if !time.Now().Before(parsed.NotAfter) {
		return nil, errors.New("certs: the control plane's leaf has already expired")
	}
	pair.Leaf = parsed
	sum := sha256.Sum256(parsed.RawSubjectPublicKeyInfo)
	return &Leaf{
		Certificate: &pair,
		SPKI:        base64.StdEncoding.EncodeToString(sum[:]),
		ExpiresAt:   parsed.NotAfter,
		Serial:      result.Serial,
	}, nil
}
