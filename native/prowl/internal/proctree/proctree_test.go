package proctree

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestSameProgram(t *testing.T) {
	dir := t.TempDir()
	browser := filepath.Join(dir, "chrome")
	if err := os.WriteFile(browser, []byte("x"), 0o755); err != nil {
		t.Fatal(err)
	}
	if !SameProgram(browser, browser) {
		t.Fatal("a program is not itself")
	}
	if SameProgram(browser, filepath.Join(dir, "other")) {
		t.Fatal("two programs compared equal")
	}
	if SameProgram("", browser) || SameProgram(browser, "") {
		t.Fatal("an unknown path compared equal")
	}
	if runtime.GOOS != "windows" {
		link := filepath.Join(dir, "google-chrome")
		if err := os.Symlink(browser, link); err != nil {
			t.Fatal(err)
		}
		if !SameProgram(link, browser) {
			t.Fatal("a link to the browser is not the browser")
		}
	}
	bundle := filepath.Join("/Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome")
	helper := filepath.Join("/Applications", "Google Chrome.app", "Contents", "Frameworks", "Helpers", "Google Chrome Helper.app", "Contents", "MacOS", "Google Chrome Helper")
	if !SameProgram(bundle, helper) {
		t.Fatal("a helper inside the root's bundle is not trusted")
	}
	if SameProgram(bundle, filepath.Join("/Applications", "Other.app", "Contents", "MacOS", "Other")) {
		t.Fatal("another bundle was trusted")
	}
}

func TestRefusalMemoryExpires(t *testing.T) {
	var rejections Rejections
	now := time.Now()
	rejections.Note(7, "host.test", now)
	if !rejections.Was(7, "host.test", now.Add(5*time.Minute)) {
		t.Fatal("a fresh refusal was not remembered")
	}
	if rejections.Was(7, "host.test", now.Add(11*time.Minute)) {
		t.Fatal("a refusal was remembered past its ten minutes")
	}
	if rejections.Was(8, "host.test", now.Add(1*time.Minute)) || rejections.Was(7, "other.test", now.Add(1*time.Minute)) {
		t.Fatal("another process or host was caught by the memory")
	}
	if !strings.Contains(RejectionKey("Host.TEST", 7), "host.test") {
		t.Fatal("the rejection key did not normalize the host")
	}
}
