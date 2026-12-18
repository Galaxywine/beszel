//go:build linux

package agent

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"syscall"
	"time"

	"github.com/henrygd/beszel/internal/common"
	"golang.org/x/sys/unix"
)

var errProbeNotPermitted = errors.New("raw socket not permitted")

func probePathPlatform(ctx context.Context, p probeParams) (common.ProbePathResult, error) {
	switch p.mode {
	case "tcp_syn":
		res, err := probeLinuxTCPSyn(ctx, p)
		if err == nil {
			return res, nil
		}
		return res, err
	case "udp_recverr":
		return probeLinuxUDPRecvErr(ctx, p)
	case "tcp_connect":
		return probeLinuxTCPConnect(ctx, p), nil
	case "icmp":
		// On Linux, unprivileged UDP IP_RECVERR elicits ICMP Time Exceeded without CAP_NET_RAW.
		if res, err := probeLinuxUDPRecvErr(ctx, p); err == nil {
			return res, nil
		}
		return probeLinuxTCPConnect(ctx, p), nil
	default: // "auto"
		if p.target.Is4() {
			if res, err := probeLinuxTCPSyn(ctx, p); err == nil {
				return res, nil
			}
		}
		if res, err := probeLinuxUDPRecvErr(ctx, p); err == nil {
			return res, nil
		}
		return probeLinuxTCPConnect(ctx, p), nil
	}
}

func probeLinuxTCPConnect(ctx context.Context, p probeParams) common.ProbePathResult {
	rttUs, reached := probeTCPConnect(ctx, p.target, p.port, p.hopTimeout)
	res := common.ProbePathResult{
		ModeUsed:   "tcp_connect",
		TotalRttUs: rttUs,
		Reached:    reached,
	}
	if reached {
		res.Hops = []common.RawHop{{
			TTL:   1,
			IP:    p.target.String(),
			RttUs: rttUs,
		}}
	}
	return res
}

