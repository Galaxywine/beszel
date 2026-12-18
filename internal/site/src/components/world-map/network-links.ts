import { SystemStatus } from "@/lib/enums"
import type { SystemLocation } from "@/lib/geo/resolve-location"
import type { LivePeerSnapshot } from "@/lib/stores"
import type { NetworkMonitorRecord, SystemRecord } from "@/types"

/**
 * Minimum combined/endpoint bandwidth (bytes/sec) to treat a static or monitor link as carrying active traffic.
 * ~30 KB/s filters out idle SSH/heartbeat/Beszel-agent background chatter.
 */
export const ACTIVE_TRAFFIC_BPS = 30_000

/**
 * Minimum measured per-peer TCP throughput (bytes/sec) to treat a passive link as carrying active traffic.
 * ~2 KB/s filters out idle TCP/SSH keepalives, probes, and 60s Beszel stats heartbeats.
 */
export const PASSIVE_ACTIVE_BPS = 2_000

/** localStorage key for user-configured static / WireGuard links */
export const STATIC_LINKS_STORAGE_KEY = "besz-map-static-links"

export type LinkSource = "passive" | "static" | "monitor"

export interface StaticLinkDef {
	id: string
	from: string
	to: string
	label?: string
}

export interface LocatedSystem {
	system: SystemRecord
	loc: SystemLocation
	x: number
	y: number
}

export interface SystemLink {
	id: string
	from: LocatedSystem
	to: LocatedSystem
	/** Highest-priority origin of this link */
	source: LinkSource
	/** Optional user label from static link configuration (e.g. "WG") */
	label?: string
	hasPassive: boolean
	hasStatic: boolean
	hasMonitor: boolean
	/** Kernel TCP RTT in microseconds if reported by passive peer link */
	kernelRttUs: number | null
	monitors: NetworkMonitorRecord[]
	/** Best (lowest positive) current response time in microseconds, or null if unavailable */
	latencyUs: number | null
	/** 1-hour average latency in microseconds, fallback when live res is 0 */
	avgLatencyUs: number | null
	/** Maximum 1h packet loss percentage across matched monitors */
	loss1h: number
	/** True when either endpoint is down or all matched monitors are currently failing */
	isDown: boolean
	/** Estimated active throughput (bytes/sec) relevant to this link */
	trafficBps: number
	/** True when trafficBps comes from kernel per-socket TCP byte deltas rather than endpoint NIC totals */
	hasMeasuredBps: boolean
	/** Whether the link is currently carrying active traffic */
	isActive: boolean
	/** Normalized intensity 0..1 based on log bandwidth (for glow & flow speed) */
	intensity: number
}

export interface ClusterLink {
	key: string
	fromClusterKey: string
	toClusterKey: string
	fromScreen: { x: number; y: number }
	toScreen: { x: number; y: number }
	fromGeo: { lat: number; lon: number }
	toGeo: { lat: number; lon: number }
	links: SystemLink[]
	source: LinkSource
	labels: string[]
	hasPassive: boolean
	hasStatic: boolean
	hasMonitor: boolean
	latencyUs: number | null
	loss1h: number
	isDown: boolean
	isActive: boolean
	trafficBps: number
	hasMeasuredBps: boolean
	intensity: number
}

const SOURCE_PRIORITY: Record<LinkSource, number> = {
	passive: 3,
	static: 2,
	monitor: 1,
}

function pairKey(a: string, b: string): string {
	return a < b ? `${a}|${b}` : `${b}|${a}`
}

/** Generate a lightweight unique ID for a new static link definition. */
export function createStaticLinkId(): string {
	if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
		return crypto.randomUUID()
	}
	return `sl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** Load static / WireGuard link definitions from localStorage safely. */
export function loadStaticLinks(): StaticLinkDef[] {
	if (typeof window === "undefined") return []
	try {
		const raw = window.localStorage.getItem(STATIC_LINKS_STORAGE_KEY)
		if (!raw) return []
		const parsed = JSON.parse(raw)
		if (!Array.isArray(parsed)) return []
		const seen = new Set<string>()
		const result: StaticLinkDef[] = []
		for (const item of parsed) {
			if (!item || typeof item !== "object") continue
			const from = typeof item.from === "string" ? item.from.trim() : ""
			const to = typeof item.to === "string" ? item.to.trim() : ""
			if (!from || !to || from === to) continue
			const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : createStaticLinkId()
			const pKey = pairKey(from, to)
			if (seen.has(pKey)) continue
			seen.add(pKey)
			const label = typeof item.label === "string" && item.label.trim() ? item.label.trim().slice(0, 24) : undefined
			result.push({ id, from, to, ...(label ? { label } : {}) })
		}
		return result
	} catch {
		return []
	}
}

/** Persist static / WireGuard link definitions to localStorage safely. */
export function saveStaticLinks(links: StaticLinkDef[]): void {
	if (typeof window === "undefined") return
	try {
		window.localStorage.setItem(STATIC_LINKS_STORAGE_KEY, JSON.stringify(links))
	} catch {
		// Ignore quota / privacy mode errors
	}
}

/**
 * Normalize a host or monitor target string to a bare lowercase hostname/IP
 * so `https://20.89.230.23:8090/foo`, `[2603:1040:601:b::296]:443`, and `20.89.230.23` all match.
 */
