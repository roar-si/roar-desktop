//go:build linux

package control

import (
	"fmt"
	"os/user"
	"strconv"

	"golang.org/x/sys/unix"
)

// readPeerCredentials reads SO_PEERCRED, which on Linux carries the connecting
// process's pid, uid and gid — enough to name both the process and the account
// without a second lookup.
func readPeerCredentials(fd int) (Peer, error) {
	cred, err := unix.GetsockoptUcred(fd, unix.SOL_SOCKET, unix.SO_PEERCRED)
	if err != nil {
		return Peer{}, fmt.Errorf("control: SO_PEERCRED: %w", err)
	}
	peer := Peer{UID: cred.Uid, GID: cred.Gid, PID: uint32(cred.Pid)}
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
