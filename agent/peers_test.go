package agent

import (
	"net/netip"
	"testing"
	"time"
)

func TestScanActiveTCPSocketsAndFilter(t *testing.T) {
	sockets, err := scanActiveTCPSockets()
	if err != nil {
		t.Fatalf("scanActiveTCPSockets failed: %v", err)
	}
	t.Logf("observed %d ESTABLISHED sockets on host", len(sockets))

	if isTrackablePeerAddr(netip.MustParseAddr("127.0.0.1")) {
		t.Error("loopback should not be trackable")
	}
	if isTrackablePeerAddr(netip.MustParseAddr("198.18.0.12")) {
		t.Error("Clash fake-ip range 198.18.0.0/15 should not be trackable")
	}
	if !isTrackablePeerAddr(netip.MustParseAddr("38.47.100.35")) {
		t.Error("public IPv4 should be trackable")
	}
	if !isTrackablePeerAddr(netip.MustParseAddr("2603:1040:601:b::296")) {
		t.Error("public IPv6 should be trackable")
	}
}

func TestPeerTracker_ByteDeltaAndExclusion(t *testing.T) {
	pt := &peerTracker{
		entries:  make(map[string]*peerEntry),
		sockPrev: make(map[sockKey]sockBaseline),
	}
	excl := peerExclusion{
		hubIP:         netip.MustParseAddr("203.0.113.1"),
		hubPort:       8090,
		sshListenPort: 45876,
	}

	t0 := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	activeIP := netip.MustParseAddr("38.47.100.35")
	idleIP := netip.MustParseAddr("38.47.100.36")
	sshPeerIP := netip.MustParseAddr("38.47.100.37")

	// Sample 1: first-seen sockets only record baseline; Bps must be 0 even with large cumulative bytes.
	pt.processSample(t0, []observedSocket{
		{remoteIP: activeIP, localPort: 50001, remotePort: 443, rttUs: 20000, outbound: true, cookie: 101, bytesTotal: 5_000_000, hasBytes: true},
		{remoteIP: idleIP, localPort: 50002, remotePort: 443, rttUs: 30000, outbound: true, cookie: 102, bytesTotal: 9_000_000, hasBytes: true},
		{remoteIP: sshPeerIP, localPort: 50003, remotePort: 45876, rttUs: 15000, outbound: true, cookie: 103, bytesTotal: 1_000_000, hasBytes: true},
	}, excl)

	if _, exists := pt.entries[sshPeerIP.String()]; exists {
		t.Fatalf("outbound socket to sshListenPort should be excluded")
	}
	if e := pt.entries[activeIP.String()]; e == nil || !e.hasBps || e.bps != 0 {
		t.Fatalf("expected first-seen activeIP baseline bps=0 hasBps=true, got %+v", e)
	}
	if e := pt.entries[idleIP.String()]; e == nil || !e.hasBps || e.bps != 0 {
		t.Fatalf("expected first-seen idleIP baseline bps=0 hasBps=true, got %+v", e)
	}

	// Sample 2 (5s later): activeIP transfers 100 KB (20 KB/s); idleIP has 0 delta.
	t1 := t0.Add(5 * time.Second)
	pt.processSample(t1, []observedSocket{
		{remoteIP: activeIP, localPort: 50001, remotePort: 443, rttUs: 20000, outbound: true, cookie: 101, bytesTotal: 5_100_000, hasBytes: true},
		{remoteIP: idleIP, localPort: 50002, remotePort: 443, rttUs: 30000, outbound: true, cookie: 102, bytesTotal: 9_000_000, hasBytes: true},
	}, excl)

	if e := pt.entries[activeIP.String()]; e == nil || !e.hasBps || e.bps != 20_000 {
		t.Fatalf("expected activeIP bps=20000 hasBps=true, got %+v", e)
	}
	if e := pt.entries[idleIP.String()]; e == nil || !e.hasBps || e.bps != 0 {
		t.Fatalf("expected idleIP bps=0 hasBps=true, got %+v", e)
	}

	// Sample 3 (past peerTrafficWindow with no new bytes): activeIP bps decays back to 0.
	t2 := t1.Add(peerTrafficWindow + time.Second)
	pt.processSample(t2, []observedSocket{
		{remoteIP: activeIP, localPort: 50001, remotePort: 443, rttUs: 20000, outbound: true, cookie: 101, bytesTotal: 5_100_000, hasBytes: true},
	}, excl)

	if e := pt.entries[activeIP.String()]; e == nil || !e.hasBps || e.bps != 0 {
		t.Fatalf("expected activeIP bps to decay to 0 after traffic window, got %+v", e)
	}
}

func TestPeerTracker_FiltersTunSourceIPs(t *testing.T) {
	pt := &peerTracker{
		entries:  make(map[string]*peerEntry),
		sockPrev: make(map[sockKey]sockBaseline),
	}
	tunAddr := netip.MustParseAddr("172.19.0.1")
	excl := peerExclusion{
		tunIPs: map[netip.Addr]struct{}{tunAddr: {}},
	}

	t0 := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	peerIP := netip.MustParseAddr("38.47.100.35")
	fakeIP := netip.MustParseAddr("198.18.0.1")
	physIP := netip.MustParseAddr("192.168.1.10")

	pt.processSample(t0, []observedSocket{
		// Socket originating from a TUN interface (fake 152us RTT) must be ignored.
		{localIP: tunAddr, remoteIP: peerIP, localPort: 50001, remotePort: 443, rttUs: 152, outbound: true},
		// Socket originating from Clash Fake-IP range must be ignored.
		{localIP: fakeIP, remoteIP: peerIP, localPort: 50002, remotePort: 443, rttUs: 200, outbound: true},
		// Real physical-NIC socket to the same peer must be kept with its real RTT.
		{localIP: physIP, remoteIP: peerIP, localPort: 50003, remotePort: 443, rttUs: 48000, outbound: true},
	}, excl)

	e := pt.entries[peerIP.String()]
	if e == nil || e.rttUs != 48000 {
		t.Fatalf("expected physical socket RTT=48000 to be preserved without TUN pollution, got %+v", e)
	}
	if !isProxyTunInterfaceName("utun0") || !isProxyTunInterfaceName("Meta") || !isProxyTunInterfaceName("sing-box tun") {
		t.Error("expected proxy TUN interface names to match")
	}
	if isProxyTunInterfaceName("wg0") || isProxyTunInterfaceName("eth0") {
		t.Error("wg0 and eth0 should not be treated as proxy TUN interfaces")
	}
}
