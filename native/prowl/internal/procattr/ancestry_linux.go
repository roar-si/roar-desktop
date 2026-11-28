//go:build linux

package procattr

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

// ParentOf returns a process's parent, from /proc/<pid>/stat. The command
// name in field 2 may contain spaces and parentheses, so the fields after it
// are read from the last closing parenthesis.
func ParentOf(pid int) (int, error) {
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return 0, fmt.Errorf("procattr: reading process %d: %w", pid, err)
	}
	text := string(data)
	end := strings.LastIndexByte(text, ')')
	if end < 0 {
		return 0, fmt.Errorf("procattr: process %d has an unreadable stat line", pid)
	}
	fields := strings.Fields(text[end+1:])
	if len(fields) < 2 {
		return 0, fmt.Errorf("procattr: process %d has an unreadable stat line", pid)
	}
	return strconv.Atoi(fields[1])
}

// PathOf returns a process's executable path, or empty.
func PathOf(pid int) string {
	path, err := os.Readlink("/proc/" + strconv.Itoa(pid) + "/exe")
	if err != nil {
		return ""
	}
	return path
}
