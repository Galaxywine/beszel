package systems

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/henrygd/beszel/internal/common"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestMeshPolicyGate(t *testing.T) {
	sm := &SystemManager{
		peers: newPeerMatcher(),
	}
	mm := newMeshManager(sm)
	sm.mesh = mm

	mm.config.Roles = map[string]NodeMeshConfig{
		"cn1":    {Role: TopoRoleCNEdge, Mesh: false},
		"cn2":    {Role: TopoRoleCNEdge, Mesh: false},
		"relay1": {Role: TopoRoleRelayShield, Mesh: false},
		"exit1":  {Role: TopoRoleOverseasExit, Mesh: true},
		"exit2":  {Role: TopoRoleOverseasExit, Mesh: true},
		"exit3":  {Role: TopoRoleOverseasExit, Mesh: false},
		"iso1":   {Role: TopoRoleIsolated, Mesh: false},
	}

	// Simulate active peer links cn1 -> relay1 and cn1 -> cn2
	sm.peers.mu.Lock()
	sm.peers.activePeers["cn1"] = map[string]struct{}{"relay1": {}, "cn2": {}}
	sm.peers.mu.Unlock()

	// Isolated always denied
	assert.ErrorIs(t, mm.canProbe("iso1", "exit1", false), ErrProbeForbidden)
	assert.ErrorIs(t, mm.canProbe("exit1", "iso1", false), ErrProbeForbidden)
	assert.ErrorIs(t, mm.canProbe("iso1", "exit1", true), ErrProbeForbidden)

	// Scheduled mesh: strictly overseas_exit + Mesh=true on BOTH ends
	assert.NoError(t, mm.canProbe("exit1", "exit2", true))
	assert.ErrorIs(t, mm.canProbe("exit1", "exit3", true), ErrProbeForbidden)
	assert.ErrorIs(t, mm.canProbe("cn1", "relay1", true), ErrProbeForbidden)
	assert.ErrorIs(t, mm.canProbe("relay1", "exit1", true), ErrProbeForbidden)

	// cn_edge on-demand: allowed ONLY to active observed relay_shield peer
	assert.NoError(t, mm.canProbe("cn1", "relay1", false))
	assert.ErrorIs(t, mm.canProbe("cn1", "cn2", false), ErrProbeForbidden)
	assert.ErrorIs(t, mm.canProbe("cn1", "exit1", false), ErrProbeForbidden)
	assert.ErrorIs(t, mm.canProbe("cn1", "iso1", false), ErrProbeForbidden)
	// Remove active peer -> denied
	sm.peers.mu.Lock()
	delete(sm.peers.activePeers, "cn1")
	sm.peers.mu.Unlock()
	assert.ErrorIs(t, mm.canProbe("cn1", "relay1", false), ErrProbeForbidden)

	// overseas_exit on-demand: never allowed to probe cn_edge
	assert.ErrorIs(t, mm.canProbe("exit1", "cn1", false), ErrProbeForbidden)
	assert.NoError(t, mm.canProbe("exit1", "exit3", false))
	assert.NoError(t, mm.canProbe("exit1", "relay1", false))

	// relay_shield on-demand: allowed to overseas_exit, denied to non-active cn_edge
	assert.NoError(t, mm.canProbe("relay1", "exit1", false))
	assert.ErrorIs(t, mm.canProbe("relay1", "cn1", false), ErrProbeForbidden)
}

func TestSelectMeshTargets(t *testing.T) {
	small := []string{"a", "b", "c", "d"}
	assert.Equal(t, []string{"b", "c", "d"}, selectMeshTargets(small, 0))

	large := make([]string, 15)
	for i := range large {
		large[i] = string(rune('a' + i))
	}
	targets := selectMeshTargets(large, 0)
	assert.Len(t, targets, meshSparsePeerCap)
	assert.Equal(t, []string{"b", "c", "d", "e", "f", "g"}, targets)
}

