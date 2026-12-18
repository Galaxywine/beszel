import "flag-icons/css/flag-icons.min.css"
import { useLingui } from "@lingui/react/macro"
import { useStore } from "@nanostores/react"
import { getPagePath } from "@nanostores/router"
import {
	ArrowRightIcon,
	ChevronRightIcon,
	Link2Icon,
	Loader2Icon,
	MinusIcon,
	NetworkIcon,
	PlusIcon,
	RadarIcon,
	RotateCcwIcon,
	Trash2Icon,
	XIcon,
	ZoomInIcon,
} from "lucide-react"
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { $router, navigate } from "@/components/router"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { pb } from "@/lib/api"
import { SystemStatus } from "@/lib/enums"
import { resolveSystemLocation, type SystemLocation } from "@/lib/geo/resolve-location"
import { $livePeers, $mapMode, $meshState, $systems, $userSettings } from "@/lib/stores"
import { useNetworkMonitors } from "@/lib/use-network-monitors"
import { cn, decimalString, formatBytes, formatMicroseconds } from "@/lib/utils"
import type { MeshLink, SystemRecord } from "@/types"
import {
	GHOST_BACKBONE_PATH,
	haversineKm,
	projectLatLon,
	routeCableBetween,
	type RoutedCable,
	type WorldMapData,
} from "./cable-routing"
import mapJson from "./map-data.json"
import { HopTraceSheet, MeshSettingsDialog, type ProbeErrorState } from "./mesh-dialogs"
import {
	findMeshLink,
	foldMeshLinksToClusters,
	type FoldedMeshClusterLink,
	getMeshRttTier,
	getValidHopCoords,
	isOverseasMeshNode,
	MESH_TIER_COLOR,
	upsertMeshLink,
} from "./mesh-utils"
import {
	aggregateLinksToClusters,
	buildSystemLinks,
	createStaticLinkId,
	loadStaticLinks,
	PASSIVE_ACTIVE_BPS,
	saveStaticLinks,
	type ClusterLink,
	type StaticLinkDef,
} from "./network-links"

const MAP_DATA = mapJson as unknown as WorldMapData
const { width: W, height: H, dotRadius: DOT_R, gridStepX: STEP_X, gridStepY: STEP_Y } = MAP_DATA
/** Right-padded SVG viewBox width so eastern Greenland joins seamlessly past x=145 without shifting pin projections. */
const VIEW_W = Math.max(W, MAP_DATA.viewWidth ?? 151)

/** Single compound SVG path for all precomputed Natural Earth land dots (fast 1-node DOM rendering). */
const BASE_DOTS_PATH = (() => {
	const r = DOT_R
	const d = Number((r * 2).toFixed(4))
	const parts: string[] = new Array(MAP_DATA.dots.length)
	for (let i = 0; i < MAP_DATA.dots.length; i++) {
		const [rawX, y] = MAP_DATA.dots[i]
		// Idempotent Greenland local seam fix: move eastern Greenland (lon ∈ [-30°, -11°], lat > 67°N -> x < 8 && y < 9.5)
		// to the right edge with exact hex-lattice phase continuity, keeping Iceland (y >= 11.1) untouched on the left.
		const row = Math.round(y / STEP_Y - 0.5)
		const x = rawX < 8 && y < 9.5 ? rawX + (row % 2 === 0 ? 153 : 152) * STEP_X : rawX
		parts[i] = `M${(x - r).toFixed(2)},${y.toFixed(2)}a${r},${r} 0 1,0 ${d},0a${r},${r} 0 1,0 -${d},0`
	}
	return parts.join("")
})()

const MIN_ZOOM = 1
const MAX_ZOOM = 8
/** Base clustering distance in SVG map units at zoom=1; shrinks proportionally as user zooms in */
const BASE_CLUSTER_DIST = 2.6

const COLORS = {
	up: "#22c55e",
	down: "#ef4444",
	mixed: "#f59e0b",
	paused: "#9ca3af",
	pending: "#eab308",
}

const LINK_PALETTE = {
	passive: {
		track: "#2dd4bf",
		pulse: "#5eead4",
		core: "#ccfbf1",
	},
	static: {
		track: "#60a5fa",
		pulse: "#7dd3fc",
		core: "#e0f2fe",
	},
	monitor: {
		track: "#38bdf8",
		pulse: "#7dd3fc",
		core: "#e0f2fe",
	},
	down: {
		track: "#f87171",
	},
} as const

const STATUS_DOT: Record<string, string> = {
	up: "bg-green-500",
	down: "bg-red-500",
	paused: "bg-gray-400",
	pending: "bg-yellow-500",
}

interface PinnedSystem {
	system: SystemRecord
	loc: SystemLocation
	x: number
	y: number
}

interface Cluster {
	key: string
	x: number
	y: number
	items: PinnedSystem[]
	color: string
	hasUp: boolean
	hasMultipleLocations: boolean
}

function groupColor(items: PinnedSystem[]): string {
	const up = items.some((i) => i.system.status === SystemStatus.Up)
	const down = items.some((i) => i.system.status === SystemStatus.Down)
	if (up && down) return COLORS.mixed
	if (up) return COLORS.up
	if (down) return COLORS.down
	if (items.some((i) => i.system.status === SystemStatus.Pending)) return COLORS.pending
	return COLORS.paused
}

function clamp(val: number, min: number, max: number) {
	return Math.min(max, Math.max(min, val))
}

/** Deterministic hash in [0, 1) so link animations start staggered instead of in lockstep */
function hashPhase(key: string): number {
	let h = 2166136261
	for (let i = 0; i < key.length; i++) {
		h ^= key.charCodeAt(i)
		h = Math.imul(h, 16777619)
	}
	return ((h >>> 0) % 1000) / 1000
}

/** Exact 2D point-in-triangle test (works for both obtuse and acute triangles) */
function pointInTriangle(
	px: number,
	py: number,
	ax: number,
	ay: number,
	bx: number,
	by: number,
	cx: number,
	cy: number
) {
	const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by)
	const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy)
	const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay)
	const hasNeg = d1 < 0 || d2 < 0 || d3 < 0
	const hasPos = d1 > 0 || d2 > 0 || d3 > 0
	return !(hasNeg && hasPos)
}

const BaseMap = memo(function BaseMap() {
	return (
		<svg viewBox={`0 0 ${VIEW_W} ${H}`} className="pointer-events-none w-full h-full block" aria-hidden="true">
			<path d={BASE_DOTS_PATH} fill="currentColor" />
		</svg>
	)
})

function overlayAlignment(leftPct: number) {
	if (leftPct < 22) return "translate-x-0"
	if (leftPct > 78) return "-translate-x-full"
	return "-translate-x-1/2"
}

