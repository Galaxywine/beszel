package systems

import (
	"context"
	"encoding/json"
	"net"
	"net/netip"
	"sort"
	"strings"
	"sync"
	"time"

	"ganigeorgiev.com/pocketbase/pocketbase/core"
	"github.com/henrygd/beszel/internal/common"
	"github.com/henrygd/beszel/internal/entities/system"
	"github.com/henrygd/beszel/internal/hub/utils"
)

const (
	dnsPositiveTTL     = 10 * time.Minute
	dnsNegativeTTL     = 2 * time.Minute
	dnsLookupTimeout   = 2 * time.Second
	maxAgentHostIPs    = 32
	maxDNSCacheEntries = 1024
	livePeersTimeout   = 4 * time.Second
	livePeersCacheTTL  = 2 * time.Second
)

var (
	peerPrefixBenchmark = netip.MustParsePrefix("198.18.0.0/15") // Clash/Mihomo Fake-IP range
	peerPrefixCGNAT     = netip.MustParsePrefix("100.64.0.0/10") // Carrier-grade NAT
)

type dnsCacheEntry struct {
	addrs     []netip.Addr
	expiresAt time.Time
}

// peerMatcher maintains a thread-safe live whitelist index mapping monitored
// systems' IPs (from panel Host fields, cached DNS lookups, and agent-reported
// global unicast HostIPs) to unique system IDs.
type peerMatcher struct {
	mu           sync.RWMutex
	agentHostIPs map[string][]netip.Addr
	dnsCache     map[string]dnsCacheEntry
	dnsInFlight  map[string]struct{}
	activePeers  map[string]map[string]struct{}
	lookupNetIP  func(ctx context.Context, network, host string) ([]netip.Addr, error)
	now          func() time.Time
	syncDNS      bool // false in production (non-blocking async refresh); tests may enable for determinism
}

func newPeerMatcher() *peerMatcher {
	return &peerMatcher{
		agentHostIPs: make(map[string][]netip.Addr),
		dnsCache:     make(map[string]dnsCacheEntry),
		dnsInFlight:  make(map[string]struct{}),
		activePeers:  make(map[string]map[string]struct{}),
		lookupNetIP:  net.DefaultResolver.LookupNetIP,
		now:          time.Now,
	}
}

// removeSystem clears any agent-reported HostIPs cached for a removed system.
func (pm *peerMatcher) removeSystem(systemID string) {
	if pm == nil || systemID == "" {
		return
	}
	pm.mu.Lock()
	delete(pm.agentHostIPs, systemID)
	delete(pm.activePeers, systemID)
	for _, peers := range pm.activePeers {
		delete(peers, systemID)
	}
	pm.mu.Unlock()
}

// hasActivePeer reports whether dstID is currently observed in srcID's active peer links.
func (pm *peerMatcher) hasActivePeer(srcID, dstID string) bool {
	if pm == nil || srcID == "" || dstID == "" {
		return false
	}
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	if peers, ok := pm.activePeers[srcID]; ok {
		_, exists := peers[dstID]
		return exists
	}
	return false
}

// hasActivePeerLink reports whether dstID is currently observed in srcID's active peer links.
func (sm *SystemManager) hasActivePeerLink(srcID, dstID string) bool {
	if sm == nil || sm.peers == nil {
		return false
	}
	return sm.peers.hasActivePeer(srcID, dstID)
}

// getAgentPublicIP returns a public global unicast IP reported by systemID's agent,
// preferring IPv4 over IPv6 for traceroute compatibility.
func (pm *peerMatcher) getAgentPublicIP(systemID string) (netip.Addr, bool) {
	if pm == nil || systemID == "" {
		return netip.Addr{}, false
	}
	pm.mu.RLock()
	addrs := pm.agentHostIPs[systemID]
	pm.mu.RUnlock()
	return pickPreferredPublicIP(addrs)
}

