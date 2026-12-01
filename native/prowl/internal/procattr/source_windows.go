//go:build windows

package procattr

import (
	"context"
	"encoding/binary"
	"fmt"
	"net/netip"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"

	"roar.app/prowl/internal/ipc"
)

// sourceName is how this platform's attributions are labelled on the wire.
const sourceName = ipc.ProcessIPHelper

// The IP Helper's owner tables are the same source netstat -ano reads, and
// they answer the question attribution asks directly: which pid owns the
// socket at this local endpoint. The OWNER_PID tables work unprivileged;
// the OWNER_MODULE tables, which add the image path, need elevation, so the
// path comes from the process itself instead (and degrades to a pid-only
// attribution for a process that refuses to be opened).
var iphlpapi = windows.NewLazySystemDLL("iphlpapi.dll")

var (
	procGetExtendedTcpTable = iphlpapi.NewProc("GetExtendedTcpTable")
	procGetExtendedUdpTable = iphlpapi.NewProc("GetExtendedUdpTable")
)

// The table classes and families the two calls take, from ipmib.h.
const (
	afInet              = 2
	afInet6             = 23
	tcpTableOwnerPIDAll = 5
	udpTableOwnerPID    = 1
)

// windowsSource reads the IP Helper's owner tables.
type windowsSource struct{}

// newSource builds the platform source. It cannot fail to construct: the
// tables are queried per snapshot, and a machine where that fails reports
// unresolved flows through the resolver's failure path.
func newSource() (Source, error) { return &windowsSource{}, nil }

// Sockets reports every TCP and UDP socket, both families, with owning pids.
func (windowsSource) Sockets(ctx context.Context) ([]SocketRow, error) {
	var rows []SocketRow
	tcp4, err := queryTable(procGetExtendedTcpTable, afInet, tcpTableOwnerPIDAll)
	if err != nil {
		return nil, fmt.Errorf("procattr: reading the IPv4 TCP table: %w", err)
	}
	rows = append(rows, parseTcpTable4(tcp4)...)
	tcp6, err := queryTable(procGetExtendedTcpTable, afInet6, tcpTableOwnerPIDAll)
	if err != nil {
		return nil, fmt.Errorf("procattr: reading the IPv6 TCP table: %w", err)
	}
	rows = append(rows, parseTcpTable6(tcp6)...)
	udp4, err := queryTable(procGetExtendedUdpTable, afInet, udpTableOwnerPID)
	if err != nil {
		return nil, fmt.Errorf("procattr: reading the IPv4 UDP table: %w", err)
	}
	rows = append(rows, parseUdpTable4(udp4)...)
	udp6, err := queryTable(procGetExtendedUdpTable, afInet6, udpTableOwnerPID)
	if err != nil {
		return nil, fmt.Errorf("procattr: reading the IPv6 UDP table: %w", err)
	}
	rows = append(rows, parseUdpTable6(udp6)...)
	return rows, nil
}

// queryTable runs the two-call protocol: one call to learn the size, one to
// fill the buffer.
func queryTable(proc *windows.LazyProc, family, class uint32) ([]byte, error) {
	var size uint32
	r1, _, _ := proc.Call(0, uintptr(unsafe.Pointer(&size)), 0, uintptr(family), uintptr(class), 0)
	if r1 == 0 {
		return nil, fmt.Errorf("%s answered a sizing call with success and no size", proc.Name)
	}
	buffer := make([]byte, size)
	r1, _, _ = proc.Call(uintptr(unsafe.Pointer(&buffer[0])), uintptr(unsafe.Pointer(&size)), 0, uintptr(family), uintptr(class), 0)
	if r1 != 0 {
		return nil, windows.Errno(r1)
	}
	return buffer, nil
}

// tcpRow4 is MIB_TCPROW_OWNER_PID. The address and port members carry
// network byte order: the address's bytes are the dword's little-endian
// bytes, and the port is the dword's first two bytes read big-endian.
type tcpRow4 struct {
	state      uint32
	localAddr  uint32
	localPort  uint32
	remoteAddr uint32
	remotePort uint32
	owningPID  uint32
}

type tcpTable4 struct {
	entries uint32
	rows    [1]tcpRow4
}

// tcpRow6 is MIB_TCP6ROW_OWNER_PID. Each address is followed by its scope
// id; without those two dwords every field after the local address is read
// one dword off, which loses every IPv6 attribution.
type tcpRow6 struct {
	localAddr     [16]byte
	localScopeID  uint32
	localPort     uint32
	remoteAddr    [16]byte
	remoteScopeID uint32
	remotePort    uint32
	state         uint32
	owningPID     uint32
}

type tcpTable6 struct {
	entries uint32
	rows    [1]tcpRow6
}

// udpRow4 is MIB_UDPROW_OWNER_PID.
type udpRow4 struct {
	localAddr uint32
	localPort uint32
	owningPID uint32
}

