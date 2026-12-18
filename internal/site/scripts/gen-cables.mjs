// Generator for compact precomputed submarine & terrestrial cable routing graph.
// Sources real submarine cable geometries from TeleGeography's open-source Submarine Cable Map
// (https://www.submarinecablemap.com / github.com/telegeography/www.submarinecablemap.com),
// simplifies them with Douglas-Peucker in Miller-projected space, and links them with major
// terrestrial fiber corridors.
//
// Usage (from internal/site):
//   node scripts/gen-cables.mjs
//   node scripts/gen-cables.mjs --cache-dir <dir-with-cable-geo.json-and-landing-point-geo.json>
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const API_BASE = "https://www.submarinecablemap.com/api/v3"
const CABLE_GEO_URL = `${API_BASE}/cable/cable-geo.json`
const LANDING_GEO_URL = `${API_BASE}/landing-point/landing-point-geo.json`

// Curated global submarine backbone trunks covering Trans-Pacific, East/SE Asia,
// Oceania, Asia-Europe (SEA-ME-WE / AAE-1), Trans-Atlantic, South America, and Africa.
const SELECTED_CABLES = [
	// Trans-Pacific (North & Central)
	"faster",
	"new-cross-pacific-ncp-cable-system",
	"jupiter",
	"asia-america-gateway-aag-cable-system",
	"pacific-light-cable-network-plcn",
	"trans-pacific-express-tpe-cable-system",
	// East & Southeast Asia
	"asia-pacific-gateway-apg",
	"southeast-asia-japan-cable-2-sjc2",
	"asia-direct-cable-adc",
	// Oceania
	"southern-cross-next",
	"japan-guam-australia-north-jga-n",
	"japan-guam-australia-south-jga-s",
	"indigo-west",
	"indigo-central",
	// Asia <-> Middle East <-> Europe
	"seamewe-5",
	"asia-africa-europe-1-aae-1",
	// Trans-Atlantic
	"grace-hopper",
	"marea",
	"amitie",
	// Americas & Africa
	"curie",
	"seabras-1",
	"equiano",
]

const CORRIDORS = [
	"Trans-Pacific", // 0
	"Intra-Asia", // 1
	"Oceania", // 2
	"Asia-Europe (Suez)", // 3
	"Trans-Atlantic", // 4
	"Americas", // 5
	"Africa-Europe", // 6
	"China Terrestrial", // 7
	"US Terrestrial", // 8
	"Europe Terrestrial", // 9
	"Eurasia Terrestrial", // 10
	"Asia Terrestrial", // 11
]

const CABLE_CORRIDOR = {
	faster: 0,
	"new-cross-pacific-ncp-cable-system": 0,
	jupiter: 0,
	"asia-america-gateway-aag-cable-system": 0,
	"pacific-light-cable-network-plcn": 0,
	"trans-pacific-express-tpe-cable-system": 0,
	"asia-pacific-gateway-apg": 1,
	"southeast-asia-japan-cable-2-sjc2": 1,
	"asia-direct-cable-adc": 1,
	"southern-cross-next": 2,
	"japan-guam-australia-north-jga-n": 2,
	"japan-guam-australia-south-jga-s": 2,
	"indigo-west": 2,
	"indigo-central": 2,
	"seamewe-5": 3,
	"asia-africa-europe-1-aae-1": 3,
	"grace-hopper": 4,
	marea: 4,
	amitie: 4,
	curie: 5,
	"seabras-1": 5,
	equiano: 6,
}

const CHINA_HUBS = new Set(["bj", "qd", "nj", "sh", "gz", "hk"])
const US_HUBS = new Set(["sea", "sjc", "lax", "slc", "den", "dfw", "iah", "ord", "nyc", "mia"])
const EU_HUBS = new Set(["lhr", "par", "ams", "fra", "mrs", "mad"])

const DEG2RAD = Math.PI / 180
const CENTER_LON = 150
const LAT_MIN = -60
const LAT_MAX = 80
const WIDTH = 145
const HEIGHT = 70

