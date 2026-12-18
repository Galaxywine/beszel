package systems

import (
	"context"
	"encoding/json"
	"errors"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"ganigeorgiev.com/pocketbase/pocketbase/tools/store"
	"github.com/fxamacker/cbor/v2"
	"github.com/henrygd/beszel/internal/entities/system"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func newTestPeerSystemManager(hosts map[string]string) *SystemManager {
	sm := &SystemManager{
		systems: store.New(map[string]*System{}),
		peers:   newPeerMatcher(),
	}
	sm.ctx, sm.cancel = context.WithCancel(context.Background())
	for id, host := range hosts {
		sm.systems.Set(id, &System{Id: id, Host: host})
	}
	return sm
}

func TestPeerMatcher_DualStackIPv6MatchingWhenPanelStoresIPv4(t *testing.T) {
	sm := newTestPeerSystemManager(map[string]string{
		"sysA": "203.0.113.10",
		"sysB": "203.0.113.20", // Panel only stores IPv4 for sysB
	})
	defer sm.cancel()

	// sysB reports its dual-stack global unicast IPs (IPv4 + IPv6).
	infoB := system.Info{
		HostIPs: []string{"203.0.113.20", "2001:db8:b::20"},
	}
	sm.resolvePeerLinks("sysB", &infoB)
	assert.Nil(t, infoB.HostIPs)
	assert.Nil(t, infoB.RawPeers)
	assert.Nil(t, infoB.PeerLinks)

	// sysA connects to sysB over IPv6 (non-canonical casing/expansion).
	infoA := system.Info{
		HostIPs: []string{"203.0.113.10", "2001:db8:a::10"},
		RawPeers: []system.RawPeer{
			{IP: "2001:0DB8:000b:0000:0000:0000:0000:0020", RttUs: 24500, Outbound: true},
		},
	}
	sm.resolvePeerLinks("sysA", &infoA)

	require.Equal(t, []system.PeerLink{
		{SystemID: "sysB", RttUs: 24500, Outbound: true},
	}, infoA.PeerLinks)
	assert.Nil(t, infoA.HostIPs)
	assert.Nil(t, infoA.RawPeers)
}

func TestPeerMatcher_StrictDiscardExternalIPsAndZeroJSONLeakage(t *testing.T) {
	sm := newTestPeerSystemManager(map[string]string{
		"sysA": "203.0.113.10",
		"sysB": "203.0.113.20",
	})
	defer sm.cancel()

	// Simulate full CBOR wire payload from agent containing external IPs and spoofed PeerLinks.
	wireInfo := system.Info{
		Cpu:          15.5,
		AgentVersion: "0.12.0",
		HostIPs:      []string{"203.0.113.10", "2001:db8:a::10"},
		RawPeers: []system.RawPeer{
			{IP: "198.51.100.77", RttUs: 12000, Outbound: true},   // external IPv4 -> must be discarded
			{IP: "2606:4700:4700::1111", RttUs: 9000, Outbound: true}, // external IPv6 -> must be discarded
			{IP: "127.0.0.1", RttUs: 100, Outbound: true},         // loopback -> must be discarded
			{IP: "198.18.0.12", RttUs: 500, Outbound: true},       // Clash Fake-IP -> must be discarded
			{IP: "not-a-valid-ip", RttUs: 500, Outbound: true},    // malformed -> must be discarded
			{IP: "203.0.113.20", RttUs: 31000, Outbound: true},    // monitored sysB -> kept
		},
		PeerLinks: []system.PeerLink{
			{SystemID: "spoofed-id", RttUs: 1, Outbound: true}, // must be overwritten by hub
		},
	}

	// Verify CBOR transmits HostIPs and RawPeers (keys 90, 91), while JSON omits them even before clearing.
	rawJSONBefore, err := json.Marshal(wireInfo)
	require.NoError(t, err)
	assert.NotContains(t, string(rawJSONBefore), "198.51.100.77")
	assert.NotContains(t, string(rawJSONBefore), "2606:4700:4700::1111")
	assert.NotContains(t, string(rawJSONBefore), "2001:db8:a::10")

	cborBytes, err := cbor.Marshal(wireInfo)
	require.NoError(t, err)

	var decoded system.Info
	require.NoError(t, cbor.Unmarshal(cborBytes, &decoded))
	require.Len(t, decoded.HostIPs, 2)
	require.Len(t, decoded.RawPeers, 6)

	// Hub resolves and sanitizes.
	sm.resolvePeerLinks("sysA", &decoded)

	assert.Nil(t, decoded.HostIPs, "HostIPs must be cleared before persistence")
	assert.Nil(t, decoded.RawPeers, "RawPeers must be cleared before persistence")
	require.Equal(t, []system.PeerLink{
		{SystemID: "sysB", RttUs: 31000, Outbound: true},
	}, decoded.PeerLinks)

	persistedJSON, err := json.Marshal(decoded)
	require.NoError(t, err)
	jsonStr := string(persistedJSON)

	// Zero leakage checks.
	assert.NotContains(t, jsonStr, "198.51.100.77")
	assert.NotContains(t, jsonStr, "2606:4700:4700::1111")
	assert.NotContains(t, jsonStr, "203.0.113.10")
	assert.NotContains(t, jsonStr, "203.0.113.20")
	assert.NotContains(t, jsonStr, "2001:db8:a::10")
	assert.NotContains(t, jsonStr, "spoofed-id")
	assert.NotContains(t, jsonStr, "HostIPs")
	assert.NotContains(t, jsonStr, "RawPeers")

	var parsed map[string]any
	require.NoError(t, json.Unmarshal(persistedJSON, &parsed))
	pl, ok := parsed["pl"].([]any)
	require.True(t, ok, "expected pl array in persisted JSON")
	require.Len(t, pl, 1)
	link := pl[0].(map[string]any)
	assert.Equal(t, "sysB", link["id"])
	assert.Equal(t, float64(31000), link["r"])
	assert.Equal(t, true, link["o"])
}

func TestPeerMatcher_DynamicIPv6RotationCleanup(t *testing.T) {
	sm := newTestPeerSystemManager(map[string]string{
		"sysA": "203.0.113.10",
		"sysB": "203.0.113.20",
	})
	defer sm.cancel()

	// Report 1: sysB has initial dynamic IPv6.
	infoB1 := system.Info{HostIPs: []string{"2001:db8:d1::1"}}
	sm.resolvePeerLinks("sysB", &infoB1)

	infoA1 := system.Info{
		RawPeers: []system.RawPeer{{IP: "2001:db8:d1::1", RttUs: 15000, Outbound: true}},
	}
	sm.resolvePeerLinks("sysA", &infoA1)
	require.Equal(t, []system.PeerLink{{SystemID: "sysB", RttUs: 15000, Outbound: true}}, infoA1.PeerLinks)

	// Report 2: sysB rotates IPv6 to ::2. Old ::1 MUST be evicted immediately.
	infoB2 := system.Info{HostIPs: []string{"2001:db8:d1::2"}}
	sm.resolvePeerLinks("sysB", &infoB2)

	// sysA sees old ::1 only -> must NOT match sysB anymore.
	infoA2 := system.Info{
		RawPeers: []system.RawPeer{{IP: "2001:db8:d1::1", RttUs: 15000, Outbound: true}},
	}
	sm.resolvePeerLinks("sysA", &infoA2)
	assert.Nil(t, infoA2.PeerLinks, "stale rotated IPv6 must not match")

	// sysA sees new ::2 -> matches sysB.
	infoA3 := system.Info{
		RawPeers: []system.RawPeer{{IP: "2001:db8:d1::2", RttUs: 16000, Outbound: true}},
	}
	sm.resolvePeerLinks("sysA", &infoA3)
	require.Equal(t, []system.PeerLink{{SystemID: "sysB", RttUs: 16000, Outbound: true}}, infoA3.PeerLinks)

	// Report 3: sysB reports empty HostIPs -> ::2 is also removed.
	infoB3 := system.Info{HostIPs: nil}
	sm.resolvePeerLinks("sysB", &infoB3)

	infoA4 := system.Info{
		RawPeers: []system.RawPeer{{IP: "2001:db8:d1::2", RttUs: 16000, Outbound: true}},
	}
	sm.resolvePeerLinks("sysA", &infoA4)
	assert.Nil(t, infoA4.PeerLinks, "cleared HostIPs must not leave stale mappings")
}

func TestPeerMatcher_SelfLoopExclusion(t *testing.T) {
	sm := newTestPeerSystemManager(map[string]string{
		"sysA": "203.0.113.10",
		"sysB": "203.0.113.20",
	})
	defer sm.cancel()

	infoA := system.Info{
		HostIPs: []string{"203.0.113.10", "2001:db8:a::10"},
		RawPeers: []system.RawPeer{
			{IP: "203.0.113.10", RttUs: 500, Outbound: true},
			{IP: "::ffff:203.0.113.10", RttUs: 400, Outbound: false},
			{IP: "2001:db8:a::10", RttUs: 300, Outbound: true},
		},
	}
	sm.resolvePeerLinks("sysA", &infoA)
	assert.Nil(t, infoA.PeerLinks, "system must never link to itself")
}

func TestPeerMatcher_DeduplicationPrefersOutboundAndSmallestPositiveRTT(t *testing.T) {
	sm := newTestPeerSystemManager(map[string]string{
		"sysA": "203.0.113.10",
		"sysB": "203.0.113.20",
		"sysC": "[2001:db8:c::30]:45876",
	})
	defer sm.cancel()

	infoB := system.Info{HostIPs: []string{"2001:db8:b::20"}}
	sm.resolvePeerLinks("sysB", &infoB)

	infoA := system.Info{
		RawPeers: []system.RawPeer{
			{IP: "203.0.113.20", RttUs: 0, Outbound: false},          // unknown RTT
			{IP: "::ffff:203.0.113.20", RttUs: 42000, Outbound: false}, // IPv4-mapped IPv6
			{IP: "2001:db8:b::20", RttUs: 18500, Outbound: true},     // smaller positive RTT + outbound
			{IP: "203.0.113.20", RttUs: 0, Outbound: false},          // trailing 0 RTT must not clobber 18500
			{IP: "2001:db8:c::30", RttUs: 9000, Outbound: false},
			{IP: "2001:db8:c::30", RttUs: 14000, Outbound: true}, // larger RTT, but outbound=true must be preserved
		},
	}
	sm.resolvePeerLinks("sysA", &infoA)

	require.Equal(t, []system.PeerLink{
		{SystemID: "sysB", RttUs: 18500, Outbound: true},
		{SystemID: "sysC", RttUs: 9000, Outbound: true},
	}, infoA.PeerLinks)
}

func TestPeerMatcher_AmbiguousIPsAreIgnored(t *testing.T) {
	// sysB and sysC share the same NAT IPv4 in Host; sysD and sysE claim the same agent HostIP.
	sm := newTestPeerSystemManager(map[string]string{
		"sysA": "203.0.113.10",
		"sysB": "203.0.113.99",
		"sysC": "203.0.113.99",
		"sysD": "203.0.113.40",
		"sysE": "203.0.113.50",
	})
	defer sm.cancel()

	// First, only sysD claims 2001:db8:5a::1 -> matches sysD cleanly.
	infoD := system.Info{HostIPs: []string{"2001:db8:5a::1", "2001:db8:d::40"}}
	sm.resolvePeerLinks("sysD", &infoD)

	infoABefore := system.Info{
		RawPeers: []system.RawPeer{{IP: "2001:db8:5a::1", RttUs: 10000, Outbound: true}},
	}
	sm.resolvePeerLinks("sysA", &infoABefore)
	require.Equal(t, []system.PeerLink{{SystemID: "sysD", RttUs: 10000, Outbound: true}}, infoABefore.PeerLinks)

	// Now sysE also claims 2001:db8:5a::1 (ambiguous across sysD & sysE) and sysA's Host IP 203.0.113.10.
	infoE := system.Info{HostIPs: []string{"2001:db8:5a::1", "203.0.113.10"}}
	sm.resolvePeerLinks("sysE", &infoE)

	infoA := system.Info{
		RawPeers: []system.RawPeer{
			{IP: "203.0.113.99", RttUs: 10000, Outbound: true},   // shared Host IP -> dropped
			{IP: "2001:db8:5a::1", RttUs: 10000, Outbound: true}, // shared agent HostIP -> dropped
			{IP: "2001:db8:d::40", RttUs: 22000, Outbound: true}, // unique to sysD -> kept
		},
	}
	sm.resolvePeerLinks("sysA", &infoA)
	require.Equal(t, []system.PeerLink{
		{SystemID: "sysD", RttUs: 22000, Outbound: true},
	}, infoA.PeerLinks)

	// Verify sysD seeing 203.0.113.10 (claimed by sysA Host AND sysE HostIPs) drops it as ambiguous.
	infoDCheck := system.Info{
		HostIPs:  []string{"2001:db8:d::40"},
		RawPeers: []system.RawPeer{{IP: "203.0.113.10", RttUs: 5000, Outbound: true}},
	}
	sm.resolvePeerLinks("sysD", &infoDCheck)
	assert.Nil(t, infoDCheck.PeerLinks)
}

func TestPeerMatcher_HostIPsRejectNonGlobalWhilePanelAllowsLAN(t *testing.T) {
	sm := newTestPeerSystemManager(map[string]string{
		"sysA": "192.168.2.4",
		"sysB": "192.168.2.19", // Explicitly configured LAN IP in panel Host
		"sysC": "203.0.113.30",
	})
	defer sm.cancel()

	// sysC tries to report private/CGNAT/loopback/Fake-IP in agent HostIPs -> must be rejected.
	infoC := system.Info{
		HostIPs: []string{"192.168.2.99", "10.0.0.5", "100.64.1.2", "127.0.0.1", "198.18.0.5", "fe80::1", "fc00::1"},
	}
	sm.resolvePeerLinks("sysC", &infoC)

	infoA := system.Info{
		RawPeers: []system.RawPeer{
			{IP: "192.168.2.19", RttUs: 800, Outbound: true}, // matches sysB panel Host
			{IP: "192.168.2.99", RttUs: 900, Outbound: true}, // rejected from sysC agent HostIPs
			{IP: "10.0.0.5", RttUs: 900, Outbound: true},
			{IP: "100.64.1.2", RttUs: 900, Outbound: true},
			{IP: "fc00::1", RttUs: 900, Outbound: true},
		},
	}
	sm.resolvePeerLinks("sysA", &infoA)
	require.Equal(t, []system.PeerLink{
		{SystemID: "sysB", RttUs: 800, Outbound: true},
	}, infoA.PeerLinks)
}

func TestPeerMatcher_CachedDNSLookupAndTTL(t *testing.T) {
	sm := newTestPeerSystemManager(map[string]string{
		"sysA": "203.0.113.10",
		"sysB": "hk.example.com",
		"sysC": "/beszel_socket/beszel.sock",
		"sysD": "localhost",
	})
	defer sm.cancel()

	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	var lookups atomic.Int32
	currentIP := netip.MustParseAddr("198.51.100.10")

	sm.peers.syncDNS = true
	sm.peers.now = func() time.Time { return now }
	sm.peers.lookupNetIP = func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		lookups.Add(1)
		if host == "hk.example.com" {
			return []netip.Addr{currentIP}, nil
		}
		return nil, errors.New("nxdomain")
	}

	// First call resolves and caches hk.example.com.
	info1 := system.Info{
		RawPeers: []system.RawPeer{{IP: "198.51.100.10", RttUs: 35000, Outbound: true}},
	}
	sm.resolvePeerLinks("sysA", &info1)
	require.Equal(t, []system.PeerLink{{SystemID: "sysB", RttUs: 35000, Outbound: true}}, info1.PeerLinks)
	assert.Equal(t, int32(1), lookups.Load(), "should only resolve FQDN, ignoring socket path and localhost")

	// Second call within TTL uses cache without calling lookupNetIP again.
	now = now.Add(dnsPositiveTTL - time.Minute)
	info2 := system.Info{
		RawPeers: []system.RawPeer{{IP: "198.51.100.10", RttUs: 34000, Outbound: true}},
	}
	sm.resolvePeerLinks("sysA", &info2)
	require.Equal(t, []system.PeerLink{{SystemID: "sysB", RttUs: 34000, Outbound: true}}, info2.PeerLinks)
	assert.Equal(t, int32(1), lookups.Load(), "cache hit should not trigger DNS lookup")

	// Advance past TTL and rotate DNS IP.
	now = now.Add(2 * time.Minute)
	currentIP = netip.MustParseAddr("198.51.100.20")

	info3 := system.Info{
		RawPeers: []system.RawPeer{
			{IP: "198.51.100.10", RttUs: 34000, Outbound: true}, // old DNS IP
			{IP: "198.51.100.20", RttUs: 33000, Outbound: true}, // new DNS IP
		},
	}
	sm.resolvePeerLinks("sysA", &info3)
	require.Equal(t, []system.PeerLink{{SystemID: "sysB", RttUs: 33000, Outbound: true}}, info3.PeerLinks)
	assert.Equal(t, int32(2), lookups.Load(), "expired cache entry should re-query DNS")
}

