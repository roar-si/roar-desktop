//go:build linux

package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"sort"

	"golang.org/x/sys/unix"
)

// The POSIX ACL extended-attribute encoding (linux/posix_acl_xattr.h): a
// little-endian version word, then 8-byte entries of tag, permission and id.
const (
	aclXattr      = "system.posix_acl_access"
	aclVersion    = 0x0002
	aclUserObj    = 0x01
	aclUser       = 0x02
	aclGroupObj   = 0x04
	aclMask       = 0x10
	aclOther      = 0x20
	aclUndefined  = 0xFFFFFFFF
	aclEntryBytes = 8
)

// grantPeerUIDs adds a named-user entry with perm for each uid to path's
// access ACL, keeping the file's mode for owner, group and other.
//
// It exists because Linux group membership reaches a process only at sign-in:
// an installer that adds an account to the install group leaves the account's
// running session — the one that is about to start Roar — outside it. A
// named-user ACL entry is checked against the uid, which the session already
// has, so the admitted account reaches the socket and the token at once.
//
// A filesystem without ACL support is reported, not fatal: the group still
// admits the account after its next sign-in, and the installer says so.
func grantPeerUIDs(path string, uids []uint32, perm uint16) error {
	if len(uids) == 0 {
		return nil
	}
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	value := encodeACL(uint32(info.Mode().Perm()), uids, perm)
	if err := unix.Setxattr(path, aclXattr, value, 0); err != nil {
		if errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP) {
			return fmt.Errorf("%w: %s's filesystem has no POSIX ACLs; admitted accounts reach it through the %s group after their next sign-in", errACLUnsupported, path, installGroup)
		}
		return fmt.Errorf("granting %v access to %s: %w", uids, path, err)
	}
	return nil
}

// encodeACL builds the access ACL for a file of the given mode with a
// named-user entry per uid. Entries are ordered by tag and then id, and the
// mask is the union of the group class, as the kernel requires.
func encodeACL(mode uint32, uids []uint32, perm uint16) []byte {
	owner := uint16(mode>>6) & 7
	group := uint16(mode>>3) & 7
	other := uint16(mode) & 7
	sorted := append([]uint32(nil), uids...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i] < sorted[j] })
	unique := sorted[:0]
	for i, uid := range sorted {
		if i == 0 || uid != sorted[i-1] {
			unique = append(unique, uid)
		}
	}
	mask := group | perm
	buf := make([]byte, 4, 4+aclEntryBytes*(len(unique)+4))
	binary.LittleEndian.PutUint32(buf, aclVersion)
	entry := func(tag uint16, perm uint16, id uint32) {
		var e [aclEntryBytes]byte
		binary.LittleEndian.PutUint16(e[0:], tag)
		binary.LittleEndian.PutUint16(e[2:], perm)
		binary.LittleEndian.PutUint32(e[4:], id)
		buf = append(buf, e[:]...)
	}
	entry(aclUserObj, owner, aclUndefined)
	for _, uid := range unique {
		entry(aclUser, perm, uid)
	}
	entry(aclGroupObj, group, aclUndefined)
	entry(aclMask, mask, aclUndefined)
	entry(aclOther, other, aclUndefined)
	return buf
}

// readACLUsers decodes the named-user entries of path's access ACL, for the
// installer's tests and for doctor.
func readACLUsers(path string) (map[uint32]uint16, error) {
	size, err := unix.Getxattr(path, aclXattr, nil)
	if err != nil {
		if errors.Is(err, unix.ENODATA) {
			return map[uint32]uint16{}, nil
		}
		return nil, err
	}
	buf := make([]byte, size)
	if _, err := unix.Getxattr(path, aclXattr, buf); err != nil {
		return nil, err
	}
	users := map[uint32]uint16{}
	for offset := 4; offset+aclEntryBytes <= len(buf); offset += aclEntryBytes {
		if binary.LittleEndian.Uint16(buf[offset:]) == aclUser {
			users[binary.LittleEndian.Uint32(buf[offset+4:])] = binary.LittleEndian.Uint16(buf[offset+2:])
		}
	}
	return users, nil
}
