//go:build linux

package agent

import (
	"bufio"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"syscall"
)

const (
	sockDiagByFamily = 20
	inetDiagInfo     = 2
	tcpEstablished   = 1
	tcpListen        = 10
	// Minimum tcp_info length containing tcpi_rtt (offset 68..72)
	tcpInfoMinLenForRTT = 72
	// Minimum tcp_info length containing tcpi_bytes_acked (120..128) and tcpi_bytes_received (128..136)
	tcpInfoMinLenForBytes = 136
)

// scanActiveTCPSockets passively reads established TCP sockets (and kernel TCP_INFO RTT)
// using unprivileged NETLINK_INET_DIAG, falling back to /proc/net/tcp* if unavailable.
func scanActiveTCPSockets() ([]observedSocket, error) {
	sockets, err := scanTCPSocketsNetlink()
	if err == nil {
		return sockets, nil
	}
	return scanTCPSocketsProc()
}

func scanTCPSocketsNetlink() ([]observedSocket, error) {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_DGRAM|syscall.SOCK_CLOEXEC, syscall.NETLINK_INET_DIAG)
	if err != nil {
		return nil, err
	}
	defer syscall.Close(fd)

	// Guard against blocking indefinitely on unusual kernels
	tv := syscall.Timeval{Sec: 2}
	_ = syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &tv)

	if err := syscall.Bind(fd, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}); err != nil {
		return nil, err
	}

	listenPorts := make(map[uint16]struct{})
	type rawSock struct {
		localIP    netip.Addr
		remoteIP   netip.Addr
		remotePort uint16
		localPort  uint16
		rttUs      uint32
		cookie     uint64
		bytesTotal uint64
		hasBytes   bool
	}
	var estab []rawSock

	buf := make([]byte, 64*1024)
	for seq, family := range []uint8{syscall.AF_INET, syscall.AF_INET6} {
		wantSeq := uint32(seq + 1)
		req := buildInetDiagReq(family, wantSeq)
		var sendErr error
		for {
			sendErr = syscall.Sendto(fd, req, 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK})
			if !errors.Is(sendErr, syscall.EINTR) {
				break
			}
		}
		if sendErr != nil {
			if family == syscall.AF_INET {
				return nil, sendErr
			}
			continue
		}

		done := false
		for !done {
			var n int
			var recvErr error
			for {
				n, _, recvErr = syscall.Recvfrom(fd, buf, 0)
				if !errors.Is(recvErr, syscall.EINTR) {
					break
				}
			}
			if recvErr != nil {
				if family == syscall.AF_INET {
					return nil, recvErr
				}
				break
			}
			offset := 0
			for offset+16 <= n {
				msgLen := int(binary.NativeEndian.Uint32(buf[offset : offset+4]))
				msgType := binary.NativeEndian.Uint16(buf[offset+4 : offset+6])
				msgFlags := binary.NativeEndian.Uint16(buf[offset+6 : offset+8])
				msgSeq := binary.NativeEndian.Uint32(buf[offset+8 : offset+12])
				if msgLen < 16 || offset+msgLen > n {
					break
				}
				if msgSeq != wantSeq {
					offset += nlmsgAlign(msgLen)
					continue
				}
				if msgFlags&syscall.NLM_F_MULTI == 0 {
					done = true
				}
				if msgType == syscall.NLMSG_DONE {
					done = true
					break
				}
				if msgType == syscall.NLMSG_ERROR {
					if offset+20 <= n {
						nlErr := int32(binary.NativeEndian.Uint32(buf[offset+16 : offset+20]))
						if nlErr != 0 {
							if family == syscall.AF_INET {
								return nil, syscall.Errno(-nlErr)
							}
							done = true
							break
						}
					}
					offset += nlmsgAlign(msgLen)
					continue
				}
				if msgType == sockDiagByFamily && msgLen >= 16+72 {
					body := buf[offset+16 : offset+msgLen]
					msgFamily := body[0]
					state := body[1]
					sport := binary.BigEndian.Uint16(body[4:6])
					dport := binary.BigEndian.Uint16(body[6:8])

					if state == tcpListen {
						listenPorts[sport] = struct{}{}
					} else if state == tcpEstablished {
						var laddr, addr netip.Addr
						if msgFamily == syscall.AF_INET {
							laddr = netip.AddrFrom4([4]byte(body[8:12]))
							addr = netip.AddrFrom4([4]byte(body[24:28]))
						} else if msgFamily == syscall.AF_INET6 {
							laddr = netip.AddrFrom16([16]byte(body[8:24])).Unmap()
							addr = netip.AddrFrom16([16]byte(body[24:40])).Unmap()
						}
						if addr.IsValid() {
							cookie := binary.NativeEndian.Uint64(body[44:52])
							rttUs, bytesTotal, hasBytes := parseInetDiagInfo(body[72:])
							estab = append(estab, rawSock{
								localIP:    laddr,
								remoteIP:   addr,
								remotePort: dport,
								localPort:  sport,
								rttUs:      rttUs,
								cookie:     cookie,
								bytesTotal: bytesTotal,
								hasBytes:   hasBytes,
							})
						}
					}
				}
				offset += nlmsgAlign(msgLen)
			}
		}
	}

	out := make([]observedSocket, 0, len(estab))
	for _, s := range estab {
		_, isServerSide := listenPorts[s.localPort]
		out = append(out, observedSocket{
			localIP:    s.localIP,
			remoteIP:   s.remoteIP,
			remotePort: s.remotePort,
			localPort:  s.localPort,
			rttUs:      s.rttUs,
			outbound:   !isServerSide,
			cookie:     s.cookie,
			bytesTotal: s.bytesTotal,
			hasBytes:   s.hasBytes,
		})
	}
	return out, nil
}