// resolveDomainPublicIP resolves a domain's public global unicast IP from the DNS
// cache, performing a bounded synchronous lookup if not yet cached without
// mutating async dnsInFlight entries owned by resolve().
func (pm *peerMatcher) resolveDomainPublicIP(ctx context.Context, domain string) (netip.Addr, bool) {
	if pm == nil || domain == "" {
		return netip.Addr{}, false
	}
	now := pm.now()
	pm.mu.RLock()
	entry, cached := pm.dnsCache[domain]
	pm.mu.RUnlock()
	if cached && now.Before(entry.expiresAt) {
		return pickPreferredPublicIP(entry.addrs)
	}

	if ctx == nil {
		ctx = context.Background()
	}
	lookupCtx, cancel := context.WithTimeout(ctx, dnsLookupTimeout)
	addrs, err := pm.lookupNetIP(lookupCtx, "ip", domain)
	cancel()

	var valid []netip.Addr
	if err == nil && len(addrs) > 0 {
		seen := make(map[netip.Addr]struct{}, len(addrs))
		for _, a := range addrs {
			a = a.WithZone("").Unmap()
			if !isIndexableHostAddr(a) {
				continue
			}
			if _, exists := seen[a]; !exists {
				seen[a] = struct{}{}
				valid = append(valid, a)
			}
		}
	}

	ttl := dnsNegativeTTL
	if err == nil && len(valid) > 0 {
		ttl = dnsPositiveTTL
	}

	now = pm.now()
	pm.mu.Lock()
	if len(pm.dnsCache) >= maxDNSCacheEntries {
		for k, v := range pm.dnsCache {
			if !now.Before(v.expiresAt) {
				delete(pm.dnsCache, k)
			}
		}
		if len(pm.dnsCache) >= maxDNSCacheEntries {
			clear(pm.dnsCache)
		}
	}
	pm.dnsCache[domain] = dnsCacheEntry{
		addrs:     valid,
		expiresAt: now.Add(ttl),
	}
	pm.mu.Unlock()

	return pickPreferredPublicIP(valid)
}

func pickPreferredPublicIP(addrs []netip.Addr) (netip.Addr, bool) {
	var fallback netip.Addr
	for _, a := range addrs {
		a = a.WithZone("").Unmap()
		if !isIndexableAgentIP(a) {
			continue
		}
		if a.Is4() {
			return a, true
		}
		if !fallback.IsValid() {
			fallback = a
		}
	}
	return fallback, fallback.IsValid()
}

// resolvePeerLinks updates systemID's HostIPs in the whitelist index, matches
// RawPeers strictly against other monitored systems, populates info.PeerLinks,
// and unconditionally clears transit-only info.HostIPs and info.RawPeers.
func (sm *SystemManager) resolvePeerLinks(systemID string, info *system.Info) {
	if info == nil {
		return
	}
	hostIPs := info.HostIPs
	rawPeers := info.RawPeers

	// Always clear transit-only raw IP fields and reset PeerLinks before returning
	// so external IPs are never persisted to PocketBase or sent to the UI.
	info.HostIPs = nil
	info.RawPeers = nil
	info.PeerLinks = nil

	if sm == nil || sm.peers == nil {
		return
	}

	var hosts map[string]string
	if sm.systems != nil {
		all := sm.systems.GetAll()
		hosts = make(map[string]string, len(all))
		for id, sys := range all {
			if sys != nil {
				hosts[id] = sys.Host
			}
		}
	}

	info.PeerLinks = sm.peers.resolve(sm.ctx, systemID, hostIPs, rawPeers, hosts)
}

// LivePeerSnapshot holds the live in-memory peer link and bandwidth snapshot for one system.
type LivePeerSnapshot struct {
	PeerLinks []system.PeerLink `json:"pl,omitempty"`
	Bandwidth uint64            `json:"bb"`
}

type livePeersFlight struct {
	done chan struct{}
	data map[string]LivePeerSnapshot
}

