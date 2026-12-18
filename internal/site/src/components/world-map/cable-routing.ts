/**
 * Pacific-centered (150°E) Miller Cylindrical projection and submarine/terrestrial
 * cable routing engine for DottedWorldMap.
 *
 * Uses real submarine cable geometries extracted & simplified from TeleGeography's
 * Submarine Cable Map (`cable-data.json`) combined with major terrestrial fiber
 * corridors, latency-aware alternative corridor Dijkstra routing, endpoint hook
 * pruning, parallel lane offsetting, and Centripetal Catmull-Rom (alpha = 0.5)
 * cubic Bezier curves for kink-free, sweeping ocean arcs.
 */

import rawCableData from "./cable-data.json" with { type: "json" }

export interface MapProjectionParams {
	projection?: "miller"
	centerLon: number
	latMin: number
	latMax: number
	width: number
	viewWidth?: number
	height: number
	yMin?: number
	yMax?: number
}

export interface WorldMapData extends MapProjectionParams {
	projection: "miller"
	source: string
	dotRadius: number
	gridStepX: number
	gridStepY: number
	yMin: number
	yMax: number
	/** Compact precomputed land dot coordinates [[x, y], ...] in SVG viewBox units */
	dots: [number, number][]
}

export interface GeoPoint {
	lat: number
	lon: number
}

export interface ScreenPoint {
	x: number
	y: number
}

export type CableSegmentKind = "sub" | "land"

export interface TypedCableSegment {
	d: string
	kind: CableSegmentKind
}

export interface RouteCableOptions {
	/** Measured RTT in microseconds; enables latency-aware corridor selection & detour detection on long-haul routes */
	latencyUs?: number | null
	/** Perpendicular lane offset in SVG map units (e.g. ±0.28 * laneIndex) to separate overlapping parallel routes */
	laneOffset?: number
}

export interface RoutedCable {
	/** One SVG path `d` string per continuous segment (2 segments only when wrapping across the 30°W Atlantic seam) */
	segments: string[]
	/** Styled submarine vs. terrestrial sub-paths sharing exact Catmull-Rom tangents with `segments` */
	typedSegments: TypedCableSegment[]
	/** Coastal CLS landing-station coordinates at sea↔land transitions along the routed path */
	landingPoints: ScreenPoint[]
	/** Approximate total visual length in SVG map units (used for consistent animation speed) */
	totalLength: number
	/** Midpoint in SVG map units for placing a floating latency label */
	labelPoint: ScreenPoint
	/** Whether the route wraps across the left/right map edge seam (30°W mid-Atlantic on 150°E map) */
	wraps: boolean
	/** Backward-compatible alias for `wraps` (false for trans-Pacific routes on 150°E Pacific-centered map) */
	wrapsPacific: boolean
	/** Dominant submarine or terrestrial corridor name along the route */
	corridor?: string
	/** True when measured latency on a long-haul link (>3000 km) exceeds 1.8x the theoretical fiber RTT lower bound */
	isDetour?: boolean
}

const DEG2RAD = Math.PI / 180

/** Default 150°E Miller projection parameters matching `map-data.json` (used for precomputed ghost backbone). */
const DEFAULT_PROJ: MapProjectionParams = {
	projection: "miller",
	centerLon: 150,
	latMin: -60,
	latMax: 80,
	width: 145,
	height: 70,
}

/** Miller Cylindrical raw Y coordinate (radians) for a latitude in degrees. */
export function millerY(latDeg: number): number {
	const phi = latDeg * DEG2RAD
	return 1.25 * Math.log(Math.tan(Math.PI / 4 + 0.4 * phi))
}

/** Inverse Miller Cylindrical raw Y coordinate back to latitude in degrees. */
export function inverseMillerY(my: number): number {
	return (2.5 * (Math.atan(Math.exp(0.8 * my)) - Math.PI / 4)) / DEG2RAD
}

/** Wrap longitude relative to `centerLon` cleanly into [-180, +180). */
export function wrapDeltaLon(lon: number, centerLon: number): number {
	return ((((lon - centerLon + 180) % 360) + 360) % 360) - 180
}

/**
 * Exact closed-form 150°E-centered Miller Cylindrical projection matching `map-data.json`.
 * Maps lon in [centerLon - 180, centerLon + 180) -> x in [0, width],
 * and lat in [latMin, latMax] -> y in [height, 0].
 */
export function projectLatLon(lat: number, lon: number, proj: MapProjectionParams): ScreenPoint {
	const clampedLat = Math.max(proj.latMin, Math.min(proj.latMax, lat))
	const dLon = wrapDeltaLon(lon, proj.centerLon)
	const yMin = proj.yMin ?? millerY(proj.latMin)
	const yMax = proj.yMax ?? millerY(proj.latMax)
	const my = millerY(clampedLat)
	return {
		x: ((dLon + 180) / 360) * proj.width,
		y: ((yMax - my) / (yMax - yMin)) * proj.height,
	}
}

/** Haversine great-circle distance in km */
export function haversineKm(a: GeoPoint, b: GeoPoint): number {
	const dLat = (b.lat - a.lat) * DEG2RAD
	const dLon = (b.lon - a.lon) * DEG2RAD
	const lat1 = a.lat * DEG2RAD
	const lat2 = b.lat * DEG2RAD
	const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2
	return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)))
}

