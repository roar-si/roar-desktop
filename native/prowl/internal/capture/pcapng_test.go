package capture

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"testing"
)

// decodedBlock is one block as an independent reading of the format sees it.
type decodedBlock struct {
	kind uint32
	body []byte
}

// decodedPacket is one Enhanced Packet Block, decoded field by field.
type decodedPacket struct {
	iface    uint32
	stamp    uint64
	captured uint32
	original uint32
	data     []byte
	flags    uint32
	hasFlags bool
}

// decodeBlocks splits a little-endian pcapng stream into blocks, checking the
// framing rules every block must keep: lengths agree, are multiples of four,
// and cover the stream exactly.
func decodeBlocks(t *testing.T, data []byte) []decodedBlock {
	t.Helper()
	var blocks []decodedBlock
	for offset := 0; offset < len(data); {
		if len(data)-offset < 12 {
			t.Fatalf("%d trailing bytes at offset %d are not a block", len(data)-offset, offset)
		}
		kind := binary.LittleEndian.Uint32(data[offset:])
		total := int(binary.LittleEndian.Uint32(data[offset+4:]))
		if total%4 != 0 || total < 12 || offset+total > len(data) {
			t.Fatalf("block at %d has length %d", offset, total)
		}
		if trailer := int(binary.LittleEndian.Uint32(data[offset+total-4:])); trailer != total {
			t.Fatalf("block at %d: leading length %d, trailing %d", offset, total, trailer)
		}
		blocks = append(blocks, decodedBlock{kind: kind, body: data[offset+8 : offset+total-4]})
		offset += total
	}
	return blocks
}

// decodeOptions reads an options list into code → values.
func decodeOptions(t *testing.T, options []byte) map[uint16][][]byte {
	t.Helper()
	out := map[uint16][][]byte{}
	for len(options) > 0 {
		if len(options) < 4 {
			t.Fatalf("%d bytes left in an options list", len(options))
		}
		code := binary.LittleEndian.Uint16(options)
		length := int(binary.LittleEndian.Uint16(options[2:]))
		if code == 0 {
			if length != 0 || len(options) != 4 {
				t.Fatalf("opt_endofopt has length %d with %d bytes after it", length, len(options)-4)
			}
			return out
		}
		padded := (length + 3) &^ 3
		if 4+padded > len(options) {
			t.Fatalf("option %d of %d bytes overruns the list", code, length)
		}
		out[code] = append(out[code], options[4:4+length])
		options = options[4+padded:]
	}
	t.Fatal("the options list has no opt_endofopt")
	return nil
}

func decodePacket(t *testing.T, body []byte) decodedPacket {
	t.Helper()
	if len(body) < 20 {
		t.Fatalf("an EPB body of %d bytes", len(body))
	}
	p := decodedPacket{
		iface:    binary.LittleEndian.Uint32(body),
		stamp:    uint64(binary.LittleEndian.Uint32(body[4:]))<<32 | uint64(binary.LittleEndian.Uint32(body[8:])),
		captured: binary.LittleEndian.Uint32(body[12:]),
		original: binary.LittleEndian.Uint32(body[16:]),
	}
	padded := (int(p.captured) + 3) &^ 3
	if 20+padded > len(body) {
		t.Fatalf("captured length %d overruns a %d-byte body", p.captured, len(body))
	}
	p.data = body[20 : 20+int(p.captured)]
	for _, pad := range body[20+int(p.captured) : 20+padded] {
		if pad != 0 {
			t.Fatal("packet padding is not zero")
		}
	}
	options := decodeOptions(t, body[20+padded:])
	if flags, ok := options[optEPBFlags]; ok {
		if len(flags) != 1 || len(flags[0]) != 4 {
			t.Fatalf("epb_flags is %v", flags)
		}
		p.flags = binary.LittleEndian.Uint32(flags[0])
		p.hasFlags = true
	}
	return p
}

func ipPacket(size int, seed byte) []byte {
	packet := make([]byte, size)
	packet[0] = 0x45
	for i := 1; i < size; i++ {
		packet[i] = seed + byte(i)
	}
	return packet
}

