package tun

import (
	"errors"
	"os"
	"sync"
	"testing"
)

/* ───────────── Configuration ───────────── */

// TestConfigDefaultsAreAValidTunnel proves the zero value is usable, so a caller
// that wants the platform's default does not have to know any platform's.
func TestConfigDefaultsAreAValidTunnel(t *testing.T) {
	config := Config{}.withDefaults()
	if config.Name == "" {
		t.Fatal("the default name is empty")
	}
	if config.MTU != DefaultMTU {
		t.Fatalf("the default MTU = %d, want %d", config.MTU, DefaultMTU)
	}
	if err := config.validate(); err != nil {
		t.Fatalf("the default configuration was refused: %v", err)
	}
}

// TestConfigRefusesAnImpossibleMTU is the range contract: a packet cannot exceed
// what the device can deliver, and an MTU below the IPv4 minimum is a mistake
// rather than a choice.
func TestConfigRefusesAnImpossibleMTU(t *testing.T) {
	// withDefaults is applied first, exactly as Open applies it, so what is
	// validated is the configuration the caller would actually get. A zero name
	// becomes the platform's default, which is valid everywhere; a hard-coded
	// name would be a platform's rule tested on another platform.
	for _, mtu := range []int{MinMTU - 1, 0 - 1, MaxMTU + 1, -1} {
		config := Config{MTU: mtu}.withDefaults()
		err := config.validate()
		if err == nil {
			t.Fatalf("MTU %d was accepted", mtu)
		}
		if !errors.Is(err, ErrConfig) {
			t.Fatalf("MTU %d: error = %v, want ErrConfig", mtu, err)
		}
	}
	for _, mtu := range []int{MinMTU, DefaultMTU, MaxMTU} {
		config := Config{MTU: mtu}.withDefaults()
		if err := config.validate(); err != nil {
			t.Fatalf("MTU %d was refused: %v", mtu, err)
		}
	}
}

// TestOpenRefusesAConfigurationBeforeCreatingAnything pins that validation comes
// first: a bad configuration must not leave a device behind.
func TestOpenRefusesAConfigurationBeforeCreatingAnything(t *testing.T) {
	created := false
	create := func(Config) (device, error) {
		created = true
		return &fakeDevice{}, nil
	}
	tunnel, err := open(Config{MTU: 1}, create)
	if err == nil {
		t.Fatalf("an impossible MTU was accepted: %+v", tunnel)
	}
	if !errors.Is(err, ErrConfig) {
		t.Fatalf("error = %v, want ErrConfig", err)
	}
	if created {
		t.Fatal("the device was created before the configuration was validated")
	}
}

/* ───────────── Open and Close ───────────── */

func TestOpenAdoptsTheNameTheDeviceReports(t *testing.T) {
	// macOS assigns the unit itself, so the name in Config is a request. The
	// tunnel must report the name that exists, because the route set uses it.
	// The zero name asks for the platform's default, which every platform
	// accepts; what matters is that the device's answer wins.
	config := Config{MTU: 1400}
	tunnel, err := open(config, func(Config) (device, error) {
		return &fakeDevice{name: "assigned"}, nil
	})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer tunnel.Close()
	if got := tunnel.Name(); got != "assigned" {
		t.Fatalf("Name() = %q, want the device's %q", got, "assigned")
	}
}

func TestOpenClosesADeviceItCannotAdopt(t *testing.T) {
	cases := map[string]creator{
		"a device with no name": func(Config) (device, error) {
			return &fakeDevice{name: ""}, nil
		},
		"a device whose name cannot be read": func(Config) (device, error) {
			return &fakeDevice{nameErr: errors.New("broken")}, nil
		},
		"a device whose MTU cannot be read": func(Config) (device, error) {
			return &fakeDevice{name: "dev", mtuErr: errors.New("broken")}, nil
		},
		"a device with an impossible MTU": func(Config) (device, error) {
			return &fakeDevice{name: "dev", mtu: MaxMTU + 1}, nil
		},
		"no device at all": func(Config) (device, error) { return nil, nil },
	}
	for name, create := range cases {
		t.Run(name, func(t *testing.T) {
			// The creator returns a fresh device each time; capture it so the
			// test can prove Open closed it.
			var dev *fakeDevice
			inner := create
			tunnel, err := open(Config{}, func(config Config) (device, error) {
				created, err := inner(config)
				if fake, ok := created.(*fakeDevice); ok {
					dev = fake
				}
				return created, err
			})
			if err == nil {
				tunnel.Close()
				t.Fatalf("Open accepted %s", name)
			}
			if dev != nil && !dev.isClosed() {
				t.Fatalf("Open left %s open", name)
			}
		})
	}
}