function millerY(latDeg) {
	const clamped = Math.max(LAT_MIN, Math.min(LAT_MAX, latDeg))
	return 1.25 * Math.log(Math.tan(Math.PI / 4 + 0.4 * clamped * DEG2RAD))
}
const Y_MIN = millerY(LAT_MIN)
const Y_MAX = millerY(LAT_MAX)

function normLon(lon) {
	let l = ((lon + 180) % 360 + 360) % 360 - 180
	if (l === -180) l = 180
	return l
}

function haversineKm(lat1, lon1, lat2, lon2) {
	const dLat = (lat2 - lat1) * DEG2RAD
	const dLon = (lon2 - lon1) * DEG2RAD
	const a =
		Math.sin(dLat / 2) ** 2 +
		Math.cos(lat1 * DEG2RAD) * Math.cos(lat2 * DEG2RAD) * Math.sin(dLon / 2) ** 2
	return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(a)))
}

/** Unwrap a polyline of [lon, lat] so consecutive longitudes never jump by >180° */
function unwrapLine(coords) {
	if (!coords.length) return []
	const out = [[coords[0][0], coords[0][1]]]
	for (let i = 1; i < coords.length; i++) {
		let lon = coords[i][0]
		const prevLon = out[i - 1][0]
		while (lon - prevLon > 180) lon -= 360
		while (lon - prevLon < -180) lon += 360
		out.push([lon, coords[i][1]])
	}
	return out
}

/** Project unwrapped [lon, lat] into continuous Miller SVG units (relative to first point's wrap) */
function toContinuousMiller(unwrappedLine) {
	if (!unwrappedLine.length) return []
	const firstDlon = ((((unwrappedLine[0][0] - CENTER_LON + 180) % 360) + 360) % 360) - 180
	const baseLonShift = firstDlon - unwrappedLine[0][0]
	return unwrappedLine.map(([lon, lat]) => [
		((lon + baseLonShift + 180) / 360) * WIDTH,
		((Y_MAX - millerY(lat)) / (Y_MAX - Y_MIN)) * HEIGHT,
	])
}

/** Perpendicular distance from point p to segment a-b in 2D */
function pointSegDist2D(p, a, b) {
	const dx = b[0] - a[0]
	const dy = b[1] - a[1]
	const lenSq = dx * dx + dy * dy
	if (lenSq < 1e-12) return Math.hypot(p[0] - a[0], p[1] - a[1])
	const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq))
	return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy))
}

/** Douglas-Peucker simplification on [lon, lat] polyline using projected 2D Miller error */
function douglasPeucker(unwrappedLine, epsilon) {
	if (unwrappedLine.length <= 2) return unwrappedLine
	const pts2d = toContinuousMiller(unwrappedLine)
	const keep = new Uint8Array(unwrappedLine.length)
	keep[0] = 1
	keep[unwrappedLine.length - 1] = 1

	const stack = [[0, unwrappedLine.length - 1]]
	while (stack.length > 0) {
		const [start, end] = stack.pop()
		let maxDist = -1
		let maxIdx = -1
		for (let i = start + 1; i < end; i++) {
			const d = pointSegDist2D(pts2d[i], pts2d[start], pts2d[end])
			if (d > maxDist) {
				maxDist = d
				maxIdx = i
			}
		}
		if (maxDist > epsilon && maxIdx !== -1) {
			keep[maxIdx] = 1
			stack.push([start, maxIdx], [maxIdx, end])
		}
	}

	const result = []
	for (let i = 0; i < unwrappedLine.length; i++) {
		if (keep[i]) result.push(unwrappedLine[i])
	}
	return result
}

