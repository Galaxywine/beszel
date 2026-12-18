package agent

import (
	"net"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/henrygd/beszel/internal/entities/system"
)

const (
	peerSampleInterval = 2 * time.Second
	peerMinSampleGap   = 1 * time.Second
	peerActiveWindow   = 20 * time.Second
	peerTrafficWindow  = 6 * time.Second
	maxReportedPeers   = 64
)

// observedSocket represents a single passively observed ESTABLISHED TCP socket.
// Ports are used strictly inside the agent to exclude Beszel's own control connection
// and determine direction, and are never transmitted to the hub.
type observedSocket struct {
	localIP    netip.Addr
	remoteIP   netip.Addr
	remotePort uint16
	localPort  uint16
	rttUs      uint32
	outbound   bool
	cookie     uint64
	bytesTotal uint64
	hasBytes   bool
}

type sockKey struct {
	cookie     uint64
	localPort  uint16
	remotePort uint16
	localIP    netip.Addr
	remoteIP   netip.Addr
}

type sockBaseline struct {
	bytesTotal uint64
	seenAt     time.Time
}

type peerEntry struct {
	ip          string
	rttUs       uint32
	outbound    bool
	bps         uint64
	hasBps      bool
	lastSeen    time.Time
	lastTraffic time.Time
}

// peerTracker passively samples the OS TCP socket table on a lightweight timer
// and keeps a sliding window of recently active peer IPs (without ports or process names).
type peerTracker struct {
	mu         sync.Mutex
	sampleMu   sync.Mutex
	entries    map[string]*peerEntry
	sockPrev   map[sockKey]sockBaseline
	lastSample time.Time
	stopCh     chan struct{}
	stopOnce   sync.Once
	exclude    func() peerExclusion
}

type peerExclusion struct {
	hubIP         netip.Addr
	hubPort       uint16
	isHubHost     bool
	sshListenPort uint16
	tunIPs        map[netip.Addr]struct{}
}

func newPeerTracker(excludeFn func() peerExclusion) *peerTracker {
	pt := &peerTracker{
		entries:  make(map[string]*peerEntry),
		sockPrev: make(map[sockKey]sockBaseline),
		stopCh:   make(chan struct{}),
		exclude:  excludeFn,
	}
	go pt.loop()
	return pt
}

func (pt *peerTracker) stop() {
	pt.stopOnce.Do(func() {
		close(pt.stopCh)
	})
}

func (pt *peerTracker) loop() {
	pt.sampleOnce(true)
	ticker := time.NewTicker(peerSampleInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			pt.sampleOnce(true)
		case <-pt.stopCh:
			return
		}
	}
}

func (pt *peerTracker) sampleOnce(force bool) {
	if force {
		pt.sampleMu.Lock()
	} else if !pt.sampleMu.TryLock() {
		return
	}
	defer pt.sampleMu.Unlock()

	pt.mu.Lock()
	if !force && !pt.lastSample.IsZero() && time.Since(pt.lastSample) < peerMinSampleGap {
		pt.mu.Unlock()
		return
	}
	pt.mu.Unlock()

	sockets, err := scanActiveTCPSockets()
	if err != nil {
		return
	}

	var excl peerExclusion
	if pt.exclude != nil {
		excl = pt.exclude()
	}

	pt.processSample(time.Now(), sockets, excl)
}

