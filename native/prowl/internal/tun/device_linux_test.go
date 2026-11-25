//go:build linux

package tun

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

/* ───────────── Name and device checks (no privilege needed) ───────────── */

// TestDefaultNameFitsTheKernelsLimit pins that the default is installable: the
// kernel refuses an interface name at or beyond IFNAMSIZ.
func TestDefaultNameFitsTheKernelsLimit(t *testing.T) {
	name := defaultName()
	if len(name) >= unix.IFNAMSIZ {
		t.Fatalf("the default name %q is %d bytes, and the kernel accepts at most %d", name, len(name), unix.IFNAMSIZ-1)
	}
	if err := validateName(name); err != nil {
		t.Fatalf("the default name was refused: %v", err)
	}
}

// TestValidateNameRefusesWhatTheKernelCannotHold is why validateName exists: an
// errno from TUNSETIFF says nothing about which byte was wrong.
//
// The empty name is not a case: Config.withDefaults supplies the default before
// validateName runs, so validateName is never asked about it, and the kernel
// would auto-assign a name for an empty request anyway.
func TestValidateNameRefusesWhatTheKernelCannotHold(t *testing.T) {
	cases := map[string]bool{
		"roar-prowl":                         true,
		"tun0":                               true,
		"a":                                  true,
		strings.Repeat("a", unix.IFNAMSIZ-1): true,
		strings.Repeat("a", unix.IFNAMSIZ):   false,
		"two words":                          false,
		"tab\there":                          false,
		"line\nbreak":                        false,
	}
	for name, want := range cases {
		err := validateName(name)
		if want && err != nil {
			t.Fatalf("validateName(%q) = %v, want accepted", name, err)
		}
		if !want {
			if err == nil {
				t.Fatalf("validateName(%q) was accepted", name)
			}
			if !errors.Is(err, ErrConfig) {
				t.Fatalf("validateName(%q) = %v, want ErrConfig", name, err)
			}
		}
	}
}

// TestMissingMultiplexerIsUnavailableNotConfig pins the classification that lets
// the engine answer E_TUN with "this kernel was built without CONFIG_TUN",
// instead of blaming the caller's configuration.
func TestMissingMultiplexerIsUnavailableNotConfig(t *testing.T) {
	// The path is a package constant, so this asserts the constant rather than
	// simulating an absence: /dev/net/tun is what a kernel with CONFIG_TUN has.
	if cloneDevicePath != "/dev/net/tun" {
		t.Fatalf("cloneDevicePath = %q, and the documentation and doctor both name /dev/net/tun", cloneDevicePath)
	}
	if _, err := os.Stat("/dev/net/tun"); err != nil {
		// A container without the device node is the case the message exists
		// for. The classifier must not call it a configuration problem.
		t.Logf("/dev/net/tun is absent here: %v", err)
		dev, err := newDevice(Config{Name: "roar-prowl", MTU: DefaultMTU})
		if dev != nil {
			dev.Close()
			t.Fatal("a machine with no /dev/net/tun produced a device")
		}
		if !errors.Is(err, ErrUnavailable) {
			t.Fatalf("a machine with no /dev/net/tun = %v, want ErrUnavailable", err)
		}
	}
}

/* ───────────── Against a real kernel device ───────────── */

// TestLinuxDeviceAgainstTheKernel creates a real TUN interface and moves a real
// packet through it, because a cross build is not runtime validation.
//
// It needs CAP_NET_ADMIN, which the runner only grants when asked, so it skips
// unless the environment says otherwise. The CI workflow runs it as root.
func TestLinuxDeviceAgainstTheKernel(t *testing.T) {
	if !privileged() {
		t.Skip("set ROAR_E2E_ALLOW_PRIVILEGED=1 to create and drive a real TUN device")
	}
	name := fmt.Sprintf("roar-t%d", os.Getpid())
	tunnel, err := Open(Config{Name: name, MTU: 1400})
	if err != nil {
		t.Fatalf("opening a real TUN device: %v", err)
	}
	defer func() {
		if err := tunnel.Close(); err != nil {
			t.Errorf("closing the tunnel: %v", err)
		}
	}()

	// The kernel may rename by truncation but never by choice, so the name must
	// round-trip: the route set is installed through it.
	if got := tunnel.Name(); got != name {
		t.Fatalf("Name() = %q, want %q", got, name)
	}
	// The MTU is read back from the interface table, so this proves the ioctl
	// took effect rather than that Config was remembered.
	mtu, err := tunnel.MTU()
	if err != nil {
		t.Fatalf("MTU: %v", err)
	}
	if mtu != 1400 {
		t.Fatalf("MTU() = %d, want the 1400 that was requested", mtu)
	}
	// Windows alone has a LUID; Linux keys routes by name.
	if luid := tunnel.LUID(); luid != 0 {
		t.Fatalf("LUID() = %d, want 0 on Linux", luid)
	}

	// The interface exists and is administratively up. A down interface drops
	// every packet in both directions, so this is a real precondition.
	iface, err := net.InterfaceByName(name)
	if err != nil {
		t.Fatalf("the kernel does not list %q: %v", name, err)
	}
	if iface.Flags&net.FlagUp == 0 {
		t.Fatalf("%q is not up: %v", name, iface.Flags)
	}

	// A second interface with the same name is refused rather than silently
	// shared, which is what `already in use` means to an operator.
	if second, err := Open(Config{Name: name, MTU: 1400}); err == nil {
		second.Close()
		t.Fatalf("a second Open of %q succeeded while the first is held", name)
	}

	// A frame handed to Write reaches the kernel's receive path for this
	// interface. The counter is read from sysfs, which is the kernel's own
	// account of what it received, so this proves the write path end to end
	// without depending on routing, a source address, or reverse-path filtering.
	assertTheKernelReceivesAFrame(t, tunnel, name)

	// Close unblocks a read that is already waiting. Without this, a read loop
	// that observed a steady link would never exit, and Stop could not fail
	// open.
	assertCloseUnblocksRead(t, fmt.Sprintf("roar-r%d", os.Getpid()))

	// Close destroys the interface rather than leaving a half-configured device
	// behind, which is what a failed or completed run must not do.
	if err := tunnel.Close(); err != nil {
		t.Fatalf("closing the tunnel: %v", err)
	}
	if _, err := net.InterfaceByName(name); err == nil {
		t.Fatalf("%q still exists after Close", name)
	}
}