interface CableNode {
	id: string
	lat: number
	lon: number
	hub: boolean
}

interface AdjEntry {
	to: string
	cost: number
	distKm: number
	kind: CableSegmentKind
	corridor?: string
	edgeKey: string
	via: [number, number][]
}

type RawNodeTuple = [string, number, number, number]
type RawEdgeTuple = [string, string, string, number, [number, number][], number?]

const cableData = rawCableData as unknown as {
	corridors?: string[]
	nodes: RawNodeTuple[]
	edges: RawEdgeTuple[]
}

const CORRIDOR_NAMES: string[] = Array.isArray(cableData.corridors) ? cableData.corridors : []

// Build routing graph once at module load from precomputed TeleGeography + terrestrial data
const NODES: CableNode[] = cableData.nodes.map(([id, lat, lon, isHub]) => ({
	id,
	lat,
	lon,
	hub: isHub === 1,
}))
const NODE_BY_ID = new Map<string, CableNode>(NODES.map((n) => [n.id, n]))
const HUB_NODES = NODES.filter((n) => n.hub)

const ADJ = new Map<string, AdjEntry[]>()
for (const n of NODES) ADJ.set(n.id, [])

for (const rawEdge of cableData.edges) {
	const [aId, bId, rawKind, weight, via, corridorIdx] = rawEdge
	const na = NODE_BY_ID.get(aId)
	const nb = NODE_BY_ID.get(bId)
	if (!na || !nb) continue
	const kind: CableSegmentKind = rawKind === "sub" ? "sub" : "land"
	const corridor = typeof corridorIdx === "number" ? CORRIDOR_NAMES[corridorIdx] : undefined
	const pts: GeoPoint[] = [na, ...via.map(([lat, lon]) => ({ lat, lon })), nb]
	let distKm = 0
	for (let i = 0; i < pts.length - 1; i++) {
		distKm += haversineKm(pts[i], pts[i + 1])
	}
	const cost = distKm * (weight || 1)
	const edgeKey = aId < bId ? `${aId}|${bId}|${kind}` : `${bId}|${aId}|${kind}`
	const viaRev = [...via].reverse()
	ADJ.get(aId)!.push({ to: bId, cost, distKm, kind, corridor, edgeKey, via })
	ADJ.get(bId)!.push({ to: aId, cost, distKm, kind, corridor, edgeKey, via: viaRev })
}

/** Find up to k nearest attachable landing stations / terrestrial IX hubs within maxKm */
function nearestHubs(pt: GeoPoint, k = 3, maxKm = 2600): { id: string; dist: number }[] {
	const list: { id: string; dist: number }[] = []
	for (const h of HUB_NODES) {
		const d = haversineKm(pt, h)
		if (d <= maxKm) list.push({ id: h.id, dist: d })
	}
	list.sort((a, b) => a.dist - b.dist)
	return list.slice(0, k)
}

interface PathStep {
	id: string
	via: [number, number][]
	kind: CableSegmentKind
	corridor?: string
	distKm: number
	edgeKey?: string
}

interface CandidatePath {
	chain: PathStep[]
	pathKm: number
	edgeKeys: string[]
	corridor?: string
}

interface GeoRouteResult {
	points: GeoPoint[]
	/** Length = points.length - 1; segment kind for each consecutive point pair */
	spanKinds: CableSegmentKind[]
	pathKm: number
	corridor?: string
}

/** Pick the dominant corridor along a path, prioritizing submarine corridors on mixed trans-oceanic routes. */
function dominantCorridor(chain: PathStep[]): string | undefined {
	const subDist = new Map<string, number>()
	const landDist = new Map<string, number>()
	let totalSub = 0
	let totalLand = 0
	for (const step of chain) {
		if (!step.corridor || step.distKm <= 0) continue
		if (step.kind === "sub") {
			totalSub += step.distKm
			subDist.set(step.corridor, (subDist.get(step.corridor) ?? 0) + step.distKm)
		} else {
			totalLand += step.distKm
			landDist.set(step.corridor, (landDist.get(step.corridor) ?? 0) + step.distKm)
		}
	}
	const total = totalSub + totalLand
	if (total <= 0) return undefined
	const pickMax = (m: Map<string, number>) => {
		let best: string | undefined
		let bestVal = -1
		for (const [k, v] of m) {
			if (v > bestVal) {
				bestVal = v
				best = k
			}
		}
		return best
	}
	// If submarine fiber makes up >= 28% of the route, report the primary submarine corridor
	if (totalSub > 0 && totalSub / total >= 0.28) {
		return pickMax(subDist)
	}
	return pickMax(landDist) ?? pickMax(subDist)
}