func TestWriterProducesSectionInterfaceAndPackets(t *testing.T) {
	var out bytes.Buffer
	writer, err := newPcapngWriter(&out, "roar-prowl test", "windows/amd64", "roar0")
	if err != nil {
		t.Fatalf("newPcapngWriter: %v", err)
	}
	// Every length modulo four, the smallest packet, and the largest one.
	sizes := []int{1, 2, 3, 4, 5, 20, 1419, maxPacket}
	directions := []Direction{Outbound, Inbound}
	base := int64(1_764_380_000_123_456_789)
	for i, size := range sizes {
		if err := writer.writePacket(base+int64(i), directions[i%2], ipPacket(size, byte(i)), ""); err != nil {
			t.Fatalf("writePacket(%d): %v", size, err)
		}
	}
	if err := writer.Flush(); err != nil {
		t.Fatalf("Flush: %v", err)
	}
	if writer.Written() != int64(out.Len()) {
		t.Fatalf("Written reports %d bytes, the stream holds %d", writer.Written(), out.Len())
	}

	blocks := decodeBlocks(t, out.Bytes())
	if len(blocks) != 2+len(sizes) {
		t.Fatalf("%d blocks, want a section header, an interface and %d packets", len(blocks), len(sizes))
	}

	shb := blocks[0]
	if shb.kind != blockSectionHeader {
		t.Fatalf("the first block is %#x", shb.kind)
	}
	if magic := binary.LittleEndian.Uint32(shb.body); magic != byteOrderMagic {
		t.Fatalf("byte-order magic %#x", magic)
	}
	if major, minor := binary.LittleEndian.Uint16(shb.body[4:]), binary.LittleEndian.Uint16(shb.body[6:]); major != 1 || minor != 0 {
		t.Fatalf("version %d.%d", major, minor)
	}
	if length := int64(binary.LittleEndian.Uint64(shb.body[8:])); length != -1 {
		t.Fatalf("section length %d, want -1 (unknown)", length)
	}
	shbOptions := decodeOptions(t, shb.body[16:])
	if got := string(shbOptions[optSHBUserAppl][0]); got != "roar-prowl test" {
		t.Fatalf("shb_userappl %q", got)
	}
	if got := string(shbOptions[optSHBOS][0]); got != "windows/amd64" {
		t.Fatalf("shb_os %q", got)
	}

	idb := blocks[1]
	if idb.kind != blockInterface {
		t.Fatalf("the second block is %#x", idb.kind)
	}
	if link := binary.LittleEndian.Uint16(idb.body); link != linkTypeRaw {
		t.Fatalf("link type %d, want LINKTYPE_RAW", link)
	}
	if snap := binary.LittleEndian.Uint32(idb.body[4:]); snap != 0 {
		t.Fatalf("snap length %d, want 0 (no limit)", snap)
	}
	idbOptions := decodeOptions(t, idb.body[8:])
	if got := string(idbOptions[optIfName][0]); got != "roar0" {
		t.Fatalf("if_name %q", got)
	}
	if got := idbOptions[optIfTsresol][0]; len(got) != 1 || got[0] != 9 {
		t.Fatalf("if_tsresol %v, want [9]", got)
	}

	for i, size := range sizes {
		block := blocks[2+i]
		if block.kind != blockEnhanced {
			t.Fatalf("block %d is %#x", 2+i, block.kind)
		}
		p := decodePacket(t, block.body)
		if p.iface != 0 {
			t.Fatalf("packet %d names interface %d", i, p.iface)
		}
		if p.stamp != uint64(base+int64(i)) {
			t.Fatalf("packet %d timestamp %d, want %d", i, p.stamp, base+int64(i))
		}
		if int(p.captured) != size || int(p.original) != size {
			t.Fatalf("packet %d lengths %d/%d, want %d", i, p.captured, p.original, size)
		}
		if !bytes.Equal(p.data, ipPacket(size, byte(i))) {
			t.Fatalf("packet %d bytes differ", i)
		}
		if !p.hasFlags || Direction(p.flags&0x3) != directions[i%2] || p.flags&^0x3 != 0 {
			t.Fatalf("packet %d flags %#x (present %v), want direction %s", i, p.flags, p.hasFlags, directions[i%2])
		}
		if packetBlockSize(size, 0) != int64(len(block.body)+12) {
			t.Fatalf("packetBlockSize(%d) = %d, the block is %d", size, packetBlockSize(size, 0), len(block.body)+12)
		}
	}
}

func TestWriterOmitsEmptyNamesAndRefusesImpossiblePackets(t *testing.T) {
	var out bytes.Buffer
	writer, err := newPcapngWriter(&out, "", "", "")
	if err != nil {
		t.Fatalf("newPcapngWriter: %v", err)
	}
	for _, size := range []int{0, maxPacket + 1} {
		if err := writer.writePacket(1, Outbound, make([]byte, size), ""); err == nil {
			t.Fatalf("a %d-byte packet was written", size)
		}
	}
	if err := writer.Flush(); err != nil {
		t.Fatal(err)
	}
	blocks := decodeBlocks(t, out.Bytes())
	if len(blocks) != 2 {
		t.Fatalf("%d blocks after two refused packets", len(blocks))
	}
	if options := decodeOptions(t, blocks[0].body[16:]); len(options) != 0 {
		t.Fatalf("empty names wrote options %v", options)
	}
	if options := decodeOptions(t, blocks[1].body[8:]); len(options) != 1 {
		t.Fatalf("an unnamed interface has options %v, want only if_tsresol", options)
	}
}