func TestGeoResolverAndSpeedOfLightFilter(t *testing.T) {
	gr := newGeoResolver()
	ptrMap := map[string]string{
		"59.43.10.1":  "59-43-10-1.hkg01.chinatelecom.cn",
		"129.250.2.1": "ae-1.r20.nrt01.jp.bb.gin.ntt.net",
		"62.115.10.1": "fra-b3-link.ip.twelve99.net",
		"218.105.2.1": "",
		"223.120.2.1": "",
		"221.183.2.1": "",
	}
	gr.lookupAddr = func(_ context.Context, addr string) ([]string, error) {
		if h, ok := ptrMap[addr]; ok && h != "" {
			return []string{h + "."}, nil
		}
		return nil, nil
	}

	raw := []common.RawHop{
		{TTL: 1, IP: "59.43.10.1", RttUs: 5_000},   // HKG CN2, 5ms
		{TTL: 2, IP: "129.250.2.1", RttUs: 45_000}, // NRT NTT, 45ms (+40ms -> 4400km budget, ~2900km actual -> valid)
		{TTL: 3, IP: "62.115.10.1", RttUs: 47_000}, // FRA Arelion, 47ms (+2ms -> 300km budget, ~9300km actual -> teleport!)
		{TTL: 4, IP: "218.105.2.1", RttUs: 50_000}, // CUII AS9929
		{TTL: 5, IP: "223.120.2.1", RttUs: 55_000}, // CMI AS58453
		{TTL: 6, IP: "221.183.2.1", RttUs: 60_000}, // CMIN2 AS58807
	}

	resolved := gr.resolveHops(context.Background(), raw)
	require.Len(t, resolved, 6)

	assert.Equal(t, uint32(4809), resolved[0].ASN)
	assert.Equal(t, "CN2", resolved[0].Backbone)
	assert.Equal(t, "Hong Kong", resolved[0].City)
	assert.True(t, resolved[0].Located)
	assert.False(t, resolved[0].Inferred)

	assert.Equal(t, "NTT", resolved[1].Org)
	assert.Equal(t, "Tokyo", resolved[1].City)
	assert.True(t, resolved[1].Located)
	assert.False(t, resolved[1].Inferred)

	assert.Equal(t, "Arelion", resolved[2].Org)
	assert.Equal(t, "Frankfurt", resolved[2].City)
	assert.True(t, resolved[2].Located)
	assert.True(t, resolved[2].Inferred, "teleporting hop should be flagged Inferred=true")

	assert.Equal(t, uint32(9929), resolved[3].ASN)
	assert.Equal(t, "CUII", resolved[3].Backbone)
	assert.Equal(t, uint32(58453), resolved[4].ASN)
	assert.Equal(t, "CMI", resolved[4].Backbone)
	assert.Equal(t, uint32(58807), resolved[5].ASN)
	assert.Equal(t, "CMIN2", resolved[5].Backbone)
}

func TestNormalizeMeshConfigAndJSON(t *testing.T) {
	cfg := normalizeMeshConfig(MeshConfig{
		Enabled:     true,
		IntervalMin: 2, // should clamp to 5
		Roles: map[string]NodeMeshConfig{
			"exit1": {Role: TopoRoleOverseasExit, Mesh: true},
			"cn1":   {Role: TopoRoleCNEdge, Mesh: true}, // mesh forced false for non-overseas_exit
			"bad1":  {Role: "invalid", Mesh: true},      // coerced to isolated
		},
	})
	assert.Equal(t, 5, cfg.IntervalMin)
	assert.True(t, cfg.Roles["exit1"].Mesh)
	assert.False(t, cfg.Roles["cn1"].Mesh)
	assert.Equal(t, TopoRoleIsolated, cfg.Roles["bad1"].Role)
	assert.False(t, cfg.Roles["bad1"].Mesh)

	path := filepath.Join(t.TempDir(), "mesh_config.json")
	data, err := json.MarshalIndent(cfg, "", "  ")
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(path, data, 0o600))

	var loaded MeshConfig
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(raw, &loaded))
	assert.Equal(t, cfg, normalizeMeshConfig(loaded))
}

func TestMeshLinkJSONContractAndHelpers(t *testing.T) {
	hops := []ResolvedHop{
		{TTL: 1, IP: "59.43.10.1", RttUs: 5000, Backbone: "CN2", Org: "China Telecom"},
		{TTL: 2, Loss: true},
		{TTL: 3, IP: "129.250.2.1", RttUs: 45000, Org: "NTT"},
		{TTL: 4, IP: "1.1.1.1", RttUs: 50000},
	}
	link := MeshLink{
		From:      "sys1",
		To:        "sys2",
		RttUs:     50000,
		Loss:      computeProbeLoss(true, hops),
		Reached:   true,
		Mode:      "tcp_syn",
		UpdatedAt: 1700000000000,
		Corridor:  detectProbeCorridor(hops),
		Hops:      hops,
	}
	assert.Equal(t, 25.0, link.Loss)
	assert.Equal(t, 100.0, computeProbeLoss(false, hops))
	assert.Equal(t, 0.0, computeProbeLoss(true, []ResolvedHop{{TTL: 1, IP: "1.1.1.1"}}))
	assert.Equal(t, "CN2", link.Corridor)
	assert.Equal(t, "NTT", detectProbeCorridor([]ResolvedHop{{TTL: 1, Org: "NTT"}}))

	raw, err := json.Marshal(link)
	require.NoError(t, err)
	var decoded map[string]any
	require.NoError(t, json.Unmarshal(raw, &decoded))
	assert.ElementsMatch(t, []string{"from", "to", "rttUs", "loss", "reached", "mode", "updatedAt", "corridor", "hops"}, func() []string {
		keys := make([]string, 0, len(decoded))
		for k := range decoded {
			keys = append(keys, k)
		}
		return keys
	}())
}
