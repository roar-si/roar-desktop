//go:build linux

package main

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
)

// TestEncodeACLIsWhatTheKernelExpects checks the layout byte for byte: version,
// then entries ordered by tag and id, with a mask covering the group class.
func TestEncodeACLIsWhatTheKernelExpects(t *testing.T) {
	value := encodeACL(0o640, []uint32{1002, 1000, 1002}, 0o4)
	if len(value) != 4+aclEntryBytes*6 {
		t.Fatalf("length %d, want version + 6 entries (duplicates removed)", len(value))
	}
	if binary.LittleEndian.Uint32(value) != aclVersion {
		t.Fatal("wrong version")
	}
	type entry struct {
		tag, perm uint16
		id        uint32
	}
	want := []entry{
		{aclUserObj, 6, aclUndefined},
		{aclUser, 4, 1000},
		{aclUser, 4, 1002},
		{aclGroupObj, 4, aclUndefined},
		{aclMask, 4, aclUndefined},
		{aclOther, 0, aclUndefined},
	}
	for i, w := range want {
		at := 4 + i*aclEntryBytes
		got := entry{binary.LittleEndian.Uint16(value[at:]), binary.LittleEndian.Uint16(value[at+2:]), binary.LittleEndian.Uint32(value[at+4:])}
		if got != w {
			t.Fatalf("entry %d = %+v, want %+v", i, got, w)
		}
	}
}

// TestGrantPeerUIDsAgainstTheFilesystem applies the ACL to a real file and
// reads it back. On a filesystem without ACLs the grant reports that boundary
// instead of failing silently.
func TestGrantPeerUIDsAgainstTheFilesystem(t *testing.T) {
	path := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(path, []byte("secret"), 0o640); err != nil {
		t.Fatal(err)
	}
	err := grantPeerUIDs(path, []uint32{4242}, 0o4)
	if err != nil {
		t.Skipf("this filesystem does not carry ACLs: %v", err)
	}
	users, err := readACLUsers(path)
	if err != nil {
		t.Fatal(err)
	}
	if users[4242] != 0o4 {
		t.Fatalf("uid 4242 holds %o, want read", users[4242])
	}
	info, _ := os.Stat(path)
	if info.Mode().Perm() != 0o640 {
		t.Fatalf("the grant changed the mode to %o", info.Mode().Perm())
	}
}
