package backend

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestSameProgram(t *testing.T) {
	dir := t.TempDir()
	browser := filepath.Join(dir, "chrome")
	if err := os.WriteFile(browser, []byte("x"), 0o755); err != nil {
		t.Fatal(err)
	}
	if !sameProgram(browser, browser) {
		t.Fatal("a program is not itself")
	}
	if sameProgram(browser, filepath.Join(dir, "other")) {
		t.Fatal("two programs compared equal")
	}
	if sameProgram("", browser) || sameProgram(browser, "") {
		t.Fatal("an unknown path compared equal")
	}
	if runtime.GOOS != "windows" {
		link := filepath.Join(dir, "google-chrome")
		if err := os.Symlink(browser, link); err != nil {
			t.Fatal(err)
		}
		if !sameProgram(link, browser) {
			t.Fatal("a link to the browser is not the browser")
		}
	}
	bundle := filepath.Join("/Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome")
	helper := filepath.Join("/Applications", "Google Chrome.app", "Contents", "Frameworks", "Helpers", "Google Chrome Helper.app", "Contents", "MacOS", "Google Chrome Helper")
	if !sameProgram(bundle, helper) {
		t.Fatal("a helper inside the root's bundle is not trusted")
	}
	if sameProgram(bundle, filepath.Join("/Applications", "Other.app", "Contents", "MacOS", "Other")) {
		t.Fatal("another bundle was trusted")
	}
}