// assertTheKernelReceivesAFrame writes one well-formed IPv4 datagram into the
// tunnel and requires the kernel's own receive counter for the interface to
// move.
//
// This is the direction a tunnel can be validated in without assigning it an
// address: the frame enters the kernel exactly as one that arrived from a link.
// The other direction needs a route and a source address on the interface, both
// of which belong to the protocol stack that assigns addresses; it is exercised
// with the netstack rather than pretended here.
func assertTheKernelReceivesAFrame(t *testing.T, tunnel *Tunnel, name string) {
	t.Helper()
	counters := filepath.Join("/sys/class/net", name, "statistics")
	before, err := readCounter(filepath.Join(counters, "rx_packets"))
	if err != nil {
		t.Fatalf("reading the receive counter of %q: %v", name, err)
	}

	// A UDP datagram with a valid IPv4 header checksum. Its addresses are
	// documentation-range, because nothing routes it anywhere: the assertion is
	// about the device's receive path, not about delivery.
	packet := udpPacket(net.IPv4(198, 51, 100, 1), net.IPv4(198, 51, 100, 2), 9999, 9998, []byte("roar tun kernel test"))
	if err := tunnel.Write([][]byte{withHeadroom(packet)}); err != nil {
		t.Fatalf("writing a packet into the tunnel: %v", err)
	}

	after, err := readCounter(filepath.Join(counters, "rx_packets"))
	if err != nil {
		t.Fatalf("reading the receive counter of %q after the write: %v", name, err)
	}
	if after <= before {
		t.Fatalf("%q reports %d received packets after writing one (was %d), so the kernel did not take the frame", name, after, before)
	}
}

// readCounter reads one sysfs counter as a number.
func readCounter(path string) (int64, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	value, err := strconv.ParseInt(strings.TrimSpace(string(data)), 10, 64)
	if err != nil {
		return 0, fmt.Errorf("parsing %s: %w", path, err)
	}
	return value, nil
}

// udpPacket builds a complete IPv4/UDP datagram with a valid header checksum.
// The UDP checksum is zero, which IPv4 defines as "not computed" and the
// receive path accepts.
func udpPacket(source, destination net.IP, sourcePort, destinationPort int, payload []byte) []byte {
	packet := make([]byte, 20+8+len(payload))
	copy(packet[12:16], source.To4())
	copy(packet[16:20], destination.To4())
	total := len(packet)
	packet[0] = 0x45             // IPv4, 5-word header
	packet[2] = byte(total >> 8) // total length
	packet[3] = byte(total)
	packet[8] = 64 // TTL
	packet[9] = 17 // UDP
	// UDP header.
	packet[20] = byte(sourcePort >> 8)
	packet[21] = byte(sourcePort)
	packet[22] = byte(destinationPort >> 8)
	packet[23] = byte(destinationPort)
	udpLength := 8 + len(payload)
	packet[24] = byte(udpLength >> 8)
	packet[25] = byte(udpLength)
	copy(packet[28:], payload)
	// IPv4 header checksum over the first twenty bytes.
	packet[10], packet[11] = 0, 0
	sum := checksum(packet[:20])
	packet[10] = byte(sum >> 8)
	packet[11] = byte(sum)
	return packet
}

// checksum is the IPv4 header checksum: the one's complement of the one's
// complement sum of the words.
func checksum(header []byte) uint16 {
	var sum uint32
	for index := 0; index+1 < len(header); index += 2 {
		sum += uint32(header[index])<<8 | uint32(header[index+1])
	}
	if len(header)%2 == 1 {
		sum += uint32(header[len(header)-1]) << 8
	}
	for sum>>16 != 0 {
		sum = sum&0xffff + sum>>16
	}
	return ^uint16(sum)
}
