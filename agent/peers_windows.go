//go:build windows

package agent

import (
	"encoding/binary"
	"math"
	"net/netip"
	"runtime"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

const (
	afInet              = 2
	tcpTableBasicAll    = 2
	mibTcpStateListen   = 2
	mibTcpStateEstab    = 5
	errAccessDenied     = 5
	errInsuffBuffer     = 122
	estatsTypeData      = 1 // TcpConnectionEstatsData
	estatsTypePath      = 3 // TcpConnectionEstatsPath
	estatsDataRodSize   = 96
	estatsPathRodSize   = 160
	estatsSampleRttIdx  = 26 // SampleRtt @ byte offset 104
	estatsSmoothRttIdx  = 27 // SmoothedRtt @ byte offset 108
	estatsAccessBackoff = int64(60 * time.Second)
)

var (
	modIphlpapi                    = syscall.NewLazyDLL("iphlpapi.dll")
	procGetExtendedTcpTable        = modIphlpapi.NewProc("GetExtendedTcpTable")
	procGetTcp6Table               = modIphlpapi.NewProc("GetTcp6Table")
	procGetPerTcpConnectionEStats  = modIphlpapi.NewProc("GetPerTcpConnectionEStats")
	procSetPerTcpConnectionEStats  = modIphlpapi.NewProc("SetPerTcpConnectionEStats")
	procGetPerTcp6ConnectionEStats = modIphlpapi.NewProc("GetPerTcp6ConnectionEStats")
	procSetPerTcp6ConnectionEStats = modIphlpapi.NewProc("SetPerTcp6ConnectionEStats")
	estatsDeniedUntilUnixNano      atomic.Int64
)

// scanActiveTCPSockets passively reads established IPv4/IPv6 TCP sockets via Win32 iphlpapi.dll.
// When running as Administrator/Service, it also queries TCP EStats for per-connection byte counts and RTT.
func scanActiveTCPSockets() ([]observedSocket, error) {
	listenPorts := make(map[uint16]struct{})
	var estab []observedSocket
	canQueryEStats := time.Now().UnixNano() >= estatsDeniedUntilUnixNano.Load()
	// Lazily fetch TUN interface IPs so we skip enabling EStats on local proxy TUN sockets.
	var tunIPs map[netip.Addr]struct{}

	// IPv4 table (MIB_TCPROW = 20 bytes)
	buf4, err4 := fetchExtendedTcpTable(afInet)
	if err4 == nil && len(buf4) >= 4 {
		buf := buf4
		count := int(binary.LittleEndian.Uint32(buf[0:4]))
		for i := 0; i < count; i++ {
			off := 4 + i*20
			if off+20 > len(buf) {
				break
			}
			state := binary.LittleEndian.Uint32(buf[off : off+4])
			lip := netip.AddrFrom4([4]byte(buf[off+4 : off+8]))
			lport := binary.BigEndian.Uint16(buf[off+8 : off+10])
			if state == mibTcpStateListen {
				listenPorts[lport] = struct{}{}
				continue
			}
			if state != mibTcpStateEstab {
				continue
			}
			rip := netip.AddrFrom4([4]byte(buf[off+12 : off+16]))
			rport := binary.BigEndian.Uint16(buf[off+16 : off+18])
			sock := observedSocket{
				localIP:    lip,
				remoteIP:   rip,
				remotePort: rport,
				localPort:  lport,
			}
			if canQueryEStats && isTrackablePeerAddr(rip.Unmap()) {
				if tunIPs == nil {
					tunIPs = collectTunInterfaceIPs()
				}
				if !isTunLocalAddr(lip, tunIPs) {
					rttUs, bytesTotal, hasBytes, denied := queryTcpEStats(buf[off:off+20], false)
					if denied {
						canQueryEStats = false
					} else {
						sock.rttUs = rttUs
						sock.bytesTotal = bytesTotal
						sock.hasBytes = hasBytes
					}
				}
			}
			estab = append(estab, sock)
		}
	}

	// IPv6 table (MIB_TCP6ROW = 52 bytes)
	buf6, err6 := fetchTcp6Table()
	if err6 == nil && len(buf6) >= 4 {
		buf := buf6
		count := int(binary.LittleEndian.Uint32(buf[0:4]))
		for i := 0; i < count; i++ {
			off := 4 + i*52
			if off+52 > len(buf) {
				break
			}
			state := binary.LittleEndian.Uint32(buf[off : off+4])
			lip := netip.AddrFrom16([16]byte(buf[off+4 : off+20])).Unmap()
			lport := binary.BigEndian.Uint16(buf[off+24 : off+26])
			if state == mibTcpStateListen {
				listenPorts[lport] = struct{}{}
				continue
			}
			if state != mibTcpStateEstab {
				continue
			}
			rip := netip.AddrFrom16([16]byte(buf[off+28 : off+44])).Unmap()
			rport := binary.BigEndian.Uint16(buf[off+48 : off+50])
			sock := observedSocket{
				localIP:    lip,
				remoteIP:   rip,
				remotePort: rport,
				localPort:  lport,
			}
			if canQueryEStats && isTrackablePeerAddr(rip.Unmap()) {
				if tunIPs == nil {
					tunIPs = collectTunInterfaceIPs()
				}
				if !isTunLocalAddr(lip, tunIPs) {
					rttUs, bytesTotal, hasBytes, denied := queryTcpEStats(buf[off:off+52], true)
					if denied {
						canQueryEStats = false
					} else {
						sock.rttUs = rttUs
						sock.bytesTotal = bytesTotal
						sock.hasBytes = hasBytes
					}
				}
			}
			estab = append(estab, sock)
		}
	}

	if err4 != nil && err6 != nil {
		return nil, err4
	}

	out := make([]observedSocket, 0, len(estab))
	for _, s := range estab {
		_, isServerSide := listenPorts[s.localPort]
		s.outbound = !isServerSide
		out = append(out, s)
	}
	return out, nil
}

func queryTcpEStats(row []byte, isV6 bool) (rttUs uint32, bytesTotal uint64, hasBytes bool, denied bool) {
	if len(row) == 0 {
		return 0, 0, false, false
	}
	getProc := procGetPerTcpConnectionEStats
	setProc := procSetPerTcpConnectionEStats
	if isV6 {
		getProc = procGetPerTcp6ConnectionEStats
		setProc = procSetPerTcp6ConnectionEStats
	}
	if getProc.Find() != nil || setProc.Find() != nil {
		return 0, 0, false, true
	}

	defer runtime.KeepAlive(row)

	// 1. Data counters (DataBytesOut @ 0, DataBytesIn @ 16)
	var dataRw [1]byte
	var dataRod [12]uint64
	ret, _, _ := getProc.Call(
		uintptr(unsafe.Pointer(&row[0])),
		estatsTypeData,
		uintptr(unsafe.Pointer(&dataRw[0])), 0, 1,
		0, 0, 0,
		uintptr(unsafe.Pointer(&dataRod[0])), 0, estatsDataRodSize,
	)
	if ret == errAccessDenied {
		estatsDeniedUntilUnixNano.Store(time.Now().UnixNano() + estatsAccessBackoff)
		return 0, 0, false, true
	}
	if ret == 0 {
		if dataRw[0] == 0 {
			enable := [1]byte{1}
			setRet, _, _ := setProc.Call(uintptr(unsafe.Pointer(&row[0])), estatsTypeData, uintptr(unsafe.Pointer(&enable[0])), 0, 1, 0)
			if setRet == errAccessDenied {
				estatsDeniedUntilUnixNano.Store(time.Now().UnixNano() + estatsAccessBackoff)
				return 0, 0, false, true
			}
		} else {
			bytesOut := dataRod[0]
			bytesIn := dataRod[2]
			bytesTotal = bytesOut + bytesIn
			hasBytes = true
		}
	}

	// 2. Path RTT (SampleRtt @ 104, SmoothedRtt @ 108; units are milliseconds)
	var pathRw [1]byte
	var pathRod [40]uint32
	ret, _, _ = getProc.Call(
		uintptr(unsafe.Pointer(&row[0])),
		estatsTypePath,
		uintptr(unsafe.Pointer(&pathRw[0])), 0, 1,
		0, 0, 0,
		uintptr(unsafe.Pointer(&pathRod[0])), 0, estatsPathRodSize,
	)
	if ret == errAccessDenied {
		estatsDeniedUntilUnixNano.Store(time.Now().UnixNano() + estatsAccessBackoff)
		return 0, 0, false, true
	}
	if ret == 0 {
		if pathRw[0] == 0 {
			enable := [1]byte{1}
			setRet, _, _ := setProc.Call(uintptr(unsafe.Pointer(&row[0])), estatsTypePath, uintptr(unsafe.Pointer(&enable[0])), 0, 1, 0)
			if setRet == errAccessDenied {
				estatsDeniedUntilUnixNano.Store(time.Now().UnixNano() + estatsAccessBackoff)
				return 0, 0, false, true
			}
		} else {
			rttMs := pathRod[estatsSampleRttIdx]
			if rttMs == 0 || rttMs == math.MaxUint32 {
				rttMs = pathRod[estatsSmoothRttIdx]
			}
			if rttMs > 0 && rttMs <= math.MaxUint32/1000 {
				rttUs = rttMs * 1000
			}
		}
	}

	return rttUs, bytesTotal, hasBytes, false
}

func fetchExtendedTcpTable(family uint32) ([]byte, error) {
	var size uint32
	ret, _, _ := procGetExtendedTcpTable.Call(
		0,
		uintptr(unsafe.Pointer(&size)),
		0,
		uintptr(family),
		tcpTableBasicAll,
		0,
	)
	if ret == 0 {
		return nil, nil
	}
	if ret != errInsuffBuffer || size == 0 {
		return nil, syscall.Errno(ret)
	}

	for attempt := 0; attempt < 3; attempt++ {
		// Allocate slight headroom for concurrent socket growth between calls
		buf := make([]byte, size+4096)
		bufSize := uint32(len(buf))
		ret, _, _ = procGetExtendedTcpTable.Call(
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(unsafe.Pointer(&bufSize)),
			0,
			uintptr(family),
			tcpTableBasicAll,
			0,
		)
		runtime.KeepAlive(buf)
		if ret == 0 {
			if int(bufSize) < len(buf) {
				buf = buf[:bufSize]
			}
			return buf, nil
		}
		if ret != errInsuffBuffer {
			return nil, syscall.Errno(ret)
		}
		if bufSize > size {
			size = bufSize
		} else {
			size += 4096
		}
	}
	return nil, syscall.Errno(errInsuffBuffer)
}

func fetchTcp6Table() ([]byte, error) {
	if err := procGetTcp6Table.Find(); err != nil {
		return nil, err
	}
	var size uint32
	ret, _, _ := procGetTcp6Table.Call(
		0,
		uintptr(unsafe.Pointer(&size)),
		0,
	)
	if ret == 0 {
		return nil, nil
	}
	if ret != errInsuffBuffer || size == 0 {
		return nil, syscall.Errno(ret)
	}

	for attempt := 0; attempt < 3; attempt++ {
		buf := make([]byte, size+4096)
		bufSize := uint32(len(buf))
		ret, _, _ = procGetTcp6Table.Call(
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(unsafe.Pointer(&bufSize)),
			0,
		)
		runtime.KeepAlive(buf)
		if ret == 0 {
			if int(bufSize) < len(buf) {
				buf = buf[:bufSize]
			}
			return buf, nil
		}
		if ret != errInsuffBuffer {
			return nil, syscall.Errno(ret)
		}
		if bufSize > size {
			size = bufSize
		} else {
			size += 4096
		}
	}
	return nil, syscall.Errno(errInsuffBuffer)
}