// TestCloseIsIdempotentAndReportsOneResult is what a fail-open teardown relies
// on: Close may be called from the watchdog and from Stop, and both must return
// the same thing.
func TestCloseIsIdempotentAndReportsOneResult(t *testing.T) {
	dev := &fakeDevice{name: "dev"}
	tunnel, err := open(Config{}, func(Config) (device, error) { return dev, nil })
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := tunnel.Close(); err != nil {
		t.Fatalf("the first Close: %v", err)
	}
	if err := tunnel.Close(); err != nil {
		t.Fatalf("the second Close: %v", err)
	}
	if got := dev.closeCount(); got != 1 {
		t.Fatalf("the device was closed %d times, want 1", got)
	}
	if _, err := tunnel.MTU(); !errors.Is(err, ErrClosed) {
		t.Fatalf("MTU() on a closed tunnel = %v, want ErrClosed", err)
	}
	if err := tunnel.WritePacket(ipv4Packet()); !errors.Is(err, ErrClosed) {
		t.Fatalf("WritePacket on a closed tunnel = %v, want ErrClosed", err)
	}
}

/* ───────────── Read ───────────── */

// TestReadRejectsBuffersThatCannotHoldAPacket is the headroom contract. The
// device slices at Headroom, so a smaller buffer would panic inside another
// package; refusing it here names the defect at its source.
func TestReadRejectsBuffersThatCannotHoldAPacket(t *testing.T) {
	dev := &fakeDevice{name: "dev"}
	tunnel, err := open(Config{}, func(Config) (device, error) { return dev, nil })
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer tunnel.Close()

	cases := map[string]struct {
		bufs  [][]byte
		sizes []int
	}{
		"no buffers":              {nil, nil},
		"fewer sizes than bufs":   {[][]byte{make([]byte, Headroom+1)}, nil},
		"a buffer with no room":   {[][]byte{make([]byte, Headroom)}, []int{0}},
		"a buffer under headroom": {[][]byte{make([]byte, Headroom-1)}, []int{0}},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			if count, err := tunnel.Read(c.bufs, c.sizes); err == nil {
				t.Fatalf("Read accepted %s and returned %d", name, count)
			} else if !errors.Is(err, ErrConfig) {
				t.Fatalf("%s: error = %v, want ErrConfig", name, err)
			}
		})
	}
	if dev.readCount != 0 {
		t.Fatalf("the device was read %d times despite every buffer being refused", dev.readCount)
	}
}

// TestReadLeavesTheHeadroomUnused proves the packet lands at buf[Headroom] and
// that the length is reported relative to it, because that is what the netstack
// builds on.
func TestReadLeavesTheHeadroomUnused(t *testing.T) {
	packet := ipv4Packet()
	dev := &fakeDevice{name: "dev", toRead: [][]byte{packet}}
	tunnel, err := open(Config{}, func(Config) (device, error) { return dev, nil })
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer tunnel.Close()

	bufs := [][]byte{make([]byte, Headroom+MaxPacketSize)}
	sizes := []int{0}
	count, err := tunnel.Read(bufs, sizes)
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if count != 1 {
		t.Fatalf("Read returned %d packets, want 1", count)
	}
	if sizes[0] != len(packet) {
		t.Fatalf("size = %d, want the packet's %d", sizes[0], len(packet))
	}
	if !equal(bufs[0][Headroom:Headroom+sizes[0]], packet) {
		t.Fatalf("the packet is not at buf[%d:]: %x", Headroom, bufs[0][:Headroom+sizes[0]])
	}
	for index := 0; index < Headroom; index++ {
		if bufs[0][index] != 0 {
			t.Fatalf("byte %d before the headroom was written: %x", index, bufs[0][:Headroom])
		}
	}
}

// TestReadRefusesAResultThatIsNotAnIPPacket is why the version nibble is
// checked: a buffer that was not left with headroom would otherwise be relayed
// as a packet for a protocol the stack cannot parse.
func TestReadRefusesAResultThatIsNotAnIPPacket(t *testing.T) {
	cases := map[string][]byte{
		"a version-0 nibble": append(make([]byte, 8), 0x00, 0x01),
		"a version-5 nibble": append(make([]byte, 8), 0x50, 0x01),
	}
	for name, packet := range cases {
		t.Run(name, func(t *testing.T) {
			dev := &fakeDevice{name: "dev", toRead: [][]byte{packet}}
			tunnel, err := open(Config{}, func(Config) (device, error) { return dev, nil })
			if err != nil {
				t.Fatalf("Open: %v", err)
			}
			defer tunnel.Close()
			bufs := [][]byte{make([]byte, Headroom+MaxPacketSize)}
			if _, err := tunnel.Read(bufs, []int{0}); !errors.Is(err, ErrMalformed) {
				t.Fatalf("%s: error = %v, want ErrMalformed", name, err)
			}
		})
	}
}

