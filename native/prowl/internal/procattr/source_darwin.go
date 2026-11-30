//go:build darwin

package procattr

import (
	"context"
	"fmt"
	"net/netip"
	"os/exec"
	"strconv"
	"strings"

	"roar.app/prowl/internal/ipc"
)

// sourceName is how this platform's attributions are labelled on the wire.
const sourceName = ipc.ProcessLsof

// The macOS deviation, stated plainly: the plan names libproc
// (PROC_PIDLISTFDS, PROC_PIDFDSOCKETINFO, proc_pidpath), and libproc is what
// a native build should use — but it is a C library, this module's
// cross-build policy keeps cgo out of packages that must build for every
// target, and a cgo file here would fail the darwin cross builds outright.
// The socket table is therefore read the way the macOS product path has
// always read it, through lsof, which asks the kernel for exactly the same
// fd-to-socket mapping. The Source interface is where a libproc
// implementation slots in if a native-only build ever justifies one; the
// resolver above it cannot tell the difference.
//
// Two selections are run per snapshot — -iTCP and -iUDP — because lsof's
// machine-readable type field names the address family rather than the
// transport, and guessing a transport from the name's shape would be
// exactly the kind of quiet wrongness this package refuses.

// lsofSource reads the kernel's socket tables through lsof.
type lsofSource struct {
	path string
}

// newSource resolves lsof once, so a machine without it fails the snapshot
// with a clear cause instead of a spawn error per refresh.
func newSource() (Source, error) {
	path, err := exec.LookPath("lsof")
	if err != nil {
		return nil, fmt.Errorf("procattr: lsof is not installed, so macOS attribution cannot run: %w", err)
	}
	return &lsofSource{path: path}, nil
}

// Sockets reports every TCP and UDP socket lsof can attribute, with the
// owning pid, command name and login lsof's own output carries.
func (s *lsofSource) Sockets(ctx context.Context) ([]SocketRow, error) {
	// The two selections run together: a busy machine can spend most of the
	// snapshot's deadline on one selection, and sequentially the read would
	// spend the whole budget and land killed — the way a burst of
	// short-lived connections once starved attribution outright.
	type selection struct {
		rows []SocketRow
		err  error
	}
	tcpDone := make(chan selection, 1)
	udpDone := make(chan selection, 1)
	go func() {
		rows, err := s.read(ctx, "-iTCP", ipc.ProtoTCP)
		tcpDone <- selection{rows, err}
	}()
	go func() {
		rows, err := s.read(ctx, "-iUDP", ipc.ProtoUDP)
		udpDone <- selection{rows, err}
	}()
	tcp, udp := <-tcpDone, <-udpDone
	if tcp.err != nil {
		return nil, tcp.err
	}
	if udp.err != nil {
		return nil, udp.err
	}
	return append(tcp.rows, udp.rows...), nil
}

// read runs one lsof selection and parses its machine-readable output. The
// selection decides the transport, so the parser takes it rather than
// guessing it from the socket's name.
func (s *lsofSource) read(ctx context.Context, selection, protocol string) ([]SocketRow, error) {
	output, err := exec.CommandContext(ctx, s.path, "-nP", "-w", "-F", "pcnL", selection).Output()
	if err != nil {
		return nil, fmt.Errorf("procattr: %s: %w", selection, err)
	}
	return parseLsof(string(output), protocol), nil
}

// parseLsof walks lsof's -F output: p opens a process, c names it, L gives
// the login, and each n names one socket that belongs to the current process
// and selection. lsof emits one n per socket, so each one is its own row; a
// name without a process is skipped, not guessed at.
func parseLsof(output, protocol string) []SocketRow {
	var processName, login string
	var pid int
	var rows []SocketRow
	for _, line := range strings.Split(output, "\n") {
		if line == "" {
			continue
		}
		field, value := line[0], line[1:]
		switch field {
		case 'p':
			processName, login = "", ""
			parsed, err := strconv.Atoi(value)
			if err != nil || parsed <= 0 {
				pid = 0
				continue
			}
			pid = parsed
		case 'c':
			processName = value
		case 'L':
			login = value
		case 'n':
			// A process block holds several sockets, and lsof starts a new n for
			// each. Emitting only the last one per process would under-report the
			// table and leave a flow unattributed.
			if pid <= 0 {
				continue
			}
			endpoint, ok := parseLsofEndpoint(value)
			if !ok {
				continue
			}
			rows = append(rows, SocketRow{
				Protocol: protocol,
				Local:    endpoint,
				PID:      pid,
				Name:     processName,
				User:     login,
			})
		}
	}
	return rows
}

// parseLsofEndpoint decodes the name field's `address:port` form, which for
// TCP carries `->remote` and may carry a state suffix. `*` is the kernel's
// unspecified address.
func parseLsofEndpoint(name string) (netip.AddrPort, bool) {
	name = strings.Split(name, " (")[0]
	if at := strings.Index(name, "->"); at >= 0 {
		name = name[:at]
	}
	colon := strings.LastIndexByte(name, ':')
	if colon < 0 {
		return netip.AddrPort{}, false
	}
	port, err := strconv.ParseUint(name[colon+1:], 10, 16)
	if err != nil || port == 0 {
		return netip.AddrPort{}, false
	}
	host := strings.TrimSuffix(strings.TrimPrefix(name[:colon], "["), "]")
	if host == "" || host == "*" {
		host = "::"
	}
	address, err := netip.ParseAddr(host)
	if err != nil {
		return netip.AddrPort{}, false
	}
	return netip.AddrPortFrom(normaliseAddr(address), uint16(port)), true
}

// processDetails is not implemented on darwin: lsof's rows already carry the
// command name and the login, and the resolver falls back through them. The
// empty answer keeps that honest — the package never invents metadata a
// platform table did not give it.
func processDetails(int) (string, string, string) { return "", "", "" }
