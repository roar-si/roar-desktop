//go:build !windows

package control

import (
	"fmt"
	"os"
)

// checkTokenPermissions refuses a token file that is reachable by anyone beyond
// its owner and group. The daemon runs as root and the app runs as a user in
// the install group, so 0640 or 0600 is the only shape that is both usable and
// secret; anything else is an install defect the daemon reports rather than
// silently trusting.
func checkTokenPermissions(path string, info os.FileInfo) error {
	mode := info.Mode().Perm()
	if mode&0o007 != 0 {
		return fmt.Errorf("%w: %s is readable by other users (mode %04o)", ErrTokenUnavailable, path, mode)
	}
	if mode&0o200 == 0 {
		return fmt.Errorf("%w: %s is not writable by its owner (mode %04o)", ErrTokenUnavailable, path, mode)
	}
	return nil
}
