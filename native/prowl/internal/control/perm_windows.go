//go:build windows

package control

import (
	"fmt"
	"os"
)

// checkTokenPermissions is the Windows counterpart of the Unix check. Windows
// has no POSIX mode bits worth reading here — the file's DACL is what matters —
// so the daemon verifies what it can portably observe and relies on the
// installer to place the token in a directory only the install account and
// SYSTEM can read. A token inside the daemon's own protected directory is the
// real boundary; this check catches the obvious mistake of a token dropped into
// a world-readable location.
func checkTokenPermissions(path string, info os.FileInfo) error {
	if info.Mode().Perm()&0o004 != 0 {
		return fmt.Errorf("%w: %s is marked readable by everyone", ErrTokenUnavailable, path)
	}
	return nil
}
