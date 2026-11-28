//go:build !windows && !linux && !darwin

package procattr

import "errors"

// ParentOf is not implemented on a platform the daemon does not target.
func ParentOf(int) (int, error) { return 0, errors.New("procattr: not implemented on this platform") }

// PathOf is not implemented on a platform the daemon does not target.
func PathOf(int) string { return "" }