// probeLinuxTCPSyn implements Tier 1: CAP_NET_RAW IPv4 TCP SYN traceroute.
func probeLinuxTCPSyn(ctx context.Context, p probeParams) (common.ProbePathResult, error) {
	if !p.target.Is4() {
		return common.ProbePathResult{}, errors.New("tcp_syn requires IPv4 target")
	}

	sendFD, err := unix.Socket(unix.AF_INET, unix.SOCK_RAW, unix.IPPROTO_TCP)
	if err != nil {
		if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
			return common.ProbePathResult{}, errProbeNotPermitted
		}
		return common.ProbePathResult{}, err
	}
	defer unix.Close(sendFD)

	icmpFD, err := unix.Socket(unix.AF_INET, unix.SOCK_RAW, unix.IPPROTO_ICMP)
	if err != nil {
		if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
			return common.ProbePathResult{}, errProbeNotPermitted
		}
		return common.ProbePathResult{}, err
	}
	defer unix.Close(icmpFD)

	_ = unix.SetNonblock(sendFD, true)
	_ = unix.SetNonblock(icmpFD, true)

	srcIP, err := outboundIPv4(p.target)
	if err != nil {
		return common.ProbePathResult{}, err
	}
	dst4 := p.target.As4()
	dstSA := &unix.SockaddrInet4{Addr: dst4, Port: int(p.port)}

	var randBytes [6]byte
	_, _ = rand.Read(randBytes[:])
	baseSeq := binary.BigEndian.Uint32(randBytes[0:4])
	basePort := uint16(40000 + binary.BigEndian.Uint16(randBytes[4:6])%20000)

	hops := make([]common.RawHop, 0, p.maxHops)
	var totalRttUs uint32
	var reached bool
	consecutiveTimeouts := 0
	buf := make([]byte, 1500)

	for ttl := uint8(1); ttl <= p.maxHops; ttl++ {
		if ctx.Err() != nil {
			break
		}
		if err := unix.SetsockoptInt(sendFD, unix.IPPROTO_IP, unix.IP_TTL, int(ttl)); err != nil {
			return common.ProbePathResult{}, err
		}

		srcPort := basePort + uint16(ttl)
		seq := baseSeq + uint32(ttl)
		pkt := buildTCPSynPacket(srcIP, dst4, srcPort, p.port, seq)

		start := time.Now()
		if err := sendtoRetry(sendFD, pkt, dstSA); err != nil {
			hops = append(hops, common.RawHop{TTL: ttl, Loss: true})
			consecutiveTimeouts++
			if consecutiveTimeouts >= probeMaxConsecutiveTimeouts {
				break
			}
			continue
		}

		hopDeadline := start.Add(p.hopTimeout)
		if dl, ok := ctx.Deadline(); ok && dl.Before(hopDeadline) {
			hopDeadline = dl
		}

		var hopIP netip.Addr
		var hopRtt uint32
		var hopReached bool

		for {
			rem := time.Until(hopDeadline)
			if rem <= 0 {
				break
			}
			pollFds := []unix.PollFd{
				{Fd: int32(icmpFD), Events: unix.POLLIN},
				{Fd: int32(sendFD), Events: unix.POLLIN},
			}
			timeoutMs := int(rem.Milliseconds())
			if timeoutMs < 1 {
				timeoutMs = 1
			}
			n, err := pollRetry(pollFds, timeoutMs)
			if err != nil || n == 0 {
				break
			}

			// Check TCP SYN-ACK / RST replies from target first
			if pollFds[1].Revents&unix.POLLIN != 0 {
				rn, _, err := recvfromRetry(sendFD, buf)
				if err == nil && rn >= 40 {
					if ip, ok := matchTCPReply(buf[:rn], dst4, srcPort, p.port); ok {
						hopIP = ip
						hopRtt = uint32(max(1, time.Since(start).Microseconds()))
						hopReached = true
						break
					}
				}
			}

			// Check ICMP Time Exceeded / Dest Unreachable replies
			if pollFds[0].Revents&unix.POLLIN != 0 {
				rn, _, err := recvfromRetry(icmpFD, buf)
				if err == nil && rn >= 28 {
					if ip, done, ok := matchICMPTCP(buf[:rn], dst4, srcPort, p.port); ok {
						hopIP = ip
						hopRtt = uint32(max(1, time.Since(start).Microseconds()))
						hopReached = done || ip == p.target
						break
					}
				}
			}
		}

		if hopIP.IsValid() {
			hops = append(hops, common.RawHop{
				TTL:   ttl,
				IP:    hopIP.String(),
				RttUs: hopRtt,
			})
			consecutiveTimeouts = 0
			if hopReached {
				reached = true
				totalRttUs = hopRtt
				break
			}
		} else {
			hops = append(hops, common.RawHop{TTL: ttl, Loss: true})
			consecutiveTimeouts++
			if consecutiveTimeouts >= probeMaxConsecutiveTimeouts {
				break
			}
		}
	}

	if !reached && ctx.Err() == nil {
		if rttUs, ok := probeTCPConnect(ctx, p.target, p.port, p.hopTimeout); ok {
			reached = true
			totalRttUs = rttUs
			nextTTL := uint8(len(hops) + 1)
			if nextTTL <= probeCapMaxHops {
				hops = append(hops, common.RawHop{TTL: nextTTL, IP: p.target.String(), RttUs: rttUs})
			}
		}
	}

	return common.ProbePathResult{
		ModeUsed:   "tcp_syn",
		TotalRttUs: totalRttUs,
		Reached:    reached,
		Hops:       hops,
	}, nil
}

