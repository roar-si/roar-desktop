//go:build windows

package control

import (
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

// Well-known SIDs the pipe ACL always grants. They are written as SIDs rather
// than account names because "Administrators" is localized: looking the name up
// on a non-English Windows would either fail or resolve to the wrong principal.
var (
	sidLocalSystem    = "S-1-5-18"
	sidAdministrators = "S-1-5-32-544"
)

// securityMaxSidSize is SECURITY_MAX_SID_SIZE, which x/sys does not export.
const securityMaxSidSize = 68

// Listen opens the daemon's named pipe. The pipe's discretionary ACL is the
// operating system's half of the authentication: only SYSTEM, Administrators,
// and the accounts the installer named may open it, so an unrelated process
// cannot reach the endpoint even before it fails the token check.
//
// A named pipe is its own exclusivity claim: creating the first instance fails
// while another server owns the name, so a second daemon is refused rather than
// allowed to shadow the first.
func Listen(endpoint Endpoint) (Listener, error) {
	if err := endpoint.validate(); err != nil {
		return nil, err
	}
	descriptor, err := pipeDescriptor(endpoint.Peers)
	if err != nil {
		return nil, err
	}
	inner, err := winio.ListenPipe(endpoint.Path, &winio.PipeConfig{
		SecurityDescriptor: descriptor,
		MessageMode:        false,
		InputBufferSize:    64 << 10,
		OutputBufferSize:   64 << 10,
	})
	if err != nil {
		if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return nil, fmt.Errorf("%w: %s", ErrInstanceHeld, endpoint.Path)
		}
		return nil, fmt.Errorf("control: opening %s: %w", endpoint.Path, err)
	}
	return &pipeListener{inner: inner, path: endpoint.Path, policy: endpoint.Peers}, nil
}

// pipeListener wraps go-winio's listener and reads peer identity from the
// accepted pipe handle.
type pipeListener struct {
	inner  net.Listener
	path   string
	policy PeerPolicy

	// Close runs its work once, so the Listener contract holds here too: the
	// server and the daemon's teardown both close, and a repeated close must
	// report the first result rather than an error about a closed handle.
	closeOnce sync.Once
	closeErr  error
}

func (l *pipeListener) Accept() (net.Conn, error) { return l.inner.Accept() }
func (l *pipeListener) Addr() string              { return l.path }

// Close stops listening. It is idempotent and safe to call from several
// goroutines.
func (l *pipeListener) Close() error {
	l.closeOnce.Do(func() { l.closeErr = l.inner.Close() })
	return l.closeErr
}

// Peer reads the client's process id from the pipe and resolves its image and
// account. Both steps are best-effort: a process that exited between accept and
// inspection still gets a connection, and the audit entry records what was
// actually observed rather than what was expected.
func (l *pipeListener) Peer(conn net.Conn) (Peer, error) {
	type fder interface{ Fd() uintptr }
	handle, ok := conn.(fder)
	if !ok {
		return Peer{}, errors.New("control: a named pipe without a handle cannot be identified")
	}
	var pid uint32
	if err := windows.GetNamedPipeClientProcessId(windows.Handle(handle.Fd()), &pid); err != nil {
		return Peer{}, fmt.Errorf("control: reading the client process id: %w", err)
	}
	peer := Peer{PID: pid}
	peer.Executable, _ = processImage(pid)
	peer.User, _ = processUser(pid)
	// The pipe's ACL decided that this account may connect; the signature policy
	// decides that the process is one of our signed binaries rather than any
	// program the account happens to run.
	return enforceSignature(l.policy.Signature, peer)
}

// pipeDescriptor builds the SDDL the pipe is created with: SYSTEM and
// Administrators always, plus each configured account.
func pipeDescriptor(policy PeerPolicy) (string, error) {
	sids := []string{sidLocalSystem, sidAdministrators}
	seen := map[string]bool{sidLocalSystem: true, sidAdministrators: true}
	for _, account := range policy.AllowedAccounts {
		name := strings.TrimSpace(account)
		if name == "" {
			continue
		}
		sid, err := accountSID(name)
		if err != nil {
			return "", fmt.Errorf("control: resolving %q for the pipe ACL: %w", name, err)
		}
		if seen[sid] {
			continue
		}
		seen[sid] = true
		sids = append(sids, sid)
	}
	// D:P protects the DACL from inheriting anything wider. (A;;GA;;;SID)
	// grants generic all to each allowed principal.
	var builder strings.Builder
	builder.WriteString("D:P")
	for _, sid := range sids {
		builder.WriteString("(A;;GA;;;")
		builder.WriteString(sid)
		builder.WriteString(")")
	}
	return builder.String(), nil
}

// accountSID resolves an account or group name to its SID string. Accepts a SID
// string as-is so callers may name a principal the OS would spell differently.
func accountSID(account string) (string, error) {
	if strings.HasPrefix(account, "S-1-") {
		sid, err := windows.StringToSid(account)
		if err != nil {
			return "", err
		}
		return sid.String(), nil
	}
	name, err := windows.UTF16PtrFromString(account)
	if err != nil {
		return "", err
	}
	var sid [securityMaxSidSize]byte
	sidLen := uint32(len(sid))
	var domain [256]uint16
	domainLen := uint32(len(domain))
	var use uint32
	if err := windows.LookupAccountName(nil, name, (*windows.SID)(unsafe.Pointer(&sid[0])), &sidLen, &domain[0], &domainLen, &use); err != nil {
		return "", err
	}
	return (*windows.SID)(unsafe.Pointer(&sid[0])).String(), nil
}

// processImage returns a process's executable path. The buffer grows because a
// Windows path may exceed MAX_PATH once long-path support is enabled.
func processImage(pid uint32) (string, error) {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(handle)
	size := uint32(512)
	for {
		buffer := make([]uint16, size)
		used := size
		err := windows.QueryFullProcessImageName(handle, 0, &buffer[0], &used)
		if err == nil {
			return windows.UTF16ToString(buffer[:used]), nil
		}
		if !errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) || size >= 32*1024 {
			return "", err
		}
		size *= 2
	}
}

// processUser returns the account a process runs as.
func processUser(pid uint32) (string, error) {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(handle)
	var token windows.Token
	if err := windows.OpenProcessToken(handle, windows.TOKEN_QUERY, &token); err != nil {
		return "", err
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil {
		return "", err
	}
	name, domain, _, err := user.User.Sid.LookupAccount("")
	if err != nil {
		return user.User.Sid.String(), nil
	}
	if domain != "" {
		return domain + `\` + name, nil
	}
	return name, nil
}

// TokenPath is where the installer writes the per-install token.
func TokenPath(stateDir string) string {
	return stateDir + `\token`
}

// DefaultEndpoint is the pipe path the app connects to.
func DefaultEndpoint() string {
	return `\\.\pipe\roar-prowl`
}
