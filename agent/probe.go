package agent

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/henrygd/beszel/internal/common"
)

const (
	probeDefaultPort            uint16 = 443
	probeDefaultMaxHops         uint8  = 24
	probeCapMaxHops             uint8  = 30
	probeDefaultTimeoutMs       uint16 = 1500
	probeMinTimeoutMs           uint16 = 200
	probeMaxTimeoutMs           uint16 = 5000
	probeMaxConsecutiveTimeouts        = 4
	probeMaxConcurrent                 = 2
)

var (
	probeSem             = make(chan struct{}, probeMaxConcurrent)
	probePrefixCGNAT     = netip.MustParsePrefix("100.64.0.0/10")
	probePrefixFakeIP    = netip.MustParsePrefix("198.18.0.0/15")
	probePrefixBroadcast = netip.MustParsePrefix("255.255.255.255/32")
)

type probeParams struct {
	target     netip.Addr
	port       uint16
	mode       string
	maxHops    uint8
	hopTimeout time.Duration
}

// validateProbeTargetIP enforces strict anti-SSRF guardrails: only public global
// unicast IPs are permitted. Loopback, private (RFC1918/RFC4193), CGNAT,
// link-local, multicast, unspecified, broadcast, and Fake-IP ranges are rejected.
func validateProbeTargetIP(raw string) (netip.Addr, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return netip.Addr{}, errors.New("target IP is required")
	}
	addr, err := netip.ParseAddr(s)
	if err != nil {
		return netip.Addr{}, fmt.Errorf("invalid target IP: %w", err)
	}
	if addr.Zone() != "" {
		return netip.Addr{}, errors.New("zoned IP addresses are not allowed")
	}
	addr = addr.Unmap()
	if !addr.IsGlobalUnicast() || addr.IsPrivate() || addr.IsLoopback() ||
		addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() ||
		addr.IsMulticast() || addr.IsUnspecified() || addr.IsInterfaceLocalMulticast() {
		return netip.Addr{}, errors.New("target IP must be a public global unicast address")
	}
	if addr.Is4() && (probePrefixCGNAT.Contains(addr) || probePrefixFakeIP.Contains(addr) || probePrefixBroadcast.Contains(addr)) {
		return netip.Addr{}, errors.New("target IP is in a restricted address range")
	}
	return addr, nil
}

func normalizeProbeParams(req common.ProbePathRequest) (probeParams, error) {
	target, err := validateProbeTargetIP(req.TargetIP)
	if err != nil {
		return probeParams{}, err
	}

	port := req.TargetPort
	if port == 0 {
		port = probeDefaultPort
	}

	maxHops := req.MaxHops
	if maxHops == 0 {
		maxHops = probeDefaultMaxHops
	} else if maxHops > probeCapMaxHops {
		maxHops = probeCapMaxHops
	}

	timeoutMs := req.TimeoutMs
	if timeoutMs == 0 {
		timeoutMs = probeDefaultTimeoutMs
	} else if timeoutMs < probeMinTimeoutMs {
		timeoutMs = probeMinTimeoutMs
	} else if timeoutMs > probeMaxTimeoutMs {
		timeoutMs = probeMaxTimeoutMs
	}

	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	switch mode {
	case "", "auto":
		mode = "auto"
	case "tcp_syn", "udp_recverr", "icmp", "tcp_connect":
	default:
		return probeParams{}, fmt.Errorf("unsupported probe mode: %q", req.Mode)
	}

	return probeParams{
		target:     target,
		port:       port,
		mode:       mode,
		maxHops:    maxHops,
		hopTimeout: time.Duration(timeoutMs) * time.Millisecond,
	}, nil
}

// runProbePath validates inputs, enforces concurrency limits, and delegates to
// the platform-specific probe engine. Stateless per-request execution.
func runProbePath(ctx context.Context, req common.ProbePathRequest) (common.ProbePathResult, error) {
	params, err := normalizeProbeParams(req)
	if err != nil {
		return common.ProbePathResult{}, err
	}

	select {
	case probeSem <- struct{}{}:
		defer func() { <-probeSem }()
	case <-ctx.Done():
		return common.ProbePathResult{}, ctx.Err()
	}

	return probePathPlatform(ctx, params)
}

// probeTCPConnect measures endpoint TCP RTT using a pure standard-library dial.
// Both an established handshake and an active TCP RST (connection refused) prove
// reachability to the target host.
func probeTCPConnect(ctx context.Context, target netip.Addr, port uint16, timeout time.Duration) (uint32, bool) {
	dialer := net.Dialer{Timeout: timeout}
	addr := net.JoinHostPort(target.String(), strconv.Itoa(int(port)))
	start := time.Now()
	conn, err := dialer.DialContext(ctx, "tcp", addr)
	rttUs := uint32(max(1, time.Since(start).Microseconds()))
	if err == nil {
		_ = conn.Close()
		return rttUs, true
	}
	if strings.Contains(strings.ToLower(err.Error()), "refused") {
		return rttUs, true
	}
	return 0, false
}