// probeLinuxUDPRecvErr implements Tier 2: unprivileged UDP SOCK_DGRAM with
// IP_RECVERR / IPV6_RECVERR (MSG_ERRQUEUE) plus TCP endpoint RTT measurement.
func probeLinuxUDPRecvErr(ctx context.Context, p probeParams) (common.ProbePathResult, error) {
	isV4 := p.target.Is4()
	family := unix.AF_INET
	if !isV4 {
		family = unix.AF_INET6
	}

	fd, err := unix.Socket(family, unix.SOCK_DGRAM, unix.IPPROTO_UDP)
	if err != nil {
		return common.ProbePathResult{}, err
	}
	defer unix.Close(fd)

	if isV4 {
		if err := unix.SetsockoptInt(fd, unix.SOL_IP, unix.IP_RECVERR, 1); err != nil {
			return common.ProbePathResult{}, err
		}
	} else {
		if err := unix.SetsockoptInt(fd, unix.SOL_IPV6, unix.IPV6_RECVERR, 1); err != nil {
			return common.ProbePathResult{}, err
		}
	}
	_ = unix.SetNonblock(fd, true)

	payload := []byte("besmap-probe")
	pbuf := make([]byte, 512)
	oob := make([]byte, 1024)

	hops := make([]common.RawHop, 0, p.maxHops)
	var totalRttUs uint32
	var reached bool
	consecutiveTimeouts := 0

	for ttl := uint8(1); ttl <= p.maxHops; ttl++ {
		if ctx.Err() != nil {
			break
		}
		if isV4 {
			if err := unix.SetsockoptInt(fd, unix.IPPROTO_IP, unix.IP_TTL, int(ttl)); err != nil {
				return common.ProbePathResult{}, err
			}
		} else {
			if err := unix.SetsockoptInt(fd, unix.IPPROTO_IPV6, unix.IPV6_UNICAST_HOPS, int(ttl)); err != nil {
				return common.ProbePathResult{}, err
			}
		}

		udpPort := 33434 + int(ttl)
		var dstSA unix.Sockaddr
		if isV4 {
			dstSA = &unix.SockaddrInet4{Addr: p.target.As4(), Port: udpPort}
		} else {
			dstSA = &unix.SockaddrInet6{Addr: p.target.As16(), Port: udpPort}
		}

		start := time.Now()
		if err := sendtoRetry(fd, payload, dstSA); err != nil {
			hops = append(hops, common.RawHop{TTL: ttl, Loss: true})
			consecutiveTimeouts++
			if consecutiveTimeouts >= probeMaxConsecutiveTimeouts {
				break
			}
			continue
		}

		hopDeadline := start.Add(p.hopTimeout)
		if dl, ok := ctx.Deadline(); ok && dl.Before(hopDeadline) {
			hopDeadline = dl
		}

		var hopIP netip.Addr
		var hopRtt uint32
		var hopReached bool

		for {
			rem := time.Until(hopDeadline)
			if rem <= 0 {
				break
			}
			pollFds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLERR | unix.POLLIN}}
			timeoutMs := int(rem.Milliseconds())
			if timeoutMs < 1 {
				timeoutMs = 1
			}
			n, err := pollRetry(pollFds, timeoutMs)
			if err != nil || n == 0 {
				break
			}
			if pollFds[0].Revents&unix.POLLERR != 0 {
				_, oobn, _, _, err := recvmsgRetry(fd, pbuf, oob, unix.MSG_ERRQUEUE)
				if err == nil && oobn > 0 {
					if ip, done, ok := parseErrQueueOOB(oob[:oobn], isV4); ok {
						hopIP = ip
						hopRtt = uint32(max(1, time.Since(start).Microseconds()))
						hopReached = done || ip == p.target
						break
					}
				}
			} else if pollFds[0].Revents&unix.POLLIN != 0 {
				// Drain any unexpected UDP reply
				_, _, _ = recvfromRetry(fd, pbuf)
			}
		}

		if hopIP.IsValid() {
			hops = append(hops, common.RawHop{
				TTL:   ttl,
				IP:    hopIP.String(),
				RttUs: hopRtt,
			})
			consecutiveTimeouts = 0
			if hopReached {
				reached = true
				totalRttUs = hopRtt
				break
			}
		} else {
			hops = append(hops, common.RawHop{TTL: ttl, Loss: true})
			consecutiveTimeouts++
			if consecutiveTimeouts >= probeMaxConsecutiveTimeouts {
				break
			}
		}
	}

	// Measure endpoint TCP RTT even if target drops UDP/ICMP.
	if !reached && ctx.Err() == nil {
		if rttUs, ok := probeTCPConnect(ctx, p.target, p.port, p.hopTimeout); ok {
			reached = true
			totalRttUs = rttUs
			nextTTL := uint8(len(hops) + 1)
			if nextTTL <= probeCapMaxHops {
				hops = append(hops, common.RawHop{TTL: nextTTL, IP: p.target.String(), RttUs: rttUs})
			}
		}
	}

	return common.ProbePathResult{
		ModeUsed:   "udp_recverr",
		TotalRttUs: totalRttUs,
		Reached:    reached,
		Hops:       hops,
	}, nil
}