export default function DottedWorldMap({ open = true }: { open?: boolean }) {
	const { t } = useLingui()
	const rawSystems = useStore($systems)
	const livePeers = useStore($livePeers)
	const mapMode = useStore($mapMode)
	const meshState = useStore($meshState)
	const isMeshMode = mapMode === "mesh"
	const { unitNet } = useStore($userSettings, { keys: ["unitNet"] })
	const { monitors } = useNetworkMonitors({})
	const viewportRef = useRef<HTMLDivElement>(null)
	const popoverRef = useRef<HTMLDivElement>(null)
	const closeTimerRef = useRef<number | null>(null)
	const [viewportSize, setViewportSize] = useState({ width: VIEW_W, height: H })
	const [zoom, setZoom] = useState(1)
	/** Pan offset in normalized viewport fractions, clamped to [1 - zoom, 0] */
	const [pan, setPan] = useState({ x: 0, y: 0 })
	const [dragging, setDragging] = useState(false)
	const [hoveredKey, setHoveredKey] = useState<string | null>(null)
	const [pinnedKey, setPinnedKey] = useState<string | null>(null)
	const [hoveredLinkKey, setHoveredLinkKey] = useState<string | null>(null)
	const [hoveredMeshLinkKey, setHoveredMeshLinkKey] = useState<string | null>(null)
	const [focusedMeshNodeId, setFocusedMeshNodeId] = useState<string | null>(null)
	const [meshSettingsOpen, setMeshSettingsOpen] = useState(false)

	// On-demand active path probing & Hop Trace drawer state
	const [traceOpen, setTraceOpen] = useState(false)
	const [tracePair, setTracePair] = useState<{ from: string; to: string } | null>(null)
	const [traceLink, setTraceLink] = useState<MeshLink | null>(null)
	const [traceLoading, setTraceLoading] = useState(false)
	const [traceError, setTraceError] = useState<ProbeErrorState | null>(null)
	const traceAbortRef = useRef<AbortController | null>(null)
	const linkBarHoverRef = useRef(false)

	// Static / WireGuard manual links (persisted in localStorage)
	const [staticLinks, setStaticLinks] = useState<StaticLinkDef[]>(() => loadStaticLinks())
	const [linksDialogOpen, setLinksDialogOpen] = useState(false)
	const [draftFrom, setDraftFrom] = useState("")
	const [draftTo, setDraftTo] = useState("")
	const [draftLabel, setDraftLabel] = useState("")

	// Keep refs in sync for native wheel/drag handlers
	const viewRef = useRef({ zoom: 1, pan: { x: 0, y: 0 } })
	viewRef.current = { zoom, pan }

	const dragRef = useRef<{
		active: boolean
		pointerId: number
		startX: number
		startY: number
		startPanX: number
		startPanY: number
		moved: boolean
	}>({ active: false, pointerId: -1, startX: 0, startY: 0, startPanX: 0, startPanY: 0, moved: false })

	const cancelCloseTimer = useCallback(() => {
		if (closeTimerRef.current !== null) {
			window.clearTimeout(closeTimerRef.current)
			closeTimerRef.current = null
		}
	}, [])

	// Reset transient selections when switching between traffic and mesh views
	useEffect(() => {
		setHoveredLinkKey(null)
		setHoveredMeshLinkKey(null)
		setFocusedMeshNodeId(null)
		setPinnedKey(null)
		setHoveredKey(null)
		cancelCloseTimer()
	}, [mapMode, cancelCloseTimer])

	useEffect(() => {
		return () => {
			traceAbortRef.current?.abort()
		}
	}, [])

	const triggerPathProbe = useCallback(async (fromId: string, toId: string, force = false) => {
		if (!fromId || !toId || fromId === toId) return
		traceAbortRef.current?.abort()
		const ac = new AbortController()
		traceAbortRef.current = ac

		setTracePair({ from: fromId, to: toId })
		setTraceLink(findMeshLink($meshState.get(), fromId, toId))
		setTraceError(null)
		setTraceLoading(true)
		setTraceOpen(true)

		try {
			const res = await pb.send<MeshLink>("/api/beszel/probe-path", {
				method: "POST",
				body: { from: fromId, to: toId, force },
				requestKey: null,
				signal: ac.signal,
			})
			if (ac.signal.aborted) return
			if (res && typeof res === "object") {
				setTraceLink(res)
				$meshState.set(upsertMeshLink($meshState.get(), res))
			}
		} catch (err: unknown) {
			if (ac.signal.aborted) return
			const e = err as { status?: number; response?: { message?: string }; data?: { message?: string }; message?: string }
			const status = typeof e?.status === "number" ? e.status : undefined
			const message = e?.response?.message || e?.data?.message || e?.message || String(err)
			setTraceError({ status, message })
		} finally {
			if (traceAbortRef.current === ac) {
				traceAbortRef.current = null
				setTraceLoading(false)
			}
		}
	}, [])

	const handleReprobe = useCallback(() => {
		if (!tracePair) return
		void triggerPathProbe(tracePair.from, tracePair.to, true)
	}, [tracePair, triggerPathProbe])

	const handleSwapDirection = useCallback(() => {
		if (!tracePair) return
		void triggerPathProbe(tracePair.to, tracePair.from)
	}, [tracePair, triggerPathProbe])

	// Persist static links whenever modified
	const updateStaticLinks = useCallback((updater: (prev: StaticLinkDef[]) => StaticLinkDef[]) => {
		setStaticLinks((prev) => {
			const next = updater(prev)
			saveStaticLinks(next)
			return next
		})
	}, [])

	const handleAddStaticLink = useCallback(
		(e: React.FormEvent) => {
			e.preventDefault()
			if (!draftFrom || !draftTo || draftFrom === draftTo) return
			const cleanLabel = draftLabel.trim().slice(0, 24) || undefined
			updateStaticLinks((prev) => {
				const existingIdx = prev.findIndex(
					(l) => (l.from === draftFrom && l.to === draftTo) || (l.from === draftTo && l.to === draftFrom)
				)
				if (existingIdx !== -1) {
					const copy = [...prev]
					copy[existingIdx] = {
						...copy[existingIdx],
						from: draftFrom,
						to: draftTo,
						...(cleanLabel ? { label: cleanLabel } : { label: undefined }),
					}
					return copy
				}
				return [
					...prev,
					{
						id: createStaticLinkId(),
						from: draftFrom,
						to: draftTo,
						...(cleanLabel ? { label: cleanLabel } : {}),
					},
				]
			})
			setDraftTo("")
			setDraftLabel("")
		},
		[draftFrom, draftTo, draftLabel, updateStaticLinks]
	)

	const handleRemoveStaticLink = useCallback(
		(id: string) => {
			updateStaticLinks((prev) => prev.filter((l) => l.id !== id))
		},
		[updateStaticLinks]
	)

	// Track viewport box dimensions so overlay positions match SVG xMidYMid meet letterbox math exactly
	useEffect(() => {
		if (!open) return
		const el = viewportRef.current
		if (!el) return
		const update = () => {
			const rect = el.getBoundingClientRect()
			if (rect.width > 0 && rect.height > 0) {
				setViewportSize((prev) =>
					Math.abs(prev.width - rect.width) < 0.5 && Math.abs(prev.height - rect.height) < 0.5
						? prev
						: { width: rect.width, height: rect.height }
				)
			}
		}
		update()
		const ro = new ResizeObserver(update)
		ro.observe(el)
		return () => ro.disconnect()
	}, [open])

	// Convert SVG viewBox coordinates (0..VIEW_W, 0..H) to normalized viewport fractions (0..1, 0..1)
	const mapPointToViewportFrac = useCallback(
		(mapX: number, mapY: number) => {
			const { width: vw, height: vh } = viewportSize
			const scale0 = Math.min(vw / VIEW_W, vh / H)
			const padX = (vw - VIEW_W * scale0) / 2
			const padY = (vh - H * scale0) / 2
			return {
				u: (padX + mapX * scale0) / vw,
				v: (padY + mapY * scale0) / vh,
			}
		},
		[viewportSize]
	)

	const { pinned, unlocated } = useMemo(() => {
		const pinned: PinnedSystem[] = []
		let unlocated = 0
		for (const s of rawSystems) {
			const loc = resolveSystemLocation(s)
			const pin = loc ? projectLatLon(loc.lat, loc.lon, MAP_DATA) : null
			if (!pin || !loc || !Number.isFinite(pin.x) || !Number.isFinite(pin.y)) {
				unlocated++
				continue
			}
			pinned.push({ system: s, loc, x: pin.x, y: pin.y })
		}
		// Sort deterministically so clustering stays stable across re-renders
		pinned.sort((a, b) => a.x - b.x || a.y - b.y || a.system.name.localeCompare(b.system.name))
		return { pinned, unlocated }
	}, [rawSystems])

	const sortedSystems = useMemo(
		() => [...rawSystems].sort((a, b) => a.name.localeCompare(b.name)),
		[rawSystems]
	)

	const systemById = useMemo(() => new Map(rawSystems.map((s) => [s.id, s])), [rawSystems])

	const clusters = useMemo<Cluster[]>(() => {
		const threshold = Math.max(0.15, BASE_CLUSTER_DIST / zoom)
		const threshSq = threshold * threshold
		const raw: { sumX: number; sumY: number; x: number; y: number; items: PinnedSystem[] }[] = []

		for (const item of pinned) {
			let bestIdx = -1
			let bestDistSq = threshSq
			for (let i = 0; i < raw.length; i++) {
				const dx = item.x - raw[i].x
				const dy = item.y - raw[i].y
				const dSq = dx * dx + dy * dy
				if (dSq <= bestDistSq) {
					bestDistSq = dSq
					bestIdx = i
				}
			}
			if (bestIdx >= 0) {
				const c = raw[bestIdx]
				c.items.push(item)
				c.sumX += item.x
				c.sumY += item.y
				c.x = c.sumX / c.items.length
				c.y = c.sumY / c.items.length
			} else {
				raw.push({ sumX: item.x, sumY: item.y, x: item.x, y: item.y, items: [item] })
			}
		}

		return raw.map((c) => {
			const first = c.items[0]
			const hasMultipleLocations = c.items.some(
				(it) => Math.abs(it.x - first.x) > 0.05 || Math.abs(it.y - first.y) > 0.05
			)
			return {
				key: c.items.map((it) => it.system.id).join(","),
				x: c.x,
				y: c.y,
				items: c.items,
				color: groupColor(c.items),
				hasUp: c.items.some((it) => it.system.status === SystemStatus.Up),
				hasMultipleLocations,
			}
		})
	}, [pinned, zoom])

	const activeKey = pinnedKey ?? hoveredKey
	const activeCluster = useMemo(
		() => (activeKey ? clusters.find((c) => c.key === activeKey) ?? null : null),
		[clusters, activeKey]
	)

	const systemLinks = useMemo(
		() => buildSystemLinks(pinned, monitors, staticLinks, livePeers),
		[pinned, monitors, staticLinks, livePeers]
	)

	const linkCounts = useMemo(() => {
		let passive = 0
		let monitor = 0
		for (const l of systemLinks) {
			if (l.hasPassive) passive++
			if (l.hasMonitor) monitor++
		}
		return { passive, monitor }
	}, [systemLinks])

	const routeCache = useMemo(() => new Map<string, RoutedCable>(), [clusters])

	const routedLinks = useMemo<{ link: ClusterLink; route: RoutedCable }[]>(() => {
		const clusterLinks = aggregateLinksToClusters(systemLinks, clusters)

		// Pass 1: compute/cache base route per link (quantizing long-haul latency into 30ms buckets
		// so minor 4s RTT jitter never busts routeCache or jumps <animateMotion> comets).
		const baseEntries = clusterLinks.map((link) => {
			const directKm = haversineKm(link.fromGeo, link.toGeo)
			const latBucket =
				directKm > 3000 && link.latencyUs !== null && Number.isFinite(link.latencyUs) && link.latencyUs > 0
					? Math.round(link.latencyUs / 30_000)
					: 0
			const quantizedLatencyUs = latBucket > 0 ? latBucket * 30_000 : null
			const baseKey = `${link.fromClusterKey}=>${link.toClusterKey}|${link.fromScreen.x.toFixed(2)},${link.fromScreen.y.toFixed(2)}|${link.toScreen.x.toFixed(2)},${link.toScreen.y.toFixed(2)}|lat:${latBucket}`
			let route = routeCache.get(baseKey)
			if (!route) {
				route = routeCableBetween(
					link.fromGeo,
					link.toGeo,
					link.fromScreen,
					link.toScreen,
					MAP_DATA,
					quantizedLatencyUs !== null ? { latencyUs: quantizedLatencyUs } : undefined
				)
				routeCache.set(baseKey, route)
			}
			return { link, route, baseKey, quantizedLatencyUs }
		})

		// Group links sharing the same named corridor to assign symmetric perpendicular lane offsets
		const corridorGroups = new Map<string, typeof baseEntries>()
		for (const entry of baseEntries) {
			const corr = entry.route.corridor
			if (!corr) continue
			let group = corridorGroups.get(corr)
			if (!group) {
				group = []
				corridorGroups.set(corr, group)
			}
			group.push(entry)
		}

		const laneOffsetByKey = new Map<string, number>()
		for (const group of corridorGroups.values()) {
			if (group.length <= 1) continue
			const sorted = [...group].sort((a, b) => a.link.key.localeCompare(b.link.key))
			const step = sorted.length > 5 ? 1.4 / (sorted.length - 1) : 0.28
			const mid = (sorted.length - 1) / 2
			for (let i = 0; i < sorted.length; i++) {
				const offset = (i - mid) * step
				if (Math.abs(offset) > 1e-4) {
					laneOffsetByKey.set(sorted[i].link.key, offset)
				}
			}
		}

		// Pass 2: fetch/compute offset routes for parallel links sharing a corridor
		return baseEntries.map(({ link, route, baseKey, quantizedLatencyUs }) => {
			const laneOffset = laneOffsetByKey.get(link.key) ?? 0
			if (Math.abs(laneOffset) < 1e-4) {
				return { link, route }
			}
			const laneKey = `${baseKey}|lane:${laneOffset.toFixed(2)}`
			let offsetRoute = routeCache.get(laneKey)
			if (!offsetRoute) {
				offsetRoute = routeCableBetween(link.fromGeo, link.toGeo, link.fromScreen, link.toScreen, MAP_DATA, {
					latencyUs: quantizedLatencyUs,
					laneOffset,
				})
				routeCache.set(laneKey, offsetRoute)
			}
			return { link, route: offsetRoute }
		})
	}, [systemLinks, clusters, routeCache])

	const hoveredEntry = useMemo(
		() => (hoveredLinkKey ? routedLinks.find((r) => r.link.key === hoveredLinkKey) ?? null : null),
		[routedLinks, hoveredLinkKey]
	)
	const hoveredLink = hoveredEntry?.link ?? null
	const hoveredRoute = hoveredEntry?.route ?? null

	const meshNodeCount = useMemo(() => {
		let count = 0
		for (const s of rawSystems) {
			if (isOverseasMeshNode(meshState, s.id)) count++
		}
		return count
	}, [rawSystems, meshState])

	const meshClusterKeys = useMemo(() => {
		const set = new Set<string>()
		for (const c of clusters) {
			if (c.items.some((item) => isOverseasMeshNode(meshState, item.system.id))) {
				set.add(c.key)
			}
		}
		return set
	}, [clusters, meshState])

	const focusedMeshClusterKey = useMemo(() => {
		if (!isMeshMode || !focusedMeshNodeId) return null
		const found = clusters.find((c) => c.items.some((item) => item.system.id === focusedMeshNodeId))
		return found?.key ?? null
	}, [isMeshMode, focusedMeshNodeId, clusters])

	const focusedMeshPinned = useMemo(
		() => (isMeshMode && focusedMeshNodeId ? (pinned.find((p) => p.system.id === focusedMeshNodeId) ?? null) : null),
		[isMeshMode, focusedMeshNodeId, pinned]
	)

	const focusedMeshPeers = useMemo(() => {
		if (!isMeshMode || !focusedMeshNodeId || !meshState?.links?.length) return []
		const byPeer = new Map<string, { peerId: string; primary: MeshLink; reverse: MeshLink | null }>()
		for (const l of meshState.links) {
			if (l.from === focusedMeshNodeId && l.to !== focusedMeshNodeId) {
				const existing = byPeer.get(l.to)
				if (!existing) {
					byPeer.set(l.to, { peerId: l.to, primary: l, reverse: null })
				} else {
					existing.primary = l
				}
			} else if (l.to === focusedMeshNodeId && l.from !== focusedMeshNodeId) {
				const existing = byPeer.get(l.from)
				if (!existing) {
					byPeer.set(l.from, { peerId: l.from, primary: l, reverse: null })
				} else if (existing.primary.from === focusedMeshNodeId) {
					existing.reverse = l
				} else {
					existing.primary = l
				}
			}
		}
		return Array.from(byPeer.values())
			.map((entry) => {
				const both = entry.reverse ? [entry.primary, entry.reverse] : [entry.primary]
				const reachedLinks = both.filter((l) => l.reached && l.rttUs > 0)
				const reached = both.some((l) => l.reached)
				const rttUs = reachedLinks.length ? Math.min(...reachedLinks.map((l) => l.rttUs)) : entry.primary.rttUs > 0 ? entry.primary.rttUs : null
				const loss = Math.max(0, ...both.map((l) => (typeof l.loss === "number" ? l.loss : 0)))
				const tier = getMeshRttTier(rttUs, reached)
				const corridor = entry.primary.corridor || entry.reverse?.corridor
				return {
					peerId: entry.peerId,
					peerSystem: systemById.get(entry.peerId) ?? null,
					rttUs,
					loss,
					reached,
					tier,
					corridor,
				}
			})
			.sort((a, b) => {
				if (a.reached !== b.reached) return a.reached ? -1 : 1
				const ra = a.rttUs ?? Number.MAX_SAFE_INTEGER
				const rb = b.rttUs ?? Number.MAX_SAFE_INTEGER
				return ra - rb
			})
	}, [isMeshMode, focusedMeshNodeId, meshState, systemById])

	const routedMeshLinks = useMemo<{ link: FoldedMeshClusterLink; route: RoutedCable }[]>(() => {
		if (!meshState?.links?.length) return []
		const folded = foldMeshLinksToClusters(meshState.links, clusters)

		const baseEntries = folded.map((link) => {
			const directKm = haversineKm(link.fromGeo, link.toGeo)
			const latBucket =
				directKm > 3000 && link.rttUs !== null && Number.isFinite(link.rttUs) && link.rttUs > 0
					? Math.round(link.rttUs / 30_000)
					: 0
			const quantizedLatencyUs = latBucket > 0 ? latBucket * 30_000 : null
			const baseKey = `mesh|${link.fromClusterKey}=>${link.toClusterKey}|${link.fromScreen.x.toFixed(2)},${link.fromScreen.y.toFixed(2)}|${link.toScreen.x.toFixed(2)},${link.toScreen.y.toFixed(2)}|lat:${latBucket}`
			let route = routeCache.get(baseKey)
			if (!route) {
				route = routeCableBetween(
					link.fromGeo,
					link.toGeo,
					link.fromScreen,
					link.toScreen,
					MAP_DATA,
					quantizedLatencyUs !== null ? { latencyUs: quantizedLatencyUs } : undefined
				)
				routeCache.set(baseKey, route)
			}
			return { link, route, baseKey, quantizedLatencyUs }
		})

		const corridorGroups = new Map<string, typeof baseEntries>()
		for (const entry of baseEntries) {
			const corr = entry.route.corridor
			if (!corr) continue
			let group = corridorGroups.get(corr)
			if (!group) {
				group = []
				corridorGroups.set(corr, group)
			}
			group.push(entry)
		}

		const laneOffsetByKey = new Map<string, number>()
		for (const group of corridorGroups.values()) {
			if (group.length <= 1) continue
			const sorted = [...group].sort((a, b) => a.link.key.localeCompare(b.link.key))
			const step = sorted.length > 5 ? 1.4 / (sorted.length - 1) : 0.28
			const mid = (sorted.length - 1) / 2
			for (let i = 0; i < sorted.length; i++) {
				const offset = (i - mid) * step
				if (Math.abs(offset) > 1e-4) {
					laneOffsetByKey.set(sorted[i].link.key, offset)
				}
			}
		}

		return baseEntries.map(({ link, route, baseKey, quantizedLatencyUs }) => {
			const laneOffset = laneOffsetByKey.get(link.key) ?? 0
			if (Math.abs(laneOffset) < 1e-4) {
				return { link, route }
			}
			const laneKey = `${baseKey}|lane:${laneOffset.toFixed(2)}`
			let offsetRoute = routeCache.get(laneKey)
			if (!offsetRoute) {
				offsetRoute = routeCableBetween(link.fromGeo, link.toGeo, link.fromScreen, link.toScreen, MAP_DATA, {
					latencyUs: quantizedLatencyUs,
					laneOffset,
				})
				routeCache.set(laneKey, offsetRoute)
			}
			return { link, route: offsetRoute }
		})
	}, [meshState, clusters, routeCache])

	const hoveredMeshEntry = useMemo(
		() => (hoveredMeshLinkKey ? routedMeshLinks.find((r) => r.link.key === hoveredMeshLinkKey) ?? null : null),
		[routedMeshLinks, hoveredMeshLinkKey]
	)
	const hoveredMeshLink = hoveredMeshEntry?.link ?? null
	const hoveredMeshRoute = hoveredMeshEntry?.route ?? null

	const activeTraceLink = traceLink ?? (tracePair ? findMeshLink(meshState, tracePair.from, tracePair.to) : null)
	const inspectedHopDots = useMemo(() => {
		if (!traceOpen || !activeTraceLink?.hops?.length) return []
		const valid = getValidHopCoords(activeTraceLink.hops)
		const dots: { ttl: number; x: number; y: number; label: string }[] = []
		for (const hop of valid) {
			const pt = projectLatLon(hop.lat, hop.lon, MAP_DATA)
			if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue
			const loc = [hop.city, hop.country].filter(Boolean).join(", ")
			dots.push({
				ttl: hop.ttl,
				x: pt.x,
				y: pt.y,
				label: `TTL ${hop.ttl}${hop.ip ? ` · ${hop.ip}` : ""}${loc ? ` · ${loc}` : ""}`,
			})
		}
		return dots
	}, [traceOpen, activeTraceLink])

	const toScreenPct = useCallback(
		(x: number, y: number) => {
			const { u, v } = mapPointToViewportFrac(x, y)
			return {
				left: (u * zoom + pan.x) * 100,
				top: (v * zoom + pan.y) * 100,
			}
		},
		[mapPointToViewportFrac, zoom, pan]
	)

	const activeClusterKey = activeCluster?.key ?? null
	const activeClusterX = activeCluster?.x ?? 0
	const activeClusterY = activeCluster?.y ?? 0

	// Safe Triangle (safePolygon) hover bridge:
	// Keeps the floating interactive card open while moving from the dot vertex
	// into the obtuse triangle leading to both sides/corners of the card or inside the card itself.
	useEffect(() => {
		if (!hoveredKey || pinnedKey || !activeClusterKey || dragging) {
			cancelCloseTimer()
			return
		}
		const onMouseMove = (e: MouseEvent) => {
			const vp = viewportRef.current
			const pop = popoverRef.current
			if (!vp || !pop) return

			const vpRect = vp.getBoundingClientRect()
			const popRect = pop.getBoundingClientRect()
			const { left, top } = toScreenPct(activeClusterX, activeClusterY)
			const dotX = vpRect.left + (left / 100) * vpRect.width
			const dotY = vpRect.top + (top / 100) * vpRect.height
			const placeBelow = top < 38

			const mx = e.clientX
			const my = e.clientY

			// 1. Inside the floating card (with forgiving 6px edge padding)
			const inCard =
				mx >= popRect.left - 6 && mx <= popRect.right + 6 && my >= popRect.top - 6 && my <= popRect.bottom + 6

			// 2. Near the hovered marker dot itself
			const inDot = Math.hypot(mx - dotX, my - dotY) <= 18

			// 3. Inside the obtuse safe triangle connecting the marker vertex to the two nearest corners of the card
			const inSafeTriangle = placeBelow
				? pointInTriangle(mx, my, dotX, dotY - 10, popRect.left - 10, popRect.top + 2, popRect.right + 10, popRect.top + 2)
				: pointInTriangle(
						mx,
						my,
						dotX,
						dotY + 10,
						popRect.left - 10,
						popRect.bottom - 2,
						popRect.right + 10,
						popRect.bottom - 2
					)

			if (inCard || inDot || inSafeTriangle) {
				cancelCloseTimer()
			} else if (closeTimerRef.current === null) {
				closeTimerRef.current = window.setTimeout(() => {
					closeTimerRef.current = null
					setHoveredKey(null)
				}, 110)
			}
		}

		window.addEventListener("mousemove", onMouseMove, { passive: true })
		return () => {
			window.removeEventListener("mousemove", onMouseMove)
			cancelCloseTimer()
		}
	}, [hoveredKey, pinnedKey, activeClusterKey, activeClusterX, activeClusterY, dragging, toScreenPct, cancelCloseTimer])

	const applyZoom = useCallback(
		(nextZoomRaw: number, focusX = 0.5, focusY = 0.5) => {
			const { zoom: curZoom, pan: curPan } = viewRef.current
			const nextZoom = clamp(nextZoomRaw, MIN_ZOOM, MAX_ZOOM)
			if (Math.abs(nextZoom - curZoom) < 0.001) return
			const mapU = (focusX - curPan.x) / curZoom
			const mapV = (focusY - curPan.y) / curZoom
			const nextPanX = clamp(focusX - mapU * nextZoom, 1 - nextZoom, 0)
			const nextPanY = clamp(focusY - mapV * nextZoom, 1 - nextZoom, 0)
			setZoom(nextZoom)
			setPan({ x: nextPanX, y: nextPanY })
			setPinnedKey(null)
			setHoveredKey(null)
			setHoveredLinkKey(null)
			setHoveredMeshLinkKey(null)
			cancelCloseTimer()
		},
		[cancelCloseTimer]
	)

	const zoomToMapPoint = useCallback(
		(mapX: number, mapY: number, targetZoom: number) => {
			const nextZoom = clamp(targetZoom, MIN_ZOOM, MAX_ZOOM)
			const { u, v } = mapPointToViewportFrac(mapX, mapY)
			setZoom(nextZoom)
			setPan({
				x: clamp(0.5 - u * nextZoom, 1 - nextZoom, 0),
				y: clamp(0.5 - v * nextZoom, 1 - nextZoom, 0),
			})
			setPinnedKey(null)
			setHoveredKey(null)
			setHoveredLinkKey(null)
			setHoveredMeshLinkKey(null)
			cancelCloseTimer()
		},
		[mapPointToViewportFrac, cancelCloseTimer]
	)

	const resetView = useCallback(() => {
		setZoom(1)
		setPan({ x: 0, y: 0 })
		setPinnedKey(null)
		setHoveredKey(null)
		setHoveredLinkKey(null)
		setHoveredMeshLinkKey(null)
		setFocusedMeshNodeId(null)
		cancelCloseTimer()
	}, [cancelCloseTimer])

	// Strictly lock page scroll whenever the cursor is inside the map viewport
	useEffect(() => {
		const el = viewportRef.current
		if (!el) return
		const onWheel = (e: WheelEvent) => {
			e.preventDefault()
			e.stopPropagation()
			const { zoom: curZoom } = viewRef.current
			const rect = el.getBoundingClientRect()
			const fx = clamp((e.clientX - rect.left) / rect.width, 0, 1)
			const fy = clamp((e.clientY - rect.top) / rect.height, 0, 1)
			const factor = e.deltaY < 0 ? 1.25 : 1 / 1.25
			applyZoom(curZoom * factor, fx, fy)
		}
		el.addEventListener("wheel", onWheel, { passive: false })
		return () => el.removeEventListener("wheel", onWheel)
	}, [applyZoom])

	// Close pinned/hovered popover on Escape
	useEffect(() => {
		if (!activeKey && !hoveredLinkKey && !hoveredMeshLinkKey && !focusedMeshNodeId) return
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				setPinnedKey(null)
				setHoveredKey(null)
				setHoveredLinkKey(null)
				setHoveredMeshLinkKey(null)
				setFocusedMeshNodeId(null)
				cancelCloseTimer()
			}
		}
		window.addEventListener("keydown", onKeyDown)
		return () => window.removeEventListener("keydown", onKeyDown)
	}, [activeKey, hoveredLinkKey, hoveredMeshLinkKey, focusedMeshNodeId, cancelCloseTimer])

	const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
		if ((e.target as HTMLElement).closest("[data-map-control]")) return
		const el = viewportRef.current
		if (!el) return
		const rect = el.getBoundingClientRect()
		const fx = clamp((e.clientX - rect.left) / rect.width, 0, 1)
		const fy = clamp((e.clientY - rect.top) / rect.height, 0, 1)
		applyZoom(viewRef.current.zoom * 1.8, fx, fy)
	}

	const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
		if (e.button !== 0) return
		if ((e.target as HTMLElement).closest("[data-map-control]")) return
		if (zoom <= MIN_ZOOM) return
		dragRef.current = {
			active: true,
			pointerId: e.pointerId,
			startX: e.clientX,
			startY: e.clientY,
			startPanX: pan.x,
			startPanY: pan.y,
			moved: false,
		}
	}

	const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
		const d = dragRef.current
		if (!d.active || !viewportRef.current) return
		const dx = e.clientX - d.startX
		const dy = e.clientY - d.startY
		if (!d.moved && Math.hypot(dx, dy) < 4) return
		if (!d.moved) {
			d.moved = true
			setDragging(true)
			setPinnedKey(null)
			setHoveredKey(null)
			setHoveredLinkKey(null)
			setHoveredMeshLinkKey(null)
			cancelCloseTimer()
			try {
				viewportRef.current.setPointerCapture(d.pointerId)
			} catch {}
		}
		const rect = viewportRef.current.getBoundingClientRect()
		const nextX = clamp(d.startPanX + dx / rect.width, 1 - zoom, 0)
		const nextY = clamp(d.startPanY + dy / rect.height, 1 - zoom, 0)
		setPan({ x: nextX, y: nextY })
	}

	const onPointerUpOrCancel = () => {
		const d = dragRef.current
		if (!d.active) return
		d.active = false
		if (d.moved) {
			setDragging(false)
			// Keep moved=true briefly so the trailing click event doesn't trigger marker selection
			setTimeout(() => {
				dragRef.current.moved = false
			}, 0)
		}
	}

	const onBackgroundClick = () => {
		if (dragRef.current.moved) return
		if (pinnedKey || hoveredKey || hoveredLinkKey || hoveredMeshLinkKey || focusedMeshNodeId) {
			setPinnedKey(null)
			setHoveredKey(null)
			setHoveredLinkKey(null)
			setHoveredMeshLinkKey(null)
			setFocusedMeshNodeId(null)
			cancelCloseTimer()
		}
	}

	const onClusterClick = (e: React.MouseEvent, c: Cluster) => {
		e.stopPropagation()
		if (dragRef.current.moved) return
		if (c.items.length === 1) {
			const sysId = c.items[0].system.id
			if (isMeshMode && isOverseasMeshNode(meshState, sysId)) {
				setFocusedMeshNodeId((prev) => (prev === sysId ? null : sysId))
				setPinnedKey(null)
				setHoveredKey(null)
				cancelCloseTimer()
				return
			}
			navigate(getPagePath($router, "system", { id: sysId }))
			return
		}
		setPinnedKey((prev) => (prev === c.key ? null : c.key))
		setHoveredKey(c.key)
		cancelCloseTimer()
	}

	// Keep markers crisp and well-proportioned as zoom increases
	const markerScale = 1 / Math.pow(zoom, 0.72)

	const renderSystemRow = (item: PinnedSystem) => {
		const s = item.system
		const cc = item.loc.country.toLowerCase()
		const up = s.status === SystemStatus.Up
		const liveBb = Object.hasOwn(livePeers, s.id) ? livePeers[s.id]?.bb : undefined
		const bb = liveBb !== undefined ? liveBb : s.info.bb
		const net = up && bb !== undefined ? formatBytes(bb, true, unitNet, false) : null
		const isMeshNode = isMeshMode && isOverseasMeshNode(meshState, s.id)
		return (
			<button
				key={s.id}
				type="button"
				onClick={() => {
					if (isMeshNode) {
						setFocusedMeshNodeId(s.id)
						setPinnedKey(null)
						setHoveredKey(null)
						return
					}
					navigate(getPagePath($router, "system", { id: s.id }))
				}}
				className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent transition-colors cursor-pointer"
			>
				<div className="min-w-0 flex-1 grid gap-0.5 text-start">
					<div className="flex items-center gap-1.5 font-medium text-sm leading-tight">
						{cc && <span className={`fi fi-${cc} shrink-0`} />}
						<span className={`size-2 rounded-full shrink-0 ${STATUS_DOT[s.status] ?? ""}`} />
						<span className="truncate">{s.name}</span>
						{item.loc.city && (
							<span className="text-xs font-normal text-muted-foreground shrink-0">· {item.loc.city}</span>
						)}
					</div>
					{up && (
						<div className="text-xs text-muted-foreground tabular-nums">
							{t`CPU`} {decimalString(s.info.cpu)}% · {t`Memory`} {decimalString(s.info.mp)}%
							{net && ` · ${t`Net`} ${decimalString(net.value, net.value >= 100 ? 1 : 2)} ${net.unit}`}
						</div>
					)}
				</div>
				<ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
			</button>
		)
	}

	const renderOverlay = (c: Cluster) => {
		const { left, top } = toScreenPct(c.x, c.y)
		if (left < -2 || left > 102 || top < -2 || top > 102) return null
		const clampedLeft = clamp(left, 3, 97)
		const placeBelow = top < 38
		const style: React.CSSProperties = placeBelow
			? { left: `${clampedLeft}%`, top: `${top}%` }
			: { left: `${clampedLeft}%`, bottom: `${100 - top}%` }
		const isMulti = c.items.length > 1

		return (
			<div
				ref={popoverRef}
				data-map-control
				style={style}
				onMouseEnter={cancelCloseTimer}
				onClick={(e) => e.stopPropagation()}
				className={cn(
					"absolute z-30 w-max max-w-80 rounded-md border bg-popover text-popover-foreground shadow-md overscroll-contain p-1.5 pointer-events-auto",
					overlayAlignment(clampedLeft),
					placeBelow ? "mt-3" : "mb-3"
				)}
			>
				{isMulti && (
					<div className="flex items-center justify-between gap-2 px-2 pb-1 mb-1 border-b text-xs text-muted-foreground">
						<span>{t`${c.items.length} systems`}</span>
						<div className="flex items-center gap-1">
							{c.hasMultipleLocations && zoom < MAX_ZOOM && (
								<button
									type="button"
									onClick={() => zoomToMapPoint(c.x, c.y, Math.min(MAX_ZOOM, Math.max(zoom * 2, 3)))}
									className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
								>
									<ZoomInIcon className="size-3" />
									{t`Zoom in`}
								</button>
							)}
							{pinnedKey === c.key && (
								<button
									type="button"
									aria-label={t`Close`}
									onClick={() => {
										setPinnedKey(null)
										setHoveredKey(null)
									}}
									className="rounded p-0.5 hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
								>
									<XIcon className="size-3.5" />
								</button>
							)}
						</div>
					</div>
				)}
				<div className="grid gap-0.5 max-h-56 overflow-y-auto overscroll-contain">
					{c.items.map((item) => renderSystemRow(item))}
				</div>
			</div>
		)
	}

	return (
		<div>
			<div className="relative w-full">
				<div
					ref={viewportRef}
					onClick={onBackgroundClick}
					onDoubleClick={onDoubleClick}
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={onPointerUpOrCancel}
					onPointerCancel={onPointerUpOrCancel}
					className={cn(
						"relative w-full aspect-[151/70] max-h-[min(42vh,440px)] min-h-[200px] overflow-hidden rounded-sm select-none touch-none overscroll-contain text-muted-foreground/30",
						zoom > MIN_ZOOM && (dragging ? "cursor-grabbing" : "cursor-grab")
					)}
				>
					<div
						className={cn(
							"relative w-full h-full origin-top-left",
							!dragging && "transition-transform duration-150 ease-out"
						)}
						style={{ transform: `translate(${pan.x * 100}%, ${pan.y * 100}%) scale(${zoom})` }}
					>
						<BaseMap />
						<svg viewBox={`0 0 ${VIEW_W} ${H}`} className="absolute inset-0 w-full h-full">
							<defs>
								<filter id="cable-pulse-glow" x="-120%" y="-120%" width="340%" height="340%">
									<feGaussianBlur stdDeviation="0.38" />
								</filter>
							</defs>

							{/* Ultra-subtle global submarine cable ghost backbone */}
							<path
								d={GHOST_BACKBONE_PATH}
								fill="none"
								stroke="currentColor"
								strokeWidth={0.13 * markerScale}
								strokeLinecap="round"
								strokeLinejoin="round"
								opacity={0.08}
								className="pointer-events-none text-foreground"
							/>

							{/* Submarine & terrestrial cable network links */}
							{!isMeshMode && routedLinks.map(({ link, route }) => {
								const isNodeFocused =
									activeKey !== null && (link.fromClusterKey === activeKey || link.toClusterKey === activeKey)
								const isLinkFocused = hoveredLinkKey === link.key
								const isFocused = isNodeFocused || isLinkFocused
								const hasAnyFocus = activeKey !== null || hoveredLinkKey !== null

								const palette = LINK_PALETTE[link.source]
								const trackColor = link.isDown ? LINK_PALETTE.down.track : palette.track

								// Ultra-fine hairline tracks with clean visual hierarchy
								const trackOpacity = link.isDown
									? hasAnyFocus && !isFocused
										? 0.22
										: isFocused
											? 0.85
											: 0.62
									: isFocused
										? 0.62
										: link.isActive
											? hasAnyFocus
												? 0.1
												: link.source === "passive"
													? 0.28 + link.intensity * 0.22
													: 0.22 + link.intensity * 0.18
											: hasAnyFocus
												? 0.03
												: link.source === "static"
													? 0.08
													: 0.07

								const strokeW =
									(isFocused
										? 0.23
										: link.isDown
											? 0.18
											: link.isActive
												? 0.16 + link.intensity * 0.05
												: 0.14) * markerScale
								const hitW = 2.0 * markerScale

								const showPulse = open && !link.isDown && link.isActive
								const pulseOpacity = isFocused
									? 0.96
									: hasAnyFocus
										? 0.2
										: 0.62 + link.intensity * 0.33
								const pulseGlowOpacity = 0.2 + link.intensity * 0.25
								const pulseGlowR = (0.5 + link.intensity * 0.22) * markerScale

								// Tie comet duration & count strictly to path length so 4s throughput updates
								// never rewrite <animateMotion> dur/begin and cause visual jumps.
								const durSec = Math.max(1.8, Math.min(4.8, route.totalLength / 14))
								const durStr = `${durSec.toFixed(2)}s`
								const phaseOffset = hashPhase(link.key) * durSec
								const pulseCount = route.totalLength > 34 ? 2 : 1

								// Only show micro-label on direct cable hover so the canvas stays airy and uncluttered
								const microLabel = link.isDown
									? link.loss1h >= 99
										? `${Math.round(link.loss1h)}%`
										: t`Offline`
									: link.latencyUs !== null
										? formatMicroseconds(link.latencyUs)
										: link.labels[0] ?? null

								return (
									<g
										key={link.key}
										className="transition-opacity duration-300"
										onMouseEnter={() => {
											if (!dragging) setHoveredLinkKey(link.key)
										}}
										onMouseLeave={() => {
											if (!linkBarHoverRef.current) {
												setHoveredLinkKey((prev) => (prev === link.key ? null : prev))
											}
										}}
										onClick={(e) => {
											e.stopPropagation()
											if (dragRef.current.moved) return
											void triggerPathProbe(link.links[0].from.system.id, link.links[0].to.system.id)
										}}
									>
										{/* Distinct submarine (solid + subtle glow) vs. terrestrial (fine dashed/muted) tracks */}
										{route.typedSegments.map((seg, tsIdx) => {
											const isLand = seg.kind === "land"
											const showSubGlow = !isLand && !link.isDown && (link.isActive || isFocused)
											return (
												<g key={tsIdx} className="pointer-events-none">
													{showSubGlow && (
														<path
															d={seg.d}
															fill="none"
															stroke={palette.pulse}
															strokeWidth={strokeW * 2.4}
															strokeLinecap="round"
															strokeLinejoin="round"
															opacity={isFocused ? 0.22 : hasAnyFocus ? 0.04 : 0.1 + link.intensity * 0.08}
															filter="url(#cable-pulse-glow)"
															className="transition-opacity duration-300"
														/>
													)}
													<path
														d={seg.d}
														fill="none"
														stroke={trackColor}
														strokeWidth={isLand ? strokeW * 0.88 : strokeW}
														strokeLinecap="round"
														strokeLinejoin="round"
														strokeDasharray={
															link.isDown
																? `${0.55 * markerScale} ${0.7 * markerScale}`
																: isLand
																	? `${0.42 * markerScale} ${0.42 * markerScale}`
																	: undefined
														}
														opacity={isLand ? trackOpacity * 0.76 : trackOpacity}
														className={cn(
															"transition-opacity duration-300",
															open && link.isDown && "map-cable-down"
														)}
													/>
												</g>
											)
										})}

										{/* Coastal CLS landing-station hollow rings at sea↔land transitions */}
										{route.landingPoints.map((pt, lpIdx) => (
											<circle
												key={lpIdx}
												cx={pt.x}
												cy={pt.y}
												r={(isFocused ? 0.42 : 0.32) * markerScale}
												fill="none"
												stroke={trackColor}
												strokeWidth={(isFocused ? 0.14 : 0.11) * markerScale}
												opacity={isFocused ? 0.9 : hasAnyFocus ? 0.08 : link.isActive ? 0.42 : 0.2}
												className="pointer-events-none transition-opacity duration-300"
											/>
										))}

										{/* Continuous path layer for smooth <animateMotion> comets & hover hit testing */}
										{route.segments.map((d, segIdx) => (
											<g key={segIdx}>
												{showPulse &&
													Array.from({ length: pulseCount }, (_, pulseIdx) => {
														const beginSec = -(phaseOffset + (pulseIdx * durSec) / pulseCount)
														return (
															<g
																key={`${pulseIdx}-${d}`}
																opacity={pulseOpacity}
																className="pointer-events-none"
															>
																<circle
																	cx={0}
																	cy={0}
																	r={pulseGlowR}
																	fill={palette.pulse}
																	opacity={pulseGlowOpacity}
																	filter="url(#cable-pulse-glow)"
																/>
																<ellipse
																	cx={-0.55 * markerScale}
																	cy={0}
																	rx={0.78 * markerScale}
																	ry={0.14 * markerScale}
																	fill={palette.pulse}
																	opacity={0.45}
																/>
																<circle
																	cx={0}
																	cy={0}
																	r={0.21 * markerScale}
																	fill={palette.core}
																	opacity={0.95}
																/>
																<animateMotion
																	dur={durStr}
																	begin={`${beginSec.toFixed(2)}s`}
																	repeatCount="indefinite"
																	path={d}
																	rotate="auto"
																/>
															</g>
														)
													})}
												{/* Wide transparent hit target for effortless hover inspection */}
												<path
													d={d}
													fill="none"
													stroke="transparent"
													strokeWidth={hitW}
													className="cursor-pointer"
												/>
											</g>
										))}

										{/* Minimal micro-label shown only on direct cable hover */}
										{isLinkFocused && microLabel && (
											<g
												transform={`translate(${route.labelPoint.x}, ${route.labelPoint.y - 1.35 * markerScale})`}
												className="pointer-events-none"
											>
												<rect
													x={-Math.max(2.1, microLabel.length * 0.4 + 0.7) * markerScale}
													y={-0.95 * markerScale}
													width={Math.max(4.2, microLabel.length * 0.8 + 1.4) * markerScale}
													height={1.85 * markerScale}
													rx={0.92 * markerScale}
													fill={link.isDown ? "rgba(127, 29, 29, 0.82)" : "rgba(15, 23, 42, 0.78)"}
													stroke={trackColor}
													strokeOpacity={0.5}
													strokeWidth={0.1 * markerScale}
												/>
												<text
													x={0}
													y={0.34 * markerScale}
													textAnchor="middle"
													fontSize={1.1 * markerScale}
													fontWeight={500}
													fill={link.isDown ? "#fecaca" : "#f8fafc"}
												>
													{microLabel}
												</text>
											</g>
										)}
									</g>
								)
							})}

							{/* Overseas-only folded mesh cables colored by RTT tier */}
							{isMeshMode &&
								routedMeshLinks.map(({ link, route }) => {
									const isRadialToFocused =
										focusedMeshClusterKey !== null &&
										(link.fromClusterKey === focusedMeshClusterKey || link.toClusterKey === focusedMeshClusterKey)
									const isNodeFocused =
										focusedMeshClusterKey !== null
											? isRadialToFocused
											: activeKey !== null && (link.fromClusterKey === activeKey || link.toClusterKey === activeKey)
									const isLinkFocused = hoveredMeshLinkKey === link.key
									const isFocused = isNodeFocused || isLinkFocused
									const hasAnyFocus =
										focusedMeshClusterKey !== null || activeKey !== null || hoveredMeshLinkKey !== null
									const isDimmedByFocus = focusedMeshClusterKey !== null && !isRadialToFocused

									const trackColor = MESH_TIER_COLOR[link.tier]
									const trackOpacity = isDimmedByFocus
										? 0.06
										: !link.reached
											? isFocused
												? 0.85
												: hasAnyFocus
													? 0.14
													: 0.55
											: isFocused
												? 0.88
												: hasAnyFocus
													? 0.14
													: 0.52

									const strokeW = (isFocused ? 0.25 : !link.reached ? 0.18 : 0.19) * markerScale
									const hitW = 2.0 * markerScale
									const microLabel =
										link.reached && link.rttUs !== null ? formatMicroseconds(link.rttUs) : t`Unreachable`

									return (
										<g
											key={link.key}
											className={cn("transition-opacity duration-300", isDimmedByFocus && "pointer-events-none")}
											onMouseEnter={() => {
												if (!dragging && !isDimmedByFocus) setHoveredMeshLinkKey(link.key)
											}}
											onMouseLeave={() => {
												if (!linkBarHoverRef.current) {
													setHoveredMeshLinkKey((prev) => (prev === link.key ? null : prev))
												}
											}}
											onClick={(e) => {
												e.stopPropagation()
												if (dragRef.current.moved || isDimmedByFocus) return
												void triggerPathProbe(link.primary.from, link.primary.to)
											}}
										>
											{route.typedSegments.map((seg, tsIdx) => {
												const isLand = seg.kind === "land"
												const showSubGlow = !isLand && link.reached && isFocused
												return (
													<g key={tsIdx} className="pointer-events-none">
														{showSubGlow && (
															<path
																d={seg.d}
																fill="none"
																stroke={trackColor}
																strokeWidth={strokeW * 2.5}
																strokeLinecap="round"
																strokeLinejoin="round"
																opacity={0.25}
																filter="url(#cable-pulse-glow)"
															/>
														)}
														<path
															d={seg.d}
															fill="none"
															stroke={trackColor}
															strokeWidth={isLand ? strokeW * 0.88 : strokeW}
															strokeLinecap="round"
															strokeLinejoin="round"
															strokeDasharray={
																!link.reached
																	? `${0.55 * markerScale} ${0.7 * markerScale}`
																	: isLand
																		? `${0.42 * markerScale} ${0.42 * markerScale}`
																		: undefined
															}
															opacity={isLand ? trackOpacity * 0.78 : trackOpacity}
															className={cn(
																"transition-opacity duration-300",
																open && !link.reached && "map-cable-down"
															)}
														/>
													</g>
												)
											})}

											{route.segments.map((d, segIdx) => (
												<path
													key={segIdx}
													d={d}
													fill="none"
													stroke="transparent"
													strokeWidth={hitW}
													className="cursor-pointer"
												/>
											))}

											{isLinkFocused && microLabel && (
												<g
													transform={`translate(${route.labelPoint.x}, ${route.labelPoint.y - 1.35 * markerScale})`}
													className="pointer-events-none"
												>
													<rect
														x={-Math.max(2.1, microLabel.length * 0.4 + 0.7) * markerScale}
														y={-0.95 * markerScale}
														width={Math.max(4.2, microLabel.length * 0.8 + 1.4) * markerScale}
														height={1.85 * markerScale}
														rx={0.92 * markerScale}
														fill={!link.reached ? "rgba(127, 29, 29, 0.84)" : "rgba(15, 23, 42, 0.82)"}
														stroke={trackColor}
														strokeOpacity={0.6}
														strokeWidth={0.1 * markerScale}
													/>
													<text
														x={0}
														y={0.34 * markerScale}
														textAnchor="middle"
														fontSize={1.1 * markerScale}
														fontWeight={500}
														fill={!link.reached ? "#fecaca" : "#f8fafc"}
													>
														{microLabel}
													</text>
												</g>
											)}
										</g>
									)
								})}

							{/* Subtle intermediate backbone city dots for the currently inspected probed link */}
							{inspectedHopDots.length > 0 && (
								<g className="pointer-events-none">
									{inspectedHopDots.map((dot, idx) => (
										<g key={`${dot.ttl}-${idx}`}>
											<circle
												cx={dot.x}
												cy={dot.y}
												r={0.52 * markerScale}
												fill="none"
												stroke="#38bdf8"
												strokeWidth={0.12 * markerScale}
												opacity={0.7}
											/>
											<circle cx={dot.x} cy={dot.y} r={0.26 * markerScale} fill="#e0f2fe" opacity={0.95}>
												<title>{dot.label}</title>
											</circle>
										</g>
									))}
								</g>
							)}

							{clusters.map((c) => {
								const isActive = c.key === activeKey
								const isMeshCluster = meshClusterKeys.has(c.key)
								const isFocusedMeshCluster = isMeshMode && focusedMeshClusterKey === c.key
								const dimmedInMesh = isMeshMode && !isMeshCluster
								const dotR = (c.items.length > 1 ? 0.72 : 0.6) * markerScale
								const pulseR = (c.items.length > 1 ? 0.85 : 0.7) * markerScale
								const hitR = 2.0 * markerScale
								return (
									<g
										key={c.key}
										className="cursor-pointer transition-opacity duration-300"
										opacity={dimmedInMesh ? 0.25 : 1}
										onMouseEnter={() => {
											if (!dragging && !pinnedKey) {
												cancelCloseTimer()
												setHoveredKey(c.key)
											}
										}}
										onClick={(e) => onClusterClick(e, c)}
									>
										{open && c.hasUp && !dimmedInMesh && (
											<circle className="map-pulse" cx={c.x} cy={c.y} r={pulseR} fill={c.color} />
										)}
										{(isActive || isFocusedMeshCluster) && (
											<circle
												cx={c.x}
												cy={c.y}
												r={dotR * 1.9}
												fill="none"
												stroke={c.color}
												strokeWidth={0.25 * markerScale}
												opacity={0.85}
											/>
										)}
										<circle cx={c.x} cy={c.y} r={dotR} fill={c.color} />
										<circle cx={c.x} cy={c.y} r={hitR} fill="transparent" />
										{c.items.length > 1 && (
											<text
												x={c.x}
												y={c.y - 1.15 * markerScale}
												textAnchor="middle"
												fontSize={1.85 * markerScale}
												fontWeight={600}
												className="fill-foreground pointer-events-none"
											>
												{c.items.length}
											</text>
										)}
									</g>
								)
							})}
						</svg>
					</div>

					{/* Frosted-glass hovered cable link summary badge (traffic mode) */}
					{!isMeshMode && hoveredLink && !dragging && (
						<div
							data-map-control
							onMouseEnter={() => {
								linkBarHoverRef.current = true
							}}
							onMouseLeave={() => {
								linkBarHoverRef.current = false
								setHoveredLinkKey(null)
							}}
							onClick={(e) => e.stopPropagation()}
							className="absolute bottom-2 left-2 z-20 flex flex-wrap items-center gap-x-2 gap-y-0.5 max-w-[calc(100%-14rem)] rounded-md border border-border/70 bg-background/85 backdrop-blur-md px-2.5 py-1 text-xs shadow-xs text-foreground"
						>
							<span
								className={cn(
									"size-1.5 rounded-full shrink-0",
									hoveredLink.isDown
										? "bg-red-400"
										: hoveredLink.source === "passive"
											? hoveredLink.isActive
												? "bg-teal-400"
												: "bg-teal-400/45"
											: hoveredLink.isActive
												? "bg-sky-400"
												: "bg-sky-400/50"
								)}
							/>
							<span className="font-medium truncate">
								{hoveredLink.links[0].from.system.name} → {hoveredLink.links[0].to.system.name}
								{hoveredLink.links.length > 1 ? ` (+${hoveredLink.links.length - 1})` : ""}
							</span>
							{hoveredRoute?.corridor && (
								<span className="inline-flex items-center rounded px-1.5 py-px text-[10px] font-medium bg-muted/80 text-muted-foreground">
									{hoveredRoute.corridor}
								</span>
							)}
							{hoveredRoute?.isDetour && (
								<span className="inline-flex items-center rounded px-1.5 py-px text-[10px] font-medium bg-amber-500/15 text-amber-600 dark:text-amber-300">
									{t`Detour`}
								</span>
							)}
							{hoveredLink.hasPassive && (
								<span
									className={cn(
										"inline-flex items-center rounded px-1.5 py-px text-[10px] font-medium",
										hoveredLink.isActive
											? "bg-teal-500/15 text-teal-600 dark:text-teal-300"
											: "bg-muted text-muted-foreground"
									)}
								>
									{hoveredLink.isActive ? t`Live TCP` : t`Idle TCP`}
								</span>
							)}
							{!hoveredLink.isDown &&
								hoveredLink.hasMeasuredBps &&
								hoveredLink.trafficBps >= PASSIVE_ACTIVE_BPS &&
								(() => {
									const net = formatBytes(hoveredLink.trafficBps, true, unitNet, false)
									return (
										<span className="text-teal-600 dark:text-teal-300 font-medium tabular-nums">
											{decimalString(net.value, net.value >= 100 ? 1 : 2)} {net.unit}
										</span>
									)
								})()}
							{hoveredLink.labels.map((lbl) => (
								<span
									key={lbl}
									className="inline-flex items-center rounded px-1.5 py-px text-[10px] font-medium bg-sky-500/15 text-sky-600 dark:text-sky-300"
								>
									{lbl}
								</span>
							))}
							{hoveredLink.hasStatic && hoveredLink.labels.length === 0 && !hoveredLink.hasPassive && (
								<span className="inline-flex items-center rounded px-1.5 py-px text-[10px] font-medium bg-sky-500/15 text-sky-600 dark:text-sky-300">
									{t`Static`}
								</span>
							)}
							{hoveredLink.hasMonitor && !hoveredLink.hasPassive && !hoveredLink.hasStatic && (
								<span className="inline-flex items-center rounded px-1.5 py-px text-[10px] font-medium bg-muted text-muted-foreground">
									{t`Monitor`}
								</span>
							)}
							{hoveredLink.isDown ? (
								<span className="text-red-400 font-medium tabular-nums">
									{hoveredLink.loss1h > 0 ? `${decimalString(hoveredLink.loss1h, 1)}% loss` : t`Offline`}
								</span>
							) : (
								hoveredLink.latencyUs !== null && (
									<span className="text-muted-foreground tabular-nums">
										{formatMicroseconds(hoveredLink.latencyUs)}
										{hoveredLink.loss1h > 0 ? ` · ${decimalString(hoveredLink.loss1h, 1)}% loss` : ""}
									</span>
								)
							)}
							<button
								type="button"
								onClick={() =>
									void triggerPathProbe(hoveredLink.links[0].from.system.id, hoveredLink.links[0].to.system.id)
								}
								className="ms-1 inline-flex items-center gap-1 rounded border border-border/70 bg-muted/60 hover:bg-accent px-1.5 py-px text-[10px] font-medium text-foreground transition-colors cursor-pointer"
							>
								{traceLoading ? <Loader2Icon className="size-2.5 animate-spin" /> : <RadarIcon className="size-2.5" />}
								{t`Trace`}
							</button>
						</div>
					)}

					{/* Frosted-glass hovered mesh cable summary badge (mesh mode) */}
					{isMeshMode && hoveredMeshLink && !dragging && (
						<div
							data-map-control
							onMouseEnter={() => {
								linkBarHoverRef.current = true
							}}
							onMouseLeave={() => {
								linkBarHoverRef.current = false
								setHoveredMeshLinkKey(null)
							}}
							onClick={(e) => e.stopPropagation()}
							className="absolute bottom-2 left-2 z-20 flex flex-wrap items-center gap-x-2 gap-y-0.5 max-w-[calc(100%-14rem)] rounded-md border border-border/70 bg-background/85 backdrop-blur-md px-2.5 py-1 text-xs shadow-xs text-foreground"
						>
							<span
								className="size-1.5 rounded-full shrink-0"
								style={{ backgroundColor: MESH_TIER_COLOR[hoveredMeshLink.tier] }}
							/>
							<span className="font-medium truncate">
								{systemById.get(hoveredMeshLink.primary.from)?.name ?? hoveredMeshLink.primary.from} ↔{" "}
								{systemById.get(hoveredMeshLink.primary.to)?.name ?? hoveredMeshLink.primary.to}
							</span>
							{(hoveredMeshLink.corridor || hoveredMeshRoute?.corridor) && (
								<span className="inline-flex items-center rounded px-1.5 py-px text-[10px] font-medium bg-muted/80 text-muted-foreground">
									{hoveredMeshLink.corridor || hoveredMeshRoute?.corridor}
								</span>
							)}
							{hoveredMeshRoute?.isDetour && (
								<span className="inline-flex items-center rounded px-1.5 py-px text-[10px] font-medium bg-amber-500/15 text-amber-600 dark:text-amber-300">
									{t`Detour`}
								</span>
							)}
							<span
								className={cn(
									"font-medium tabular-nums",
									hoveredMeshLink.tier === "fast"
										? "text-emerald-600 dark:text-emerald-400"
										: hoveredMeshLink.tier === "medium"
											? "text-amber-600 dark:text-amber-400"
											: "text-red-500 dark:text-red-400"
								)}
							>
								{hoveredMeshLink.reached && hoveredMeshLink.rttUs !== null
									? formatMicroseconds(hoveredMeshLink.rttUs)
									: t`Unreachable`}
								{hoveredMeshLink.loss > 0 ? ` · ${decimalString(hoveredMeshLink.loss, 1)}%` : ""}
							</span>
							<button
								type="button"
								onClick={() => void triggerPathProbe(hoveredMeshLink.primary.from, hoveredMeshLink.primary.to)}
								className="ms-1 inline-flex items-center gap-1 rounded border border-border/70 bg-muted/60 hover:bg-accent px-1.5 py-px text-[10px] font-medium text-foreground transition-colors cursor-pointer"
							>
								{traceLoading ? <Loader2Icon className="size-2.5 animate-spin" /> : <RadarIcon className="size-2.5" />}
								{t`Trace`}
							</button>
						</div>
					)}

					{/* Mesh mode empty state prompt */}
					{isMeshMode && routedMeshLinks.length === 0 && !hoveredMeshLink && !dragging && (
						<div
							data-map-control
							onClick={(e) => e.stopPropagation()}
							className="absolute bottom-2 left-2 z-20 flex items-center gap-2 rounded-md border border-border/70 bg-background/85 backdrop-blur-md px-2.5 py-1 text-xs text-muted-foreground shadow-xs"
						>
							<span>{t`No overseas mesh links yet`}</span>
							<button
								type="button"
								onClick={() => setMeshSettingsOpen(true)}
								className="rounded border border-border bg-muted/60 hover:bg-accent px-1.5 py-px text-[11px] font-medium text-foreground transition-colors cursor-pointer"
							>
								{t`Configure mesh`}
							</button>
						</div>
					)}

					{/* Mesh mode minimal RTT legend */}
					{isMeshMode && (
						<div
							data-map-control
							onClick={(e) => e.stopPropagation()}
							className="absolute top-2 right-2 z-20 flex items-center gap-2.5 rounded-md border border-border/70 bg-background/80 backdrop-blur-md px-2 py-1 text-[10px] text-muted-foreground shadow-xs select-none"
						>
							<span className="inline-flex items-center gap-1">
								<span className="size-1.5 rounded-full bg-emerald-500" />
								&lt;60ms
							</span>
							<span className="inline-flex items-center gap-1">
								<span className="size-1.5 rounded-full bg-amber-500" />
								60–150ms
							</span>
							<span className="inline-flex items-center gap-1">
								<span className="size-1.5 rounded-full bg-red-400" />
								&gt;150ms
							</span>
						</div>
					)}

					{/* Mesh Focus Mode floating detail card for clicked overseas mesh node */}
					{isMeshMode && focusedMeshPinned && !dragging && (
						<div
							data-map-control
							onClick={(e) => e.stopPropagation()}
							className="absolute top-2 left-2 z-20 w-64 max-w-[calc(100%-1rem)] rounded-md border border-border/80 bg-popover/95 text-popover-foreground backdrop-blur-md shadow-md p-2 text-xs"
						>
							<div className="flex items-center justify-between gap-2 pb-1.5 mb-1.5 border-b">
								<div className="min-w-0 flex items-center gap-1.5 font-semibold">
									{focusedMeshPinned.loc.country && (
										<span className={`fi fi-${focusedMeshPinned.loc.country.toLowerCase()} shrink-0`} />
									)}
									<span className="truncate">{focusedMeshPinned.system.name}</span>
								</div>
								<div className="flex items-center gap-1 shrink-0">
									<button
										type="button"
										onClick={() => navigate(getPagePath($router, "system", { id: focusedMeshPinned.system.id }))}
										className="rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
									>
										{t`Details`}
									</button>
									<button
										type="button"
										aria-label={t`Close`}
										onClick={() => setFocusedMeshNodeId(null)}
										className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
									>
										<XIcon className="size-3.5" />
									</button>
								</div>
							</div>
							<div className="text-[10px] text-muted-foreground mb-1">{t`Mesh Peers`}</div>
							{focusedMeshPeers.length === 0 ? (
								<div className="py-2 text-center text-muted-foreground">{t`No mesh peers`}</div>
							) : (
								<div className="grid gap-1 max-h-40 overflow-y-auto pe-0.5">
									{focusedMeshPeers.map((peer) => (
										<div
											key={peer.peerId}
											className="flex items-center justify-between gap-1.5 rounded px-1.5 py-1 hover:bg-muted/60"
										>
											<span className="truncate font-medium">
												{peer.peerSystem?.name ?? peer.peerId}
											</span>
											<div className="flex items-center gap-1.5 shrink-0">
												<span
													className={cn(
														"tabular-nums font-medium",
														peer.tier === "fast"
															? "text-emerald-600 dark:text-emerald-400"
															: peer.tier === "medium"
																? "text-amber-600 dark:text-amber-400"
																: "text-red-500 dark:text-red-400"
													)}
												>
													{peer.reached && peer.rttUs !== null ? formatMicroseconds(peer.rttUs) : t`Unreachable`}
												</span>
												<button
													type="button"
													onClick={() => void triggerPathProbe(focusedMeshPinned.system.id, peer.peerId)}
													title={t`Trace`}
													className="inline-flex items-center rounded border border-border/70 bg-background/70 hover:bg-accent p-0.5 text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
												>
													<RadarIcon className="size-3" />
												</button>
											</div>
										</div>
									))}
								</div>
							)}
						</div>
					)}

					{/* Bottom-right map controls + subtle TeleGeography CC BY-NC-SA attribution */}
					<div
						data-map-control
						onClick={(e) => e.stopPropagation()}
						className="absolute bottom-2 right-2 z-20 flex items-center gap-1.5"
					>
						<a
							href="https://www.submarinecablemap.com/"
							target="_blank"
							rel="noreferrer"
							className="text-[9px] leading-none text-muted-foreground/45 hover:text-muted-foreground/80 transition-colors select-none"
						>
							TeleGeography
						</a>
						<div className="flex items-center gap-0.5 rounded-md border bg-background/85 backdrop-blur-xs p-0.5 shadow-xs text-foreground">
							<Button
								type="button"
								variant="ghost"
								size="icon"
								className={cn("h-6", staticLinks.length > 0 ? "w-auto px-1.5 gap-1" : "size-6")}
								aria-label={t`Static links`}
								title={t`Static links`}
								onClick={() => setLinksDialogOpen(true)}
							>
								<Link2Icon className="size-3.5" />
								{staticLinks.length > 0 && (
									<span className="text-[10px] tabular-nums text-muted-foreground">{staticLinks.length}</span>
								)}
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="icon"
								className={cn("h-6", meshNodeCount > 0 ? "w-auto px-1.5 gap-1" : "size-6")}
								aria-label={t`Mesh Settings`}
								title={t`Mesh Settings`}
								onClick={() => setMeshSettingsOpen(true)}
							>
								<NetworkIcon
									className={cn("size-3.5", meshState?.enabled && "text-emerald-500 dark:text-emerald-400")}
								/>
								{meshNodeCount > 0 && (
									<span className="text-[10px] tabular-nums text-muted-foreground">{meshNodeCount}</span>
								)}
							</Button>
							<span className="mx-0.5 h-3.5 w-px bg-border" aria-hidden="true" />
							{zoom > MIN_ZOOM && (
								<span className="px-1.5 text-[11px] tabular-nums text-muted-foreground select-none">
									{zoom.toFixed(1)}x
								</span>
							)}
							<Button
								type="button"
								variant="ghost"
								size="icon"
								className="size-6"
								disabled={zoom >= MAX_ZOOM}
								aria-label={t`Zoom in`}
								title={t`Zoom in`}
								onClick={() => applyZoom(zoom * 1.6)}
							>
								<PlusIcon className="size-3.5" />
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="icon"
								className="size-6"
								disabled={zoom <= MIN_ZOOM}
								aria-label={t`Zoom out`}
								title={t`Zoom out`}
								onClick={() => applyZoom(zoom / 1.6)}
							>
								<MinusIcon className="size-3.5" />
							</Button>
							{zoom > MIN_ZOOM && (
								<Button
									type="button"
									variant="ghost"
									size="icon"
									className="size-6"
									aria-label={t`Reset view`}
									title={t`Reset view`}
									onClick={resetView}
								>
									<RotateCcwIcon className="size-3.5" />
								</Button>
							)}
						</div>
					</div>
				</div>

				{/* Interactive hover/click popover rendered outside overflow-hidden so it never clips */}
				{activeCluster && !dragging && renderOverlay(activeCluster)}
			</div>

			{unlocated > 0 && (
				<p className="text-xs text-muted-foreground mt-1">{t`${unlocated} systems without location`}</p>
			)}

			{/* Compact Static / WireGuard Links Editor Dialog */}
			<Dialog open={linksDialogOpen} onOpenChange={setLinksDialogOpen}>
				<DialogContent className="sm:max-w-md">
					<DialogHeader>
						<DialogTitle className="flex items-center gap-2 text-base">
							<Link2Icon className="size-4 text-muted-foreground" />
							{t`Static Links`}
						</DialogTitle>
						<DialogDescription className="text-xs">
							{t`Add manual tunnel links (such as WireGuard or UDP) between systems. Live TCP connections between monitored systems appear automatically.`}
						</DialogDescription>
					</DialogHeader>

					<form onSubmit={handleAddStaticLink} className="grid gap-2.5">
						<div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
							<Select value={draftFrom} onValueChange={setDraftFrom}>
								<SelectTrigger className="h-9 text-xs">
									<SelectValue placeholder={t`From system`} />
								</SelectTrigger>
								<SelectContent>
									{sortedSystems.map((s) => (
										<SelectItem key={s.id} value={s.id} disabled={s.id === draftTo}>
											<span className="inline-flex items-center gap-1.5">
												<span className={cn("size-1.5 rounded-full shrink-0", STATUS_DOT[s.status] ?? "")} />
												<span className="truncate">{s.name}</span>
											</span>
										</SelectItem>
									))}
								</SelectContent>
							</Select>

							<ArrowRightIcon className="size-3.5 text-muted-foreground shrink-0" />

							<Select value={draftTo} onValueChange={setDraftTo}>
								<SelectTrigger className="h-9 text-xs">
									<SelectValue placeholder={t`To system`} />
								</SelectTrigger>
								<SelectContent>
									{sortedSystems.map((s) => (
										<SelectItem key={s.id} value={s.id} disabled={s.id === draftFrom}>
											<span className="inline-flex items-center gap-1.5">
												<span className={cn("size-1.5 rounded-full shrink-0", STATUS_DOT[s.status] ?? "")} />
												<span className="truncate">{s.name}</span>
											</span>
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>

						<div className="flex items-center gap-2">
							<Input
								value={draftLabel}
								onChange={(e) => setDraftLabel(e.target.value)}
								placeholder={t`Label (optional, e.g. WG)`}
								maxLength={24}
								className="h-9 text-xs"
							/>
							<Button
								type="submit"
								size="sm"
								disabled={!draftFrom || !draftTo || draftFrom === draftTo}
								className="h-9 px-3 shrink-0"
							>
								<PlusIcon className="size-3.5 me-1" />
								{t`Add`}
							</Button>
						</div>
					</form>

					<div className="border-t pt-3">
						{staticLinks.length === 0 ? (
							<p className="text-xs text-muted-foreground text-center py-3">
								{t`No static links configured yet.`}
							</p>
						) : (
							<div className="grid gap-1 max-h-52 overflow-y-auto pe-1">
								{staticLinks.map((item) => {
									const fromSys = systemById.get(item.from)
									const toSys = systemById.get(item.to)
									return (
										<div
											key={item.id}
											className="flex items-center justify-between gap-2 rounded-md border bg-muted/30 px-2.5 py-1.5 text-xs"
										>
											<div className="min-w-0 flex items-center gap-1.5 flex-wrap">
												<span className="font-medium truncate max-w-[115px]">
													{fromSys?.name ?? item.from}
												</span>
												<ArrowRightIcon className="size-3 text-muted-foreground shrink-0" />
												<span className="font-medium truncate max-w-[115px]">
													{toSys?.name ?? item.to}
												</span>
												{item.label && (
													<Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-medium">
														{item.label}
													</Badge>
												)}
											</div>
											<Button
												type="button"
												variant="ghost"
												size="icon"
												className="size-6 shrink-0 text-muted-foreground hover:text-destructive"
												aria-label={t`Remove link`}
												onClick={() => handleRemoveStaticLink(item.id)}
											>
												<Trash2Icon className="size-3.5" />
											</Button>
										</div>
									)
								})}
							</div>
						)}
					</div>

					<div className="flex items-center justify-between text-[11px] text-muted-foreground border-t pt-2.5 tabular-nums">
						<span>
							{linkCounts.passive} {t`live TCP`} · {staticLinks.length} {t`static`} · {linkCounts.monitor}{" "}
							{t`monitor`}
						</span>
						<span>{t`Saved locally`}</span>
					</div>
				</DialogContent>
			</Dialog>

			{/* On-Demand Active Path Probing Hop Trace Drawer */}
			<HopTraceSheet
				open={traceOpen}
				onOpenChange={setTraceOpen}
				fromSystem={tracePair ? (systemById.get(tracePair.from) ?? null) : null}
				toSystem={tracePair ? (systemById.get(tracePair.to) ?? null) : null}
				link={activeTraceLink}
				loading={traceLoading}
				error={traceError}
				onReprobe={handleReprobe}
				onSwapDirection={handleSwapDirection}
			/>

			{/* Overseas Mesh & Node Roles Settings Dialog */}
			<MeshSettingsDialog
				open={meshSettingsOpen}
				onOpenChange={setMeshSettingsOpen}
				systems={rawSystems}
				meshState={meshState}
			/>
		</div>
	)
}