/** Run Dijkstra over the cable graph with optional per-edge cost multipliers (for K-alternative corridors). */
function runDijkstra(
	startHubs: { id: string; dist: number }[],
	endHubs: { id: string; dist: number }[],
	maxAllowedCost: number,
	edgePenalties?: Map<string, number>
): CandidatePath | null {
	const START = "__start__"
	const END = "__end__"
	const dist = new Map<string, number>([[START, 0]])
	const prev = new Map<
		string,
		{ id: string; via: [number, number][]; kind: CableSegmentKind; corridor?: string; distKm: number; edgeKey?: string }
	>()
	const visited = new Set<string>()
	const endMap = new Map(endHubs.map((h) => [h.id, h.dist]))

	const candidates = new Set<string>([START])
	while (candidates.size > 0) {
		let cur = ""
		let best = Infinity
		for (const id of candidates) {
			const d = dist.get(id) ?? Infinity
			if (d < best) {
				best = d
				cur = id
			}
		}
		if (!cur || best === Infinity) break
		candidates.delete(cur)
		visited.add(cur)
		if (cur === END) break

		if (cur === START) {
			for (const h of startHubs) {
				if (visited.has(h.id)) continue
				const nd = h.dist * 1.04
				if (nd < (dist.get(h.id) ?? Infinity)) {
					dist.set(h.id, nd)
					prev.set(h.id, { id: START, via: [], kind: "land", distKm: h.dist })
					candidates.add(h.id)
				}
			}
			continue
		}

		const toEnd = endMap.get(cur)
		if (toEnd !== undefined && !visited.has(END)) {
			const nd = best + toEnd * 1.04
			if (nd < (dist.get(END) ?? Infinity)) {
				dist.set(END, nd)
				prev.set(END, { id: cur, via: [], kind: "land", distKm: toEnd })
				candidates.add(END)
			}
		}

		for (const edge of ADJ.get(cur) ?? []) {
			if (visited.has(edge.to)) continue
			const mult = edgePenalties?.get(edge.edgeKey) ?? 1
			const nd = best + edge.cost * mult
			if (nd < (dist.get(edge.to) ?? Infinity)) {
				dist.set(edge.to, nd)
				prev.set(edge.to, {
					id: cur,
					via: edge.via,
					kind: edge.kind,
					corridor: edge.corridor,
					distKm: edge.distKm,
					edgeKey: edge.edgeKey,
				})
				candidates.add(edge.to)
			}
		}
	}

	const totalCost = dist.get(END)
	if (totalCost === undefined) return null

	const chain: PathStep[] = []
	let cur = END
	let pathKm = 0
	const edgeKeys: string[] = []
	while (cur !== START) {
		const p = prev.get(cur)
		if (!p) return null
		chain.push({
			id: cur,
			via: p.via,
			kind: p.kind,
			corridor: p.corridor,
			distKm: p.distKm,
			edgeKey: p.edgeKey,
		})
		pathKm += p.distKm
		if (p.edgeKey) edgeKeys.push(p.edgeKey)
		cur = p.id
	}
	if (pathKm > maxAllowedCost) return null
	chain.reverse()
	edgeKeys.reverse()
	return { chain, pathKm, edgeKeys, corridor: dominantCorridor(chain) }
}

/** Materialize a Dijkstra chain into deduplicated GeoPoints with matching per-span kinds. */
function materializeChain(from: GeoPoint, to: GeoPoint, candidate: CandidatePath): GeoRouteResult {
	const rawPts: GeoPoint[] = [from]
	const rawKinds: CableSegmentKind[] = []

	for (const step of candidate.chain) {
		for (const [lat, lon] of step.via) {
			rawPts.push({ lat, lon })
			rawKinds.push(step.kind)
		}
		if (step.id !== "__end__") {
			const node = NODE_BY_ID.get(step.id)
			if (node) {
				const dFrom = haversineKm(from, node)
				const dTo = haversineKm(to, node)
				if (dFrom > 120 && dTo > 120) {
					rawPts.push({ lat: node.lat, lon: node.lon })
					rawKinds.push(step.kind)
				}
			}
		}
	}
	rawPts.push(to)
	const lastStep = candidate.chain[candidate.chain.length - 1]
	rawKinds.push(lastStep ? lastStep.kind : "land")

	// Deduplicate tightly clustered consecutive waypoints while preserving sea↔land transition vertices
	const points: GeoPoint[] = [rawPts[0]]
	const spanKinds: CableSegmentKind[] = []
	for (let i = 1; i < rawPts.length; i++) {
		const isLast = i === rawPts.length - 1
		const prevKind = rawKinds[i - 1]
		const nextKind = i < rawKinds.length ? rawKinds[i] : prevKind
		const isTransition = !isLast && prevKind !== nextKind
		if (isLast || isTransition || haversineKm(points[points.length - 1], rawPts[i]) > 140) {
			points.push(rawPts[i])
			spanKinds.push(prevKind)
		}
	}

	return {
		points,
		spanKinds,
		pathKm: candidate.pathKm,
		corridor: candidate.corridor,
	}
}

/**
 * Dijkstra shortest path (with latency-aware alternative corridor selection for long-haul >3000 km links)
 * over the TeleGeography submarine + terrestrial backbone.
 */