type livePeersCache struct {
	mu        sync.Mutex
	data      map[string]LivePeerSnapshot
	expiresAt time.Time
	inFlight  *livePeersFlight
}

// authorizedSystemIDs resolves the set of system IDs accessible to user in a single query.
// Returns (nil, true) when the user can access all systems (superuser or SHARE_ALL_SYSTEMS=true).
func (sm *SystemManager) authorizedSystemIDs(user *core.Record) (map[string]struct{}, bool) {
	if user == nil {
		return nil, false
	}
	if user.IsSuperuser() {
		return nil, true
	}
	if shareAll, _ := utils.GetEnv("SHARE_ALL_SYSTEMS"); shareAll == "true" {
		return nil, true
	}
	if sm.hub == nil {
		return nil, false
	}
	var rows []struct {
		ID    string `db:"id"`
		Users string `db:"users"`
	}
	if err := sm.hub.DB().NewQuery("SELECT id, users FROM systems").All(&rows); err != nil {
		return nil, false
	}
	allowed := make(map[string]struct{}, len(rows))
	for _, row := range rows {
		if row.Users == "" {
			continue
		}
		var userIDs []string
		if err := json.Unmarshal([]byte(row.Users), &userIDs); err == nil {
			for _, uid := range userIDs {
				if uid == user.Id {
					allowed[row.ID] = struct{}{}
					break
				}
			}
		} else if strings.Contains(row.Users, user.Id) {
			allowed[row.ID] = struct{}{}
		}
	}
	return allowed, false
}

// FetchLivePeers polls accessible online systems concurrently in memory (zero DB writes)
// to power on-demand high-frequency world map link updates. Multiple concurrent callers
// share a single in-flight upstream poll burst and a short-TTL (2s) cached snapshot.
func (sm *SystemManager) FetchLivePeers(ctx context.Context, user *core.Record) map[string]LivePeerSnapshot {
	if sm == nil || sm.systems == nil || user == nil {
		return map[string]LivePeerSnapshot{}
	}

	allowed, allowAll := sm.authorizedSystemIDs(user)
	if !allowAll && len(allowed) == 0 {
		return map[string]LivePeerSnapshot{}
	}

	raw := sm.getLivePeersSnapshot(ctx)
	if len(raw) == 0 {
		return map[string]LivePeerSnapshot{}
	}

	out := make(map[string]LivePeerSnapshot, len(raw))
	for sysID, snap := range raw {
		if !allowAll {
			if _, ok := allowed[sysID]; !ok {
				continue
			}
			if len(snap.PeerLinks) > 0 {
				var filtered []system.PeerLink
				for _, link := range snap.PeerLinks {
					if _, ok := allowed[link.SystemID]; ok {
						filtered = append(filtered, link)
					}
				}
				snap.PeerLinks = filtered
			}
		}
		out[sysID] = snap
	}
	return out
}

func (sm *SystemManager) getLivePeersSnapshot(ctx context.Context) map[string]LivePeerSnapshot {
	now := time.Now()
	sm.livePeers.mu.Lock()
	if sm.livePeers.data != nil && now.Before(sm.livePeers.expiresAt) {
		cached := sm.livePeers.data
		sm.livePeers.mu.Unlock()
		return cached
	}
	if flight := sm.livePeers.inFlight; flight != nil {
		sm.livePeers.mu.Unlock()
		select {
		case <-flight.done:
			return flight.data
		case <-ctx.Done():
			return nil
		}
	}
	flight := &livePeersFlight{done: make(chan struct{})}
	sm.livePeers.inFlight = flight
	sm.livePeers.mu.Unlock()

	parentCtx := sm.ctx
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	go func() {
		pollCtx, cancel := context.WithTimeout(parentCtx, livePeersTimeout)
		defer cancel()
		data := sm.pollAllOnlineLivePeers(pollCtx)

		sm.livePeers.mu.Lock()
		sm.livePeers.data = data
		sm.livePeers.expiresAt = time.Now().Add(livePeersCacheTTL)
		sm.livePeers.inFlight = nil
		flight.data = data
		close(flight.done)
		sm.livePeers.mu.Unlock()
	}()

	select {
	case <-flight.done:
		return flight.data
	case <-ctx.Done():
		return nil
	}
}

