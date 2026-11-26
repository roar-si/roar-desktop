//go:build !windows

package control

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

// executableForPID resolves a peer process's executable so a signature policy
// can verify it. The platforms differ in how the answer is available:
//
//   - Linux reports the peer's pid through SO_PEERCRED and the kernel exposes
//     the executable as /proc/<pid>/exe, a symlink to the image.
//   - macOS reports the pid through LOCAL_PEERPID; there is no /proc, and
//     libproc needs cgo the cross-build policy forbids, so the same mapping is
//     read through lsof, which asks the kernel for exactly that file descriptor.
//
// An unreadable answer is the empty string: verifyPeerExecutable then reports
// that it could not verify, which a required policy refuses rather than admits.
func executableForPID(pid uint32) string {
	if pid == 0 {
		return ""
	}
	switch runtime.GOOS {
	case "linux":
		path, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid))
		if err != nil {
			return ""
		}
		return path
	case "darwin":
		return darwinExecutable(pid)
	}
	return ""
}

// darwinExecutable reads the text image lsof reports for a pid. lsof's -F output
// is field-per-line: `ftxt` opens the text file record and the following `n…`
// line is its path. Asking for one pid and one descriptor keeps the output tiny.
func darwinExecutable(pid uint32) string {
	if _, err := exec.LookPath("lsof"); err != nil {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "lsof", "-p", fmt.Sprint(pid), "-a", "-d", "txt", "-Fn")
	output, err := command.Output()
	if err != nil {
		return ""
	}
	inText := false
	for _, line := range strings.Split(string(output), "\n") {
		switch {
		case line == "ftxt":
			inText = true
		case strings.HasPrefix(line, "n") && inText:
			return strings.TrimPrefix(line, "n")
		case strings.HasPrefix(line, "f"):
			inText = false
		}
	}
	return ""
}
