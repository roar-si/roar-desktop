//go:build darwin

package flow

import (
	"strconv"
	"syscall"
	"testing"
)

// defaultDarwinMaxDgram is net.inet.udp.maxdgram's shipped value when the
// sysctl cannot be read. It is the cap the kernel enforces on a single UDP
// payload.
const defaultDarwinMaxDgram = 9216

// maxDatagramPayload is the largest UDP payload Darwin will carry. A send above
// net.inet.udp.maxdgram fails with EMSGSIZE on loopback, so this is the real
// maximum the relay has to preserve whole — not the IPv4 wire maximum, which
// the operating system will not let a datagram reach.
func maxDatagramPayload(t *testing.T) int {
	t.Helper()
	value, err := syscall.Sysctl("net.inet.udp.maxdgram")
	if err != nil {
		return defaultDarwinMaxDgram
	}
	parsed, err := strconv.Atoi(value)
	if err != nil || parsed <= 0 {
		return defaultDarwinMaxDgram
	}
	// Leave room for the UDP header when the sysctl reports the datagram size
	// rather than the payload; the test asserts delivery, not a header boundary.
	if parsed > 65507 {
		return 65507
	}
	return parsed
}