function findCableGeoRoute(from: GeoPoint, to: GeoPoint, latencyUs?: number | null): GeoRouteResult {
	const directKm = haversineKm(from, to)
	// Short regional/intra-city links: direct gentle arc without detouring to a hub
	if (directKm < 450) {
		return { points: [from, to], spanKinds: ["land"], pathKm: directKm }
	}

	const startHubs = nearestHubs(from, 3)
	const endHubs = nearestHubs(to, 3)
	if (!startHubs.length || !endHubs.length) {
		const pts = interpolateGreatCircle(from, to)
		return { points: pts, spanKinds: new Array(pts.length - 1).fill("sub"), pathKm: directKm }
	}

	const primary = runDijkstra(startHubs, endHubs, directKm * 2.1)
	if (!primary) {
		const pts = interpolateGreatCircle(from, to)
		return { points: pts, spanKinds: new Array(pts.length - 1).fill("sub"), pathKm: directKm }
	}

	let chosen = primary

	// For long-haul links (>3000 km) with measured latency, evaluate up to 3 alternative corridors
	// and prefer the corridor whose expected fiber RTT (1.15x–1.5x of pathKm / 100 ms) best matches latencyUs.
	if (directKm > 3000 && typeof latencyUs === "number" && Number.isFinite(latencyUs) && latencyUs > 0) {
		const latencyMs = latencyUs / 1000
		const candidates: CandidatePath[] = [primary]
		const penalties = new Map<string, number>()

		for (let attempt = 1; attempt < 3; attempt++) {
			const last = candidates[candidates.length - 1]
			for (const ek of last.edgeKeys) {
				penalties.set(ek, (penalties.get(ek) ?? 1) * 2.8)
			}
			const alt = runDijkstra(startHubs, endHubs, directKm * 2.75, penalties)
			if (!alt) break
			const sig = alt.edgeKeys.join(",")
			if (!candidates.some((c) => c.edgeKeys.join(",") === sig)) {
				candidates.push(alt)
			}
		}

		if (candidates.length > 1) {
			let bestScore = Infinity
			for (let idx = 0; idx < candidates.length; idx++) {
				const c = candidates[idx]
				const baseRttMs = c.pathKm / 100
				const lowMs = baseRttMs * 1.15
				const highMs = baseRttMs * 1.5
				const midMs = baseRttMs * 1.32
				let err: number
				if (latencyMs >= lowMs && latencyMs <= highMs) {
					// Inside expected physical fiber RTT envelope: slight preference for closer to midpoint
					err = Math.abs(latencyMs - midMs) * 0.25
				} else {
					err = Math.min(Math.abs(latencyMs - lowMs), Math.abs(latencyMs - highMs)) + Math.abs(latencyMs - midMs) * 0.35
				}
				// Tiny tie-breaker favoring the primary shortest corridor when scores are nearly identical
				const score = err + idx * 1.5
				if (score < bestScore) {
					bestScore = score
					chosen = c
				}
			}
		}
	}

	return materializeChain(from, to, chosen)
}

/** Smooth great-circle interpolation fallback */
function interpolateGreatCircle(from: GeoPoint, to: GeoPoint, steps = 8): GeoPoint[] {
	const lat1 = from.lat * DEG2RAD
	const lon1 = from.lon * DEG2RAD
	const lat2 = to.lat * DEG2RAD
	const lon2 = to.lon * DEG2RAD

	const x1 = Math.cos(lat1) * Math.cos(lon1)
	const y1 = Math.cos(lat1) * Math.sin(lon1)
	const z1 = Math.sin(lat1)
	const x2 = Math.cos(lat2) * Math.cos(lon2)
	const y2 = Math.cos(lat2) * Math.sin(lon2)
	const z2 = Math.sin(lat2)

	const dot = Math.max(-1, Math.min(1, x1 * x2 + y1 * y2 + z1 * z2))
	const omega = Math.acos(dot)
	if (omega < 1e-4) return [from, to]
	const sinOmega = Math.sin(omega)

	const pts: GeoPoint[] = []
	for (let i = 0; i <= steps; i++) {
		const f = i / steps
		const a = Math.sin((1 - f) * omega) / sinOmega
		const b = Math.sin(f * omega) / sinOmega
		const x = a * x1 + b * x2
		const y = a * y1 + b * y2
		const z = a * z1 + b * z2
		pts.push({
			lat: Math.atan2(z, Math.sqrt(x * x + y * y)) / DEG2RAD,
			lon: Math.atan2(y, x) / DEG2RAD,
		})
	}
	return pts
}

/** Unwrap screen-space X coordinates so consecutive steps never jump across the map seam */
function unwrapScreenPoints(pts: ScreenPoint[], width: number): ScreenPoint[] {
	if (pts.length <= 1) return pts
	const out: ScreenPoint[] = [{ x: pts[0].x, y: pts[0].y }]
	for (let i = 1; i < pts.length; i++) {
		let x = pts[i].x
		const prevX = out[i - 1].x
		while (x - prevX > width * 0.5) x -= width
		while (x - prevX < -width * 0.5) x += width
		out.push({ x, y: pts[i].y })
	}
	return out
}

function pointSegDist2D(p: ScreenPoint, a: ScreenPoint, b: ScreenPoint): number {
	const dx = b.x - a.x
	const dy = b.y - a.y
	const lenSq = dx * dx + dy * dy
	if (lenSq < 1e-9) return Math.hypot(p.x - a.x, p.y - a.y)
	const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq))
	return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
}