type udpTable4 struct {
	entries uint32
	rows    [1]udpRow4
}

// udpRow6 is MIB_UDP6ROW_OWNER_PID: the local address, its scope id, then
// the port and the owner.
type udpRow6 struct {
	localAddr    [16]byte
	localScopeID uint32
	localPort    uint32
	owningPID    uint32
}

type udpTable6 struct {
	entries uint32
	rows    [1]udpRow6
}

// portOf reads a network-byte-order port out of the dword the tables store
// it in: the port lives in the low word, in memory as its network-order
// pair, which is what a big-endian read of the first two bytes recovers.
func portOf(field uint32) uint16 {
	return binary.BigEndian.Uint16((*[2]byte)(unsafe.Pointer(&field))[:])
}

// addr4 reads a network-byte-order IPv4 address out of its dword: the
// address's bytes are the dword's little-endian bytes.
func addr4(field uint32) netip.Addr {
	return normaliseAddr(netip.AddrFrom4([4]byte{
		byte(field), byte(field >> 8), byte(field >> 16), byte(field >> 24),
	}))
}

func parseTcpTable4(buffer []byte) []SocketRow {
	if len(buffer) < 4 {
		return nil
	}
	count := int(binary.LittleEndian.Uint32(buffer))
	rows := unsafe.Slice((*tcpRow4)(unsafe.Pointer(&buffer[4])), count)
	out := make([]SocketRow, 0, count)
	for _, row := range rows {
		out = append(out, SocketRow{
			Protocol: ipc.ProtoTCP,
			Local:    netip.AddrPortFrom(addr4(row.localAddr), portOf(row.localPort)),
			PID:      int(row.owningPID),
		})
	}
	return out
}

func parseTcpTable6(buffer []byte) []SocketRow {
	if len(buffer) < 4 {
		return nil
	}
	count := int(binary.LittleEndian.Uint32(buffer))
	rows := unsafe.Slice((*tcpRow6)(unsafe.Pointer(&buffer[4])), count)
	out := make([]SocketRow, 0, count)
	for _, row := range rows {
		out = append(out, SocketRow{
			Protocol: ipc.ProtoTCP,
			Local:    netip.AddrPortFrom(normaliseAddr(netip.AddrFrom16(row.localAddr)), portOf(row.localPort)),
			PID:      int(row.owningPID),
		})
	}
	return out
}

func parseUdpTable4(buffer []byte) []SocketRow {
	if len(buffer) < 4 {
		return nil
	}
	count := int(binary.LittleEndian.Uint32(buffer))
	rows := unsafe.Slice((*udpRow4)(unsafe.Pointer(&buffer[4])), count)
	out := make([]SocketRow, 0, count)
	for _, row := range rows {
		out = append(out, SocketRow{
			Protocol: ipc.ProtoUDP,
			Local:    netip.AddrPortFrom(addr4(row.localAddr), portOf(row.localPort)),
			PID:      int(row.owningPID),
		})
	}
	return out
}

func parseUdpTable6(buffer []byte) []SocketRow {
	if len(buffer) < 4 {
		return nil
	}
	count := int(binary.LittleEndian.Uint32(buffer))
	rows := unsafe.Slice((*udpRow6)(unsafe.Pointer(&buffer[4])), count)
	out := make([]SocketRow, 0, count)
	for _, row := range rows {
		out = append(out, SocketRow{
			Protocol: ipc.ProtoUDP,
			Local:    netip.AddrPortFrom(normaliseAddr(netip.AddrFrom16(row.localAddr)), portOf(row.localPort)),
			PID:      int(row.owningPID),
		})
	}
	return out
}

// processDetails opens a process with the least access that still answers —
// PROCESS_QUERY_LIMITED_INFORMATION, which normally works across accounts —
// and reads its image path and token's account. Both can be refused (a
// protected process, an account the token ACL denies) and both degrade to an
// empty field rather than an error, because the pid is already attribution.
func processDetails(pid int) (name, path, user string) {
	if pid <= 0 {
		return "", "", ""
	}
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return "", "", ""
	}
	defer windows.CloseHandle(handle)
	buffer := make([]uint16, 1024)
	size := uint32(len(buffer))
	if err := windows.QueryFullProcessImageName(handle, 0, &buffer[0], &size); err == nil && size > 0 {
		path = windows.UTF16ToString(buffer[:size])
		name = filepath.Base(path)
	}
	var token windows.Token
	if err := windows.OpenProcessToken(handle, windows.TOKEN_QUERY, &token); err != nil {
		return name, path, ""
	}
	defer token.Close()
	if tokenUser, err := token.GetTokenUser(); err == nil {
		domain, account, _, lookupErr := tokenUser.User.Sid.LookupAccount("")
		if lookupErr == nil {
			if domain != "" {
				user = domain + "\\" + account
			} else {
				user = account
			}
		}
	}
	return name, path, user
}