func TestPeerMatcher_NilSafeStillClearsRawFields(t *testing.T) {
	// Even with a nil SystemManager or nil peerMatcher, transit-only fields MUST be cleared.
	var nilSM *SystemManager
	info := system.Info{
		HostIPs:   []string{"203.0.113.10"},
		RawPeers:  []system.RawPeer{{IP: "198.51.100.77", RttUs: 1000, Outbound: true}},
		PeerLinks: []system.PeerLink{{SystemID: "spoof", RttUs: 1, Outbound: true}},
	}
	nilSM.resolvePeerLinks("sysA", &info)
	assert.Nil(t, info.HostIPs)
	assert.Nil(t, info.RawPeers)
	assert.Nil(t, info.PeerLinks)
}

func TestPeerMatcher_ConcurrentAccess(t *testing.T) {
	sm := newTestPeerSystemManager(map[string]string{
		"sysA": "203.0.113.10",
		"sysB": "203.0.113.20",
		"sysC": "203.0.113.30",
	})
	defer sm.cancel()

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				infoB := system.Info{
					HostIPs: []string{"2001:db8:b::20"},
					RawPeers: []system.RawPeer{
						{IP: "203.0.113.10", RttUs: uint32(1000 + j), Outbound: worker%2 == 0},
						{IP: "1.1.1.1", RttUs: 500, Outbound: true},
					},
				}
				sm.resolvePeerLinks("sysB", &infoB)
				assert.Nil(t, infoB.HostIPs)
				assert.Nil(t, infoB.RawPeers)

				infoA := system.Info{
					HostIPs: []string{"2001:db8:a::10"},
					RawPeers: []system.RawPeer{
						{IP: "2001:db8:b::20", RttUs: 2000, Outbound: true},
						{IP: "203.0.113.30", RttUs: 3000, Outbound: false},
					},
				}
				sm.resolvePeerLinks("sysA", &infoA)
				assert.Nil(t, infoA.HostIPs)
				assert.Nil(t, infoA.RawPeers)
			}
		}(i)
	}
	wg.Wait()
}