func (pt *peerTracker) processSample(now time.Time, sockets []observedSocket, excl peerExclusion) {
	pt.mu.Lock()
	defer pt.mu.Unlock()

	nextSockPrev := make(map[sockKey]sockBaseline, len(sockets))
	ipBps := make(map[string]uint64)
	ipHasBytes := make(map[string]bool)
	ipRtt := make(map[string]uint32)
	ipOutbound := make(map[string]bool)
	ipSeen := make(map[string]struct{})

	for _, s := range sockets {
		addr := s.remoteIP.Unmap()
		if !isTrackablePeerAddr(addr) {
			continue
		}
		// Exclude sockets bound to local proxy TUN interfaces (Clash/Mihomo/sing-box/utun)
		// so fake loopback-like RTTs (e.g. 150us) and inner proxied streams never pollute real links.
		if s.localIP.IsValid() {
			lip := s.localIP.Unmap()
			if isTunLocalAddr(lip, excl.tunIPs) {
				continue
			}
		}
		// Exclude Beszel's own Agent <-> Hub control sockets so monitoring traffic
		// never creates false links toward the hub server (or from the hub host's
		// own agent seeing other agents' inbound WebSocket connections to hubPort).
		if excl.hubPort > 0 && s.outbound && s.remotePort == excl.hubPort && (!excl.hubIP.IsValid() || addr == excl.hubIP) {
			continue
		}
		if excl.hubPort > 0 && excl.isHubHost && !s.outbound && s.localPort == excl.hubPort {
			continue
		}
		if excl.sshListenPort > 0 && !s.outbound && s.localPort == excl.sshListenPort {
			continue
		}
		if excl.sshListenPort > 0 && s.outbound && s.remotePort == excl.sshListenPort {
			continue
		}

		ipStr := addr.String()
		if s.hasBytes {
			var localAddr netip.Addr
			if s.localIP.IsValid() {
				localAddr = s.localIP.Unmap()
			}
			sk := sockKey{
				cookie:     s.cookie,
				localPort:  s.localPort,
				remotePort: s.remotePort,
				localIP:    localAddr,
				remoteIP:   addr,
			}
			if prev, ok := pt.sockPrev[sk]; ok {
				dt := now.Sub(prev.seenAt).Seconds()
				if dt > 0 && s.bytesTotal >= prev.bytesTotal {
					if dt < 0.25 {
						dt = 0.25
					}
					delta := s.bytesTotal - prev.bytesTotal
					ipBps[ipStr] += uint64(float64(delta) / dt)
				}
			}
			nextSockPrev[sk] = sockBaseline{bytesTotal: s.bytesTotal, seenAt: now}
			ipHasBytes[ipStr] = true
		}
		ipSeen[ipStr] = struct{}{}
		if s.outbound {
			ipOutbound[ipStr] = true
		}
		if s.rttUs > 0 {
			if cur, ok := ipRtt[ipStr]; !ok || s.rttUs < cur {
				ipRtt[ipStr] = s.rttUs
			}
		}
	}

	pt.sockPrev = nextSockPrev
	pt.lastSample = now

	for ipStr := range ipSeen {
		rtt := ipRtt[ipStr]
		outbound := ipOutbound[ipStr]
		var e *peerEntry
		if existing, ok := pt.entries[ipStr]; ok {
			existing.lastSeen = now
			existing.outbound = outbound
			if rtt > 0 {
				existing.rttUs = rtt
			}
			e = existing
		} else {
			e = &peerEntry{
				ip:       ipStr,
				rttUs:    rtt,
				outbound: outbound,
				lastSeen: now,
			}
			pt.entries[ipStr] = e
		}

		if ipHasBytes[ipStr] {
			e.hasBps = true
			if bps := ipBps[ipStr]; bps > 0 {
				e.bps = bps
				e.lastTraffic = now
			} else if e.lastTraffic.IsZero() || now.Sub(e.lastTraffic) > peerTrafficWindow {
				e.bps = 0
			}
		} else {
			e.hasBps = false
			e.bps = 0
		}
	}

	cutoff := now.Add(-peerActiveWindow)
	trafficCutoff := now.Add(-peerTrafficWindow)
	for k, e := range pt.entries {
		if e.lastSeen.Before(cutoff) {
			delete(pt.entries, k)
		} else if e.hasBps && (e.lastTraffic.IsZero() || e.lastTraffic.Before(trafficCutoff)) {
			e.bps = 0
		}
	}
}

// snapshot returns recently observed peers (capped at maxReportedPeers, outbound first)
// and refreshes the current snapshot immediately so newly opened proxy links show up promptly.
func (pt *peerTracker) snapshot() []system.RawPeer {
	pt.sampleOnce(false)

	pt.mu.Lock()
	defer pt.mu.Unlock()

	if len(pt.entries) == 0 {
		return nil
	}

	list := make([]*peerEntry, 0, len(pt.entries))
	for _, e := range pt.entries {
		list = append(list, e)
	}
	sort.Slice(list, func(i, j int) bool {
		if (list[i].bps > 0) != (list[j].bps > 0) {
			return list[i].bps > 0
		}
		if list[i].bps != list[j].bps {
			return list[i].bps > list[j].bps
		}
		if list[i].outbound != list[j].outbound {
			return list[i].outbound
		}
		return list[i].lastSeen.After(list[j].lastSeen)
	})
	if len(list) > maxReportedPeers {
		list = list[:maxReportedPeers]
	}

	res := make([]system.RawPeer, len(list))
	for i, e := range list {
		res[i] = system.RawPeer{
			IP:       e.ip,
			RttUs:    e.rttUs,
			Outbound: e.outbound,
			Bps:      e.bps,
			HasBps:   e.hasBps,
		}
	}
	return res
}

var (
	prefixBenchmark = netip.MustParsePrefix("198.18.0.0/15") // Clash/Mihomo Fake-IP range
	prefixCGNAT     = netip.MustParsePrefix("100.64.0.0/10") // Carrier-grade NAT
)

// isTrackablePeerAddr allows global unicast + RFC1918 private IPs (for LAN/WG peers),
// while excluding loopback, link-local, multicast, unspecified, and Clash Fake-IP ranges.
func isTrackablePeerAddr(addr netip.Addr) bool {
	if !addr.IsValid() || addr.IsUnspecified() || addr.IsLoopback() || addr.IsMulticast() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() {
		return false
	}
	if addr.Is4() && prefixBenchmark.Contains(addr) {
		return false
	}
	return true
}

// isTunLocalAddr reports whether a socket's local source IP belongs to a proxy TUN interface
// or the Clash/Mihomo Fake-IP benchmark range (198.18.0.0/15).
func isTunLocalAddr(localIP netip.Addr, tunIPs map[netip.Addr]struct{}) bool {
	if !localIP.IsValid() {
		return false
	}
	addr := localIP.Unmap()
	if addr.Is4() && prefixBenchmark.Contains(addr) {
		return true
	}
	if len(tunIPs) > 0 {
		if _, ok := tunIPs[addr]; ok {
			return true
		}
	}
	return false
}

