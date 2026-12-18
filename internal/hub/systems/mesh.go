package systems

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"ganigeorgiev.com/pocketbase/pocketbase/core"
	"github.com/henrygd/beszel/internal/common"
)

const (
	TopoRoleCNEdge       = "cn_edge"
	TopoRoleRelayShield  = "relay_shield"
	TopoRoleOverseasExit = "overseas_exit"
	TopoRoleIsolated     = "isolated"

	meshDefaultIntervalMin = 30
	meshMinIntervalMin     = 5
	meshMaxIntervalMin     = 1440
	meshProbeCooldown      = 30 * time.Second
	meshMaxDenseNodes      = 12
	meshSparsePeerCap      = 6
	beszelDefaultAgentPort = 45876
)

var (
	ErrProbeNotFound  = errors.New("system not found")
	ErrProbeForbidden = errors.New("probe forbidden by topology policy")
	ErrProbeCooldown  = errors.New("probe cooldown active; wait 30s between probes")
	ErrProbeBusy      = errors.New("source node already has an active probe in progress")
)

// NodeMeshConfig defines a single system's topology role and mesh opt-in.
type NodeMeshConfig struct {
	Role string `json:"role"`
	Mesh bool   `json:"mesh"`
}

// MeshConfig is persisted atomically to mesh_config.json in the hub data dir.
type MeshConfig struct {
	Enabled     bool                      `json:"enabled"`
	IntervalMin int                       `json:"intervalMin"`
	Roles       map[string]NodeMeshConfig `json:"roles"`
}

// MeshLink holds the latest resolved active path probe between two systems.
type MeshLink struct {
	From      string        `json:"from"`
	To        string        `json:"to"`
	RttUs     int64         `json:"rttUs"`
	Loss      float64       `json:"loss"`
	Reached   bool          `json:"reached"`
	Mode      string        `json:"mode"`
	UpdatedAt int64         `json:"updatedAt"`
	Corridor  string        `json:"corridor,omitempty"`
	Hops      []ResolvedHop `json:"hops,omitempty"`
}

// MeshSnapshot is returned by GET /api/beszel/mesh.
type MeshSnapshot struct {
	Enabled     bool                      `json:"enabled"`
	IntervalMin int                       `json:"intervalMin"`
	Roles       map[string]NodeMeshConfig `json:"roles"`
	Links       []MeshLink                `json:"links"`
}

type meshManager struct {
	sm       *SystemManager
	resolver *geoResolver

	mu        sync.RWMutex
	config    MeshConfig
	links     map[string]MeshLink  // keyed by "srcID|dstID"
	cooldowns map[string]time.Time // keyed by "srcID|dstID"
	inFlight  map[string]struct{}  // keyed by srcID (max 1 active probe per source node)
}

func newMeshManager(sm *SystemManager) *meshManager {
	return &meshManager{
		sm:       sm,
		resolver: newGeoResolver(),
		config: MeshConfig{
			Enabled:     false,
			IntervalMin: meshDefaultIntervalMin,
			Roles:       make(map[string]NodeMeshConfig),
		},
		links:     make(map[string]MeshLink),
		cooldowns: make(map[string]time.Time),
		inFlight:  make(map[string]struct{}),
	}
}

func meshLinkKey(srcID, dstID string) string {
	return srcID + "|" + dstID
}

func isValidTopoRole(role string) bool {
	switch role {
	case TopoRoleCNEdge, TopoRoleRelayShield, TopoRoleOverseasExit, TopoRoleIsolated:
		return true
	default:
		return false
	}
}

func normalizeMeshConfig(cfg MeshConfig) MeshConfig {
	out := MeshConfig{
		Enabled:     cfg.Enabled,
		IntervalMin: cfg.IntervalMin,
		Roles:       make(map[string]NodeMeshConfig, len(cfg.Roles)),
	}
	if out.IntervalMin <= 0 {
		out.IntervalMin = meshDefaultIntervalMin
	} else if out.IntervalMin < meshMinIntervalMin {
		out.IntervalMin = meshMinIntervalMin
	} else if out.IntervalMin > meshMaxIntervalMin {
		out.IntervalMin = meshMaxIntervalMin
	}
	for id, nc := range cfg.Roles {
		if strings.TrimSpace(id) == "" {
			continue
		}
		role := strings.TrimSpace(nc.Role)
		if !isValidTopoRole(role) {
			role = TopoRoleIsolated
		}
		meshOptIn := nc.Mesh && role == TopoRoleOverseasExit
		out.Roles[id] = NodeMeshConfig{Role: role, Mesh: meshOptIn}
	}
	return out
}