/** Stitch pairs of LineStrings that meet at the ±180° antimeridian */
function stitchAntimeridian(lines) {
	const list = lines.map((l) => l.map(([lon, lat]) => [lon, lat]))
	let merged = true
	while (merged) {
		merged = false
		outer: for (let i = 0; i < list.length; i++) {
			for (let j = i + 1; j < list.length; j++) {
				const a = list[i]
				const b = list[j]
				const ends = [
					[a[0], b[0], true, false],
					[a[0], b[b.length - 1], true, true],
					[a[a.length - 1], b[0], false, false],
					[a[a.length - 1], b[b.length - 1], false, true],
				]
				for (const [pa, pb, revA, revB] of ends) {
					const oppositeSeam =
						Math.abs(pa[0]) >= 179.85 &&
						Math.abs(pb[0]) >= 179.85 &&
						pa[0] * pb[0] < 0 &&
						Math.abs(pa[1] - pb[1]) < 0.2
					const exactMatch =
						Math.abs(pa[0] - pb[0]) < 0.02 && Math.abs(pa[1] - pb[1]) < 0.02
					if (oppositeSeam || exactMatch) {
						const la = revA ? [...a].reverse() : a
						const lb = revB ? [...b].reverse() : b
						// Drop duplicate seam point when stitching
						list[i] = [...la, ...lb.slice(1)]
						list.splice(j, 1)
						merged = true
						break outer
					}
				}
			}
		}
	}
	return list
}

/** Distance from geographic point [lon, lat] to segment [a, b] (in km, approximate via projection) */
function pointToLineHit(ptLonLat, unwrappedLine) {
	const [pLonRaw, pLat] = ptLonLat
	let bestDistKm = Infinity
	let bestSegIdx = -1
	let bestT = 0
	let bestCoord = null

	for (let i = 0; i < unwrappedLine.length - 1; i++) {
		const a = unwrappedLine[i]
		const b = unwrappedLine[i + 1]
		// Align pLon near segment midpoint
		const midLon = (a[0] + b[0]) / 2
		let pLon = pLonRaw
		while (pLon - midLon > 180) pLon -= 360
		while (pLon - midLon < -180) pLon += 360

		const cosLat = Math.cos(((a[1] + b[1]) / 2) * DEG2RAD)
		const ax = a[0] * cosLat
		const ay = a[1]
		const bx = b[0] * cosLat
		const by = b[1]
		const px = pLon * cosLat
		const py = pLat
		const dx = bx - ax
		const dy = by - ay
		const lenSq = dx * dx + dy * dy
		const t = lenSq < 1e-12 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq))
		const cx = a[0] + t * (b[0] - a[0])
		const cy = a[1] + t * (b[1] - a[1])
		const distKm = haversineKm(pLat, normLon(pLon), cy, normLon(cx))
		if (distKm < bestDistKm) {
			bestDistKm = distKm
			bestSegIdx = i
			bestT = t
			bestCoord = [cx, cy]
		}
	}
	return { distKm: bestDistKm, segIdx: bestSegIdx, t: bestT, coord: bestCoord }
}

