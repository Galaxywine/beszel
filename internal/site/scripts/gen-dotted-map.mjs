// One-off generator for the pre-computed dotted world map used by the home page map card.
// Usage (from internal/site): node scripts/gen-dotted-map.mjs
import { writeFileSync, mkdirSync } from "node:fs"
import { getMapJSON } from "dotted-map"

mkdirSync("src/components/world-map", { recursive: true })
writeFileSync("src/components/world-map/map-data.json", getMapJSON({ height: 70, grid: "diagonal" }))
console.log("wrote src/components/world-map/map-data.json")