// TestReadReportsAnOversizedPacket pins that a device reporting more bytes than
// its buffer holds is a malformed result rather than a slice past the end.
func TestReadReportsAnOversizedPacket(t *testing.T) {
	dev := &fakeDevice{name: "dev", toRead: [][]byte{ipv4Packet()}, sizeOverride: MaxPacketSize}
	tunnel, err := open(Config{}, func(Config) (device, error) { return dev, nil })
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer tunnel.Close()
	bufs := [][]byte{make([]byte, Headroom+16)}
	if _, err := tunnel.Read(bufs, []int{0}); !errors.Is(err, ErrMalformed) {
		t.Fatalf("error = %v, want ErrMalformed", err)
	}
}

// TestReadIsErrClosedAfterClose is what a read loop exits on. The device reports
// os.ErrClosed because that is what a closed file returns, and the tunnel must
// translate it whether or not it observed the flag itself.
func TestReadIsErrClosedAfterClose(t *testing.T) {
	dev := &fakeDevice{name: "dev", readErr: os.ErrClosed}
	tunnel, err := open(Config{}, func(Config) (device, error) { return dev, nil })
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := tunnel.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	bufs := [][]byte{make([]byte, Headroom+MaxPacketSize)}
	if _, err := tunnel.Read(bufs, []int{0}); !errors.Is(err, ErrClosed) {
		t.Fatalf("Read after Close = %v, want ErrClosed", err)
	}
}

/* ───────────── Write ───────────── */

func TestWriteRejectsAPacketWithoutHeadroom(t *testing.T) {
	dev := &fakeDevice{name: "dev"}
	tunnel, err := open(Config{}, func(Config) (device, error) { return dev, nil })
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer tunnel.Close()

	if err := tunnel.Write(nil); !errors.Is(err, ErrConfig) {
		t.Fatalf("an empty batch = %v, want ErrConfig", err)
	}
	// A packet with no headroom is exactly what a caller who forgot the
	// contract hands over, and it must be named rather than written.
	if err := tunnel.Write([][]byte{ipv4Packet()}); !errors.Is(err, ErrConfig) {
		t.Fatalf("a packet with no headroom = %v, want ErrConfig", err)
	}
	if dev.writeCount != 0 {
		t.Fatalf("the device was written %d times despite every packet being refused", dev.writeCount)
	}
}

func TestWriteRelaysTheBatchVerbatim(t *testing.T) {
	dev := &fakeDevice{name: "dev"}
	tunnel, err := open(Config{}, func(Config) (device, error) { return dev, nil })
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer tunnel.Close()

	batch := [][]byte{withHeadroom(ipv4Packet()), withHeadroom(ipv6Packet())}
	if err := tunnel.Write(batch); err != nil {
		t.Fatalf("Write: %v", err)
	}
	if dev.writeCount != 1 {
		t.Fatalf("the device was written %d times, want 1", dev.writeCount)
	}
	if len(dev.written) != len(batch) {
		t.Fatalf("the device received %d packets, want %d", len(dev.written), len(batch))
	}
	for index := range batch {
		if !equal(dev.written[index], batch[index]) {
			t.Fatalf("packet %d changed in transit", index)
		}
	}
	if dev.offset != Headroom {
		t.Fatalf("the device was written with offset %d, want %d", dev.offset, Headroom)
	}
}

// TestWritePacketAddsTheHeadroom is the convenience form a diagnostic uses: a
// bare packet must arrive with its headroom, not fail the contract.
func TestWritePacketAddsTheHeadroom(t *testing.T) {
	dev := &fakeDevice{name: "dev"}
	tunnel, err := open(Config{}, func(Config) (device, error) { return dev, nil })
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer tunnel.Close()

	packet := ipv4Packet()
	if err := tunnel.WritePacket(packet); err != nil {
		t.Fatalf("WritePacket: %v", err)
	}
	if len(dev.written) != 1 {
		t.Fatalf("the device received %d packets, want 1", len(dev.written))
	}
	if !equal(dev.written[0][Headroom:], packet) {
		t.Fatalf("the packet is not at the device buffer's headroom: %x", dev.written[0])
	}
}

func TestWriteReportsAClosedDevice(t *testing.T) {
	dev := &fakeDevice{name: "dev", writeErr: os.ErrClosed}
	tunnel, err := open(Config{}, func(Config) (device, error) { return dev, nil })
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer tunnel.Close()
	if err := tunnel.Write([][]byte{withHeadroom(ipv4Packet())}); !errors.Is(err, ErrClosed) {
		t.Fatalf("error = %v, want ErrClosed", err)
	}
}

/* ───────────── MTU, LUID, Events ───────────── */

