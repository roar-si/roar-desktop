// Package security is the daemon's half of network_send's security boundary:
// origin and destination classification, the credential-policy decision, the
// DNS pin, and the one-time approval tokens a risky send must present.
//
// The control plane decides the same things for the sends it executes itself
// (src/main/network/sendPolicy.ts). When the daemon executes a send it decides
// them again, here, from what it is about to put on the wire — it never trusts
// the control plane's verdict about a destination or a credential. The two
// implementations are held to one corpus (tests/fixtures/send-policy.json),
// so a destination is the same class and a credential header is a credential
// header whichever side looks at it.
package security

import (
	"net/netip"
	"strings"
)

// Destination classes, from least to most sensitive. Only Public may be
// reached without a decision.
const (
	ClassPublic    = "public"
	ClassReserved  = "reserved"
	ClassPrivate   = "private"
	ClassLoopback  = "loopback"
	ClassLinkLocal = "link-local"
	ClassMetadata  = "metadata"
)

var classRank = map[string]int{
	ClassPublic:    0,
	ClassReserved:  1,
	ClassPrivate:   2,
	ClassLoopback:  3,
	ClassLinkLocal: 4,
	ClassMetadata:  5,
}

// Rank orders classes by sensitivity; an unknown class ranks as the most
// sensitive, so a value this package did not produce can never look safe.
func Rank(class string) int {
	if rank, ok := classRank[class]; ok {
		return rank
	}
	return classRank[ClassMetadata]
}

// Worse returns the more sensitive of two classes.
func Worse(left, right string) string {
	if Rank(right) > Rank(left) {
		return right
	}
	return left
}

// ClassifyAddress says how sensitive an IP literal is. Brackets and an IPv6
// zone are accepted; anything that is not an address is reserved, never public.
func ClassifyAddress(address string) string {
	bare := strings.TrimSpace(address)
	if strings.HasPrefix(bare, "[") && strings.HasSuffix(bare, "]") {
		bare = bare[1 : len(bare)-1]
	}
	if zone := strings.IndexByte(bare, '%'); zone >= 0 {
		bare = bare[:zone]
	}
	addr, err := netip.ParseAddr(bare)
	if err != nil {
		return ClassReserved
	}
	if addr.Is4() {
		return ipv4Class(addr.As4())
	}
	return ipv6Class(addr.As16())
}

// WorstClass is the most sensitive class among addresses; Public only when
// every one is public. An empty list is reserved: no address is not a public
// destination.
func WorstClass(addresses []string) string {
	if len(addresses) == 0 {
		return ClassReserved
	}
	worst := ClassPublic
	for _, address := range addresses {
		worst = Worse(worst, ClassifyAddress(address))
	}
	return worst
}

func ipv4Class(b [4]byte) string {
	a0, a1, a2, a3 := b[0], b[1], b[2], b[3]
	if a0 == 169 && a1 == 254 {
		// The instance-metadata services of AWS, GCP, Azure, DigitalOcean and ECS.
		if a2 == 169 && a3 == 254 {
			return ClassMetadata
		}
		if a2 == 170 && a3 == 2 {
			return ClassMetadata
		}
		return ClassLinkLocal
	}
	// Alibaba Cloud and Oracle Cloud metadata.
	if b == [4]byte{100, 100, 100, 200} || b == [4]byte{192, 0, 0, 192} {
		return ClassMetadata
	}
	switch {
	case a0 == 127:
		return ClassLoopback
	case a0 == 10:
		return ClassPrivate
	case a0 == 172 && a1 >= 16 && a1 <= 31:
		return ClassPrivate
	case a0 == 192 && a1 == 168:
		return ClassPrivate
	case a0 == 100 && a1 >= 64 && a1 <= 127:
		// Carrier-grade NAT is shared address space, not a public destination.
		return ClassPrivate
	case a0 == 0:
		return ClassReserved
	case a0 == 192 && a1 == 0 && (a2 == 0 || a2 == 2):
		return ClassReserved
	case a0 == 198 && (a1 == 18 || a1 == 19):
		return ClassReserved
	case a0 == 198 && a1 == 51 && a2 == 100:
		return ClassReserved
	case a0 == 203 && a1 == 0 && a2 == 113:
		return ClassReserved
	case a0 >= 224:
		return ClassReserved
	}
	return ClassPublic
}

func ipv6Class(b [16]byte) string {
	var h [8]uint16
	for i := range h {
		h[i] = uint16(b[2*i])<<8 | uint16(b[2*i+1])
	}
	embedded := func() string {
		return ipv4Class([4]byte{byte(h[6] >> 8), byte(h[6]), byte(h[7] >> 8), byte(h[7])})
	}
	if h[0] == 0 && h[1] == 0 && h[2] == 0 && h[3] == 0 && h[4] == 0 {
		// IPv4-compatible and IPv4-mapped addresses carry an IPv4 destination.
		if h[5] == 0xffff || (h[5] == 0 && !(h[6] == 0 && (h[7] == 0 || h[7] == 1))) {
			return embedded()
		}
		if h[5] == 0 && h[6] == 0 && h[7] == 1 {
			return ClassLoopback
		}
		if h[5] == 0 && h[6] == 0 && h[7] == 0 {
			return ClassReserved
		}
	}
	// NAT64 maps an IPv4 destination into the well-known prefix.
	if h[0] == 0x0064 && h[1] == 0xff9b && h[2] == 0 && h[3] == 0 && h[4] == 0 && h[5] == 0 {
		return embedded()
	}
	// AWS instance metadata over IPv6.
	if h == [8]uint16{0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x254} {
		return ClassMetadata
	}
	switch {
	case h[0]&0xffc0 == 0xfe80:
		return ClassLinkLocal
	case h[0]&0xfe00 == 0xfc00:
		return ClassPrivate
	case h[0]&0xff00 == 0xff00:
		return ClassReserved
	case h[0] == 0x2001 && h[1] == 0x0db8:
		return ClassReserved
	case h[0] == 0x0100 && h[1] == 0 && h[2] == 0 && h[3] == 0:
		return ClassReserved
	}
	return ClassPublic
}

// IsAllowlistedHost reports a host the person listed: by exact name, `.suffix`
// or `*.suffix`; an IP literal matches only exactly.
func IsAllowlistedHost(host string, allowlist []string) bool {
	target := normalizeHost(host)
	if target == "" {
		return false
	}
	for _, raw := range allowlist {
		entry := normalizeHost(raw)
		if entry == "" {
			continue
		}
		if entry == target {
			return true
		}
		if isIPLiteral(target) || isIPLiteral(entry) {
			continue
		}
		switch {
		case strings.HasPrefix(entry, "*."):
			suffix := entry[1:]
			if strings.HasSuffix(target, suffix) && len(target) > len(suffix) {
				return true
			}
		case strings.HasPrefix(entry, "."):
			if strings.HasSuffix(target, entry) && len(target) > len(entry) {
				return true
			}
		}
	}
	return false
}

func normalizeHost(value string) string {
	trimmed := strings.ToLower(strings.TrimSpace(value))
	trimmed = strings.TrimSuffix(trimmed, ".")
	if strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]") {
		trimmed = trimmed[1 : len(trimmed)-1]
	}
	return trimmed
}

// isIPLiteral reports an IPv4 or IPv6 literal, with or without a zone.
func isIPLiteral(value string) bool {
	bare := value
	if zone := strings.IndexByte(bare, '%'); zone >= 0 {
		bare = bare[:zone]
	}
	_, err := netip.ParseAddr(bare)
	return err == nil
}
