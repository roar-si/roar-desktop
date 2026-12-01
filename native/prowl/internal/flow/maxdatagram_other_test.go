//go:build !darwin

package flow

import "testing"

// maxDatagramPayload is the largest UDP payload this platform will carry over
// loopback. Linux and Windows accept the IPv4 maximum, which is the header's
// 65535 less the 20-byte IP header and the 8-byte UDP header.
func maxDatagramPayload(t *testing.T) int {
	t.Helper()
	return 65507
}
