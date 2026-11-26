//go:build linux

package procattr

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"os"
	osuser "os/user"
	"path/filepath"
	"strconv"
	"strings"

	"roar.app/prowl/internal/ipc"
)

// sourceName is how this platform's attributions are labelled on the wire.
const sourceName = ipc.ProcessProcfs

// linuxSource reads the kernel's socket tables from /proc and joins them to
// processes through the file descriptors. Both halves are ordinary file
// reads: no privilege is needed for the tables, and a process's own fds are
// readable by its own account — which is why attribution under the root
// daemon is complete, and under a non-root test is complete for the
// reading account's own processes and honest (unresolved) for the rest.
type linuxSource struct{}

// newSource builds the platform source. It cannot fail to construct.
func newSource() (Source, error) { return &linuxSource{}, nil }

// Sockets reports every internet socket the reading account can attribute,
// in both families and both transports.
func (linuxSource) Sockets(ctx context.Context) ([]SocketRow, error) {
	inodes, err := scanInodes(ctx)
	if err != nil {
		return nil, err
	}
	var rows []SocketRow
	for _, table := range []struct {
		path     string
		protocol string
	}{
		{"/proc/net/tcp", ipc.ProtoTCP},
		{"/proc/net/tcp6", ipc.ProtoTCP},
		{"/proc/net/udp", ipc.ProtoUDP},
		{"/proc/net/udp6", ipc.ProtoUDP},
	} {
		parsed, err := parseSocketTable(table.path, table.protocol, inodes)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				// A kernel built without a family's support has no table
				// for it; that is a machine shape, not a failure.
				continue
			}
			return rows, err
		}
		rows = append(rows, parsed...)
	}
	return rows, nil
}

// scanInodes maps every readable socket inode to its owning pid, by reading
// each process's file descriptors. The scan is the expensive half of a
// snapshot, so it checks the context as it goes.
func scanInodes(ctx context.Context) (map[string]int, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, fmt.Errorf("procattr: reading /proc: %w", err)
	}
	inodes := make(map[string]int, 1024)
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return inodes, err
		}
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue // not a process directory
		}
		descriptors, err := os.ReadDir(filepath.Join("/proc", entry.Name(), "fd"))
		if err != nil {
			continue // a process that exited, or another account's
		}
		for _, descriptor := range descriptors {
			target, err := os.Readlink(filepath.Join("/proc", entry.Name(), "fd", descriptor.Name()))
			if err != nil || !strings.HasPrefix(target, "socket:[") {
				continue
			}
			inodes[target] = pid
		}
	}
	return inodes, nil
}

// parseSocketTable reads one kernel table (/proc/net/tcp and friends) and
// returns the rows whose inode the scan attributed to a process.
//
// The table's columns are: sl, local_address, rem_address, st, tx:rx,
// tr:tm->when, retrnsmt, uid, timeout, inode. The address columns are the
// kernel's hex form, whose byte order is per-dword little-endian — the same
// reading iproute2 does — and the port is the plain hex port.
func parseSocketTable(path, protocol string, inodes map[string]int) ([]SocketRow, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("procattr: reading %s: %w", path, err)
	}
	lines := strings.Split(string(data), "\n")
	rows := make([]SocketRow, 0, len(lines))
	for _, line := range lines[1:] { // the first line is the column header
		fields := strings.Fields(line)
		if len(fields) < 10 {
			continue
		}
		address, port, ok := parseHexEndpoint(fields[1])
		if !ok {
			continue
		}
		inode := "socket:[" + fields[9] + "]"
		pid, attributed := inodes[inode]
		if !attributed {
			continue
		}
		rows = append(rows, SocketRow{
			Protocol: protocol,
			Local:    netip.AddrPortFrom(address, port),
			PID:      pid,
		})
	}
	return rows, nil
}

// parseHexEndpoint decodes the kernel's `address:port` hex form, returning
// the address with any IPv4-mapped spelling folded to IPv4.
func parseHexEndpoint(field string) (netip.Addr, uint16, bool) {
	colon := strings.LastIndexByte(field, ':')
	if colon < 0 {
		return netip.Addr{}, 0, false
	}
	port, err := strconv.ParseUint(field[colon+1:], 16, 16)
	if err != nil {
		return netip.Addr{}, 0, false
	}
	hexAddress := field[:colon]
	switch len(hexAddress) {
	case 8:
		var bytes [4]byte
		value, err := strconv.ParseUint(hexAddress, 16, 32)
		if err != nil {
			return netip.Addr{}, 0, false
		}
		binary.LittleEndian.PutUint32(bytes[:], uint32(value))
		return normaliseAddr(netip.AddrFrom4(bytes)), uint16(port), true
	case 32:
		var bytes [16]byte
		for i := 0; i < 4; i++ {
			value, err := strconv.ParseUint(hexAddress[i*8:(i+1)*8], 16, 32)
			if err != nil {
				return netip.Addr{}, 0, false
			}
			binary.LittleEndian.PutUint32(bytes[i*4:], uint32(value))
		}
		return normaliseAddr(netip.AddrFrom16(bytes)), uint16(port), true
	default:
		return netip.Addr{}, 0, false
	}
}

// processDetails reads a pid's name, executable path and account from /proc.
// comm is the kernel's fifteen-character name, exe is the binary, and the
// status file's Uid line names the account through the system's own user
// database.
func processDetails(pid int) (name, path, user string) {
	if pid <= 0 {
		return "", "", ""
	}
	dir := filepath.Join("/proc", strconv.Itoa(pid))
	if comm, err := os.ReadFile(filepath.Join(dir, "comm")); err == nil {
		name = strings.TrimSpace(string(comm))
	}
	if target, err := os.Readlink(filepath.Join(dir, "exe")); err == nil {
		path = target
	}
	if status, err := os.ReadFile(filepath.Join(dir, "status")); err == nil {
		for _, line := range strings.Split(string(status), "\n") {
			uid, ok := strings.CutPrefix(line, "Uid:")
			if !ok {
				continue
			}
			fields := strings.Fields(uid)
			if len(fields) == 0 {
				break
			}
			if account, err := osuser.LookupId(fields[0]); err == nil {
				user = account.Username
			}
			break
		}
	}
	return name, path, user
}
