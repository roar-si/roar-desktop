//go:build windows

package control

import (
	"errors"
	"fmt"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

// broadPrincipals are the well-known SIDs that would make the token readable by
// an account the install did not name. Every local user is a member of
// Authenticated Users, so a grant to it is equivalent to publishing the token;
// Everyone and Users are the same mistake spelled differently.
var broadPrincipals = []struct {
	name string
	kind windows.WELL_KNOWN_SID_TYPE
}{
	{"Everyone", windows.WinWorldSid},
	{"BUILTIN\\Users", windows.WinBuiltinUsersSid},
	{"NT AUTHORITY\\Authenticated Users", windows.WinAuthenticatedUserSid},
}

// readMaskBits are the access bits that let a principal read the file. A
// directory right that also carries the file's data (GENERIC_READ, GENERIC_ALL)
// counts, because Windows maps them onto read on open.
const (
	aceMaskRead        = 0x1 // FILE_READ_DATA
	aceMaskGenericRead = 0x80000000
	aceMaskGenericAll  = 0x10000000
)

// checkTokenPermissions is the Windows counterpart of the Unix check. Windows
// has no POSIX mode bits worth reading here — Go reports 0666 for every
// ordinary file, which would make a mode test reject every token — so the file's
// discretionary ACL is what gets inspected: if any broadly-scoped principal is
// granted read access, the token is not a secret and the daemon refuses it.
//
// The check is deliberately one-sided. It cannot prove the ACL is minimal (an
// allow entry for one unexpected named account is indistinguishable from the
// install's own account without knowing which account the install named), so it
// catches the failure that actually happens — a token dropped into a
// world-readable location, whose inherited ACL grants Everyone — and leaves the
// narrower judgement to `install`, which writes the token with an explicit ACL.
func checkTokenPermissions(path string, info os.FileInfo) error {
	if info.IsDir() {
		return fmt.Errorf("%w: %s is a directory", ErrTokenUnavailable, path)
	}
	descriptor, err := windows.GetNamedSecurityInfo(path,
		windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("%w: reading the access control list on %s: %v", ErrTokenUnavailable, path, err)
	}
	dacl, _, err := descriptor.DACL()
	if err != nil {
		if errors.Is(err, windows.ERROR_OBJECT_NOT_FOUND) {
			// No DACL at all means no access control, which is the widest
			// possible grant rather than an empty one.
			return fmt.Errorf("%w: %s has no access control list", ErrTokenUnavailable, path)
		}
		return fmt.Errorf("%w: reading the access control list on %s: %v", ErrTokenUnavailable, path, err)
	}
	if dacl == nil || dacl.AceCount == 0 {
		return nil
	}
	for index := uint32(0); index < uint32(dacl.AceCount); index++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, index, &ace); err != nil {
			return fmt.Errorf("%w: reading an entry in the access control list on %s: %v", ErrTokenUnavailable, path, err)
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			// A deny entry narrows access; an audit entry grants nothing.
			continue
		}
		if ace.Mask&(aceMaskRead|aceMaskGenericRead|aceMaskGenericAll) == 0 {
			continue
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		for _, principal := range broadPrincipals {
			want, err := windows.CreateWellKnownSid(principal.kind)
			if err != nil {
				continue
			}
			if sid.Equals(want) {
				return fmt.Errorf("%w: %s grants read access to %s", ErrTokenUnavailable, path, principal.name)
			}
		}
	}
	return nil
}
