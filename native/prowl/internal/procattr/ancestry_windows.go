//go:build windows

package procattr

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

// ParentOf returns a process's parent, from a toolhelp process snapshot.
func ParentOf(pid int) (int, error) {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return 0, fmt.Errorf("procattr: snapshotting processes: %w", err)
	}
	defer windows.CloseHandle(snapshot)
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		if int(entry.ProcessID) == pid {
			return int(entry.ParentProcessID), nil
		}
	}
	return 0, fmt.Errorf("procattr: process %d was not found", pid)
}

// PathOf returns a process's executable path, or empty.
func PathOf(pid int) string {
	_, path, _ := processDetails(pid)
	return path
}