/** Light Douglas-Peucker pass in screen units that preserves protected (CLS transition) vertices */
function simplifyScreenPolylineWithKinds(
	pts: ScreenPoint[],
	kinds: CableSegmentKind[],
	epsilon: number
): { pts: ScreenPoint[]; kinds: CableSegmentKind[] } {
	if (pts.length <= 2) return { pts, kinds }
	const keep = new Uint8Array(pts.length)
	keep[0] = 1
	keep[pts.length - 1] = 1

	// Pin all sea↔land transition vertices so CLS landing stations are never dropped
	const protectedIndices: number[] = [0]
	for (let i = 1; i < pts.length - 1; i++) {
		if (kinds[i - 1] !== kinds[i]) {
			keep[i] = 1
			protectedIndices.push(i)
		}
	}
	protectedIndices.push(pts.length - 1)

	const stack: [number, number][] = []
	for (let s = 0; s < protectedIndices.length - 1; s++) {
		stack.push([protectedIndices[s], protectedIndices[s + 1]])
	}

	while (stack.length > 0) {
		const [start, end] = stack.pop()!
		let maxD = -1
		let maxIdx = -1
		for (let i = start + 1; i < end; i++) {
			const d = pointSegDist2D(pts[i], pts[start], pts[end])
			if (d > maxD) {
				maxD = d
				maxIdx = i
			}
		}
		if (maxD > epsilon && maxIdx !== -1) {
			keep[maxIdx] = 1
			stack.push([start, maxIdx], [maxIdx, end])
		}
	}

	const resPts: ScreenPoint[] = []
	const resKinds: CableSegmentKind[] = []
	for (let i = 0; i < pts.length; i++) {
		if (keep[i]) {
			if (resPts.length > 0) {
				resKinds.push(kinds[i - 1])
			}
			resPts.push(pts[i])
		}
	}
	return { pts: resPts, kinds: resKinds }
}

/** Cosine of the turning angle between incoming segment (a->b) and outgoing segment (b->c); 1 = straight, -1 = hairpin */
function turnCosine(a: ScreenPoint, b: ScreenPoint, c: ScreenPoint): number {
	const v1x = b.x - a.x
	const v1y = b.y - a.y
	const v2x = c.x - b.x
	const v2y = c.y - b.y
	const l1 = Math.hypot(v1x, v1y)
	const l2 = Math.hypot(v2x, v2y)
	if (l1 < 1e-6 || l2 < 1e-6) return 1
	return (v1x * v2x + v1y * v2y) / (l1 * l2)
}

/** Remove vertex `idx` from a polyline + parallel `kinds` array, keeping the dominant adjacent span kind. */
function spliceVertex(pts: ScreenPoint[], kinds: CableSegmentKind[], idx: number) {
	pts.splice(idx, 1)
	// Prefer keeping "sub" when collapsing a tiny transitional dogleg
	const mergedKind: CableSegmentKind = kinds[idx - 1] === "sub" || kinds[idx] === "sub" ? "sub" : "land"
	kinds.splice(idx - 1, 2, mergedKind)
}

/**
 * Clean unwrapped screen waypoints for graceful Stripe/Cloudflare-Radar curves while preserving
 * sea↔land transition vertices (CLS landing stations) and segment kinds.
 */
function polishScreenWaypoints(
	unwrapped: ScreenPoint[],
	spanKinds: CableSegmentKind[]
): { pts: ScreenPoint[]; kinds: CableSegmentKind[] } {
	if (unwrapped.length <= 2) return { pts: unwrapped, kinds: spanKinds }
	let pts = [...unwrapped]
	let kinds = [...spanKinds]

	// 1. Prune backward/acute hooks near start & end (iteratively, up to 3 points from each end)
	for (let pass = 0; pass < 3 && pts.length > 2; pass++) {
		const d01 = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)
		const d02 = Math.hypot(pts[2].x - pts[0].x, pts[2].y - pts[0].y)
		const cosStart = turnCosine(pts[0], pts[1], pts[2])
		if ((d01 < 10 && cosStart < 0.35) || (d01 < 5 && d01 > d02 * 0.45 && cosStart < 0.65) || cosStart < -0.15) {
			spliceVertex(pts, kinds, 1)
			continue
		}
		const n = pts.length
		const dLast = Math.hypot(pts[n - 1].x - pts[n - 2].x, pts[n - 1].y - pts[n - 2].y)
		const dPrev2 = Math.hypot(pts[n - 1].x - pts[n - 3].x, pts[n - 1].y - pts[n - 3].y)
		const cosEnd = turnCosine(pts[n - 3], pts[n - 2], pts[n - 1])
		if ((dLast < 10 && cosEnd < 0.35) || (dLast < 5 && dLast > dPrev2 * 0.45 && cosEnd < 0.65) || cosEnd < -0.15) {
			spliceVertex(pts, kinds, n - 2)
			continue
		}
		break
	}

	// 2. Prune any sharp interior hairpin bends (e.g. ocean branch unit V-turns)
	let changed = true
	while (changed && pts.length > 2) {
		changed = false
		for (let i = 1; i < pts.length - 1; i++) {
			if (turnCosine(pts[i - 1], pts[i], pts[i + 1]) < -0.1) {
				spliceVertex(pts, kinds, i)
				changed = true
				break
			}
		}
	}

	// 3. Light Douglas-Peucker simplification to smooth subtle zigzags while keeping ocean arc shape & CLS transitions
	const totalLen = polylineLength(pts)
	const eps = totalLen > 30 ? 0.85 : totalLen > 12 ? 0.5 : 0.3
	const simplified = simplifyScreenPolylineWithKinds(pts, kinds, eps)
	pts = simplified.pts
	kinds = simplified.kinds

	// 4. Ensure interior points are comfortably spaced from start/end and neighbors (always keeping CLS transitions)
	if (pts.length > 2 && totalLen > 10) {
		const minGap = totalLen > 30 ? 3.2 : 2.0
		const spacedPts: ScreenPoint[] = [pts[0]]
		const spacedKinds: CableSegmentKind[] = []
		for (let i = 1; i < pts.length - 1; i++) {
			const isTransition = kinds[i - 1] !== kinds[i]
			const prev = spacedPts[spacedPts.length - 1]
			const dPrev = Math.hypot(pts[i].x - prev.x, pts[i].y - prev.y)
			const dEnd = Math.hypot(pts[pts.length - 1].x - pts[i].x, pts[pts.length - 1].y - pts[i].y)
			if (isTransition || (dPrev >= minGap && dEnd >= minGap * 0.85)) {
				spacedKinds.push(kinds[i - 1])
				spacedPts.push(pts[i])
			}
		}
		spacedKinds.push(kinds[kinds.length - 1])
		spacedPts.push(pts[pts.length - 1])
		pts = spacedPts
		kinds = spacedKinds
	}

	return { pts, kinds }
}