/** Split cable LineStrings at T-junction branch points where another segment's endpoint touches its interior */
function splitAtBranchJunctions(rawLines) {
	const unwrapped = rawLines.map(unwrapLine).filter((l) => l.length >= 2)
	const splitsPerLine = unwrapped.map(() => [])

	for (let i = 0; i < unwrapped.length; i++) {
		const ends = [unwrapped[i][0], unwrapped[i][unwrapped[i].length - 1]]
		for (const ep of ends) {
			for (let j = 0; j < unwrapped.length; j++) {
				if (i === j) continue
				const target = unwrapped[j]
				const hit = pointToLineHit(ep, target)
				if (hit.distKm > 45) continue
				// Skip if hit is basically at target's own start or end
				const dStart = haversineKm(hit.coord[1], normLon(hit.coord[0]), target[0][1], normLon(target[0][0]))
				const dEnd = haversineKm(
					hit.coord[1],
					normLon(hit.coord[0]),
					target[target.length - 1][1],
					normLon(target[target.length - 1][0])
				)
				if (dStart < 35 || dEnd < 35) continue
				splitsPerLine[j].push({ pos: hit.segIdx + hit.t, segIdx: hit.segIdx, t: hit.t, coord: hit.coord })
			}
		}
	}

	const result = []
	for (let j = 0; j < unwrapped.length; j++) {
		const line = unwrapped[j]
		const splits = splitsPerLine[j].sort((a, b) => a.pos - b.pos)
		if (!splits.length) {
			result.push(line)
			continue
		}
		// Deduplicate very close split positions
		const uniq = []
		for (const s of splits) {
			if (!uniq.length || haversineKm(uniq[uniq.length - 1].coord[1], normLon(uniq[uniq.length - 1].coord[0]), s.coord[1], normLon(s.coord[0])) > 30) {
				uniq.push(s)
			}
		}
		let curStart = line[0]
		let curVertexIdx = 0
		for (const sp of uniq) {
			const piece = [curStart]
			for (let k = curVertexIdx + 1; k <= sp.segIdx; k++) {
				piece.push(line[k])
			}
			piece.push(sp.coord)
			if (piece.length >= 2) result.push(piece)
			curStart = sp.coord
			curVertexIdx = sp.segIdx
		}
		const tail = [curStart]
		for (let k = curVertexIdx + 1; k < line.length; k++) {
			tail.push(line[k])
		}
		if (tail.length >= 2) result.push(tail)
	}
	return result
}

