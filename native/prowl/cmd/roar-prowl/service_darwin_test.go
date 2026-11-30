//go:build darwin

package main

import (
	"encoding/xml"
	"strings"
	"testing"
)

// TestParsePrimaryGroupIDReadsTheDsclRecord pins the parser the install's own
// group resolution relies on: the group dseditgroup creates is visible to dscl
// and to the kernel, but not to the pure-Go /etc/group reader, so a wrong
// parse here would send a fresh install back to the failure it exists to fix.
func TestParsePrimaryGroupIDReadsTheDsclRecord(t *testing.T) {
	gid, err := parsePrimaryGroupID("PrimaryGroupID: 501\n")
	if err != nil {
		t.Fatalf("parsing a dscl record: %v", err)
	}
	if gid != 501 {
		t.Fatalf("the record's gid = %d, want 501", gid)
	}

	gid, err = parsePrimaryGroupID("PrimaryGroupID: 20\nAppleMetaNodeLocation: /Local/Default\n")
	if err != nil || gid != 20 {
		t.Fatalf("parsing a multi-line record = (%d, %v), want (20, nil)", gid, err)
	}

	if _, err := parsePrimaryGroupID("No such key: \"PrimaryGroupID\" attribute.\n"); err == nil {
		t.Fatal("a record without a PrimaryGroupID resolved")
	}
	if _, err := parsePrimaryGroupID("PrimaryGroupID: notanumber\n"); err == nil {
		t.Fatal("a non-numeric PrimaryGroupID resolved")
	}
}

func jobInstall() Install {
	return Install{
		Binary:     "/Library/PrivilegedHelperTools/app.roar.prowl",
		StateDir:   "/Library/Application Support/Roar/prowl",
		CaptureDir: "/Library/Application Support/Roar/prowl/captures",
		Endpoint:   "/var/run/roar-prowl.sock",
		PeerUIDs:   []uint32{501},
		PeerGroups: []uint32{20},
		LogFile:    "/Library/Application Support/Roar/prowl/prowl.log",
		Version:    version,
	}
}

// plistDocument is the plist's structure, so the test can prove the job parses
// rather than only that its text contains the right substrings.
type plistDocument struct {
	XMLName xml.Name `xml:"plist"`
	Dict    struct {
		Keys   []string `xml:"key"`
		Arrays []struct {
			Values []string `xml:"string"`
		} `xml:"array"`
		Scalars []string `xml:"string"`
		INTS    []int    `xml:"integer"`
	} `xml:"dict"`
}

// TestLaunchdJobProgramArgumentsAreTheDaemonsFlags is the definition's content
// contract: launchd starts the binary with these arguments verbatim, so dropping
// one would start a daemon with no peers that refuses to serve.
func TestLaunchdJobProgramArgumentsAreTheDaemonsFlags(t *testing.T) {
	install := jobInstall()
	job := launchdJob(install)
	programArguments := programArgumentsIn(t, job)
	if len(programArguments) == 0 {
		t.Fatalf("the job has no ProgramArguments:\n%s", job)
	}
	if programArguments[0] != install.Binary {
		t.Fatalf("ProgramArguments[0] = %q, want the binary %q", programArguments[0], install.Binary)
	}
	joined := strings.Join(programArguments, " ")
	for _, want := range []string{
		cmdRun,
		"--state-dir " + install.StateDir,
		"--endpoint " + install.Endpoint,
		"--peer-uid 501",
		"--peer-gid 20",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("ProgramArguments do not carry %q: %v", want, programArguments)
		}
	}
}

// TestLaunchdJobStartsAtBootButNotAfterACleanExit is the lifecycle contract:
// RunAtLoad makes the socket exist before the app connects, and
// SuccessfulExit=false is what lets `launchctl bootout` and an uninstall really
// stop it instead of being undone by launchd.
func TestLaunchdJobStartsAtBootButNotAfterACleanExit(t *testing.T) {
	job := launchdJob(jobInstall())
	if !containsKey(job, "RunAtLoad") {
		t.Fatalf("the job does not run at load:\n%s", job)
	}
	if !strings.Contains(job, "<key>SuccessfulExit</key>\n\t\t<false/>") {
		t.Fatalf("the job restarts after a clean exit:\n%s", job)
	}
	if !containsKey(job, "KeepAlive") {
		t.Fatalf("the job has no KeepAlive policy:\n%s", job)
	}
	if !strings.Contains(job, "<key>ThrottleInterval</key>\n\t<integer>2</integer>") {
		t.Fatalf("the job has no throttle, so a crash loop would spin the disk:\n%s", job)
	}
}

