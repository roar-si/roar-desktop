//go:build !windows

package control

import "testing"

// TestPermitsUnionsKernelAndDatabaseGroups pins the admission rule an
// installed helper depends on: a peer admitted through the install group must
// pass whether the group reached the daemon through the connection's
// credentials (macOS's LOCAL_PEERCRED list) or only through the account
// database (Linux's SO_PEERCRED carries the primary gid alone), and a peer in
// neither must not.
func TestPermitsUnionsKernelAndDatabaseGroups(t *testing.T) {
	const installGroup = 990
	policy := PeerPolicy{AllowedUIDs: []uint32{1000}, AllowedGIDs: []uint32{installGroup}}
	none := func(uint32) []uint32 { return nil }
	member := func(uid uint32) []uint32 {
		if uid == 1001 {
			return []uint32{1001, installGroup}
		}
		return []uint32{uid}
	}

	cases := []struct {
		name     string
		peer     Peer
		database func(uint32) []uint32
		want     bool
	}{
		{"root is always admitted", Peer{UID: 0, GID: 0}, none, true},
		{"an admitted uid", Peer{UID: 1000, GID: 1000}, none, true},
		{"the install group as the primary gid", Peer{UID: 1002, GID: installGroup}, none, true},
		{"the install group in the kernel's list", Peer{UID: 1003, GID: 1003, Groups: []uint32{1003, installGroup}}, none, true},
		// The Linux case the earlier rule refused: SO_PEERCRED reports only the
		// primary gid, and the database holds the supplementary membership.
		{"the install group only in the database", Peer{UID: 1001, GID: 1001}, member, true},
		{"a stranger", Peer{UID: 1004, GID: 1004, Groups: []uint32{1004, 27}}, member, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := policy.permitsWith(tc.peer, tc.database); got != tc.want {
				t.Fatalf("permits(%+v) = %v, want %v", tc.peer, got, tc.want)
			}
		})
	}

	// A policy without groups never consults the database: a uid-only install
	// admits exactly its uids.
	called := false
	uidOnly := PeerPolicy{AllowedUIDs: []uint32{1000}}
	if uidOnly.permitsWith(Peer{UID: 1001, GID: 1001}, func(uint32) []uint32 { called = true; return []uint32{installGroup} }) {
		t.Fatal("a uid-only policy admitted another uid")
	}
	if called {
		t.Fatal("a uid-only policy consulted the account database")
	}
}
