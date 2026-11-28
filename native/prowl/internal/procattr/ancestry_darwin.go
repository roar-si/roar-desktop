//go:build darwin

package procattr

import (
	"context"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// ParentOf returns a process's parent, from ps(1): libproc needs cgo, which
// the cross-build policy does not carry (see the lsof socket source).
func ParentOf(pid int) (int, error) {
	out, err := psField(pid, "ppid=")
	if err != nil {
		return 0, err
	}
	return strconv.Atoi(out)
}

// PathOf returns a process's executable path, or empty.
func PathOf(pid int) string {
	out, err := psField(pid, "comm=")
	if err != nil {
		return ""
	}
	return out
}

func psField(pid int, field string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/bin/ps", "-o", field, "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return "", fmt.Errorf("procattr: reading process %d: %w", pid, err)
	}
	return strings.TrimSpace(string(out)), nil
}
