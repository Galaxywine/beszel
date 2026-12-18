import type { MeshHop, MeshLink, MeshState, NodeMeshConfig } from "@/types"
import type { LocatedSystem } from "./network-links"

export type MeshRttTier = "fast" | "medium" | "slow" | "unreachable"

export const MESH_TIER_COLOR: Record<MeshRttTier, string> = {
	fast: "#22c55e",
	medium: "#f59e0b",
	slow: "#f87171",
	unreachable: "#f87171",
}

export interface BackboneTag {
	label: string
	className: string
}

export interface FoldedMeshClusterLink {
	key: string
	fromClusterKey: string
	toClusterKey: string
	fromScreen: { x: number; y: number }
	toScreen: { x: number; y: number }
	fromGeo: { lat: number; lon: number }
	toGeo: { lat: number; lon: number }
	/** Primary representative directional link (best reached RTT, or first available) */
	primary: MeshLink
	/** Optional reverse directional link for the primary pair */
	reverse: MeshLink | null
	/** All underlying MeshLinks folded between these two clusters */
	links: MeshLink[]
	rttUs: number | null
	loss: number
	reached: boolean
	tier: MeshRttTier
	corridor?: string
}

function pairKey(a: string, b: string): string {
	return a < b ? `${a}|${b}` : `${b}|${a}`
}

/** Classify a MeshLink into an RTT tier for color-coding on the overseas mesh map. */
export function getMeshRttTier(rttUs: number | null | undefined, reached: boolean): MeshRttTier {
	if (!reached || typeof rttUs !== "number" || !Number.isFinite(rttUs) || rttUs <= 0) {
		return "unreachable"
	}
	const ms = rttUs / 1000
	if (ms < 60) return "fast"
	if (ms <= 150) return "medium"
	return "slow"
}

/** Safely read a node's topology role & mesh toggle, defaulting to isolated / non-mesh. */
export function getNodeMeshConfig(meshState: MeshState | null, systemId: string): NodeMeshConfig {
	const cfg = meshState?.roles?.[systemId]
	if (!cfg) return { role: "isolated", mesh: false }
	return {
		role: cfg.role || "isolated",
		mesh: cfg.role === "overseas_exit" && Boolean(cfg.mesh),
	}
}

/** True only for nodes configured as overseas_exit AND opted into overseas mesh weaving. */
export function isOverseasMeshNode(meshState: MeshState | null, systemId: string): boolean {
	return getNodeMeshConfig(meshState, systemId).mesh
}

/** Upsert a newly probed MeshLink into MeshState without mutating the previous object. */
export function upsertMeshLink(state: MeshState | null, link: MeshLink): MeshState {
	const base: MeshState = state ?? {
		enabled: false,
		intervalMin: 30,
		roles: {},
		links: [],
	}
	const idx = base.links.findIndex((l) => l.from === link.from && l.to === link.to)
	const nextLinks = [...base.links]
	if (idx >= 0) {
		nextLinks[idx] = link
	} else {
		nextLinks.push(link)
	}
	return { ...base, links: nextLinks }
}

/** Look up a cached directional MeshLink in MeshState. */
export function findMeshLink(state: MeshState | null, from: string, to: string): MeshLink | null {
	if (!state?.links?.length) return null
	return state.links.find((l) => l.from === from && l.to === to) ?? null
}

/**
 * Fold bidirectional MeshLink pairs (A->B and B->A) and aggregate onto current zoom clusters
 * so each pair of clusters renders as a single crisp routed cable.
 */
export function foldMeshLinksToClusters<
	TCluster extends { key: string; x: number; y: number; items: LocatedSystem[] },
>(meshLinks: MeshLink[], clusters: TCluster[]): FoldedMeshClusterLink[] {
	if (!meshLinks.length || clusters.length < 2) return []

	const systemToCluster = new Map<string, TCluster>()
	for (const c of clusters) {
		for (const item of c.items) {
			systemToCluster.set(item.system.id, c)
		}
	}

	const grouped = new Map<string, { links: MeshLink[]; fromC: TCluster; toC: TCluster }>()
	for (const link of meshLinks) {
		if (!link || !link.from || !link.to || link.from === link.to) continue
		const fromC = systemToCluster.get(link.from)
		const toC = systemToCluster.get(link.to)
		if (!fromC || !toC || fromC.key === toC.key) continue

		const key = pairKey(fromC.key, toC.key)
		let entry = grouped.get(key)
		if (!entry) {
			entry = { links: [], fromC, toC }
			grouped.set(key, entry)
		}
		entry.links.push(link)
	}

	const avgGeo = (items: LocatedSystem[]) => ({
		lat: items.reduce((s, it) => s + it.loc.lat, 0) / items.length,
		lon: items.reduce((s, it) => s + it.loc.lon, 0) / items.length,
	})

	const result: FoldedMeshClusterLink[] = []
	for (const [key, { links }] of grouped) {
		// Pick best reached link (lowest positive RTT) as primary
		const sorted = [...links].sort((a, b) => {
			if (a.reached !== b.reached) return a.reached ? -1 : 1
			const ra = a.rttUs > 0 ? a.rttUs : Number.MAX_SAFE_INTEGER
			const rb = b.rttUs > 0 ? b.rttUs : Number.MAX_SAFE_INTEGER
			return ra - rb
		})
		const primary = sorted[0]
		const reverse = links.find((l) => l.from === primary.to && l.to === primary.from) ?? null
		const fromC = systemToCluster.get(primary.from)
		const toC = systemToCluster.get(primary.to)
		if (!fromC || !toC) continue

		const reachedLinks = links.filter((l) => l.reached && l.rttUs > 0)
		const reached = links.some((l) => l.reached)
		const rttUs = reachedLinks.length ? Math.min(...reachedLinks.map((l) => l.rttUs)) : primary.rttUs > 0 ? primary.rttUs : null
		const loss = Math.max(0, ...links.map((l) => (typeof l.loss === "number" ? l.loss : 0)))
		const tier = getMeshRttTier(rttUs, reached)
		const corridor = primary.corridor || links.find((l) => l.corridor)?.corridor

		result.push({
			key,
			fromClusterKey: fromC.key,
			toClusterKey: toC.key,
			fromScreen: { x: fromC.x, y: fromC.y },
			toScreen: { x: toC.x, y: toC.y },
			fromGeo: avgGeo(fromC.items),
			toGeo: avgGeo(toC.items),
			primary,
			reverse,
			links,
			rttUs,
			loss,
			reached,
			tier,
			corridor,
		})
	}

	return result
}

