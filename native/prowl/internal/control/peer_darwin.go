//go:build darwin

package control

import (
	"fmt"
	"os/user"
	"strconv"

	"golang.org/x/sys/unix"
)

// readPeerCredentials reads LOCAL_PEERCRED, which on macOS carries the
// connecting process's uid and its group list but not its pid. Darwin offers no
// peer pid through the socket, so PID stays zero and the caller is told the
// process by account rather than by name.
func readPeerCredentials(fd int) (Peer, error) {
	cred, err := unix.GetsockoptXucred(fd, unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
	if err != nil {
		return Peer{}, fmt.Errorf("control: LOCAL_PEERCRED: %w", err)
	}
	peer := Peer{UID: cred.Uid}
	// LOCAL_PEERPID is the kernel's own answer for the peer's pid, which
	// LOCAL_PEERCRED does not carry. It is what lets signature enforcement name
	// the executable; a kernel that refuses the option leaves the pid zero and a
	// required policy refuses rather than guesses.
	if pid, err := unix.GetsockoptInt(fd, unix.SOL_LOCAL, unix.LOCAL_PEERPID); err == nil && pid > 0 {
		peer.PID = uint32(pid)
	}
	if cred.Ngroups > 0 {
		limit := int(cred.Ngroups)
		if limit > len(cred.Groups) {
			limit = len(cred.Groups)
		}
		peer.Groups = append([]uint32(nil), cred.Groups[:limit]...)
		peer.GID = peer.Groups[0]
	}
	peer.User = accountName(cred.Uid)
	return peer, nil
}

// peerGroups returns the supplementary group ids of a uid, so a socket opened
// through a supplementary group is admitted.
func peerGroups(uid uint32) []uint32 {
	account, err := user.LookupId(strconv.FormatUint(uint64(uid), 10))
	if err != nil {
		return nil
	}
	ids, err := account.GroupIds()
	if err != nil {
		return nil
	}
	groups := make([]uint32, 0, len(ids))
	for _, id := range ids {
		if parsed, err := strconv.ParseUint(id, 10, 32); err == nil {
			groups = append(groups, uint32(parsed))
		}
	}
	return groups
}

// accountName resolves a uid to its name.
func accountName(uid uint32) string {
	account, err := user.LookupId(strconv.FormatUint(uint64(uid), 10))
	if err != nil {
		return ""
	}
	return account.Username
}