func (sm *SystemManager) pollAllOnlineLivePeers(pollCtx context.Context) map[string]LivePeerSnapshot {
	all := sm.systems.GetAll()
	targets := make([]*System, 0, len(all))
	for _, sys := range all {
		if sys == nil || sys.GetStatus() != up {
			continue
		}
		targets = append(targets, sys)
	}
	if len(targets) == 0 {
		return map[string]LivePeerSnapshot{}
	}

	results := make(map[string]LivePeerSnapshot, len(targets))
	var mu sync.Mutex

	jobs := make(chan *System, len(targets))
	for _, sys := range targets {
		jobs <- sys
	}
	close(jobs)

	workers := min(12, len(targets))
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-pollCtx.Done():
					return
				case s, ok := <-jobs:
					if !ok {
						return
					}
					if pollCtx.Err() != nil {
						return
					}
					data, err := s.fetchLiveDataFromAgent(pollCtx, common.DataRequestOptions{CacheTimeMs: 3000})
					if err != nil || data == nil {
						continue
					}
					migrateDeprecatedFields(data, false)
					sm.resolvePeerLinks(s.Id, &data.Info)

					mu.Lock()
					results[s.Id] = LivePeerSnapshot{
						PeerLinks: data.Info.PeerLinks,
						Bandwidth: data.Info.BandwidthBytes,
					}
					mu.Unlock()
				}
			}
		}()
	}
	wg.Wait()
	return results
}

