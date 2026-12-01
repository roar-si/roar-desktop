// Package certstest is a certificate authority for tests: it plays the control
// plane's part in `ca.leaf`, signing a leaf for any host with one stable key the
// way the control plane's CertificateAuthority does, so the daemon's TLS path
// can be exercised end to end without the app. It is imported only by tests.
package certstest

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"roar.app/prowl/internal/ipc"
)

// Authority signs leaves for tests.
type Authority struct {
	cert    *x509.Certificate
	certPEM []byte
	key     *ecdsa.PrivateKey
	leafKey *ecdsa.PrivateKey
	leafPEM []byte

	mu     sync.Mutex
	serial int64
	// Requests counts ca.leaf requests, so a test can assert the cache.
	Requests atomic.Int64
	// Fail, when set, makes the next requests fail with this error.
	Fail atomic.Pointer[error]
	// Delay holds every request this long, to exercise a slow control plane.
	Delay atomic.Int64
}

// New builds an authority with a fresh key pair and a stable leaf key.
func New() (*Authority, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Roar Test Authority"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		MaxPathLenZero:        true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return nil, err
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	leafDER, err := x509.MarshalPKCS8PrivateKey(leafKey)
	if err != nil {
		return nil, err
	}
	return &Authority{
		cert:    cert,
		certPEM: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		key:     key,
		leafKey: leafKey,
		leafPEM: pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: leafDER}),
		serial:  1,
	}, nil
}

// MustNew is New for tests that cannot continue without one.
func MustNew() *Authority {
	authority, err := New()
	if err != nil {
		panic(err)
	}
	return authority
}

// Pool trusts this authority, for a test client.
func (a *Authority) Pool() *x509.CertPool {
	pool := x509.NewCertPool()
	pool.AddCert(a.cert)
	return pool
}

// PEM is the authority's certificate.
func (a *Authority) PEM() string { return string(a.certPEM) }

// SPKI is the pin every leaf shares.
func (a *Authority) SPKI() string {
	der, _ := x509.MarshalPKIXPublicKey(&a.leafKey.PublicKey)
	sum := sha256.Sum256(der)
	return base64.StdEncoding.EncodeToString(sum[:])
}

// Leaf answers a ca.leaf request.
func (a *Authority) Leaf(ctx context.Context, request ipc.LeafRequest) (ipc.LeafResult, error) {
	a.Requests.Add(1)
	if delay := time.Duration(a.Delay.Load()); delay > 0 {
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			return ipc.LeafResult{}, ctx.Err()
		}
	}
	if failure := a.Fail.Load(); failure != nil {
		return ipc.LeafResult{}, *failure
	}
	a.mu.Lock()
	a.serial++
	serial := a.serial
	a.mu.Unlock()
	template := &x509.Certificate{
		SerialNumber: big.NewInt(serial),
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(12 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	host := request.Host
	if host == "" {
		host = request.Address
	}
	template.Subject = pkix.Name{CommonName: host}
	if ip := net.ParseIP(host); ip != nil {
		template.IPAddresses = []net.IP{ip}
	} else {
		template.DNSNames = []string{host}
	}
	der, err := x509.CreateCertificate(rand.Reader, template, a.cert, &a.leafKey.PublicKey, a.key)
	if err != nil {
		return ipc.LeafResult{}, err
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	return ipc.LeafResult{
		Certificate: string(certPEM),
		Key:         string(a.leafPEM),
		SPKI:        a.SPKI(),
		ExpiresAt:   template.NotAfter.UnixMilli(),
		Serial:      fmt.Sprintf("%x", serial),
	}, nil
}
