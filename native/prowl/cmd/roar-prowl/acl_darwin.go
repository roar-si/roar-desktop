//go:build darwin

package main

// grantPeerUIDs is a no-op on macOS. The kernel resolves group membership for
// a file check through Directory Services at the time of the check, so an
// account the installer adds to the install group reaches the 0660 socket and
// the 0640 token without signing in again; the daemon admits the uid itself.
func grantPeerUIDs(string, []uint32, uint16) error { return nil }