// TestLaunchdJobCapturesTheDaemonsLog is why StandardOutPath and
// StandardErrorPath are set: a LaunchDaemon has nowhere else to put stderr, and
// the log is the only diagnostic surface before the app connects.
func TestLaunchdJobCapturesTheDaemonsLog(t *testing.T) {
	install := jobInstall()
	job := launchdJob(install)
	for _, key := range []string{"StandardOutPath", "StandardErrorPath"} {
		index := strings.Index(job, "<key>"+key+"</key>")
		if index < 0 {
			t.Fatalf("the job has no %s:\n%s", key, job)
		}
		if !strings.Contains(job[index:], "<string>"+install.LogFile+"</string>") {
			t.Fatalf("%s does not name %q:\n%s", key, install.LogFile, job)
		}
	}
}

// TestLaunchdJobIsWellFormedXML proves the rendered plist parses, because a
// launchd job that is not valid XML is silently not loaded.
func TestLaunchdJobIsWellFormedXML(t *testing.T) {
	var document plistDocument
	if err := xml.Unmarshal([]byte(launchdJob(jobInstall())), &document); err != nil {
		t.Fatalf("the job is not well-formed XML: %v", err)
	}
	if document.XMLName.Local != "plist" {
		t.Fatalf("the root element is %q, want plist", document.XMLName.Local)
	}
}

// TestXmlEscapeEscapesEveryCharacterAPlistCannotHoldLiterally covers the one
// untrusted input in a job, a path, which legally may contain '&'.
func TestXmlEscapeEscapesEveryCharacterAPlistCannotHoldLiterally(t *testing.T) {
	cases := map[string]string{
		"a&b":     "a&amp;b",
		"a<b>c":   "a&lt;b&gt;c",
		`a"b'c`:   "a&quot;b&apos;c",
		"plain":   "plain",
		"a/b c-d": "a/b c-d",
	}
	for input, want := range cases {
		if got := xmlEscape(input); got != want {
			t.Fatalf("xmlEscape(%q) = %q, want %q", input, got, want)
		}
	}
}

// TestLaunchdJobSurvivesAPathNeedingEscaping proves the escape is applied to the
// arguments rather than only being available: a state directory named with an
// ampersand must not break the plist.
func TestLaunchdJobSurvivesAPathNeedingEscaping(t *testing.T) {
	install := jobInstall()
	install.StateDir = "/Library/Application Support/Roar & Co/prowl"
	install.CaptureDir = install.StateDir + "/captures"
	install.LogFile = install.StateDir + "/prowl.log"
	job := launchdJob(install)
	var document plistDocument
	if err := xml.Unmarshal([]byte(job), &document); err != nil {
		t.Fatalf("a job with an ampersand in its paths is not well-formed: %v\n%s", err, job)
	}
	if strings.Contains(job, "Roar & Co") {
		t.Fatalf("a path was not escaped:\n%s", job)
	}
}

func programArgumentsIn(t *testing.T, job string) []string {
	t.Helper()
	index := strings.Index(job, "<key>ProgramArguments</key>")
	if index < 0 {
		return nil
	}
	rest := job[index:]
	start := strings.Index(rest, "<array>")
	end := strings.Index(rest, "</array>")
	if start < 0 || end < 0 || end < start {
		t.Fatalf("ProgramArguments is not an array:\n%s", job)
	}
	var values []string
	for _, line := range strings.Split(rest[start+len("<array>"):end], "\n") {
		line = strings.TrimSpace(line)
		value, ok := strings.CutPrefix(line, "<string>")
		if !ok {
			continue
		}
		value, ok = strings.CutSuffix(value, "</string>")
		if !ok {
			continue
		}
		values = append(values, unescapeXML(t, value))
	}
	return values
}

func unescapeXML(t *testing.T, value string) string {
	t.Helper()
	var wrapper struct {
		Value string `xml:",chardata"`
	}
	if err := xml.Unmarshal([]byte("<v>"+value+"</v>"), &wrapper); err != nil {
		t.Fatalf("decoding %q: %v", value, err)
	}
	return wrapper.Value
}

func containsKey(plist, key string) bool {
	return strings.Contains(plist, "<key>"+key+"</key>")
}
