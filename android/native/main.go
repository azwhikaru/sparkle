// Android fd / sing_tun integration adapted from ClashMetaForAndroid and FlClash.
// GPL-3.0; attribution and upstream source links: ../THIRD_PARTY_NOTICES.md.
package main

/*
#include "bridge.h"
*/
import "C"

import (
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"github.com/metacubex/mihomo/component/dialer"
	"github.com/metacubex/mihomo/component/process"
	"github.com/metacubex/mihomo/component/resolver"
	"github.com/metacubex/mihomo/config"
	MC "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/hub"
	"github.com/metacubex/mihomo/hub/route"
	LC "github.com/metacubex/mihomo/listener/config"
	"github.com/metacubex/mihomo/listener/sing_tun"
	"github.com/metacubex/mihomo/tunnel"
)

var coreLock sync.Mutex
var listener *sing_tun.Listener

// RawConn.Control checks liveness before exposing an fd, avoiding fd reuse races.
var socketProtection struct {
	mu      sync.Mutex
	active  bool
	pending []syscall.RawConn
}

func protectConnection(conn syscall.RawConn) (bool, error) {
	protected := false
	err := conn.Control(func(fd uintptr) { protected = C.sparkle_protect(C.int(fd)) != 0 })
	return protected, err
}

func activateProtection() error {
	socketProtection.mu.Lock()
	socketProtection.active = true
	pending := socketProtection.pending
	socketProtection.pending = nil
	socketProtection.mu.Unlock()
	for _, conn := range pending {
		protected, err := protectConnection(conn)
		if err == nil && !protected {
			deactivateProtection()
			return errors.New("VpnService.protect failed for an existing socket")
		}
	}
	return nil
}

func deactivateProtection() {
	socketProtection.mu.Lock()
	socketProtection.active = false
	socketProtection.mu.Unlock()
}

func init() {
	debug.SetGCPercent(50)
	dialer.DefaultSocketHook = func(_, _ string, conn syscall.RawConn) error {
		socketProtection.mu.Lock()
		if !socketProtection.active {
			if len(socketProtection.pending) >= 64 {
				live := socketProtection.pending[:0]
				for _, pending := range socketProtection.pending {
					if pending.Control(func(uintptr) {}) == nil {
						live = append(live, pending)
					}
				}
				clear(socketProtection.pending[len(live):])
				socketProtection.pending = live
			}
			socketProtection.pending = append(socketProtection.pending, conn)
			socketProtection.mu.Unlock()
			return nil
		}
		socketProtection.mu.Unlock()
		protected, err := protectConnection(conn)
		if err != nil {
			return err
		}
		if !protected {
			return errors.New("VpnService.protect failed")
		}
		return nil
	}
	process.DefaultPackageNameResolver = func(metadata *MC.Metadata) (string, error) {
		if metadata.RawSrcAddr == nil || metadata.RawDstAddr == nil {
			return "", process.ErrInvalidNetwork
		}
		protocol := 6
		if strings.HasPrefix(metadata.RawSrcAddr.Network(), "udp") {
			protocol = 17
		}
		source, target := C.CString(metadata.RawSrcAddr.String()), C.CString(metadata.RawDstAddr.String())
		defer C.free(unsafe.Pointer(source))
		defer C.free(unsafe.Pointer(target))
		value := C.sparkle_resolve(C.int(protocol), source, target)
		if value == nil {
			return "", nil
		}
		defer C.free(unsafe.Pointer(value))
		parts := strings.SplitN(C.GoString(value), "\n", 2)
		if len(parts) != 2 {
			return "", nil
		}
		uid, err := strconv.ParseUint(parts[0], 10, 32)
		if err == nil {
			metadata.Uid = uint32(uid)
		}
		return parts[1], nil
	}
}

func result(err error) *C.char {
	if err != nil {
		return C.CString(err.Error())
	}
	return C.CString("")
}

//export SparkleConfigure
func SparkleConfigure(home *C.char, port C.int, secret *C.char) *C.char {
	coreLock.Lock()
	defer coreLock.Unlock()
	MC.SetHomeDir(C.GoString(home))
	MC.Version = "v1.19.34"
	data, err := os.ReadFile(filepath.Join(C.GoString(home), "config.yaml"))
	if err != nil {
		return result(err)
	}
	raw, err := config.UnmarshalRawConfig(data)
	if err != nil {
		return result(err)
	}
	raw.Tun.Enable = false
	raw.NTP.WriteToSystem = false
	cfg, err := config.ParseRawConfig(raw)
	if err != nil {
		return result(err)
	}
	cfg.Controller.ExternalController = fmt.Sprintf("127.0.0.1:%d", int(port))
	if controllerAddress != "" { cfg.Controller.ExternalController = controllerAddress }
	cfg.Controller.ExternalControllerTLS = ""
	cfg.Controller.ExternalControllerUnix = ""
	cfg.Controller.ExternalControllerPipe = ""
	cfg.Controller.Secret = C.GoString(secret)
	route.SetEmbedMode(true)
	hub.ApplyConfig(cfg)
	go func() {
		runtime.GC()
		debug.FreeOSMemory()
	}()
	return result(nil)
}

//export SparkleStartTun
func SparkleStartTun(fd C.int, stack *C.char, address *C.char, dns *C.char, mtu C.int) *C.char {
	coreLock.Lock()
	defer coreLock.Unlock()
	if listener != nil {
		_ = listener.Close()
		listener = nil
	}
	original := int(fd)
	defer syscall.Close(original)
	if err := activateProtection(); err != nil {
		return result(err)
	}
	var ipv4, ipv6 []netip.Prefix
	for _, value := range strings.Split(C.GoString(address), ",") {
		prefix, err := netip.ParsePrefix(value)
		if err != nil {
			return result(err)
		}
		if prefix.Addr().Is4() {
			ipv4 = append(ipv4, prefix)
		} else {
			ipv6 = append(ipv6, prefix)
		}
	}
	stackType, ok := MC.StackTypeMapping[C.GoString(stack)]
	if !ok {
		return result(errors.New("unknown TUN stack"))
	}
	dnsHijack := []string{}
	for _, host := range strings.Split(C.GoString(dns), ",") {
		addr, err := netip.ParseAddr(host)
		if err != nil {
			return result(err)
		}
		dnsHijack = append(dnsHijack, netip.AddrPortFrom(addr, 53).String())
	}
	duplicate, err := syscall.Dup(original)
	if err != nil {
		return result(err)
	}
	// sing_tun.New takes ownership of duplicate for these validated options.
	listener, err = sing_tun.New(LC.Tun{
		Enable: true, Device: "Sparkle", Stack: stackType,
		AutoRoute: false, AutoDetectInterface: false,
		Inet4Address: ipv4, Inet6Address: ipv6, DNSHijack: dnsHijack,
		MTU: uint32(mtu), FileDescriptor: duplicate,
	}, tunnel.Tunnel)
	return result(err)
}

//export SparkleStopTun
func SparkleStopTun() {
	coreLock.Lock()
	defer coreLock.Unlock()
	deactivateProtection()
	if listener != nil {
		_ = listener.Close()
		listener = nil
	}
}

//export SparkleResetNetwork
func SparkleResetNetwork() { resolver.ResetConnection() }

func main() {}