func (mm *meshManager) configPath() string {
	if mm == nil || mm.sm == nil || mm.sm.hub == nil {
		return ""
	}
	dataDir := mm.sm.hub.DataDir()
	if dataDir == "" {
		return ""
	}
	return filepath.Join(dataDir, "mesh_config.json")
}

// loadConfig loads mesh_config.json if present; missing file is safe and uses defaults.
func (mm *meshManager) loadConfig() error {
	path := mm.configPath()
	if path == "" {
		return nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	var cfg MeshConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return err
	}
	mm.mu.Lock()
	mm.config = normalizeMeshConfig(cfg)
	mm.mu.Unlock()
	return nil
}

// saveConfigAtomically writes mesh_config.json via temp file + rename.
func (mm *meshManager) saveConfigAtomically(cfg MeshConfig) error {
	path := mm.configPath()
	if path == "" {
		return nil
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmpPath := path + ".tmp"
	if err := os.WriteFile(tmpPath, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmpPath, path)
}

func (mm *meshManager) roleForLocked(systemID string) NodeMeshConfig {
	if nc, ok := mm.config.Roles[systemID]; ok {
		return nc
	}
	return NodeMeshConfig{Role: TopoRoleIsolated, Mesh: false}
}

// canProbe enforces the strict topology Policy Gate for both scheduled mesh
// probes (isMesh=true) and on-demand probes (isMesh=false).
func (mm *meshManager) canProbe(srcID, dstID string, isMesh bool) error {
	if srcID == "" || dstID == "" || srcID == dstID {
		return fmt.Errorf("%w: invalid source or destination system", ErrProbeForbidden)
	}

	mm.mu.RLock()
	src := mm.roleForLocked(srcID)
	dst := mm.roleForLocked(dstID)
	mm.mu.RUnlock()

	if src.Role == TopoRoleIsolated || dst.Role == TopoRoleIsolated {
		return fmt.Errorf("%w: probing is denied for isolated nodes", ErrProbeForbidden)
	}

	if isMesh {
		if src.Role != TopoRoleOverseasExit || !src.Mesh || dst.Role != TopoRoleOverseasExit || !dst.Mesh {
			return fmt.Errorf("%w: mesh weaving is restricted strictly to enabled overseas_exit nodes", ErrProbeForbidden)
		}
		return nil
	}

	switch src.Role {
	case TopoRoleCNEdge:
		if dst.Role != TopoRoleRelayShield {
			return fmt.Errorf("%w: cn_edge nodes may only probe relay_shield nodes", ErrProbeForbidden)
		}
		if !mm.sm.hasActivePeerLink(srcID, dstID) {
			return fmt.Errorf("%w: cn_edge nodes may only probe active observed peer links", ErrProbeForbidden)
		}
		return nil

	case TopoRoleOverseasExit:
		if dst.Role == TopoRoleCNEdge {
			return fmt.Errorf("%w: overseas_exit nodes cannot probe cn_edge nodes", ErrProbeForbidden)
		}
		return nil

	case TopoRoleRelayShield:
		if dst.Role == TopoRoleOverseasExit || mm.sm.hasActivePeerLink(srcID, dstID) {
			return nil
		}
		return fmt.Errorf("%w: relay_shield nodes may only probe active peers or overseas_exit nodes", ErrProbeForbidden)

	default:
		return fmt.Errorf("%w: unknown node role", ErrProbeForbidden)
	}
}

// removeSystem prunes cached links and cooldowns involving a removed system.
func (mm *meshManager) removeSystem(systemID string) {
	if mm == nil || systemID == "" {
		return
	}
	mm.mu.Lock()
	for k, link := range mm.links {
		if link.From == systemID || link.To == systemID {
			delete(mm.links, k)
		}
	}
	prefix := systemID + "|"
	suffix := "|" + systemID
	for k := range mm.cooldowns {
		if strings.HasPrefix(k, prefix) || strings.HasSuffix(k, suffix) {
			delete(mm.cooldowns, k)
		}
	}
	mm.mu.Unlock()
}

// start launches the background Overseas Mesh Scheduler respecting ctx.Done().
func (mm *meshManager) start(ctx context.Context) {
	if mm == nil || ctx == nil {
		return
	}
	go func() {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				mm.runMeshTick(ctx)
			}
		}
	}()
}