func TestMTUIsReadFromTheDevice(t *testing.T) {
	// EventMTUUpdate may have changed it since Open, so MTU reads through.
	dev := &fakeDevice{name: "dev", mtu: 9000}
	tunnel, err := open(Config{MTU: 1400}, func(Config) (device, error) { return dev, nil })
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer tunnel.Close()
	got, err := tunnel.MTU()
	if err != nil {
		t.Fatalf("MTU: %v", err)
	}
	if got != 9000 {
		t.Fatalf("MTU() = %d, want the device's 9000", got)
	}
}

func TestLUIDIsZeroUnlessThePlatformHasOne(t *testing.T) {
	dev := &fakeDevice{name: "dev"}
	tunnel, err := open(Config{}, func(Config) (device, error) { return dev, nil })
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer tunnel.Close()
	if got := tunnel.LUID(); got != 0 {
		t.Fatalf("LUID() = %d, want 0 on a device with none", got)
	}
}

func TestEventsIsTheDevicesOwnChannel(t *testing.T) {
	dev := &fakeDevice{name: "dev"}
	tunnel, err := open(Config{}, func(Config) (device, error) { return dev, nil })
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer tunnel.Close()
	if tunnel.Events() != dev.events {
		t.Fatal("Events is not the device's own channel")
	}
}

/* ───────────── Helpers ───────────── */

// fakeDevice is the platform device as this package uses it, without any of the
// operating system. It records what it was asked to do so a test can prove the
// tunnel refused something before touching it.
type fakeDevice struct {
	name         string
	nameErr      error
	mtu          int
	mtuErr       error
	toRead       [][]byte
	sizeOverride int
	readErr      error
	writeErr     error
	events       chan Event

	mu         sync.Mutex
	readCount  int
	writeCount int
	offset     int
	written    [][]byte
	closed     bool
	closes     int
}

func (d *fakeDevice) Read(bufs [][]byte, sizes []int, offset int) (int, error) {
	d.mu.Lock()
	d.readCount++
	d.offset = offset
	d.mu.Unlock()
	if d.readErr != nil {
		return 0, d.readErr
	}
	if len(d.toRead) == 0 {
		// A read that has nothing to hand over blocks, as a real device does,
		// until the tunnel is closed.
		return 0, os.ErrClosed
	}
	packet := d.toRead[0]
	d.toRead = d.toRead[1:]
	size := len(packet)
	if d.sizeOverride != 0 {
		size = d.sizeOverride
	}
	copy(bufs[0][offset:], packet)
	sizes[0] = size
	return 1, nil
}

func (d *fakeDevice) Write(bufs [][]byte, offset int) (int, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.writeCount++
	d.offset = offset
	if d.writeErr != nil {
		return 0, d.writeErr
	}
	for _, buf := range bufs {
		d.written = append(d.written, append([]byte(nil), buf...))
	}
	return len(bufs), nil
}

func (d *fakeDevice) Name() (string, error) { return d.name, d.nameErr }

func (d *fakeDevice) MTU() (int, error) {
	if d.mtuErr != nil {
		return 0, d.mtuErr
	}
	if d.mtu == 0 {
		return DefaultMTU, nil
	}
	return d.mtu, nil
}

func (d *fakeDevice) Events() <-chan Event {
	if d.events == nil {
		d.events = make(chan Event)
	}
	return d.events
}

func (d *fakeDevice) Close() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.closes++
	d.closed = true
	return nil
}

func (d *fakeDevice) isClosed() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.closed
}

func (d *fakeDevice) closeCount() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.closes
}

// withHeadroom returns a write buffer carrying the packet where Write expects
// it.
func withHeadroom(packet []byte) []byte {
	buf := make([]byte, Headroom+len(packet))
	copy(buf[Headroom:], packet)
	return buf
}

// ipv4Packet is a minimal well-formed-looking IPv4 header: version 4, IHL 5.
func ipv4Packet() []byte {
	return []byte{
		0x45, 0x00, 0x00, 0x28, // version/IHL, total length 40
		0x00, 0x00, 0x00, 0x00, // id, flags, fragment
		0x40, 0x06, 0x00, 0x00, // ttl, protocol TCP, checksum
		192, 0, 2, 1, // source
		192, 0, 2, 2, // destination
	}
}

// ipv6Packet is a minimal IPv6 header: version 6.
func ipv6Packet() []byte {
	return []byte{
		0x60, 0x00, 0x00, 0x00, // version, traffic class, flow label
		0x00, 0x08, 0x11, 0x00, // payload length, next header UDP, hop limit
		// source and destination addresses follow in a real packet; the tunnel
		// only inspects the version nibble.
		0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
		0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2,
	}
}

func equal(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	for index := range a {
		if a[index] != b[index] {
			return false
		}
	}
	return true
}