func outboundIPv4(target netip.Addr) ([4]byte, error) {
	conn, err := net.Dial("udp4", net.JoinHostPort(target.String(), strconv.Itoa(80)))
	if err != nil {
		return [4]byte{}, err
	}
	defer conn.Close()
	udpAddr, ok := conn.LocalAddr().(*net.UDPAddr)
	if !ok {
		return [4]byte{}, errors.New("could not determine local IPv4 address")
	}
	v4 := udpAddr.IP.To4()
	if v4 == nil {
		return [4]byte{}, errors.New("local address is not IPv4")
	}
	var out [4]byte
	copy(out[:], v4)
	return out, nil
}

func buildTCPSynPacket(srcIP, dstIP [4]byte, srcPort, dstPort uint16, seq uint32) []byte {
	pkt := make([]byte, 20)
	binary.BigEndian.PutUint16(pkt[0:2], srcPort)
	binary.BigEndian.PutUint16(pkt[2:4], dstPort)
	binary.BigEndian.PutUint32(pkt[4:8], seq)
	pkt[12] = 5 << 4 // data offset = 20 bytes
	pkt[13] = 0x02   // SYN flag
	binary.BigEndian.PutUint16(pkt[14:16], 64240)

	// TCP pseudo-header checksum
	var sum uint32
	sum += uint32(binary.BigEndian.Uint16(srcIP[0:2]))
	sum += uint32(binary.BigEndian.Uint16(srcIP[2:4]))
	sum += uint32(binary.BigEndian.Uint16(dstIP[0:2]))
	sum += uint32(binary.BigEndian.Uint16(dstIP[2:4]))
	sum += uint32(unix.IPPROTO_TCP)
	sum += uint32(len(pkt))
	for i := 0; i < len(pkt); i += 2 {
		sum += uint32(binary.BigEndian.Uint16(pkt[i : i+2]))
	}
	for sum > 0xffff {
		sum = (sum & 0xffff) + (sum >> 16)
	}
	binary.BigEndian.PutUint16(pkt[16:18], ^uint16(sum))
	return pkt
}

func matchTCPReply(pkt []byte, dst4 [4]byte, srcPort, dstPort uint16) (netip.Addr, bool) {
	if len(pkt) < 20 || pkt[0]>>4 != 4 {
		return netip.Addr{}, false
	}
	ihl := int(pkt[0]&0x0f) * 4
	if ihl < 20 || len(pkt) < ihl+20 {
		return netip.Addr{}, false
	}
	var pktSrc [4]byte
	copy(pktSrc[:], pkt[12:16])
	if pktSrc != dst4 {
		return netip.Addr{}, false
	}
	tcp := pkt[ihl:]
	rSrcPort := binary.BigEndian.Uint16(tcp[0:2])
	rDstPort := binary.BigEndian.Uint16(tcp[2:4])
	flags := tcp[13]
	if rSrcPort != dstPort || rDstPort != srcPort {
		return netip.Addr{}, false
	}
	// SYN+ACK (0x12) or RST (0x04)
	if (flags&0x12) == 0x12 || (flags&0x04) != 0 {
		return netip.AddrFrom4(pktSrc), true
	}
	return netip.Addr{}, false
}