// runMeshTick schedules staggered pairwise probes strictly among online
// overseas_exit nodes with Mesh==true. At most one due probe is dispatched per
// source node per tick, preventing bursts and enforcing max 1 active probe per node.
func (mm *meshManager) runMeshTick(ctx context.Context) {
	if mm == nil || mm.sm == nil || mm.sm.systems == nil {
		return
	}

	mm.mu.RLock()
	enabled := mm.config.Enabled
	intervalMin := mm.config.IntervalMin
	roles := make(map[string]NodeMeshConfig, len(mm.config.Roles))
	for k, v := range mm.config.Roles {
		roles[k] = v
	}
	mm.mu.RUnlock()

	if !enabled {
		return
	}
	if intervalMin < meshMinIntervalMin {
		intervalMin = meshMinIntervalMin
	}
	intervalDur := time.Duration(intervalMin) * time.Minute

	all := mm.sm.systems.GetAll()
	meshNodes := make([]string, 0, len(all))
	for id, sys := range all {
		if sys == nil || sys.GetStatus() != up {
			continue
		}
		if nc, ok := roles[id]; ok && nc.Role == TopoRoleOverseasExit && nc.Mesh {
			meshNodes = append(meshNodes, id)
		}
	}
	if len(meshNodes) < 2 {
		return
	}
	sort.Strings(meshNodes)

	now := time.Now()
	type pair struct{ src, dst string }
	var due []pair

	mm.mu.RLock()
	for i, srcID := range meshNodes {
		if _, busy := mm.inFlight[srcID]; busy {
			continue
		}
		targets := selectMeshTargets(meshNodes, i)
		for _, dstID := range targets {
			link, exists := mm.links[meshLinkKey(srcID, dstID)]
			if exists && now.Sub(time.UnixMilli(link.UpdatedAt)) < intervalDur {
				continue
			}
			due = append(due, pair{src: srcID, dst: dstID})
			break // stagger: at most 1 probe per source node per tick
		}
	}
	mm.mu.RUnlock()

	if len(due) == 0 {
		return
	}

	// Spread probes across the tick window with gentle staggering
	stagger := time.Second
	if len(due) > 10 {
		stagger = 500 * time.Millisecond
	}
	for idx, p := range due {
		if idx > 0 && !waitForContext(ctx, stagger) {
			return
		}
		go func(srcID, dstID string) {
			probeCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
			defer cancel()
			_, _ = mm.executeProbe(probeCtx, srcID, dstID, true, true)
		}(p.src, p.dst)
	}
}

// selectMeshTargets returns all other mesh nodes when <= 12, or 6 deterministic
// peers when > 12 to prevent O(N^2) probe explosion.
func selectMeshTargets(sortedNodes []string, srcIdx int) []string {
	n := len(sortedNodes)
	if n <= 1 {
		return nil
	}
	if n <= meshMaxDenseNodes {
		targets := make([]string, 0, n-1)
		for i, id := range sortedNodes {
			if i != srcIdx {
				targets = append(targets, id)
			}
		}
		return targets
	}
	targets := make([]string, 0, meshSparsePeerCap)
	for offset := 1; offset <= meshSparsePeerCap; offset++ {
		targets = append(targets, sortedNodes[(srcIdx+offset)%n])
	}
	return targets
}

// resolveProbeTarget resolves the destination system's public IP and probe port.
func (mm *meshManager) resolveProbeTarget(ctx context.Context, dstSys *System) (netip.Addr, uint16, error) {
	port := uint16(443)
	if p, err := strconv.Atoi(strings.TrimSpace(dstSys.Port)); err == nil && p > 0 && p <= 65535 && p != beszelDefaultAgentPort {
		port = uint16(p)
	}

	// 1. Check literal IP or cached/live DNS from System.Host
	addr, domain := parseHost(dstSys.Host)
	if addr.IsValid() && isIndexableAgentIP(addr) {
		return addr, port, nil
	}
	if domain != "" && mm.sm.peers != nil {
		if resolved, ok := mm.sm.peers.resolveDomainPublicIP(ctx, domain); ok {
			return resolved, port, nil
		}
	}

	// 2. Fall back to agent-reported global unicast HostIPs
	if mm.sm.peers != nil {
		if resolved, ok := mm.sm.peers.getAgentPublicIP(dstSys.Id); ok {
			return resolved, port, nil
		}
	}

	return netip.Addr{}, 0, errors.New("could not resolve public target IP for destination system")
}

