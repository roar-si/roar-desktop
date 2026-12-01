//go:build !windows && !linux && !darwin

package trust

func platformSystem() system {
	return unsupportedStore{reason: "system-wide trust is implemented for Windows, macOS and Linux"}
}