// isProxyTunInterfaceName identifies common proxy TUN virtual interfaces without matching WireGuard (wg*).
func isProxyTunInterfaceName(name string) bool {
	n := strings.ToLower(strings.TrimSpace(name))
	if n == "" {
		return false
	}
	for _, prefix := range []string{"tun", "utun", "mihomo", "sing", "clash", "wintun"} {
		if strings.HasPrefix(n, prefix) {
			return true
		}
	}
	return n == "meta" || strings.HasPrefix(n, "meta ") || strings.HasPrefix(n, "meta-") || strings.Contains(n, "wintun") || strings.Contains(n, "clash tunnel") || strings.Contains(n, "sing-box")
}

func collectTunInterfaceIPs() map[netip.Addr]struct{} {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var out map[netip.Addr]struct{}
	for _, iface := range ifaces {
		if !isProxyTunInterfaceName(iface.Name) {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			var ip net.IP
			switch v := a.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil {
				continue
			}
			if addr, ok := netip.AddrFromSlice(ip); ok {
				if out == nil {
					out = make(map[netip.Addr]struct{})
				}
				out[addr.Unmap()] = struct{}{}
			}
		}
	}
	return out
}

// collectLocalGlobalIPs gathers this host's global unicast IPv4 and IPv6 addresses so the hub
// can match dual-stack systems even when a client connects via IPv6 while the panel stores IPv4.
func collectLocalGlobalIPs() []string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	seen := make(map[string]struct{})
	var ips []string
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			var ip net.IP
			switch v := a.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil {
				continue
			}
			addr, ok := netip.AddrFromSlice(ip)
			if !ok {
				continue
			}
			addr = addr.Unmap()
			if !addr.IsGlobalUnicast() || addr.IsPrivate() {
				continue
			}
			if addr.Is4() && (prefixBenchmark.Contains(addr) || prefixCGNAT.Contains(addr)) {
				continue
			}
			s := addr.String()
			if _, exists := seen[s]; !exists {
				seen[s] = struct{}{}
				ips = append(ips, s)
			}
		}
	}
	sort.Strings(ips)
	if len(ips) > 16 {
		ips = ips[:16]
	}
	return ips
}

// isLocalHostAddr reports whether target is loopback or assigned to one of this host's interfaces.
func isLocalHostAddr(target netip.Addr) bool {
	if !target.IsValid() {
		return false
	}
	target = target.Unmap()
	if target.IsLoopback() {
		return true
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		return false
	}
	for _, iface := range ifaces {
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			var ip net.IP
			switch v := a.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil {
				continue
			}
			if addr, ok := netip.AddrFromSlice(ip); ok && addr.Unmap() == target {
				return true
			}
		}
	}
	return false
}

// getPeerExclusion extracts Beszel's active Hub WebSocket / SSH control endpoints
// so the passive socket scanner ignores Beszel's own management connections.
func (a *Agent) getPeerExclusion() peerExclusion {
	var excl peerExclusion

	if a.connectionManager != nil && a.connectionManager.wsClient != nil {
		ws := a.connectionManager.wsClient
		ws.connMu.RLock()
		conn := ws.Conn
		hubURL := ws.hubURL
		ws.connMu.RUnlock()

		if conn != nil && conn.NetConn() != nil {
			if tcpAddr, ok := conn.NetConn().RemoteAddr().(*net.TCPAddr); ok {
				if addr, ok := netip.AddrFromSlice(tcpAddr.IP); ok {
					excl.hubIP = addr.Unmap()
				}
				excl.hubPort = uint16(tcpAddr.Port)
			}
		} else if hubURL != nil {
			if portStr := hubURL.Port(); portStr != "" {
				if p, err := strconv.Atoi(portStr); err == nil && p > 0 && p <= 65535 {
					excl.hubPort = uint16(p)
				}
			} else if hubURL.Scheme == "https" || hubURL.Scheme == "wss" {
				excl.hubPort = 443
			} else {
				excl.hubPort = 80
			}
		}
		if excl.hubIP.IsValid() {
			excl.isHubHost = isLocalHostAddr(excl.hubIP)
		} else if hubURL != nil {
			h := strings.ToLower(strings.TrimSpace(hubURL.Hostname()))
			if h == "localhost" {
				excl.isHubHost = true
			} else if addr, err := netip.ParseAddr(h); err == nil {
				excl.isHubHost = isLocalHostAddr(addr)
			}
		}
	}

	a.serverMu.Lock()
	ln := a.serverListener
	a.serverMu.Unlock()
	if ln != nil {
		if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok && tcpAddr.Port > 0 && tcpAddr.Port <= 65535 {
			excl.sshListenPort = uint16(tcpAddr.Port)
		}
	}
	excl.tunIPs = collectTunInterfaceIPs()

	return excl
}