// executeProbe validates policy, acquires per-node lock, dispatches ProbePath to
// the source agent, enriches hops offline, and stores the MeshLink result.
func (mm *meshManager) executeProbe(ctx context.Context, srcID, dstID string, isMesh, force bool) (MeshLink, error) {
	if err := mm.canProbe(srcID, dstID, isMesh); err != nil {
		return MeshLink{}, err
	}

	srcSys, err := mm.sm.GetSystem(srcID)
	if err != nil || srcSys == nil {
		return MeshLink{}, ErrProbeNotFound
	}
	dstSys, err := mm.sm.GetSystem(dstID)
	if err != nil || dstSys == nil {
		return MeshLink{}, ErrProbeNotFound
	}

	key := meshLinkKey(srcID, dstID)
	now := time.Now()

	mm.mu.Lock()
	if !isMesh {
		if lastAt, ok := mm.cooldowns[key]; ok && now.Sub(lastAt) < meshProbeCooldown {
			if !force {
				if cached, hasLink := mm.links[key]; hasLink {
					mm.mu.Unlock()
					return cached, nil
				}
			}
			mm.mu.Unlock()
			return MeshLink{}, ErrProbeCooldown
		}
	}
	if _, busy := mm.inFlight[srcID]; busy {
		mm.mu.Unlock()
		return MeshLink{}, ErrProbeBusy
	}
	mm.inFlight[srcID] = struct{}{}
	mm.mu.Unlock()

	defer func() {
		mm.mu.Lock()
		delete(mm.inFlight, srcID)
		mm.mu.Unlock()
	}()

	targetIP, targetPort, err := mm.resolveProbeTarget(ctx, dstSys)
	if err != nil {
		return MeshLink{}, err
	}

	req := common.ProbePathRequest{
		TargetIP:   targetIP.String(),
		TargetPort: targetPort,
		Mode:       "auto",
		MaxHops:    24,
		TimeoutMs:  1500,
	}

	rawRes, err := srcSys.ProbePathFromAgent(ctx, req)
	if err != nil {
		return MeshLink{}, err
	}

	resolvedHops := mm.resolver.resolveHops(ctx, rawRes.Hops)
	link := MeshLink{
		From:      srcID,
		To:        dstID,
		RttUs:     int64(rawRes.TotalRttUs),
		Loss:      computeProbeLoss(rawRes.Reached, resolvedHops),
		Reached:   rawRes.Reached,
		Mode:      rawRes.ModeUsed,
		UpdatedAt: time.Now().UnixMilli(),
		Corridor:  detectProbeCorridor(resolvedHops),
		Hops:      resolvedHops,
	}

	mm.mu.Lock()
	mm.links[key] = link
	if !isMesh {
		mm.cooldowns[key] = time.Now()
	}
	mm.mu.Unlock()

	return link, nil
}

func computeProbeLoss(reached bool, hops []ResolvedHop) float64 {
	if !reached {
		return 100
	}
	if len(hops) == 0 {
		return 0
	}
	lost := 0
	for _, h := range hops {
		if h.Loss {
			lost++
		}
	}
	if lost == 0 {
		return 0
	}
	return math.Round(float64(lost)*1000/float64(len(hops))) / 10
}

func detectProbeCorridor(hops []ResolvedHop) string {
	var fallbackBackbone string
	for _, h := range hops {
		switch h.Backbone {
		case "CN2", "CUII", "CMIN2":
			return h.Backbone
		case "":
		default:
			if fallbackBackbone == "" {
				fallbackBackbone = h.Backbone
			}
		}
	}
	if fallbackBackbone != "" {
		return fallbackBackbone
	}
	for _, h := range hops {
		if h.Org != "" {
			return h.Org
		}
	}
	return ""
}