func writeCapture(t *testing.T, stamps []int64) []byte {
	t.Helper()
	var out bytes.Buffer
	writer, err := newPcapngWriter(&out, "test", "", "roar0")
	if err != nil {
		t.Fatal(err)
	}
	for i, at := range stamps {
		if err := writer.writePacket(at, Outbound, ipPacket(40+i, 0), ""); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Flush(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func TestScanCountsPacketsAndTimes(t *testing.T) {
	data := writeCapture(t, []int64{1_000_000_123, 2_000_000_456, 3_000_000_789})
	result, err := scanPcapng(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("scanPcapng: %v", err)
	}
	if result.packets != 3 || result.first != 1_000_000_123 || result.last != 3_000_000_789 || result.valid != int64(len(data)) {
		t.Fatalf("scan %+v of a %d-byte file", result, len(data))
	}
}

func TestScanKeepsWholeBlocksOfACutFile(t *testing.T) {
	data := writeCapture(t, []int64{10, 20, 30})
	blocks := decodeBlocks(t, data)
	lastBlock := len(blocks[len(blocks)-1].body) + 12
	whole := len(data) - lastBlock
	// Every cut inside the last block leaves the first two packets.
	for cut := whole + 1; cut < len(data); cut += 7 {
		result, err := scanPcapng(bytes.NewReader(data[:cut]))
		if err != nil {
			t.Fatalf("cut at %d: %v", cut, err)
		}
		if result.packets != 2 || result.last != 20 || result.valid != int64(whole) {
			t.Fatalf("cut at %d: %+v, want 2 packets ending at %d", cut, result, whole)
		}
	}
	// A length no writer produces ends the readable prefix there.
	corrupt := append([]byte(nil), data...)
	binary.LittleEndian.PutUint32(corrupt[whole+4:], 7)
	result, err := scanPcapng(bytes.NewReader(corrupt))
	if err != nil || result.packets != 2 {
		t.Fatalf("a corrupt length: %+v, %v", result, err)
	}
}

func TestScanRefusesWhatIsNotOurs(t *testing.T) {
	for name, data := range map[string][]byte{
		"pcap":       {0xd4, 0xc3, 0xb2, 0xa1, 2, 0, 4, 0, 0, 0, 0, 0},
		"big-endian": append([]byte{0x0a, 0x0d, 0x0d, 0x0a, 0, 0, 0, 28, 0x1a, 0x2b, 0x3c, 0x4d}, make([]byte, 16)...),
	} {
		t.Run(name, func(t *testing.T) {
			// Either refusal is correct — named as foreign, or no whole block
			// read — as long as nothing is counted from it.
			result, err := scanPcapng(bytes.NewReader(data))
			if err != nil && !errors.Is(err, errNotOurs) {
				t.Fatalf("scan: %v", err)
			}
			if result.packets != 0 {
				t.Fatalf("a foreign file yielded %d packets", result.packets)
			}
		})
	}
	if result, err := scanPcapng(bytes.NewReader(nil)); err != nil || result.packets != 0 {
		t.Fatalf("an empty file: %+v, %v", result, err)
	}
}

func TestTimestampResolutions(t *testing.T) {
	cases := []struct {
		tsresol []byte
		raw     uint64
		want    int64
	}{
		{nil, 1_500_000, 1_500_000_000},                // the default: microseconds
		{[]byte{6}, 1_500_000, 1_500_000_000},          // microseconds, stated
		{[]byte{9}, 1_500_000_001, 1_500_000_001},      // nanoseconds
		{[]byte{3}, 1_500, 1_500_000_000},              // milliseconds
		{[]byte{12}, 1_500_000_000_001, 1_500_000_000}, // picoseconds round down
		{[]byte{0x80 | 10}, 1024 + 512, 1_500_000_000}, // 2^-10 seconds
	}
	for _, c := range cases {
		var options []byte
		if c.tsresol != nil {
			options = appendOption(options, optIfTsresol, c.tsresol)
		}
		options = appendEndOfOptions(options)
		units := interfaceResolution(options)
		if got := toNanoseconds(c.raw, units); got != c.want {
			t.Errorf("tsresol %v raw %d: %d ns, want %d (units %d)", c.tsresol, c.raw, got, c.want, units)
		}
	}
}

func TestDirectionNames(t *testing.T) {
	for direction, want := range map[Direction]string{Inbound: "inbound", Outbound: "outbound", 0: "unknown"} {
		if got := fmt.Sprint(direction); got != want {
			t.Errorf("%d prints %q, want %q", direction, got, want)
		}
	}
}
