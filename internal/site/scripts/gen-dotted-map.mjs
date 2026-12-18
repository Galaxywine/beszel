// Generator for the precomputed 150°E Pacific-centered dotted world map
// using standard Natural Earth / world-atlas 110m complete land GeoJSON.
//
// Usage (from internal/site): node scripts/gen-dotted-map.mjs
import { mkdirSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { geoContains } from "d3-geo"
import { feature } from "topojson-client"

const require = createRequire(import.meta.url)
const worldAtlas110m = require("world-atlas/land-110m.json")

const DEG2RAD = Math.PI / 180

/** Miller Cylindrical forward Y (radians) */
function millerY(latDeg) {
	const phi = latDeg * DEG2RAD
	return 1.25 * Math.log(Math.tan(Math.PI / 4 + 0.4 * phi))
}

/** Miller Cylindrical inverse Y -> latitude (degrees) */
function inverseMillerY(my) {
	return (2.5 * (Math.atan(Math.exp(0.8 * my)) - Math.PI / 4)) / DEG2RAD
}

const CENTER_LON = 150 // Pacific-centered (spans 30°W -> Europe/Africa -> Asia -> Pacific -> Americas -> 30°W)
const LAT_MIN = -60 // Excludes Antarctica
const LAT_MAX = 80 // Includes Greenland, Nordics, northern Canada/Russia
const WIDTH = 145
const VIEW_WIDTH = 151 // Right-side viewBox extension so eastern Greenland (30°W–12°W, >67°N) stays whole
const GREENLAND_SEAM_LAT = 67 // Strictly above Iceland (~63°–66.5°N) and Denmark Strait
const HEIGHT = 70 // Exact isotropic Miller aspect for [-60, 80] is 2.074:1 (~145.2 x 70)
const GRID_STEP_X = 0.95
const GRID_STEP_Y = (GRID_STEP_X * Math.sqrt(3)) / 2
const DOT_RADIUS = 0.21

const Y_MIN = millerY(LAT_MIN)
const Y_MAX = millerY(LAT_MAX)

const land = feature(worldAtlas110m, worldAtlas110m.objects.land)

function screenToLonLat(x, y) {
	let lon = CENTER_LON - 180 + (x / WIDTH) * 360
	if (lon > 180) lon -= 360
	if (lon < -180) lon += 360
	const my = Y_MAX - (y / HEIGHT) * (Y_MAX - Y_MIN)
	return [lon, inverseMillerY(my)]
}

// 5-point sub-dot footprint (matching visual dot radius) preserves crisp coastlines
// and narrow archipelagos (Japan, Taiwan, Philippines, Indonesia, Malaysia, UK, NZ)
const SAMPLE_OFFSETS = [
	[0, 0],
	[DOT_RADIUS, 0],
	[-DOT_RADIUS, 0],
	[0, DOT_RADIUS],
	[0, -DOT_RADIUS],
]

const dots = []
let row = 0
for (let y = GRID_STEP_Y / 2; y < HEIGHT; y += GRID_STEP_Y, row++) {
	const xOffset = row % 2 === 1 ? GRID_STEP_X / 2 : 0
	for (let x = xOffset + GRID_STEP_X / 2; x < VIEW_WIDTH; x += GRID_STEP_X) {
		const [, centerLat] = screenToLonLat(x, y)
		// Move eastern Greenland (>67°N) from the top-left seam onto the continuous right-side hex lattice,
		// while leaving Iceland (~63°–66.5°N) untouched on the left next to Europe.
		if (x < 8 && centerLat > GREENLAND_SEAM_LAT) continue
		if (x >= WIDTH && centerLat <= GREENLAND_SEAM_LAT) continue
		let isLand = false
		for (const [ox, oy] of SAMPLE_OFFSETS) {
			const sy = y + oy
			if (sy < 0 || sy > HEIGHT) continue
			if (geoContains(land, screenToLonLat(x + ox, sy))) {
				isLand = true
				break
			}
		}
		if (isLand) {
			dots.push([Math.round(x * 100) / 100, Math.round(y * 100) / 100])
		}
	}
}

const mapData = {
	projection: "miller",
	source: "world-atlas/land-110m",
	centerLon: CENTER_LON,
	latMin: LAT_MIN,
	latMax: LAT_MAX,
	width: WIDTH,
	viewWidth: VIEW_WIDTH,
	height: HEIGHT,
	dotRadius: DOT_RADIUS,
	gridStepX: GRID_STEP_X,
	gridStepY: Math.round(GRID_STEP_Y * 10000) / 10000,
	yMin: Math.round(Y_MIN * 1e8) / 1e8,
	yMax: Math.round(Y_MAX * 1e8) / 1e8,
	dots,
}

mkdirSync("src/components/world-map", { recursive: true })
const outPath = "src/components/world-map/map-data.json"
const serialized = JSON.stringify(mapData)
writeFileSync(outPath, serialized)
console.log(
	`wrote ${outPath} (${dots.length} dots, ${(serialized.length / 1024).toFixed(1)} KB, ${WIDTH}x${HEIGHT} @ ${CENTER_LON}°E)`
)