// GetMeshSnapshot returns the current mesh configuration and cached links
// strictly filtered to systems authorized for user (both from and to).
func (sm *SystemManager) GetMeshSnapshot(user *core.Record) MeshSnapshot {
	if sm == nil || sm.mesh == nil || user == nil {
		return MeshSnapshot{
			IntervalMin: meshDefaultIntervalMin,
			Roles:       map[string]NodeMeshConfig{},
			Links:       []MeshLink{},
		}
	}

	allowed, allowAll := sm.authorizedSystemIDs(user)
	if !allowAll && len(allowed) == 0 {
		return MeshSnapshot{
			IntervalMin: meshDefaultIntervalMin,
			Roles:       map[string]NodeMeshConfig{},
			Links:       []MeshLink{},
		}
	}

	sm.mesh.mu.RLock()
	defer sm.mesh.mu.RUnlock()

	roles := make(map[string]NodeMeshConfig, len(sm.mesh.config.Roles))
	for id, nc := range sm.mesh.config.Roles {
		if allowAll {
			roles[id] = nc
		} else if _, ok := allowed[id]; ok {
			roles[id] = nc
		}
	}

	links := make([]MeshLink, 0, len(sm.mesh.links))
	for _, link := range sm.mesh.links {
		if !allowAll {
			if _, ok := allowed[link.From]; !ok {
				continue
			}
			if _, ok := allowed[link.To]; !ok {
				continue
			}
		}
		links = append(links, link)
	}
	sort.Slice(links, func(i, j int) bool {
		if links[i].From != links[j].From {
			return links[i].From < links[j].From
		}
		return links[i].To < links[j].To
	})

	return MeshSnapshot{
		Enabled:     sm.mesh.config.Enabled,
		IntervalMin: sm.mesh.config.IntervalMin,
		Roles:       roles,
		Links:       links,
	}
}

// UpdateMeshConfig validates and atomically persists mesh configuration,
// scoping role mutations strictly to systems authorized for user.
func (sm *SystemManager) UpdateMeshConfig(user *core.Record, incoming MeshConfig) (MeshConfig, error) {
	if sm == nil || sm.mesh == nil || user == nil {
		return MeshConfig{}, errors.New("mesh manager unavailable")
	}

	allowed, allowAll := sm.authorizedSystemIDs(user)
	if !allowAll && len(allowed) == 0 {
		return MeshConfig{}, ErrProbeForbidden
	}

	for _, nc := range incoming.Roles {
		if nc.Role != "" && !isValidTopoRole(nc.Role) {
			return MeshConfig{}, fmt.Errorf("invalid topology role: %q", nc.Role)
		}
	}

	sm.mesh.mu.Lock()
	enabled := sm.mesh.config.Enabled
	intervalMin := sm.mesh.config.IntervalMin
	if allowAll {
		enabled = incoming.Enabled
		intervalMin = incoming.IntervalMin
	}
	merged := MeshConfig{
		Enabled:     enabled,
		IntervalMin: intervalMin,
		Roles:       make(map[string]NodeMeshConfig, len(sm.mesh.config.Roles)+len(incoming.Roles)),
	}
	// Preserve existing roles for systems the caller is not authorized to modify.
	if !allowAll {
		for id, nc := range sm.mesh.config.Roles {
			if _, ok := allowed[id]; !ok {
				merged.Roles[id] = nc
			}
		}
	}
	for id, nc := range incoming.Roles {
		if !allowAll {
			if _, ok := allowed[id]; !ok {
				continue
			}
		}
		merged.Roles[id] = nc
	}

	normalized := normalizeMeshConfig(merged)
	if err := sm.mesh.saveConfigAtomically(normalized); err != nil {
		sm.mesh.mu.Unlock()
		return MeshConfig{}, err
	}
	sm.mesh.config = normalized
	sm.mesh.mu.Unlock()

	// Return config filtered to authorized systems
	out := MeshConfig{
		Enabled:     normalized.Enabled,
		IntervalMin: normalized.IntervalMin,
		Roles:       make(map[string]NodeMeshConfig, len(normalized.Roles)),
	}
	for id, nc := range normalized.Roles {
		if allowAll {
			out.Roles[id] = nc
		} else if _, ok := allowed[id]; ok {
			out.Roles[id] = nc
		}
	}
	return out, nil
}

// ProbePath runs an authorized, policy-gated on-demand path probe from fromID to toID.
func (sm *SystemManager) ProbePath(ctx context.Context, user *core.Record, fromID, toID string, force bool) (MeshLink, error) {
	if sm == nil || sm.mesh == nil || user == nil {
		return MeshLink{}, ErrProbeNotFound
	}
	allowed, allowAll := sm.authorizedSystemIDs(user)
	if !allowAll {
		if _, ok := allowed[fromID]; !ok {
			return MeshLink{}, ErrProbeNotFound
		}
		if _, ok := allowed[toID]; !ok {
			return MeshLink{}, ErrProbeNotFound
		}
	}
	return sm.mesh.executeProbe(ctx, fromID, toID, false, force)
}