const ASN_BADGES: Record<number, BackboneTag> = {
	4809: { label: "CN2", className: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border-emerald-500/30" },
	9929: { label: "CUII/9929", className: "bg-sky-500/15 text-sky-600 dark:text-sky-300 border-sky-500/30" },
	58807: { label: "CMIN2", className: "bg-teal-500/15 text-teal-600 dark:text-teal-300 border-teal-500/30" },
	4134: { label: "163", className: "bg-amber-500/15 text-amber-600 dark:text-amber-300 border-amber-500/30" },
	4837: { label: "CU169", className: "bg-orange-500/15 text-orange-600 dark:text-orange-300 border-orange-500/30" },
	58453: { label: "CMI", className: "bg-cyan-500/15 text-cyan-600 dark:text-cyan-300 border-cyan-500/30" },
	2914: { label: "NTT", className: "bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 border-indigo-500/30" },
	3491: { label: "PCCW", className: "bg-violet-500/15 text-violet-600 dark:text-violet-300 border-violet-500/30" },
	1299: { label: "Arelion", className: "bg-purple-500/15 text-purple-600 dark:text-purple-300 border-purple-500/30" },
	3257: { label: "GTT", className: "bg-blue-500/15 text-blue-600 dark:text-blue-300 border-blue-500/30" },
	174: { label: "Cogent", className: "bg-slate-500/15 text-slate-600 dark:text-slate-300 border-slate-500/30" },
	6939: { label: "HE", className: "bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/30" },
	3356: { label: "Lumen", className: "bg-sky-500/15 text-sky-600 dark:text-sky-300 border-sky-500/30" },
	17676: { label: "SoftBank", className: "bg-fuchsia-500/15 text-fuchsia-600 dark:text-fuchsia-300 border-fuchsia-500/30" },
	2497: { label: "IIJ", className: "bg-blue-500/15 text-blue-600 dark:text-blue-300 border-blue-500/30" },
	13335: { label: "Cloudflare", className: "bg-orange-500/15 text-orange-600 dark:text-orange-300 border-orange-500/30" },
}

/** Extract highlighted backbone carrier badges for a hop based on ASN or organization string. */
export function extractBackboneTag(hop: MeshHop): BackboneTag | null {
	if (typeof hop.asn === "number" && ASN_BADGES[hop.asn]) {
		return ASN_BADGES[hop.asn]
	}
	const org = (hop.org ?? "").toUpperCase()
	if (!org) return null
	if (org.includes("CN2")) return ASN_BADGES[4809]
	if (org.includes("9929") || org.includes("CUII")) return ASN_BADGES[9929]
	if (org.includes("CMIN2")) return ASN_BADGES[58807]
	if (org.includes("CHINANET") || org.includes("163")) return ASN_BADGES[4134]
	if (org.includes("CHINA169")) return ASN_BADGES[4837]
	if (org.includes("CHINA MOBILE INTERNATIONAL") || org.includes("CMI")) return ASN_BADGES[58453]
	if (org.includes("NTT")) return ASN_BADGES[2914]
	if (org.includes("PCCW")) return ASN_BADGES[3491]
	if (org.includes("ARELION") || org.includes("TELIA")) return ASN_BADGES[1299]
	if (org.includes("COGENT")) return ASN_BADGES[174]
	if (org.includes("HURRICANE")) return ASN_BADGES[6939]
	if (org.includes("CLOUDFLARE")) return ASN_BADGES[13335]
	return null
}

/** Filter hops with valid, non-inferred geographic coordinates for subtle plotting along inspected links. */
export function getValidHopCoords(hops?: MeshHop[]): (MeshHop & { lat: number; lon: number })[] {
	if (!Array.isArray(hops) || !hops.length) return []
	return hops.filter(
		(h): h is MeshHop & { lat: number; lon: number } =>
			!h.inferred &&
			!h.loss &&
			typeof h.lat === "number" &&
			typeof h.lon === "number" &&
			Number.isFinite(h.lat) &&
			Number.isFinite(h.lon) &&
			(Math.abs(h.lat) > 0.01 || Math.abs(h.lon) > 0.01)
	)
}