/**
 * Apply a smooth perpendicular normal offset to unwrapped screen waypoints so parallel links
 * sharing the same corridor fan out cleanly without stacking pixel-for-pixel.
 * Tapered smoothly to 0 at start and end via sin(pi * t) so endpoints stay pinned on cluster markers.
 */
export function offsetScreenWaypoints(pts: ScreenPoint[], laneOffset: number): ScreenPoint[] {
	if (!laneOffset || Math.abs(laneOffset) < 1e-4 || pts.length < 2) return pts
	// If only 2 points (direct link), insert a midpoint so the offset bows smoothly
	const work =
		pts.length === 2
			? [pts[0], { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 }, pts[1]]
			: pts

	const totalLen = polylineLength(work)
	if (totalLen < 1e-4) return pts

	const out: ScreenPoint[] = [{ x: work[0].x, y: work[0].y }]
	let acc = 0
	for (let i = 1; i < work.length - 1; i++) {
		acc += Math.hypot(work[i].x - work[i - 1].x, work[i].y - work[i - 1].y)
		const t = acc / totalLen
		// Smooth bell taper: 0 at endpoints, full offset in the interior
		const taper = Math.sin(Math.PI * t)
		const tx = work[i + 1].x - work[i - 1].x
		const ty = work[i + 1].y - work[i - 1].y
		const tLen = Math.hypot(tx, ty)
		if (tLen < 1e-6) {
			out.push({ x: work[i].x, y: work[i].y })
			continue
		}
		const nx = -ty / tLen
		const ny = tx / tLen
		out.push({
			x: work[i].x + nx * laneOffset * taper,
			y: work[i].y + ny * laneOffset * taper,
		})
	}
	out.push({ x: work[work.length - 1].x, y: work[work.length - 1].y })
	return out
}

interface SplitChunk {
	pts: ScreenPoint[]
	kinds: CableSegmentKind[]
}

/**
 * Split an unwrapped polyline across the map's left/right boundaries (`x = 0` and `x = width`),
 * preserving per-span `"sub" | "land"` kinds across the seam.
 */
function splitAcrossMapSeamWithKinds(
	unwrapped: ScreenPoint[],
	spanKinds: CableSegmentKind[],
	width: number
): { chunks: SplitChunk[]; wrapped: boolean } {
	if (unwrapped.length < 2) return { chunks: [], wrapped: false }

	const modX = (x: number) => ((x % width) + width) % width
	const chunks: SplitChunk[] = []
	let curPts: ScreenPoint[] = [{ x: modX(unwrapped[0].x), y: unwrapped[0].y }]
	let curKinds: CableSegmentKind[] = []
	let wrapped = false

	for (let i = 1; i < unwrapped.length; i++) {
		const p0 = unwrapped[i - 1]
		const p1 = unwrapped[i]
		const spanKind = spanKinds[i - 1] ?? "sub"
		const k0 = Math.floor(p0.x / width)
		const k1 = Math.floor(p1.x / width)

		if (k0 === k1) {
			curPts.push({ x: p1.x - k1 * width, y: p1.y })
			curKinds.push(spanKind)
			continue
		}

		wrapped = true
		const step = k1 > k0 ? 1 : -1
		let curK = k0
		while (curK !== k1) {
			const boundaryX = step > 0 ? (curK + 1) * width : curK * width
			const t = (boundaryX - p0.x) / (p1.x - p0.x)
			const edgeY = p0.y + t * (p1.y - p0.y)
			const exitX = step > 0 ? width : 0
			const enterX = step > 0 ? 0 : width
			curPts.push({ x: exitX, y: edgeY })
			curKinds.push(spanKind)
			if (curPts.length >= 2) chunks.push({ pts: curPts, kinds: curKinds })
			curPts = [{ x: enterX, y: edgeY }]
			curKinds = []
			curK += step
		}
		curPts.push({ x: p1.x - k1 * width, y: p1.y })
		curKinds.push(spanKind)
	}

	if (curPts.length >= 2) chunks.push({ pts: curPts, kinds: curKinds })
	return { chunks, wrapped }
}

