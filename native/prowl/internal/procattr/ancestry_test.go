package procattr

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAncestryOfThisProcess(t *testing.T) {
	parent, err := ParentOf(os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	if parent != os.Getppid() {
		t.Fatalf("parent %d, the runtime says %d", parent, os.Getppid())
	}
	path := PathOf(os.Getpid())
	executable, _ := os.Executable()
	if path == "" || !strings.EqualFold(filepath.Base(path), filepath.Base(executable)) {
		t.Fatalf("path %q, executable %q", path, executable)
	}
	if _, err := ParentOf(-1); err == nil {
		t.Fatal("a process that cannot exist has a parent")
	}
}