func TestPeerMatcher_PropagatesAndSumsMeasuredBps(t *testing.T) {
	sm := newTestPeerSystemManager(map[string]string{
		"sysA": "203.0.113.10",
		"sysB": "203.0.113.20",
		"sysC": "203.0.113.30",
	})
	defer sm.cancel()

	infoB := system.Info{HostIPs: []string{"2001:db8:b::20"}}
	sm.resolvePeerLinks("sysB", &infoB)

	// sysA sends measured traffic to sysB across both IPv4 and IPv6, and an idle measured socket to sysC.
	wireInfo := system.Info{
		RawPeers: []system.RawPeer{
			{IP: "203.0.113.20", RttUs: 25000, Outbound: true, Bps: 15000, HasBps: true},
			{IP: "2001:db8:b::20", RttUs: 19000, Outbound: true, Bps: 25000, HasBps: true},
			{IP: "203.0.113.30", RttUs: 12000, Outbound: true, Bps: 0, HasBps: true},
		},
	}

	cborBytes, err := cbor.Marshal(wireInfo)
	require.NoError(t, err)
	var decoded system.Info
	require.NoError(t, cbor.Unmarshal(cborBytes, &decoded))

	sm.resolvePeerLinks("sysA", &decoded)
	require.Equal(t, []system.PeerLink{
		{SystemID: "sysB", RttUs: 19000, Outbound: true, Bps: 40000, HasBps: true},
		{SystemID: "sysC", RttUs: 12000, Outbound: true, Bps: 0, HasBps: true},
	}, decoded.PeerLinks)

	// Verify JSON serialization keeps "b" and "bm" for measured links and omits "b" when zero.
	rawJSON, err := json.Marshal(decoded)
	require.NoError(t, err)
	var parsed map[string]any
	require.NoError(t, json.Unmarshal(rawJSON, &parsed))
	pl := parsed["pl"].([]any)
	linkB := pl[0].(map[string]any)
	assert.Equal(t, float64(40000), linkB["b"])
	assert.Equal(t, true, linkB["bm"])
	linkC := pl[1].(map[string]any)
	_, hasZeroB := linkC["b"]
	assert.False(t, hasZeroB)
	assert.Equal(t, true, linkC["bm"])
}