func matchICMPTCP(pkt []byte, dst4 [4]byte, srcPort, dstPort uint16) (netip.Addr, bool, bool) {
	if len(pkt) < 20 || pkt[0]>>4 != 4 {
		return netip.Addr{}, false, false
	}
	ihl := int(pkt[0]&0x0f) * 4
	if ihl < 20 || len(pkt) < ihl+8+20+4 {
		return netip.Addr{}, false, false
	}
	icmpType := pkt[ihl]
	if icmpType != 11 && icmpType != 3 { // Time Exceeded or Dest Unreachable
		return netip.Addr{}, false, false
	}
	inner := pkt[ihl+8:]
	if len(inner) < 20 || inner[0]>>4 != 4 {
		return netip.Addr{}, false, false
	}
	innerIHL := int(inner[0]&0x0f) * 4
	if innerIHL < 20 || len(inner) < innerIHL+4 {
		return netip.Addr{}, false, false
	}
	if inner[9] != unix.IPPROTO_TCP {
		return netip.Addr{}, false, false
	}
	var innerDst [4]byte
	copy(innerDst[:], inner[16:20])
	if innerDst != dst4 {
		return netip.Addr{}, false, false
	}
	innerTCP := inner[innerIHL:]
	if binary.BigEndian.Uint16(innerTCP[0:2]) != srcPort || binary.BigEndian.Uint16(innerTCP[2:4]) != dstPort {
		return netip.Addr{}, false, false
	}
	var hop4 [4]byte
	copy(hop4[:], pkt[12:16])
	return netip.AddrFrom4(hop4), icmpType == 3, true
}

func parseErrQueueOOB(oob []byte, isV4 bool) (netip.Addr, bool, bool) {
	cmsgs, err := unix.ParseSocketControlMessage(oob)
	if err != nil {
		return netip.Addr{}, false, false
	}
	for _, cm := range cmsgs {
		if isV4 && cm.Header.Level == unix.SOL_IP && cm.Header.Type == unix.IP_RECVERR {
			// sock_extended_err (16 bytes) + sockaddr_in (16 bytes; addr at offset 16+4..16+8)
			if len(cm.Data) < 24 {
				continue
			}
			origin := cm.Data[4]
			icmpType := cm.Data[5]
			if origin != unix.SO_EE_ORIGIN_ICMP {
				continue
			}
			var ip4 [4]byte
			copy(ip4[:], cm.Data[20:24])
			return netip.AddrFrom4(ip4), icmpType == 3, true
		}
		if !isV4 && cm.Header.Level == unix.SOL_IPV6 && cm.Header.Type == unix.IPV6_RECVERR {
			// sock_extended_err (16 bytes) + sockaddr_in6 (28 bytes; addr at offset 16+8..16+24)
			if len(cm.Data) < 40 {
				continue
			}
			origin := cm.Data[4]
			icmpType := cm.Data[5]
			if origin != unix.SO_EE_ORIGIN_ICMP6 {
				continue
			}
			var ip6 [16]byte
			copy(ip6[:], cm.Data[24:40])
			return netip.AddrFrom16(ip6).Unmap(), icmpType == 1, true
		}
	}
	return netip.Addr{}, false, false
}

func sendtoRetry(fd int, p []byte, to unix.Sockaddr) error {
	for {
		err := unix.Sendto(fd, p, 0, to)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		return err
	}
}

func pollRetry(fds []unix.PollFd, timeout int) (int, error) {
	for {
		n, err := unix.Poll(fds, timeout)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		return n, err
	}
}

func recvfromRetry(fd int, p []byte) (int, unix.Sockaddr, error) {
	for {
		n, from, err := unix.Recvfrom(fd, p, 0)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		return n, from, err
	}
}

func recvmsgRetry(fd int, p, oob []byte, flags int) (int, int, int, unix.Sockaddr, error) {
	for {
		n, oobn, rflags, from, err := unix.Recvmsg(fd, p, oob, flags)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		return n, oobn, rflags, from, err
	}
}