func buildInetDiagReq(family uint8, seq uint32) []byte {
	// nlmsghdr (16 bytes) + inet_diag_req_v2 (56 bytes) = 72 bytes
	req := make([]byte, 72)
	binary.NativeEndian.PutUint32(req[0:4], 72)
	binary.NativeEndian.PutUint16(req[4:6], sockDiagByFamily)
	binary.NativeEndian.PutUint16(req[6:8], syscall.NLM_F_REQUEST|syscall.NLM_F_DUMP)
	binary.NativeEndian.PutUint32(req[8:12], seq)

	req[16] = family
	req[17] = syscall.IPPROTO_TCP
	req[18] = 1 << (inetDiagInfo - 1) // Request INET_DIAG_INFO (tcp_info)
	binary.NativeEndian.PutUint32(req[20:24], (1<<tcpEstablished)|(1<<tcpListen))
	return req
}

func parseInetDiagInfo(attrs []byte) (uint32, uint64, bool) {
	offset := 0
	for offset+4 <= len(attrs) {
		rtaLen := int(binary.NativeEndian.Uint16(attrs[offset : offset+2]))
		rtaType := binary.NativeEndian.Uint16(attrs[offset+2:offset+4]) & 0x3fff
		if rtaLen < 4 || offset+rtaLen > len(attrs) {
			break
		}
		if rtaType == inetDiagInfo && rtaLen-4 >= tcpInfoMinLenForRTT {
			payload := attrs[offset+4 : offset+rtaLen]
			rttUs := binary.NativeEndian.Uint32(payload[68:72])
			if len(payload) >= tcpInfoMinLenForBytes {
				bytesAcked := binary.NativeEndian.Uint64(payload[120:128])
				bytesRecv := binary.NativeEndian.Uint64(payload[128:136])
				return rttUs, bytesAcked + bytesRecv, true
			}
			return rttUs, 0, false
		}
		offset += nlmsgAlign(rtaLen)
	}
	return 0, 0, false
}

func nlmsgAlign(n int) int {
	return (n + 3) &^ 3
}

// scanTCPSocketsProc is a zero-privilege fallback reading /proc/net/tcp and /proc/net/tcp6.
func scanTCPSocketsProc() ([]observedSocket, error) {
	listenPorts := make(map[uint16]struct{})
	type rawSock struct {
		localIP    netip.Addr
		remoteIP   netip.Addr
		remotePort uint16
		localPort  uint16
	}
	var estab []rawSock

	parseFile := func(path string, isV6 bool) {
		f, err := os.Open(path)
		if err != nil {
			return
		}
		defer f.Close()

		sc := bufio.NewScanner(f)
		// Skip header line
		if !sc.Scan() {
			return
		}
		for sc.Scan() {
			fields := strings.Fields(sc.Text())
			if len(fields) < 4 {
				continue
			}
			state, err := strconv.ParseUint(fields[3], 16, 8)
			if err != nil {
				continue
			}
			lip, lport, okL := parseProcAddrPort(fields[1], isV6)
			if !okL {
				continue
			}
			if state == tcpListen {
				listenPorts[lport] = struct{}{}
				continue
			}
			if state != tcpEstablished {
				continue
			}
			rip, rport, okR := parseProcAddrPort(fields[2], isV6)
			if !okR {
				continue
			}
			estab = append(estab, rawSock{
				localIP:    lip,
				remoteIP:   rip,
				remotePort: rport,
				localPort:  lport,
			})
		}
	}

	parseFile("/proc/net/tcp", false)
	parseFile("/proc/net/tcp6", true)

	out := make([]observedSocket, 0, len(estab))
	for _, s := range estab {
		_, isServerSide := listenPorts[s.localPort]
		out = append(out, observedSocket{
			localIP:    s.localIP,
			remoteIP:   s.remoteIP,
			remotePort: s.remotePort,
			localPort:  s.localPort,
			outbound:   !isServerSide,
		})
	}
	return out, nil
}

func parseProcAddrPort(s string, isV6 bool) (netip.Addr, uint16, bool) {
	idx := strings.IndexByte(s, ':')
	if idx <= 0 {
		return netip.Addr{}, 0, false
	}
	p64, err := strconv.ParseUint(s[idx+1:], 16, 16)
	if err != nil {
		return netip.Addr{}, 0, false
	}
	raw, err := hex.DecodeString(s[:idx])
	if err != nil {
		return netip.Addr{}, 0, false
	}
	if !isV6 && len(raw) == 4 {
		// /proc/net/tcp stores IPv4 in host (little-endian) 32-bit word order on x86/arm64 LE
		addr := netip.AddrFrom4([4]byte{raw[3], raw[2], raw[1], raw[0]})
		return addr, uint16(p64), true
	}
	if isV6 && len(raw) == 16 {
		// /proc/net/tcp6 stores four 32-bit words in little-endian word order
		var b [16]byte
		for w := 0; w < 4; w++ {
			b[w*4+0] = raw[w*4+3]
			b[w*4+1] = raw[w*4+2]
			b[w*4+2] = raw[w*4+1]
			b[w*4+3] = raw[w*4+0]
		}
		return netip.AddrFrom16(b).Unmap(), uint16(p64), true
	}
	return netip.Addr{}, 0, false
}
