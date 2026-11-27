package routes

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"unsafe"

	"golang.org/x/sys/unix"
)

// inAliasReq is struct ifaliasreq from <net/if.h>: the request SIOCAIFADDR
// takes. On a point-to-point interface such as utun the second address is the
// destination — the protocol stack's end of the link.
type inAliasReq struct {
	Name [unix.IFNAMSIZ]byte
	Addr unix.RawSockaddrInet4
	Dst  unix.RawSockaddrInet4
	Mask unix.RawSockaddrInet4
}

// in6AddrLifetime is struct in6_addrlifetime from <netinet6/in6_var.h>.
type in6AddrLifetime struct {
	Expire    int64
	Preferred int64
	Vltime    uint32
	Pltime    uint32
}

// in6AliasReq is struct in6_aliasreq from <netinet6/in6_var.h>: the request
// SIOCAIFADDR_IN6 takes.
type in6AliasReq struct {
	Name       [unix.IFNAMSIZ]byte
	Addr       unix.RawSockaddrInet6
	Dst        unix.RawSockaddrInet6
	PrefixMask unix.RawSockaddrInet6
	Flags      int32
	Lifetime   in6AddrLifetime
}

const (
	// siocAIFAddrIn6 is SIOCAIFADDR_IN6, _IOW('i', 26, struct in6_aliasreq),
	// which x/sys does not export. The size is the struct's own, pinned to the
	// kernel's 128 bytes by the assertions below.
	siocAIFAddrIn6 = 0x80000000 | (uint(unsafe.Sizeof(in6AliasReq{}))&0x1fff)<<16 | uint('i')<<8 | 26
	// in6IffNodad is IN6_IFF_NODAD: the link has no other host, so the
	// address is usable at once.
	in6IffNodad = 0x0020
	// nd6InfiniteLifetime is ND6_INFINITE_LIFETIME.
	nd6InfiniteLifetime = 0xffffffff
)

// The kernel reads exactly these sizes (struct ifaliasreq is 64 bytes, struct
// in6_aliasreq 128 on a 64-bit kernel); a layout mistake fails to compile.
var (
	_ [64 - unsafe.Sizeof(inAliasReq{})]byte
	_ [unsafe.Sizeof(inAliasReq{}) - 64]byte
	_ [128 - unsafe.Sizeof(in6AliasReq{})]byte
	_ [unsafe.Sizeof(in6AliasReq{}) - 128]byte
)

// AssignTunnelAddresses adds each prefix to the named utun. See address.go.
// macOS drops traffic for a utun that carries no address, which is why this
// step exists at all.
func AssignTunnelAddresses(name string, prefixes []netip.Prefix) error {
	if _, err := net.InterfaceByName(name); err != nil {
		return fmt.Errorf("darwin: %w: %q: %w", ErrNoInterface, name, err)
	}
	if len(name) >= unix.IFNAMSIZ {
		return fmt.Errorf("darwin: the interface name %q is too long", name)
	}
	for _, prefix := range prefixes {
		if !prefix.IsValid() {
			return fmt.Errorf("darwin: %s is not an interface address", prefix)
		}
		var err error
		if prefix.Addr().Unmap().Is4() {
			err = assign4(name, prefix)
		} else {
			err = assign6(name, prefix)
		}
		if err != nil && !errors.Is(err, unix.EEXIST) {
			return fmt.Errorf("darwin: adding %s to %q: %w", prefix, name, err)
		}
	}
	return nil
}

func assign4(name string, prefix netip.Prefix) error {
	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM, 0)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	var request inAliasReq
	copy(request.Name[:], name)
	request.Addr = sockaddr4(prefix.Addr().Unmap().As4())
	request.Dst = sockaddr4(PointToPointPeer(prefix).As4())
	request.Mask = sockaddr4([4]byte(net.CIDRMask(prefix.Bits(), 32)))
	return ioctl(fd, unix.SIOCAIFADDR, unsafe.Pointer(&request))
}

func assign6(name string, prefix netip.Prefix) error {
	fd, err := unix.Socket(unix.AF_INET6, unix.SOCK_DGRAM, 0)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	var request in6AliasReq
	copy(request.Name[:], name)
	request.Addr = sockaddr6(prefix.Addr().As16())
	request.PrefixMask = sockaddr6([16]byte(net.CIDRMask(prefix.Bits(), 128)))
	request.Flags = in6IffNodad
	request.Lifetime = in6AddrLifetime{Vltime: nd6InfiniteLifetime, Pltime: nd6InfiniteLifetime}
	return ioctl(fd, siocAIFAddrIn6, unsafe.Pointer(&request))
}

func sockaddr4(address [4]byte) unix.RawSockaddrInet4 {
	return unix.RawSockaddrInet4{Len: unix.SizeofSockaddrInet4, Family: unix.AF_INET, Addr: address}
}

func sockaddr6(address [16]byte) unix.RawSockaddrInet6 {
	return unix.RawSockaddrInet6{Len: unix.SizeofSockaddrInet6, Family: unix.AF_INET6, Addr: address}
}

func ioctl(fd int, request uint, argument unsafe.Pointer) error {
	_, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), uintptr(request), uintptr(argument))
	if errno != 0 {
		return errno
	}
	return nil
}