export function normalizeHostTarget(raw: string | undefined | null): string {
	if (!raw) return ""
	let s = raw.trim().toLowerCase()
	if (!s) return ""

	// Strip URL scheme if present
	const schemeIdx = s.indexOf("://")
	if (schemeIdx !== -1) {
		s = s.slice(schemeIdx + 3)
	}
	// Strip path / query / fragment
	const slashIdx = s.search(/[/?#]/)
	if (slashIdx !== -1) {
		s = s.slice(0, slashIdx)
	}
	// Strip userinfo if present
	const atIdx = s.lastIndexOf("@")
	if (atIdx !== -1) {
		s = s.slice(atIdx + 1)
	}

	// Bracketed IPv6: [2603:...]:443 or [2603:...]
	if (s.startsWith("[")) {
		const closeIdx = s.indexOf("]")
		if (closeIdx !== -1) {
			return s.slice(1, closeIdx)
		}
	}

	// Unbracketed IPv6 has >= 2 colons — keep as-is
	const firstColon = s.indexOf(":")
	const lastColon = s.lastIndexOf(":")
	if (firstColon !== -1 && firstColon === lastColon) {
		// IPv4 or hostname with :port
		s = s.slice(0, firstColon)
	}

	// Strip trailing DNS root dot
	if (s.endsWith(".")) {
		s = s.slice(0, -1)
	}
	return s
}

/** Extract current network throughput in bytes/sec from a SystemRecord. */
export function getSystemTrafficBps(s: SystemRecord, live?: LivePeerSnapshot): number {
	if (s.status !== SystemStatus.Up) return 0
	const bb = live?.bb !== undefined ? live.bb : s.info?.bb
	if (typeof bb === "number" && Number.isFinite(bb)) {
		return Math.max(0, bb)
	}
	if (typeof s.info?.b === "number" && Number.isFinite(s.info.b)) {
		return Math.max(0, s.info.b * 1_000_000)
	}
	return 0
}

/** Map bytes/sec to a smooth 0..1 visual intensity (log scale from 30 KB/s to 50 MB/s). */
function trafficIntensity(bps: number): number {
	if (bps < ACTIVE_TRAFFIC_BPS) return 0
	const minLog = Math.log10(ACTIVE_TRAFFIC_BPS)
	const maxLog = Math.log10(50_000_000) // 50 MB/s
	return Math.max(0.15, Math.min(1, (Math.log10(bps) - minLog) / (maxLog - minLog)))
}

/**
 * Map measured per-peer TCP bytes/sec to a smooth 0..1 visual intensity (log scale from 2 KB/s to 50 MB/s).
 */
function passiveIntensity(bps: number): number {
	if (bps < PASSIVE_ACTIVE_BPS) return 0
	const minLog = Math.log10(PASSIVE_ACTIVE_BPS)
	const maxLog = Math.log10(50_000_000) // 50 MB/s peak
	const norm = (Math.log10(bps) - minLog) / (maxLog - minLog)
	return Math.max(0.18, Math.min(1, 0.18 + norm * 0.82))
}

interface PassiveAccumulator {
	/** Canonical first endpoint (smaller system ID) */
	a: LocatedSystem
	/** Canonical second endpoint (larger system ID) */
	b: LocatedSystem
	aReported: boolean
	bReported: boolean
	aOutbound: boolean
	bOutbound: boolean
	kernelRttUs: number | null
	measuredBps: number
	hasMeasuredBps: boolean
}

interface MonitorAccumulator {
	from: LocatedSystem
	to: LocatedSystem
	monitors: NetworkMonitorRecord[]
}

/**
 * Build unified system-to-system links from three sources with priority:
 * 1. Passive live TCP peer links (`system.info.pl`) — highest priority, deduplicated reciprocally.
 * 2. Static / WireGuard manual links (`besz-map-static-links` in localStorage).
 * 3. Network Monitors (`monitors` matching another system's host or hostname).
 *
 * Overlapping pairs across sources are merged into a single deduplicated arc, enriching
 * passive/static links with monitor latency/loss and preserving static labels on live links.
 */
export function buildSystemLinks(
	pinned: LocatedSystem[],
	monitors: NetworkMonitorRecord[] = [],
	staticLinks: StaticLinkDef[] = [],
	livePeers?: Record<string, LivePeerSnapshot>
): SystemLink[] {
	if (pinned.length < 2) return []

	const byId = new Map<string, LocatedSystem>()
	const byHost = new Map<string, LocatedSystem>()
	const byHostname = new Map<string, LocatedSystem>()

	for (const p of pinned) {
		byId.set(p.system.id, p)
		const normHost = normalizeHostTarget(p.system.host)
		if (normHost && !byHost.has(normHost)) {
			byHost.set(normHost, p)
		}
		const normName = normalizeHostTarget(p.system.info?.h)
		if (normName && !byHostname.has(normName)) {
			byHostname.set(normName, p)
		}
	}

	// 1. Collect & reciprocally deduplicate passive live TCP links from online systems
	const passiveMap = new Map<string, PassiveAccumulator>()
	for (const p of pinned) {
		if (p.system.status !== SystemStatus.Up) continue
		const live = livePeers && Object.hasOwn(livePeers, p.system.id) ? livePeers[p.system.id] : undefined
		const peerLinks = live ? (live.pl ?? []) : p.system.info?.pl
		if (!Array.isArray(peerLinks) || !peerLinks.length) continue

		for (const pl of peerLinks) {
			if (!pl || typeof pl.id !== "string" || pl.id === p.system.id) continue
			const target = byId.get(pl.id)
			if (!target) continue

			const key = pairKey(p.system.id, target.system.id)
			const isFirst = p.system.id < target.system.id
			let acc = passiveMap.get(key)
			if (!acc) {
				acc = {
					a: isFirst ? p : target,
					b: isFirst ? target : p,
					aReported: false,
					bReported: false,
					aOutbound: false,
					bOutbound: false,
					kernelRttUs: null,
					measuredBps: 0,
					hasMeasuredBps: false,
				}
				passiveMap.set(key, acc)
			}

			if (isFirst) {
				acc.aReported = true
				if (pl.o) acc.aOutbound = true
			} else {
				acc.bReported = true
				if (pl.o) acc.bOutbound = true
			}

			if (typeof pl.r === "number" && Number.isFinite(pl.r) && pl.r > 0) {
				acc.kernelRttUs = acc.kernelRttUs === null ? pl.r : Math.min(acc.kernelRttUs, pl.r)
			}
			if (pl.bm) {
				acc.hasMeasuredBps = true
				if (typeof pl.b === "number" && Number.isFinite(pl.b) && pl.b > 0) {
					acc.measuredBps = Math.max(acc.measuredBps, pl.b)
				}
			}
		}
	}

	// 2. Collect static / WireGuard links
	const staticMap = new Map<string, { from: LocatedSystem; to: LocatedSystem; def: StaticLinkDef }>()
	for (const def of staticLinks) {
		if (!def || def.from === def.to) continue
		const from = byId.get(def.from)
		const to = byId.get(def.to)
		if (!from || !to) continue
		const key = pairKey(from.system.id, to.system.id)
		if (!staticMap.has(key)) {
			staticMap.set(key, { from, to, def })
		}
	}

	// 3. Collect Network Monitor links (deduplicated per system pair so opposite probes never stack)
	const monitorMap = new Map<string, MonitorAccumulator>()
	for (const m of monitors) {
		if (!m || !m.enabled) continue
		const from = byId.get(m.system)
		if (!from) continue

		const normTarget = normalizeHostTarget(m.target)
		if (!normTarget) continue

		const to = byHost.get(normTarget) ?? byHostname.get(normTarget)
		if (!to || to.system.id === from.system.id) continue

		const key = pairKey(from.system.id, to.system.id)
		let acc = monitorMap.get(key)
		if (!acc) {
			acc = { from, to, monitors: [] }
			monitorMap.set(key, acc)
		}
		acc.monitors.push(m)
	}

	// 4. Merge all unique system pairs by priority: passive > static > monitor
	const allKeys = new Set<string>([...passiveMap.keys(), ...staticMap.keys(), ...monitorMap.keys()])
	const links: SystemLink[] = []

	for (const key of allKeys) {
		const passive = passiveMap.get(key)
		const staticEntry = staticMap.get(key)
		const monEntry = monitorMap.get(key)

		const source: LinkSource = passive ? "passive" : staticEntry ? "static" : "monitor"

		let from: LocatedSystem
		let to: LocatedSystem
		if (passive) {
			// Prefer the initiator (`o=true`) as `from`. If only one side observed an inbound socket,
			// the remote peer initiated the connection.
			if (passive.aOutbound && !passive.bOutbound) {
				from = passive.a
				to = passive.b
			} else if (passive.bOutbound && !passive.aOutbound) {
				from = passive.b
				to = passive.a
			} else if (passive.aReported && !passive.bReported && !passive.aOutbound) {
				from = passive.b
				to = passive.a
			} else if (passive.bReported && !passive.aReported && !passive.bOutbound) {
				from = passive.a
				to = passive.b
			} else if (staticEntry) {
				from = staticEntry.from
				to = staticEntry.to
			} else {
				from = passive.a
				to = passive.b
			}
		} else if (staticEntry) {
			from = staticEntry.from
			to = staticEntry.to
		} else {
			from = monEntry!.from
			to = monEntry!.to
		}

		const monList = monEntry?.monitors ?? []
		const positiveRes = monList.map((m) => m.res).filter((r) => typeof r === "number" && r > 0)
		const positiveAvg = monList.map((m) => m.resAvg1h).filter((r) => typeof r === "number" && r > 0)
		const monitorLatencyUs = positiveRes.length ? Math.min(...positiveRes) : null
		const avgLatencyUs = positiveAvg.length ? Math.min(...positiveAvg) : null
		const loss1h = monList.length ? Math.max(0, ...monList.map((m) => (typeof m.loss1h === "number" ? m.loss1h : 0))) : 0

		const kernelRttUs = passive?.kernelRttUs ?? null
		const latencyUs = kernelRttUs ?? monitorLatencyUs

		const endpointDown = from.system.status === SystemStatus.Down || to.system.status === SystemStatus.Down
		const allProbesFailing =
			monList.length > 0 && monList.every((m) => (!m.res || m.res <= 0) && (m.loss1h ?? 0) >= 99)
		const monitorSourceUp = monEntry ? monEntry.from.system.status === SystemStatus.Up : false

		// Passive live TCP sockets stay up unless an endpoint itself is down
		const isDown = passive ? endpointDown : endpointDown || (monitorSourceUp && allProbesFailing)

		const fromLive = livePeers && Object.hasOwn(livePeers, from.system.id) ? livePeers[from.system.id] : undefined
		const toLive = livePeers && Object.hasOwn(livePeers, to.system.id) ? livePeers[to.system.id] : undefined
		const fromBps = getSystemTrafficBps(from.system, fromLive)
		const toBps = getSystemTrafficBps(to.system, toLive)
		// Peer-to-peer traffic can never exceed the lower of the two endpoints' total NIC bandwidth.
		const endpointMinBps = Math.min(fromBps, toBps)
		const hasMeasuredBps = Boolean(passive?.hasMeasuredBps)

		let trafficBps = 0
		let isActive = false
		if (!isDown) {
			if (passive) {
				trafficBps = hasMeasuredBps ? passive.measuredBps : endpointMinBps
				isActive = hasMeasuredBps ? trafficBps >= PASSIVE_ACTIVE_BPS : trafficBps >= ACTIVE_TRAFFIC_BPS
			} else if (staticEntry) {
				trafficBps = endpointMinBps
				isActive = trafficBps >= ACTIVE_TRAFFIC_BPS
			}
		}
		const intensity = !isActive ? 0 : hasMeasuredBps ? passiveIntensity(trafficBps) : trafficIntensity(trafficBps)

		const label = staticEntry?.def.label?.trim() || undefined

		links.push({
			id: `${from.system.id}->${to.system.id}`,
			from,
			to,
			source,
			label,
			hasPassive: Boolean(passive),
			hasStatic: Boolean(staticEntry),
			hasMonitor: monList.length > 0,
			kernelRttUs,
			monitors: monList,
			latencyUs,
			avgLatencyUs,
			loss1h,
			isDown,
			trafficBps,
			hasMeasuredBps,
			isActive,
			intensity,
		})
	}

	return links
}

/**
 * Backward-compatible helper that matches enabled Network Monitors to pairs of located systems.
 */
export function matchMonitorLinks(monitors: NetworkMonitorRecord[], pinned: LocatedSystem[]): SystemLink[] {
	return buildSystemLinks(pinned, monitors, [])
}

function compareLinkImportance(a: SystemLink, b: SystemLink): number {
	const srcDiff = SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source]
	if (srcDiff !== 0) return srcDiff
	if (a.isActive !== b.isActive) return a.isActive ? -1 : 1
	if (a.isDown !== b.isDown) return a.isDown ? -1 : 1
	return b.trafficBps - a.trafficBps
}

/**
 * Aggregate system-level links onto the current zoom level's clusters.
 * Intra-cluster links (e.g. two HK servers merged into one dot at zoom=1) are skipped
 * until the user zooms in enough to separate them.
 * Reciprocal cluster pairs are merged into a single arc oriented along the dominant link.
 */
export function aggregateLinksToClusters<
	TCluster extends { key: string; x: number; y: number; items: LocatedSystem[] },
>(systemLinks: SystemLink[], clusters: TCluster[]): ClusterLink[] {
	if (!systemLinks.length || clusters.length < 2) return []

	const systemToCluster = new Map<string, TCluster>()
	for (const c of clusters) {
		for (const item of c.items) {
			systemToCluster.set(item.system.id, c)
		}
	}

	const grouped = new Map<string, { links: SystemLink[]; clusters: Map<string, TCluster> }>()
	for (const link of systemLinks) {
		const fromC = systemToCluster.get(link.from.system.id)
		const toC = systemToCluster.get(link.to.system.id)
		if (!fromC || !toC || fromC.key === toC.key) continue

		const key = pairKey(fromC.key, toC.key)
		let entry = grouped.get(key)
		if (!entry) {
			entry = { links: [], clusters: new Map() }
			grouped.set(key, entry)
		}
		entry.links.push(link)
		entry.clusters.set(fromC.key, fromC)
		entry.clusters.set(toC.key, toC)
	}

	const result: ClusterLink[] = []
	for (const [, { links, clusters: clusterMap }] of grouped) {
		links.sort(compareLinkImportance)
		const primary = links[0]
		const fromC = systemToCluster.get(primary.from.system.id) ?? [...clusterMap.values()][0]
		const toC = systemToCluster.get(primary.to.system.id) ?? [...clusterMap.values()][1]
		if (!fromC || !toC) continue

		const avgGeo = (items: LocatedSystem[]) => ({
			lat: items.reduce((s, it) => s + it.loc.lat, 0) / items.length,
			lon: items.reduce((s, it) => s + it.loc.lon, 0) / items.length,
		})

		const validLatencies = links
			.map((l) => l.latencyUs ?? l.avgLatencyUs)
			.filter((v): v is number => v !== null && v > 0)
		const hasPassive = links.some((l) => l.hasPassive)
		const hasStatic = links.some((l) => l.hasStatic)
		const hasMonitor = links.some((l) => l.hasMonitor)
		const source: LinkSource = hasPassive ? "passive" : hasStatic ? "static" : "monitor"
		const labels = Array.from(new Set(links.map((l) => l.label).filter((v): v is string => Boolean(v))))

		const hasLiveActive = links.some((l) => l.isActive)
		const isDown = links.every((l) => l.isDown)
		const isActive = !isDown && hasLiveActive
		const measuredLinks = links.filter((l) => l.hasMeasuredBps)
		const hasMeasuredBps = measuredLinks.length > 0
		const trafficBps = hasMeasuredBps
			? Math.max(0, ...measuredLinks.map((l) => l.trafficBps))
			: Math.max(0, ...links.map((l) => l.trafficBps))
		const intensity = Math.max(0, ...links.map((l) => l.intensity))
		const loss1h = Math.max(0, ...links.map((l) => l.loss1h))

		result.push({
			key: pairKey(fromC.key, toC.key),
			fromClusterKey: fromC.key,
			toClusterKey: toC.key,
			fromScreen: { x: fromC.x, y: fromC.y },
			toScreen: { x: toC.x, y: toC.y },
			fromGeo: avgGeo(fromC.items),
			toGeo: avgGeo(toC.items),
			links,
			source,
			labels,
			hasPassive,
			hasStatic,
			hasMonitor,
			latencyUs: validLatencies.length ? Math.min(...validLatencies) : null,
			loss1h,
			isDown,
			isActive,
			trafficBps,
			hasMeasuredBps,
			intensity,
		})
	}

	return result
}
