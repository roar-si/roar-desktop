package httpstack

import (
	"encoding/binary"
	"strings"
	"sync"
	"time"
)

// Telling real Encrypted Client Hello from GREASE.
//
// Chrome sends an encrypted_client_hello extension on every ClientHello: real
// ECH when it holds the server's ECH configuration, and GREASE ECH — random
// bytes shaped exactly like it — otherwise (RFC 9849 §6.2). The two are
// indistinguishable on purpose, so the extension alone says nothing; treating
// it as ECH would relay every Chrome connection blind.
//
// What does differ is the outer server name. A client using real ECH puts the
// ECH configuration's public name in the outer SNI (cloudflare-ech.com, for
// instance); a client sending GREASE puts the real server name there. So a
// connection is real ECH when its outer name is a public name the daemon has
// seen in an ECH configuration — HTTPS DNS records carry them, and the DNS
// subsystem reports every one it reads — or when a client already refused
// Roar's leaf for that name with ech_required. Everything else is GREASE and
// is intercepted like any connection.

// echNames remembers ECH public names and the hosts whose clients insisted on
// ECH, each for a bounded time.
type echNames struct {
	mu    sync.Mutex
	names map[string]time.Time
}

const echMemory = 24 * time.Hour

func (e *echNames) note(name string, now time.Time) {
	name = strings.TrimSuffix(strings.ToLower(name), ".")
	if name == "" {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.names == nil || len(e.names) > 4096 {
		e.names = map[string]time.Time{}
	}
	e.names[name] = now.Add(echMemory)
}

func (e *echNames) has(name string, now time.Time) bool {
	name = strings.TrimSuffix(strings.ToLower(name), ".")
	e.mu.Lock()
	defer e.mu.Unlock()
	until, ok := e.names[name]
	return ok && now.Before(until)
}

// NoteECHConfigs records the public names in an ECHConfigList (the value of
// an HTTPS record's ech parameter), which the DNS subsystem calls.
func (s *Stack) NoteECHConfigs(list []byte) {
	for _, name := range ECHPublicNames(list) {
		s.ech.note(name, s.now())
	}
}

// RealECH reports whether a ClientHello carrying the ECH extension is real
// ECH rather than GREASE, by its outer server name.
func (s *Stack) RealECH(outerName string) bool {
	// Real ECH always names a public name in the outer hello; without one
	// (a connection to an address) the extension can only be GREASE.
	return outerName != "" && s.ech.has(outerName, s.now())
}

// NoteECHRequired records that a client refused Roar's leaf for a name with
// ech_required: that client uses real ECH there.
func (s *Stack) NoteECHRequired(outerName string) { s.ech.note(outerName, s.now()) }

// isECHRequired reports a client's ech_required refusal (alert 121).
func isECHRequired(err error) bool {
	return err != nil && strings.Contains(err.Error(), "encrypted client hello required")
}

// IsECHRequired is isECHRequired for the QUIC layer.
func IsECHRequired(err error) bool { return isECHRequired(err) }

// ECHPublicNames reads the public names out of an ECHConfigList
// (draft-ietf-tls-esni §4): each ECHConfig of a known version carries one.
func ECHPublicNames(list []byte) []string {
	if len(list) < 2 {
		return nil
	}
	total := int(binary.BigEndian.Uint16(list))
	rest := list[2:]
	if total < len(rest) {
		rest = rest[:total]
	}
	var out []string
	for len(rest) >= 4 {
		version := binary.BigEndian.Uint16(rest)
		length := int(binary.BigEndian.Uint16(rest[2:]))
		if len(rest) < 4+length {
			break
		}
		contents := rest[4 : 4+length]
		rest = rest[4+length:]
		if version != 0xfe0d {
			continue
		}
		if name, ok := echPublicName(contents); ok {
			out = append(out, name)
		}
	}
	return out
}

func echPublicName(c []byte) (string, bool) {
	// config_id(1) kem_id(2) public_key<2-byte length>
	if len(c) < 5 {
		return "", false
	}
	keyLength := int(binary.BigEndian.Uint16(c[3:]))
	c = c[5:]
	if len(c) < keyLength+2 {
		return "", false
	}
	c = c[keyLength:]
	// cipher_suites<2-byte length>
	suitesLength := int(binary.BigEndian.Uint16(c))
	c = c[2:]
	if len(c) < suitesLength+2 {
		return "", false
	}
	c = c[suitesLength:]
	// maximum_name_length(1) public_name<1-byte length>
	nameLength := int(c[1])
	c = c[2:]
	if nameLength == 0 || len(c) < nameLength {
		return "", false
	}
	return string(c[:nameLength]), true
}