func (pm *peerMatcher) resolve(
	ctx context.Context,
	systemID string,
	rawHostIPs []string,
	rawPeers []system.RawPeer,
	systemHosts map[string]string,
) []system.PeerLink {
	parsedHostIPs := parseAgentHostIPs(rawHostIPs)

	pm.mu.Lock()
	// Always replace this system's previous HostIPs so dynamic IPv6 rotations
	// never leave stale mappings behind, and never re-insert a removed system.
	if _, exists := systemHosts[systemID]; !exists || len(parsedHostIPs) == 0 {
		delete(pm.agentHostIPs, systemID)
	} else {
		pm.agentHostIPs[systemID] = parsedHostIPs
	}

	if len(rawPeers) == 0 {
		delete(pm.activePeers, systemID)
		pm.mu.Unlock()
		return nil
	}

	type literalHost struct {
		id   string
		addr netip.Addr
	}
	type domainHost struct {
		id     string
		domain string
	}

	literalHosts := make([]literalHost, 0, len(systemHosts))
	var domainHosts []domainHost
	for id, host := range systemHosts {
		addr, domain := parseHost(host)
		if addr.IsValid() {
			if isIndexableHostAddr(addr) {
				literalHosts = append(literalHosts, literalHost{id: id, addr: addr})
			}
		} else if domain != "" {
			domainHosts = append(domainHosts, domainHost{id: id, domain: domain})
		}
	}

	now := pm.now()
	var domainsToRefresh []string
	if len(domainHosts) > 0 {
		seenDomain := make(map[string]struct{}, len(domainHosts))
		for _, dh := range domainHosts {
			if _, ok := seenDomain[dh.domain]; ok {
				continue
			}
			seenDomain[dh.domain] = struct{}{}
			entry, cached := pm.dnsCache[dh.domain]
			if !cached || !now.Before(entry.expiresAt) {
				if _, busy := pm.dnsInFlight[dh.domain]; !busy {
					pm.dnsInFlight[dh.domain] = struct{}{}
					domainsToRefresh = append(domainsToRefresh, dh.domain)
				}
			}
		}
	}

	if pm.syncDNS && len(domainsToRefresh) > 0 {
		pm.mu.Unlock()
		pm.refreshDomains(ctx, domainsToRefresh)
		domainsToRefresh = nil
		pm.mu.Lock()
	}

	// Build live IP -> systemID index. Empty string marks an ambiguous IP
	// claimed by >1 distinct system, which is ignored during matching.
	ipIndex := make(map[netip.Addr]string, len(literalHosts)+len(pm.agentHostIPs)*2)
	for _, lh := range literalHosts {
		addIPMapping(ipIndex, lh.addr, lh.id)
	}
	for _, dh := range domainHosts {
		if entry, ok := pm.dnsCache[dh.domain]; ok {
			for _, addr := range entry.addrs {
				if isIndexableHostAddr(addr) {
					addIPMapping(ipIndex, addr, dh.id)
				}
			}
		}
	}
	for id, addrs := range pm.agentHostIPs {
		for _, addr := range addrs {
			addIPMapping(ipIndex, addr, id)
		}
	}
	pm.mu.Unlock()

	if len(domainsToRefresh) > 0 {
		go pm.refreshDomains(ctx, domainsToRefresh)
	}

	matched := make(map[string]system.PeerLink)
	for _, rp := range rawPeers {
		addr, err := netip.ParseAddr(strings.TrimSpace(rp.IP))
		if err != nil {
			continue
		}
		addr = addr.WithZone("").Unmap()
		targetID := ipIndex[addr]
		if targetID == "" || targetID == systemID {
			continue
		}
		if existing, ok := matched[targetID]; ok {
			if rp.Outbound {
				existing.Outbound = true
			}
			if rp.RttUs > 0 && (existing.RttUs == 0 || rp.RttUs < existing.RttUs) {
				existing.RttUs = rp.RttUs
			}
			existing.Bps += rp.Bps
			if rp.HasBps {
				existing.HasBps = true
			}
			matched[targetID] = existing
		} else {
			matched[targetID] = system.PeerLink{
				SystemID: targetID,
				RttUs:    rp.RttUs,
				Outbound: rp.Outbound,
				Bps:      rp.Bps,
				HasBps:   rp.HasBps,
			}
		}
	}

	if len(matched) == 0 {
		pm.mu.Lock()
		delete(pm.activePeers, systemID)
		pm.mu.Unlock()
		return nil
	}

	links := make([]system.PeerLink, 0, len(matched))
	activeSet := make(map[string]struct{}, len(matched))
	for _, link := range matched {
		links = append(links, link)
		activeSet[link.SystemID] = struct{}{}
	}
	sort.Slice(links, func(i, j int) bool {
		return links[i].SystemID < links[j].SystemID
	})
	pm.mu.Lock()
	pm.activePeers[systemID] = activeSet
	pm.mu.Unlock()
	return links
}

func (pm *peerMatcher) refreshDomains(parentCtx context.Context, domains []string) {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	defer func() {
		pm.mu.Lock()
		for _, d := range domains {
			delete(pm.dnsInFlight, d)
		}
		pm.mu.Unlock()
	}()

	for _, domain := range domains {
		if parentCtx.Err() != nil {
			return
		}
		lookupCtx, cancel := context.WithTimeout(parentCtx, dnsLookupTimeout)
		addrs, err := pm.lookupNetIP(lookupCtx, "ip", domain)
		cancel()

		var valid []netip.Addr
		if err == nil && len(addrs) > 0 {
			seen := make(map[netip.Addr]struct{}, len(addrs))
			for _, a := range addrs {
				a = a.WithZone("").Unmap()
				if !isIndexableHostAddr(a) {
					continue
				}
				if _, exists := seen[a]; !exists {
					seen[a] = struct{}{}
					valid = append(valid, a)
				}
			}
		}

		ttl := dnsNegativeTTL
		if err == nil && len(valid) > 0 {
			ttl = dnsPositiveTTL
		}

		now := pm.now()
		pm.mu.Lock()
		if len(pm.dnsCache) >= maxDNSCacheEntries {
			for k, v := range pm.dnsCache {
				if !now.Before(v.expiresAt) {
					delete(pm.dnsCache, k)
				}
			}
			if len(pm.dnsCache) >= maxDNSCacheEntries {
				clear(pm.dnsCache)
			}
		}
		pm.dnsCache[domain] = dnsCacheEntry{
			addrs:     valid,
			expiresAt: now.Add(ttl),
		}
		delete(pm.dnsInFlight, domain)
		pm.mu.Unlock()
	}
}