/**
 * Convert a chunk's polyline + per-span kinds into:
 * - `fullPath`: one continuous Centripetal Catmull-Rom SVG path (for `<animateMotion>` & hit testing)
 * - `typedSegments`: consecutive same-kind sub-paths sharing the EXACT same cubic Bezier control points
 */
function chunkToCentripetalPaths(
	chunk: SplitChunk,
	gentleArc = false
): { fullPath: string; typedSegments: TypedCableSegment[] } {
	const { pts, kinds } = chunk
	if (pts.length < 2) return { fullPath: "", typedSegments: [] }
	const fmt = (n: number) => n.toFixed(2)

	if (pts.length === 2) {
		const [p0, p1] = pts
		let d: string
		if (!gentleArc) {
			d = `M ${fmt(p0.x)} ${fmt(p0.y)} L ${fmt(p1.x)} ${fmt(p1.y)}`
		} else {
			const mx = (p0.x + p1.x) / 2
			const my = (p0.y + p1.y) / 2
			const dx = p1.x - p0.x
			const dy = p1.y - p0.y
			const dist = Math.hypot(dx, dy)
			const lift = Math.min(dist * 0.14, 1.8)
			const nx = -dy / (dist || 1)
			const ny = dx / (dist || 1)
			const sign = ny > 0 ? -1 : 1
			const cx = mx + nx * lift * sign
			const cy = my + ny * lift * sign
			d = `M ${fmt(p0.x)} ${fmt(p0.y)} Q ${fmt(cx)} ${fmt(cy)} ${fmt(p1.x)} ${fmt(p1.y)}`
		}
		const kind = kinds[0] ?? "land"
		return { fullPath: d, typedSegments: [{ d, kind }] }
	}

	const n = pts.length
	let fullPath = `M ${fmt(pts[0].x)} ${fmt(pts[0].y)}`
	const typedSegments: TypedCableSegment[] = []
	let curKind: CableSegmentKind | null = null
	let curD = ""

	for (let i = 0; i < n - 1; i++) {
		const p1 = pts[i]
		const p2 = pts[i + 1]
		const p0 = i === 0 ? { x: 2 * p1.x - p2.x, y: 2 * p1.y - p2.y } : pts[i - 1]
		const p3 = i === n - 2 ? { x: 2 * p2.x - p1.x, y: 2 * p2.y - p1.y } : pts[i + 2]

		const d1 = Math.max(Math.hypot(p1.x - p0.x, p1.y - p0.y), 1e-4)
		const d2 = Math.max(Math.hypot(p2.x - p1.x, p2.y - p1.y), 1e-4)
		const d3 = Math.max(Math.hypot(p3.x - p2.x, p3.y - p2.y), 1e-4)

		const d1a = Math.sqrt(d1)
		const d2a = Math.sqrt(d2)
		const d3a = Math.sqrt(d3)

		const A1 = 2 * d1 + 3 * d1a * d2a + d2
		const denom1 = 3 * d1a * (d1a + d2a)
		const cp1x = (d1 * p2.x - d2 * p0.x + A1 * p1.x) / denom1
		const cp1y = (d1 * p2.y - d2 * p0.y + A1 * p1.y) / denom1

		const A2 = 2 * d3 + 3 * d3a * d2a + d2
		const denom2 = 3 * d3a * (d3a + d2a)
		const cp2x = (d3 * p1.x - d2 * p3.x + A2 * p2.x) / denom2
		const cp2y = (d3 * p1.y - d2 * p3.y + A2 * p2.y) / denom2

		const segCmd = ` C ${fmt(cp1x)} ${fmt(cp1y)}, ${fmt(cp2x)} ${fmt(cp2y)}, ${fmt(p2.x)} ${fmt(p2.y)}`
		fullPath += segCmd

		const segKind = kinds[i] ?? "sub"
		if (segKind !== curKind) {
			if (curKind !== null && curD) {
				typedSegments.push({ d: curD, kind: curKind })
			}
			curKind = segKind
			curD = `M ${fmt(p1.x)} ${fmt(p1.y)}${segCmd}`
		} else {
			curD += segCmd
		}
	}

	if (curKind !== null && curD) {
		typedSegments.push({ d: curD, kind: curKind })
	}

	return { fullPath, typedSegments }
}

function polylineLength(pts: ScreenPoint[]): number {
	let len = 0
	for (let i = 1; i < pts.length; i++) {
		len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)
	}
	return len
}

function polylineMidpoint(pts: ScreenPoint[]): ScreenPoint {
	const total = polylineLength(pts)
	const half = total / 2
	let acc = 0
	for (let i = 1; i < pts.length; i++) {
		const seg = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)
		if (acc + seg >= half && seg > 0) {
			const t = (half - acc) / seg
			return {
				x: pts[i - 1].x + t * (pts[i].x - pts[i - 1].x),
				y: pts[i - 1].y + t * (pts[i].y - pts[i - 1].y),
			}
		}
		acc += seg
	}
	return pts[Math.floor(pts.length / 2)]
}

/**
 * Precomputed single compound SVG path for all submarine (`"sub"`) cables in `cable-data.json`,
 * properly split across the 30°W seam so there are zero horizontal wrap lines.
 * Rendered as an ultra-subtle ghost backbone layer beneath active network links.
 */
