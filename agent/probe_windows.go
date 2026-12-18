//go:build windows

package agent

import (
	"context"
	"encoding/binary"
	"errors"
	"net/netip"
	"runtime"
	"time"
	"unsafe"

	"github.com/henrygd/beszel/internal/common"
	"golang.org/x/sys/windows"
)

var (
	probeModIphlpapi    = windows.NewLazySystemDLL("iphlpapi.dll")
	procIcmpCreateFile  = probeModIphlpapi.NewProc("IcmpCreateFile")
	procIcmpSendEcho    = probeModIphlpapi.NewProc("IcmpSendEcho")
	procIcmpCloseHandle = probeModIphlpapi.NewProc("IcmpCloseHandle")
)

const (
	ipStatusSuccess           = 0
	ipStatusTTLExpiredTransit = 11013
	ipStatusTTLExpiredReassem = 11014
)

type ipOptionInformation struct {
	TTL         uint8
	Tos         uint8
	Flags       uint8
	OptionsSize uint8
	OptionsData uintptr
}

func probePathPlatform(ctx context.Context, p probeParams) (common.ProbePathResult, error) {
	if p.mode == "tcp_connect" || !p.target.Is4() {
		return probeWindowsTCPConnect(ctx, p), nil
	}

	res, err := probeWindowsICMP(ctx, p)
	if err != nil {
		return probeWindowsTCPConnect(ctx, p), nil
	}
	return res, nil
}

func probeWindowsTCPConnect(ctx context.Context, p probeParams) common.ProbePathResult {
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

func probeWindowsICMP(ctx context.Context, p probeParams) (common.ProbePathResult, error) {
	handle, _, callErr := procIcmpCreateFile.Call()
	if handle == 0 || handle == uintptr(windows.InvalidHandle) {
		if callErr != nil {
			return common.ProbePathResult{}, callErr
		}
		return common.ProbePathResult{}, errors.New("IcmpCreateFile failed")
	}
	defer procIcmpCloseHandle.Call(handle)

	dst4 := p.target.As4()
	destAddr := binary.LittleEndian.Uint32(dst4[:])
	sendData := []byte("besmap-icmp-probe-payload-32byte")
	replyBuf := make([]byte, 256)
	timeoutMs := uint32(p.hopTimeout.Milliseconds())
	if timeoutMs == 0 {
		timeoutMs = 1000
	}

	hops := make([]common.RawHop, 0, p.maxHops)
	var totalRttUs uint32
	var reached bool
	consecutiveTimeouts := 0

	for ttl := uint8(1); ttl <= p.maxHops; ttl++ {
		if ctx.Err() != nil {
			break
		}
		opts := ipOptionInformation{TTL: ttl}
		start := time.Now()
		ret, _, _ := procIcmpSendEcho.Call(
			handle,
			uintptr(destAddr),
			uintptr(unsafe.Pointer(&sendData[0])),
			uintptr(len(sendData)),
			uintptr(unsafe.Pointer(&opts)),
			uintptr(unsafe.Pointer(&replyBuf[0])),
			uintptr(len(replyBuf)),
			uintptr(timeoutMs),
		)
		runtime.KeepAlive(sendData)
		runtime.KeepAlive(&opts)
		runtime.KeepAlive(replyBuf)
		elapsedUs := uint32(max(1, time.Since(start).Microseconds()))

		if ret == 0 {
			hops = append(hops, common.RawHop{TTL: ttl, Loss: true})
			consecutiveTimeouts++
			if consecutiveTimeouts >= probeMaxConsecutiveTimeouts {
				break
			}
			continue
		}

		var hop4 [4]byte
		copy(hop4[:], replyBuf[0:4])
		status := binary.LittleEndian.Uint32(replyBuf[4:8])
		rttMs := binary.LittleEndian.Uint32(replyBuf[8:12])
		hopIP := netip.AddrFrom4(hop4)

		rttUs := elapsedUs
		if rttMs > 0 {
			rttUs = rttMs * 1000
		}

		switch status {
		case ipStatusSuccess:
			hops = append(hops, common.RawHop{TTL: ttl, IP: hopIP.String(), RttUs: rttUs})
			reached = true
			totalRttUs = rttUs
			goto done
		case ipStatusTTLExpiredTransit, ipStatusTTLExpiredReassem:
			hops = append(hops, common.RawHop{TTL: ttl, IP: hopIP.String(), RttUs: rttUs})
			consecutiveTimeouts = 0
			if hopIP == p.target {
				reached = true
				totalRttUs = rttUs
				goto done
			}
		default:
			hops = append(hops, common.RawHop{TTL: ttl, Loss: true})
			consecutiveTimeouts++
			if consecutiveTimeouts >= probeMaxConsecutiveTimeouts {
				goto done
			}
		}
	}

done:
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
		ModeUsed:   "icmp",
		TotalRttUs: totalRttUs,
		Reached:    reached,
		Hops:       hops,
	}, nil
}