func addIPMapping(index map[netip.Addr]string, addr netip.Addr, systemID string) {
	if existing, ok := index[addr]; !ok {
		index[addr] = systemID
	} else if existing != systemID {
		// Ambiguous IP shared by >1 distinct system: drop it from matching.
		index[addr] = ""
	}
}

func parseAgentHostIPs(raw []string) []netip.Addr {
	if len(raw) == 0 {
		return nil
	}
	seen := make(map[netip.Addr]struct{}, len(raw))
	out := make([]netip.Addr, 0, min(len(raw), maxAgentHostIPs))
	for _, s := range raw {
		addr, err := netip.ParseAddr(strings.TrimSpace(s))
		if err != nil {
			continue
		}
		addr = addr.WithZone("").Unmap()
		if !isIndexableAgentIP(addr) {
			continue
		}
		if _, exists := seen[addr]; exists {
			continue
		}
		seen[addr] = struct{}{}
		out = append(out, addr)
		if len(out) >= maxAgentHostIPs {
			break
		}
	}
	return out
}

// parseHost parses a system's configured Host field into either a literal IP
// address or a normalized candidate domain name for DNS resolution.
func parseHost(raw string) (netip.Addr, string) {
	h := strings.TrimSpace(raw)
	if h == "" || strings.HasPrefix(h, "/") || strings.ContainsAny(h, " \t\r\n/\\") {
		return netip.Addr{}, ""
	}

	if strings.HasPrefix(h, "[") && strings.HasSuffix(h, "]") {
		if addr, err := netip.ParseAddr(h[1 : len(h)-1]); err == nil {
			return addr.WithZone("").Unmap(), ""
		}
	}

	if addr, err := netip.ParseAddr(h); err == nil {
		return addr.WithZone("").Unmap(), ""
	}

	if splitHost, _, err := net.SplitHostPort(h); err == nil {
		h = splitHost
		if addr, err := netip.ParseAddr(h); err == nil {
			return addr.WithZone("").Unmap(), ""
		}
	}

	domain := strings.ToLower(strings.TrimSuffix(h, "."))
	if domain == "" || domain == "localhost" || !strings.Contains(domain, ".") {
		return netip.Addr{}, ""
	}
	return netip.Addr{}, domain
}

// isIndexableHostAddr validates literal or DNS-resolved panel Host IPs.
// Private/WG/Tailscale IPs are permitted when explicitly configured in Host,
// while loopback, link-local, multicast, unspecified, and Fake-IP ranges are excluded.
func isIndexableHostAddr(addr netip.Addr) bool {
	if !addr.IsValid() || addr.IsUnspecified() || addr.IsLoopback() || addr.IsMulticast() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() {
		return false
	}
	if addr.Is4() && peerPrefixBenchmark.Contains(addr) {
		return false
	}
	return true
}

// isIndexableAgentIP strictly restricts agent-reported HostIPs to global
// unicast non-private, non-CGNAT, non-Fake-IP addresses.
func isIndexableAgentIP(addr netip.Addr) bool {
	if !addr.IsValid() || !addr.IsGlobalUnicast() || addr.IsPrivate() {
		return false
	}
	if addr.Is4() && (peerPrefixBenchmark.Contains(addr) || peerPrefixCGNAT.Contains(addr)) {
		return false
	}
	return true
}