export const GHOST_BACKBONE_PATH: string = (() => {
	const parts: string[] = []
	for (const rawEdge of cableData.edges) {
		const [aId, bId, rawKind, , via] = rawEdge
		if (rawKind !== "sub") continue
		const na = NODE_BY_ID.get(aId)
		const nb = NODE_BY_ID.get(bId)
		if (!na || !nb) continue
		const geoPts: GeoPoint[] = [na, ...via.map(([lat, lon]) => ({ lat, lon })), nb]
		const screenPts = geoPts.map((gp) => projectLatLon(gp.lat, gp.lon, DEFAULT_PROJ))
		const unwrapped = unwrapScreenPoints(screenPts, DEFAULT_PROJ.width)
		const kinds = new Array<CableSegmentKind>(unwrapped.length - 1).fill("sub")
		const { chunks } = splitAcrossMapSeamWithKinds(unwrapped, kinds, DEFAULT_PROJ.width)
		for (const chunk of chunks) {
			const { fullPath } = chunkToCentripetalPaths(chunk, false)
			if (fullPath) parts.push(fullPath)
		}
	}
	return parts.join(" ")
})()

/**
 * Compute a realistic, silky-smooth submarine/terrestrial cable route between two map endpoints.
 * `fromScreen` and `toScreen` lock the start and end precisely onto the rendered cluster markers.
 */
export function routeCableBetween(
	fromGeo: GeoPoint,
	toGeo: GeoPoint,
	fromScreen: ScreenPoint,
	toScreen: ScreenPoint,
	proj: MapProjectionParams,
	options?: RouteCableOptions
): RoutedCable {
	const latencyUs = options?.latencyUs ?? null
	const laneOffset = options?.laneOffset ?? 0
	const directKm = haversineKm(fromGeo, toGeo)

	const geoRoute = findCableGeoRoute(fromGeo, toGeo, latencyUs)
	const geoWaypoints = geoRoute.points

	// Project intermediate waypoints smoothly, pinning exact start/end to rendered cluster centers
	const rawScreenPts: ScreenPoint[] = geoWaypoints.map((gp, idx) => {
		if (idx === 0) return fromScreen
		if (idx === geoWaypoints.length - 1) return toScreen
		return projectLatLon(gp.lat, gp.lon, proj)
	})

	// Unwrap continuously so pruning, smoothing & lane offsetting work identically across seams
	const unwrapped = unwrapScreenPoints(rawScreenPts, proj.width)
	const polished = polishScreenWaypoints(unwrapped, geoRoute.spanKinds)

	// Apply smooth tapered perpendicular offset for parallel lanes sharing a corridor
	const offsetPts = offsetScreenWaypoints(polished.pts, laneOffset)
	const offsetKinds =
		offsetPts.length === polished.pts.length
			? polished.kinds
			: [polished.kinds[0] ?? "land", polished.kinds[0] ?? "land"]

	const { chunks, wrapped } = splitAcrossMapSeamWithKinds(offsetPts, offsetKinds, proj.width)
	const isShortDirect = chunks.length === 1 && chunks[0].pts.length === 2

	const segments: string[] = []
	const typedSegments: TypedCableSegment[] = []
	const landingPoints: ScreenPoint[] = []
	const lengths: number[] = []

	for (const chunk of chunks) {
		const { fullPath, typedSegments: chunkTyped } = chunkToCentripetalPaths(chunk, isShortDirect)
		segments.push(fullPath)
		typedSegments.push(...chunkTyped)
		lengths.push(polylineLength(chunk.pts))

		// Collect CLS landing-station vertices at sea↔land transitions (skipping points right on cluster markers)
		for (let i = 1; i < chunk.pts.length - 1; i++) {
			if (chunk.kinds[i - 1] !== chunk.kinds[i]) {
				const pt = chunk.pts[i]
				const nearStart = Math.hypot(pt.x - fromScreen.x, pt.y - fromScreen.y) < 0.9
				const nearEnd = Math.hypot(pt.x - toScreen.x, pt.y - toScreen.y) < 0.9
				if (!nearStart && !nearEnd) {
					landingPoints.push({ x: Number(pt.x.toFixed(2)), y: Number(pt.y.toFixed(2)) })
				}
			}
		}
	}

	const totalLength = lengths.reduce((a, b) => a + b, 0)

	// Place label at the midpoint of the longest visible segment
	let longestIdx = 0
	for (let i = 1; i < lengths.length; i++) {
		if (lengths[i] > lengths[longestIdx]) longestIdx = i
	}
	const labelPoint = chunks[longestIdx] ? polylineMidpoint(chunks[longestIdx].pts) : fromScreen

	// Detect routing detours: measured RTT on a long-haul link (>3000 km) exceeding 1.8x fiber RTT lower bound (distKm / 100 ms)
	const isDetour =
		directKm > 3000 &&
		typeof latencyUs === "number" &&
		Number.isFinite(latencyUs) &&
		latencyUs > 0 &&
		latencyUs / 1000 > (directKm / 100) * 1.8

	return {
		segments,
		typedSegments,
		landingPoints,
		totalLength: Math.max(totalLength, 0.5),
		labelPoint,
		wraps: wrapped,
		wrapsPacific: wrapped,
		corridor: geoRoute.corridor,
		...(isDetour ? { isDetour: true } : {}),
	}
}
