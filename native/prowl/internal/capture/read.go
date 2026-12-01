package capture

import (
	"bufio"
	"encoding/binary"
	"errors"
	"io"
)

// errStopScan lets a caller end a scan after it has what it needs, without
// reading the rest of a file that may be gigabytes long.
var errStopScan = errors.New("capture: scan complete")

// scannedPacket is one packet a scan handed to its callback. data aliases the
// scanner's buffer, which is reused for the next block; a caller that keeps it
// copies it. comment is the packet block's opt_comment option, which is where
// this package records a packet's flow and process.
type scannedPacket struct {
	index     int64
	at        int64
	direction Direction
	data      []byte
	comment   string
}

// scanPackets reads the whole blocks of a little-endian pcapng capture this
// package writes and calls visit for every packet. It holds one block at a
// time. The callback can return errStopScan to end the walk early; any other
// error ends it too. A file cut off mid-block ends cleanly at its last whole
// block, as recovery does.
func scanPackets(r io.Reader, visit func(scannedPacket) error) error {
	reader := bufio.NewReaderSize(r, 256<<10)
	var (
		header     [8]byte
		resolution []uint64
		body       = make([]byte, 0, 4096)
		index      int64
		position   int64
	)
	for {
		if _, err := io.ReadFull(reader, header[:]); err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return nil
			}
			return err
		}
		kind := binary.LittleEndian.Uint32(header[0:4])
		total := binary.LittleEndian.Uint32(header[4:8])
		if position == 0 && kind != blockSectionHeader {
			return errNotOurs
		}
		if total < blockOverhead || total%4 != 0 || total > maxBlock {
			return nil
		}
		remaining := int(total) - 8
		if cap(body) < remaining {
			body = make([]byte, remaining)
		}
		body = body[:remaining]
		if _, err := io.ReadFull(reader, body); err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return nil
			}
			return err
		}
		if binary.LittleEndian.Uint32(body[remaining-4:]) != total {
			return nil
		}
		content := body[:remaining-4]
		switch kind {
		case blockSectionHeader:
			if len(content) < 16 || binary.LittleEndian.Uint32(content[0:4]) != byteOrderMagic {
				return errNotOurs
			}
			resolution = resolution[:0]
		case blockInterface:
			if len(content) < 8 {
				return nil
			}
			resolution = append(resolution, interfaceResolution(content[8:]))
		case blockEnhanced:
			if len(content) < enhancedFixed {
				return nil
			}
			iface := binary.LittleEndian.Uint32(content[0:4])
			if int(iface) >= len(resolution) {
				return nil
			}
			raw := uint64(binary.LittleEndian.Uint32(content[4:8]))<<32 | uint64(binary.LittleEndian.Uint32(content[8:12]))
			at := toNanoseconds(raw, resolution[iface])
			captured := int(binary.LittleEndian.Uint32(content[12:16]))
			if captured < 0 || enhancedFixed+captured > len(content) {
				return nil
			}
			direction := Direction(0)
			comment := ""
			options := content[enhancedFixed+pad4(captured):]
			d, c := epbOptions(options)
			direction = d
			comment = c
			packet := content[enhancedFixed : enhancedFixed+captured]
			if err := visit(scannedPacket{index: index, at: at, direction: direction, data: packet, comment: comment}); err != nil {
				if errors.Is(err, errStopScan) {
					return nil
				}
				return err
			}
			index++
		}
		position += int64(total)
	}
}

// epbOptions reads the packet block's options this package writes: the
// epb_flags direction and the opt_comment JSON. An option block another
// tool wrote is skipped, not mistaken for one of ours.
func epbOptions(options []byte) (Direction, string) {
	var (
		direction Direction
		comment   string
	)
	for len(options) >= 4 {
		code := binary.LittleEndian.Uint16(options[0:2])
		length := int(binary.LittleEndian.Uint16(options[2:4]))
		if code == optEndOfOptions || 4+length > len(options) {
			break
		}
		switch code {
		case optEPBFlags:
			if length >= 4 {
				direction = Direction(binary.LittleEndian.Uint32(options[4:8]) & 0x3)
			}
		case optEPBComment:
			if length <= maxComment {
				comment = string(options[4 : 4+length])
			}
		}
		options = options[4+pad4(length):]
	}
	return direction, comment
}