async function loadJson(url, cachePath) {
	if (cachePath && existsSync(cachePath)) {
		return JSON.parse(readFileSync(cachePath, "utf8"))
	}
	const res = await fetch(url)
	if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`)
	return res.json()
}

// Major terrestrial IX & backbone hubs
const TERRESTRIAL_HUBS = [
	// China & East Asia
	{ id: "bj", lat: 39.9, lon: 116.4 },
	{ id: "qd", lat: 36.07, lon: 120.38 },
	{ id: "nj", lat: 32.06, lon: 118.8 },
	{ id: "sh", lat: 31.23, lon: 121.47 },
	{ id: "gz", lat: 23.13, lon: 113.26 },
	{ id: "hk", lat: 22.28, lon: 114.16 },
	{ id: "tw", lat: 25.03, lon: 121.56 },
	{ id: "sel", lat: 37.57, lon: 126.98 },
	{ id: "pus", lat: 35.1, lon: 129.04 },
	{ id: "osa", lat: 34.69, lon: 135.5 },
	{ id: "tyo", lat: 35.68, lon: 139.69 },
	// SE Asia & Oceania
	{ id: "mnl", lat: 14.6, lon: 120.98 },
	{ id: "my", lat: 3.14, lon: 101.69 },
	{ id: "sg", lat: 1.35, lon: 103.82 },
	{ id: "jkt", lat: -6.21, lon: 106.85 },
	{ id: "syd", lat: -33.87, lon: 151.21 },
	{ id: "akl", lat: -36.85, lon: 174.76 },
	// North America
	{ id: "sea", lat: 47.61, lon: -122.33 },
	{ id: "sjc", lat: 37.33, lon: -121.89 },
	{ id: "lax", lat: 34.05, lon: -118.24 },
	{ id: "slc", lat: 40.76, lon: -111.89 },
	{ id: "den", lat: 39.74, lon: -104.99 },
	{ id: "dfw", lat: 32.78, lon: -96.8 },
	{ id: "iah", lat: 29.76, lon: -95.37 },
	{ id: "ord", lat: 41.88, lon: -87.63 },
	{ id: "nyc", lat: 40.71, lon: -74.01 },
	{ id: "mia", lat: 25.76, lon: -80.19 },
	// South Asia, Middle East, Europe, Eurasia
	{ id: "bom", lat: 19.08, lon: 72.88 },
	{ id: "dxb", lat: 25.2, lon: 55.27 },
	{ id: "mrs", lat: 43.3, lon: 5.37 },
	{ id: "mad", lat: 40.42, lon: -3.7 },
	{ id: "par", lat: 48.86, lon: 2.35 },
	{ id: "lhr", lat: 51.51, lon: -0.13 },
	{ id: "ams", lat: 52.37, lon: 4.9 },
	{ id: "fra", lat: 50.11, lon: 8.68 },
	{ id: "mow", lat: 55.75, lon: 37.62 },
	{ id: "urc", lat: 43.82, lon: 87.62 },
	// South America & Africa
	{ id: "scl", lat: -33.45, lon: -70.67 },
	{ id: "gru", lat: -23.55, lon: -46.63 },
	{ id: "jnb", lat: -26.2, lon: 28.05 },
]

// Clean simplified terrestrial fiber backbone corridors
const TERRESTRIAL_CORRIDORS = [
	// China domestic (ChinaNet / CN2)
	["bj", "qd", []],
	["bj", "nj", []],
	["bj", "gz", [[30.6, 114.3]]],
	["qd", "sh", []],
	["nj", "sh", []],
	["nj", "gz", [[27.6, 115.8]]],
	["sh", "gz", [[27.5, 118.2]]],
	["gz", "hk", []],
	// Korea & Japan domestic
	["sel", "pus", []],
	["osa", "tyo", []],
	// SE Asia domestic
	["my", "sg", []],
	// US transcontinental fiber
	["sea", "sjc", []],
	["sjc", "lax", []],
	["sea", "slc", []],
	["sjc", "slc", []],
	["lax", "slc", []],
	["lax", "dfw", [[32.8, -108.0]]],
	["lax", "iah", [[31.8, -106.4]]],
	["slc", "den", []],
	["den", "dfw", []],
	["den", "ord", []],
	["dfw", "iah", []],
	["dfw", "ord", []],
	["iah", "mia", [[29.8, -88.5]]],
	["ord", "nyc", []],
	["mia", "nyc", [[34.0, -80.5]]],
	// Europe core fiber
	["lhr", "par", []],
	["lhr", "ams", []],
	["lhr", "fra", []],
	["par", "fra", []],
	["par", "mrs", []],
	["par", "mad", []],
	["mrs", "fra", []],
	["ams", "fra", []],
	// Eurasian terrestrial backbone (TEA / DREAM)
	["bj", "urc", [[40.8, 102.0]]],
	["urc", "mow", [[50.0, 67.0]]],
	["mow", "fra", [[53.2, 22.0]]],
]

function round2(n) {
	return Math.round(n * 100) / 100
}

async function main() {
	const cacheArgIdx = process.argv.indexOf("--cache-dir")
	const cacheDir = cacheArgIdx >= 0 ? process.argv[cacheArgIdx + 1] : null

	const cableGeo = await loadJson(CABLE_GEO_URL, cacheDir ? join(cacheDir, "cable-geo.json") : null)
	const landingGeo = await loadJson(LANDING_GEO_URL, cacheDir ? join(cacheDir, "landing-point-geo.json") : null)

	const landingPoints = landingGeo.features.map((f) => ({
		id: f.properties.id,
		lon: f.geometry.coordinates[0],
		lat: f.geometry.coordinates[1],
	}))

	function isNearLandingPoint(lat, lon) {
		for (const lp of landingPoints) {
			if (Math.abs(lp.lat - lat) > 1.5) continue
			if (haversineKm(lat, lon, lp.lat, lp.lon) < 110) return true
		}
		return false
	}

	// Build unified graph nodes starting with terrestrial hubs
	const nodes = []
	const nodeById = new Map()
	for (const h of TERRESTRIAL_HUBS) {
		const n = { id: h.id, lat: h.lat, lon: h.lon, isHub: 1 }
		nodes.push(n)
		nodeById.set(n.id, n)
	}

	let subNodeSeq = 0
	function findOrCreateSubNode(lat, lon, cableId, isLanding) {
		const nLon = normLon(lon)
		// If it's a coastal landing point near an existing major terrestrial hub (<160 km), snap right onto that hub!
		if (isLanding) {
			let bestHub = null
			let bestD = 165
			for (const h of TERRESTRIAL_HUBS) {
				const d = haversineKm(lat, nLon, h.lat, h.lon)
				if (d < bestD) {
					bestD = d
					bestHub = h
				}
			}
			if (bestHub) return bestHub.id

			// Otherwise merge with an existing submarine landing node within 95 km
			let bestExisting = null
			let bestED = 95
			for (const n of nodes) {
				if (!n.isHub) continue
				const d = haversineKm(lat, nLon, n.lat, n.lon)
				if (d < bestED) {
					bestED = d
					bestExisting = n
				}
			}
			if (bestExisting) return bestExisting.id
		} else {
			// Ocean branch unit: merge with existing branch unit within 65 km
			let bestBu = null
			let bestBD = 65
			for (const n of nodes) {
				if (n.isHub) continue
				const d = haversineKm(lat, nLon, n.lat, n.lon)
				if (d < bestBD) {
					bestBD = d
					bestBu = n
				}
			}
			if (bestBu) return bestBu.id
		}

		const id = `${isLanding ? "lp" : "bu"}${subNodeSeq++}`
		const node = { id, lat: round2(lat), lon: round2(nLon), isHub: isLanding ? 1 : 0, cableId }
		nodes.push(node)
		nodeById.set(id, node)
		return id
	}

	const edgeMap = new Map()
	const includedNames = []

	function addEdge(aId, bId, kind, weight, viaLatLon, corridorIdx) {
		if (aId === bId) return
		const na = nodeById.get(aId)
		const nb = nodeById.get(bId)
		if (!na || !nb) return

		// Measure total polyline distance
		const fullPts = [[na.lat, na.lon], ...viaLatLon, [nb.lat, nb.lon]]
		let dist = 0
		for (let i = 0; i < fullPts.length - 1; i++) {
			dist += haversineKm(fullPts[i][0], fullPts[i][1], fullPts[i + 1][0], fullPts[i + 1][1])
		}
		if (dist < 10) return

		const canonicalForward = aId < bId
		const key = canonicalForward ? `${aId}|${bId}|${kind}` : `${bId}|${aId}|${kind}`
		const storedVia = canonicalForward ? viaLatLon : [...viaLatLon].reverse()
		const existing = edgeMap.get(key)
		if (!existing || dist < existing.dist) {
			edgeMap.set(key, {
				a: canonicalForward ? aId : bId,
				b: canonicalForward ? bId : aId,
				kind,
				weight,
				via: storedVia.map(([lt, ln]) => [round2(lt), round2(normLon(ln))]),
				dist,
				corridorIdx,
			})
		}
	}

	// 1. Extract, stitch, split at junctions, and Douglas-Peucker simplify real TeleGeography cables
	const EPSILON = 0.72 // SVG map units (~1.8°): keeps faithful ocean arcs, strips coastal micro-jaggies
	for (const cableId of SELECTED_CABLES) {
		const feats = cableGeo.features.filter((f) => f.properties.id === cableId)
		if (!feats.length) {
			console.warn(`WARN: cable not found in TeleGeography GeoJSON: ${cableId}`)
			continue
		}
		includedNames.push(feats[0].properties.name)
		const rawLines = []
		for (const f of feats) {
			if (f.geometry.type === "MultiLineString") {
				for (const line of f.geometry.coordinates) {
					if (line.length >= 2) rawLines.push(line)
				}
			} else if (f.geometry.type === "LineString" && f.geometry.coordinates.length >= 2) {
				rawLines.push(f.geometry.coordinates)
			}
		}

		const stitched = stitchAntimeridian(rawLines)
		const split = splitAtBranchJunctions(stitched)

		for (const seg of split) {
			const simplified = douglasPeucker(seg, EPSILON)
			if (simplified.length < 2) continue

			const start = simplified[0]
			const end = simplified[simplified.length - 1]
			const aId = findOrCreateSubNode(start[1], start[0], cableId, isNearLandingPoint(start[1], start[0]))
			const bId = findOrCreateSubNode(end[1], end[0], cableId, isNearLandingPoint(end[1], end[0]))

			// Intermediate waypoints as [lat, lon]
			const via = simplified.slice(1, -1).map(([lon, lat]) => [lat, normLon(lon)])
			let corridorIdx = CABLE_CORRIDOR[cableId] ?? 1
			const allLons = [normLon(start[0]), normLon(end[0]), ...via.map(([, ln]) => ln)]
			if (corridorIdx === 0 && allLons.every((l) => l >= 95 && l <= 145)) {
				corridorIdx = 1 // Asian coastal feeder branch of a trans-Pacific system
			} else if (cableId === "southern-cross-next" && (aId === "lax" || bId === "lax" || allLons.some((l) => l < -100))) {
				corridorIdx = 0 // Trans-Pacific span of Southern Cross NEXT
			}
			// Slight preference (0.94) for submarine fiber trunks over detoured land routes
			addEdge(aId, bId, "sub", 0.94, via, corridorIdx)
		}
	}

	// 2. Add simplified terrestrial backbone corridors
	for (const [a, b, via] of TERRESTRIAL_CORRIDORS) {
		let corridorIdx = 11
		if (a === "urc" || b === "urc" || a === "mow" || b === "mow") corridorIdx = 10
		else if (CHINA_HUBS.has(a) && CHINA_HUBS.has(b)) corridorIdx = 7
		else if (US_HUBS.has(a) && US_HUBS.has(b)) corridorIdx = 8
		else if (EU_HUBS.has(a) && EU_HUBS.has(b)) corridorIdx = 9
		addEdge(a, b, "land", 1.0, via, corridorIdx)
	}

	// 3. Link coastal submarine landing stations that are within 480 km of a terrestrial hub
	//    (e.g. Bude UK <-> London, Hillsboro/Bandon Oregon <-> Seattle, San Luis Obispo <-> LA/SJC, Bilbao <-> Madrid)
	for (const n of nodes) {
		if (!n.id.startsWith("lp")) continue
		let bestHub = null
		let bestD = 520
		for (const h of TERRESTRIAL_HUBS) {
			const d = haversineKm(n.lat, n.lon, h.lat, h.lon)
			if (d < bestD) {
				bestD = d
				bestHub = h
			}
		}
		if (bestHub) {
			let corridorIdx = 11
			if (US_HUBS.has(bestHub.id)) corridorIdx = 8
			else if (EU_HUBS.has(bestHub.id)) corridorIdx = 9
			else if (bestHub.id === "dxb") corridorIdx = 3
			addEdge(n.id, bestHub.id, "land", 1.0, [], corridorIdx)
		}
	}

	// Prune isolated nodes (degree 0)
	const usedIds = new Set()
	for (const e of edgeMap.values()) {
		usedIds.add(e.a)
		usedIds.add(e.b)
	}
	const finalNodes = nodes
		.filter((n) => usedIds.has(n.id))
		.map((n) => [n.id, round2(n.lat), round2(n.lon), n.isHub])

	const finalEdges = [...edgeMap.values()].map((e) => [e.a, e.b, e.kind, e.weight, e.via, e.corridorIdx])

	const payload = {
		source: "telegeography/www.submarinecablemap.com",
		cables: includedNames,
		corridors: CORRIDORS,
		nodes: finalNodes,
		edges: finalEdges,
	}

	mkdirSync("src/components/world-map", { recursive: true })
	const outPath = "src/components/world-map/cable-data.json"
	const serialized = JSON.stringify(payload)
	writeFileSync(outPath, serialized)
	console.log(
		`wrote ${outPath} (${includedNames.length} TeleGeography cables, ${finalNodes.length} nodes, ${finalEdges.length} edges, ${(serialized.length / 1024).toFixed(1)} KB)`
	)
}

main().catch((err) => {
	console.error(err)
	process.exit(1)
})
