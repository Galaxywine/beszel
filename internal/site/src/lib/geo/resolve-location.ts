import type { SystemRecord } from "@/types"
import { countryCentroids } from "./country-centroids"

export interface SystemLocation {
	lat: number
	lon: number
	/** uppercase ISO2 country code, may be empty when only manual coordinates are set */
	country: string
	city?: string
	source: "manual" | "auto"
}

/**
 * Work out where a system should be drawn on the map, or null if unknown.
 * Priority: manual coords > manual country > auto GeoIP city coords > auto GeoIP country.
 */
export function resolveSystemLocation(s: SystemRecord): SystemLocation | null {
	const locCountry = (s.loc_country || "").toUpperCase()
	const geoCountry = (s.geo_country || "").toUpperCase()

	if (s.loc_lat || s.loc_lon) {
		return {
			lat: s.loc_lat ?? 0,
			lon: s.loc_lon ?? 0,
			country: locCountry || geoCountry,
			city: s.loc_city || undefined,
			source: "manual",
		}
	}
	if (locCountry && countryCentroids[locCountry]) {
		const [lat, lon] = countryCentroids[locCountry]
		return { lat, lon, country: locCountry, city: s.loc_city || undefined, source: "manual" }
	}
	if (s.geo_lat || s.geo_lon) {
		return {
			lat: s.geo_lat ?? 0,
			lon: s.geo_lon ?? 0,
			country: geoCountry,
			city: s.geo_city || undefined,
			source: "auto",
		}
	}
	if (geoCountry && countryCentroids[geoCountry]) {
		const [lat, lon] = countryCentroids[geoCountry]
		return { lat, lon, country: geoCountry, city: s.geo_city || undefined, source: "auto" }
	}
	return null
}
