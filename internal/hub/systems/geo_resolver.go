package systems

import (
	"context"
	"math"
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/henrygd/beszel/internal/common"
)

const (
	ptrCacheTTL        = 24 * time.Hour
	ptrLookupTimeout   = 600 * time.Millisecond
	ptrMaxCacheEntries = 4096
)

// ResolvedHop is a single traceroute hop enriched offline with ASN/backbone,
// carrier org, rDNS, PoP city/country coordinates, and physical sanity flags.
type ResolvedHop struct {
	TTL      uint8   `json:"ttl"`
	IP       string  `json:"ip,omitempty"`
	RttUs    uint32  `json:"rttUs,omitempty"`
	Loss     bool    `json:"loss,omitempty"`
	ASN      uint32  `json:"asn,omitempty"`
	Org      string  `json:"org,omitempty"`
	Backbone string  `json:"backbone,omitempty"`
	RDNS     string  `json:"rdns,omitempty"`
	City     string  `json:"city,omitempty"`
	Country  string  `json:"country,omitempty"`
	Lat      float64 `json:"lat,omitempty"`
	Lon      float64 `json:"lon,omitempty"`
	Located  bool    `json:"located,omitempty"`
	Inferred bool    `json:"inferred,omitempty"`
}

type backbonePrefix struct {
	prefix   netip.Prefix
	asn      uint32
	org      string
	backbone string
}

var cnBackbonePrefixes = []backbonePrefix{
	{prefix: netip.MustParsePrefix("59.43.0.0/16"), asn: 4809, org: "China Telecom", backbone: "CN2"},
	{prefix: netip.MustParsePrefix("218.105.0.0/16"), asn: 9929, org: "China Unicom", backbone: "CUII"},
	{prefix: netip.MustParsePrefix("210.51.0.0/16"), asn: 9929, org: "China Unicom", backbone: "CUII"},
	{prefix: netip.MustParsePrefix("210.13.0.0/16"), asn: 9929, org: "China Unicom", backbone: "CUII"},
	{prefix: netip.MustParsePrefix("202.97.0.0/16"), asn: 4134, org: "China Telecom", backbone: "163"},
	{prefix: netip.MustParsePrefix("219.158.0.0/16"), asn: 4837, org: "China Unicom", backbone: "169"},
	{prefix: netip.MustParsePrefix("223.120.0.0/16"), asn: 58453, org: "China Mobile International", backbone: "CMI"},
	{prefix: netip.MustParsePrefix("221.183.0.0/16"), asn: 58807, org: "China Mobile", backbone: "CMIN2"},
}

type carrierSignature struct {
	substr string
	org    string
	asn    uint32
}

var carrierSignatures = []carrierSignature{
	{substr: "ntt.net", org: "NTT", asn: 2914},
	{substr: "arelion", org: "Arelion", asn: 1299},
	{substr: "twelve99", org: "Arelion", asn: 1299},
	{substr: "cogentco", org: "Cogent", asn: 174},
	{substr: "he.net", org: "HE", asn: 6939},
	{substr: "pccwbtn", org: "PCCW", asn: 3491},
	{substr: "pccwglobal", org: "PCCW", asn: 3491},
	{substr: "telia", org: "Telia", asn: 1299},
	{substr: "level3", org: "Lumen", asn: 3356},
	{substr: "lumen", org: "Lumen", asn: 3356},
	{substr: "zayo", org: "Zayo", asn: 6461},
	{substr: "cloudflare", org: "Cloudflare", asn: 13335},
	{substr: "chinamobile", org: "CMI", asn: 58453},
	{substr: "chinatelecom", org: "CT", asn: 4134},
	{substr: "chinaunicom", org: "CU", asn: 4837},
	{substr: "gtt.net", org: "GTT", asn: 3257},
	{substr: "tatacommunications", org: "Tata", asn: 6453},
	{substr: "telstra", org: "Telstra", asn: 4637},
	{substr: "singtel", org: "Singtel", asn: 7473},
	{substr: "equinix", org: "Equinix", asn: 0},
	{substr: "de-cix", org: "DE-CIX", asn: 0},
	{substr: "linx", org: "LINX", asn: 0},
	{substr: "hkix", org: "HKIX", asn: 0},
	{substr: "bbix", org: "BBIX", asn: 0},
}

type popLocation struct {
	city    string
	country string
	lat     float64
	lon     float64
}

// iataPoPTable maps major 3-letter IATA / PoP codes found in carrier rDNS
// hostnames to their geographic coordinates. Excludes tokens that collide with
// common TLDs or router interface prefixes.
var iataPoPTable = map[string]popLocation{
	// East & Southeast Asia
	"hkg": {city: "Hong Kong", country: "HK", lat: 22.3193, lon: 114.1694},
	"nrt": {city: "Tokyo", country: "JP", lat: 35.7647, lon: 140.3864},
	"tyo": {city: "Tokyo", country: "JP", lat: 35.6762, lon: 139.6503},
	"hnd": {city: "Tokyo", country: "JP", lat: 35.5494, lon: 139.7798},
	"kix": {city: "Osaka", country: "JP", lat: 34.4347, lon: 135.2440},
	"osa": {city: "Osaka", country: "JP", lat: 34.6937, lon: 135.5023},
	"sin": {city: "Singapore", country: "SG", lat: 1.3521, lon: 103.8198},
	"kul": {city: "Kuala Lumpur", country: "MY", lat: 3.1390, lon: 101.6869},
	"tpe": {city: "Taipei", country: "TW", lat: 25.0330, lon: 121.5654},
	"icn": {city: "Seoul", country: "KR", lat: 37.4602, lon: 126.4407},
	"sel": {city: "Seoul", country: "KR", lat: 37.5665, lon: 126.9780},
	"sha": {city: "Shanghai", country: "CN", lat: 31.2304, lon: 121.4737},
	"pvg": {city: "Shanghai", country: "CN", lat: 31.1443, lon: 121.8083},
	"pek": {city: "Beijing", country: "CN", lat: 39.9042, lon: 116.4074},
	"bjs": {city: "Beijing", country: "CN", lat: 39.9042, lon: 116.4074},
	"can": {city: "Guangzhou", country: "CN", lat: 23.1291, lon: 113.2644},
	"szx": {city: "Shenzhen", country: "CN", lat: 22.5431, lon: 114.0579},
	"ctu": {city: "Chengdu", country: "CN", lat: 30.5728, lon: 104.0668},
	"hgh": {city: "Hangzhou", country: "CN", lat: 30.2741, lon: 120.1551},
	"mnl": {city: "Manila", country: "PH", lat: 14.5995, lon: 120.9842},
	"bkk": {city: "Bangkok", country: "TH", lat: 13.7563, lon: 100.5018},
	"sgn": {city: "Ho Chi Minh City", country: "VN", lat: 10.8231, lon: 106.6297},
	"han": {city: "Hanoi", country: "VN", lat: 21.0278, lon: 105.8342},
	"cgk": {city: "Jakarta", country: "ID", lat: -6.2088, lon: 106.8456},

	// North America
	"lax": {city: "Los Angeles", country: "US", lat: 33.9416, lon: -118.4085},
	"sjc": {city: "San Jose", country: "US", lat: 37.3382, lon: -121.8863},
	"sea": {city: "Seattle", country: "US", lat: 47.6062, lon: -122.3321},
	"sfo": {city: "San Francisco", country: "US", lat: 37.7749, lon: -122.4194},
	"dfw": {city: "Dallas", country: "US", lat: 32.7767, lon: -96.7970},
	"ord": {city: "Chicago", country: "US", lat: 41.8781, lon: -87.6298},
	"chi": {city: "Chicago", country: "US", lat: 41.8781, lon: -87.6298},
	"iad": {city: "Ashburn", country: "US", lat: 39.0438, lon: -77.4874},
	"dca": {city: "Washington DC", country: "US", lat: 38.9072, lon: -77.0369},
	"ewr": {city: "Newark", country: "US", lat: 40.6895, lon: -74.1745},
	"jfk": {city: "New York", country: "US", lat: 40.6413, lon: -73.7781},
	"nyc": {city: "New York", country: "US", lat: 40.7128, lon: -74.0060},
	"mia": {city: "Miami", country: "US", lat: 25.7617, lon: -80.1918},
	"atl": {city: "Atlanta", country: "US", lat: 33.7490, lon: -84.3880},
	"den": {city: "Denver", country: "US", lat: 39.7392, lon: -104.9903},
	"phx": {city: "Phoenix", country: "US", lat: 33.4484, lon: -112.0740},
	"slc": {city: "Salt Lake City", country: "US", lat: 40.7608, lon: -111.8910},
	"bos": {city: "Boston", country: "US", lat: 42.3601, lon: -71.0589},
	"pdx": {city: "Portland", country: "US", lat: 45.5152, lon: -122.6784},
	"las": {city: "Las Vegas", country: "US", lat: 36.1699, lon: -115.1398},
	"iah": {city: "Houston", country: "US", lat: 29.7604, lon: -95.3698},
	"yyz": {city: "Toronto", country: "CA", lat: 43.6532, lon: -79.3832},
	"yvr": {city: "Vancouver", country: "CA", lat: 49.2827, lon: -123.1207},
	"yul": {city: "Montreal", country: "CA", lat: 45.5017, lon: -73.5673},
	"mex": {city: "Mexico City", country: "MX", lat: 19.4326, lon: -99.1332},

	// Europe
	"fra": {city: "Frankfurt", country: "DE", lat: 50.1109, lon: 8.6821},
	"muc": {city: "Munich", country: "DE", lat: 48.1351, lon: 11.5820},
	"ber": {city: "Berlin", country: "DE", lat: 52.5200, lon: 13.4050},
	"ham": {city: "Hamburg", country: "DE", lat: 53.5511, lon: 9.9937},
	"dus": {city: "Dusseldorf", country: "DE", lat: 51.2277, lon: 6.7735},
	"lon": {city: "London", country: "GB", lat: 51.5074, lon: -0.1278},
	"lhr": {city: "London", country: "GB", lat: 51.4700, lon: -0.4543},
	"man": {city: "Manchester", country: "GB", lat: 53.4808, lon: -2.2426},
	"ams": {city: "Amsterdam", country: "NL", lat: 52.3676, lon: 4.9041},
	"cdg": {city: "Paris", country: "FR", lat: 49.0097, lon: 2.5479},
	"par": {city: "Paris", country: "FR", lat: 48.8566, lon: 2.3522},
	"mrs": {city: "Marseille", country: "FR", lat: 43.2965, lon: 5.3698},
	"dub": {city: "Dublin", country: "IE", lat: 53.3498, lon: -6.2603},
	"mad": {city: "Madrid", country: "ES", lat: 40.4168, lon: -3.7038},
	"bcn": {city: "Barcelona", country: "ES", lat: 41.3874, lon: 2.1686},
	"zrh": {city: "Zurich", country: "CH", lat: 47.3769, lon: 8.5417},
	"gva": {city: "Geneva", country: "CH", lat: 46.2044, lon: 6.1432},
	"vie": {city: "Vienna", country: "AT", lat: 48.2082, lon: 16.3738},
	"waw": {city: "Warsaw", country: "PL", lat: 52.2297, lon: 21.0122},
	"arn": {city: "Stockholm", country: "SE", lat: 59.3293, lon: 18.0686},
	"sto": {city: "Stockholm", country: "SE", lat: 59.3293, lon: 18.0686},
	"cph": {city: "Copenhagen", country: "DK", lat: 55.6761, lon: 12.5683},
	"osl": {city: "Oslo", country: "NO", lat: 59.9139, lon: 10.7522},
	"hel": {city: "Helsinki", country: "FI", lat: 60.1699, lon: 24.9384},
	"bru": {city: "Brussels", country: "BE", lat: 50.8503, lon: 4.3517},
	"mxp": {city: "Milan", country: "IT", lat: 45.4642, lon: 9.1900},
	"fco": {city: "Rome", country: "IT", lat: 41.9028, lon: 12.4964},
	"prg": {city: "Prague", country: "CZ", lat: 50.0755, lon: 14.4378},
	"bud": {city: "Budapest", country: "HU", lat: 47.4979, lon: 19.0402},
	"sof": {city: "Sofia", country: "BG", lat: 42.6977, lon: 23.3219},
	"ath": {city: "Athens", country: "GR", lat: 37.9838, lon: 23.7275},
	"lis": {city: "Lisbon", country: "PT", lat: 38.7223, lon: -9.1393},
	"ist": {city: "Istanbul", country: "TR", lat: 41.0082, lon: 28.9784},
	"otp": {city: "Bucharest", country: "RO", lat: 44.4268, lon: 26.1025},

	// Oceania, South Asia, Middle East, Africa, South America
	"syd": {city: "Sydney", country: "AU", lat: -33.8688, lon: 151.2093},
	"mel": {city: "Melbourne", country: "AU", lat: -37.8136, lon: 144.9631},
	"bne": {city: "Brisbane", country: "AU", lat: -27.4698, lon: 153.0251},
	"per": {city: "Perth", country: "AU", lat: -31.9505, lon: 115.8605},
	"akl": {city: "Auckland", country: "NZ", lat: -36.8485, lon: 174.7633},
	"bom": {city: "Mumbai", country: "IN", lat: 19.0760, lon: 72.8777},
	"maa": {city: "Chennai", country: "IN", lat: 13.0827, lon: 80.2707},
	"del": {city: "Delhi", country: "IN", lat: 28.6139, lon: 77.2090},
	"blr": {city: "Bengaluru", country: "IN", lat: 12.9716, lon: 77.5946},
	"hyd": {city: "Hyderabad", country: "IN", lat: 17.3850, lon: 78.4867},
	"dxb": {city: "Dubai", country: "AE", lat: 25.2048, lon: 55.2708},
	"doh": {city: "Doha", country: "QA", lat: 25.2854, lon: 51.5310},
	"ruh": {city: "Riyadh", country: "SA", lat: 24.7136, lon: 46.6753},
	"jnb": {city: "Johannesburg", country: "ZA", lat: -26.2041, lon: 28.0473},
	"cpt": {city: "Cape Town", country: "ZA", lat: -33.9249, lon: 18.4241},
	"gru": {city: "Sao Paulo", country: "BR", lat: -23.5505, lon: -46.6333},
	"gig": {city: "Rio de Janeiro", country: "BR", lat: -22.9068, lon: -43.1729},
	"scl": {city: "Santiago", country: "CL", lat: -33.4489, lon: -70.6693},
	"bog": {city: "Bogota", country: "CO", lat: 4.7110, lon: -74.0721},
	"lim": {city: "Lima", country: "PE", lat: -12.0464, lon: -77.0428},
	"eze": {city: "Buenos Aires", country: "AR", lat: -34.6037, lon: -58.3816},
}

type ptrCacheEntry struct {
	host      string
	expiresAt time.Time
}

type geoResolver struct {
	mu         sync.RWMutex
	ptrCache   map[string]ptrCacheEntry
	lookupAddr func(ctx context.Context, addr string) ([]string, error)
	now        func() time.Time
}

func newGeoResolver() *geoResolver {
	return &geoResolver{
		ptrCache:   make(map[string]ptrCacheEntry),
		lookupAddr: net.DefaultResolver.LookupAddr,
		now:        time.Now,
	}
}

func (gr *geoResolver) lookupPTR(ctx context.Context, ip string) string {
	if gr == nil || ip == "" {
		return ""
	}
	now := gr.now()

	gr.mu.RLock()
	entry, ok := gr.ptrCache[ip]
	gr.mu.RUnlock()
	if ok && now.Before(entry.expiresAt) {
		return entry.host
	}

	lookupCtx, cancel := context.WithTimeout(ctx, ptrLookupTimeout)
	names, err := gr.lookupAddr(lookupCtx, ip)
	cancel()

	var host string
	if err == nil && len(names) > 0 {
		host = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(names[0]), "."))
	}

	gr.mu.Lock()
	if len(gr.ptrCache) >= ptrMaxCacheEntries {
		for k, v := range gr.ptrCache {
			if !now.Before(v.expiresAt) {
				delete(gr.ptrCache, k)
			}
		}
		if len(gr.ptrCache) >= ptrMaxCacheEntries {
			clear(gr.ptrCache)
		}
	}
	gr.ptrCache[ip] = ptrCacheEntry{
		host:      host,
		expiresAt: now.Add(ptrCacheTTL),
	}
	gr.mu.Unlock()
	return host
}

// resolveHops enriches raw hops offline using built-in CN backbone prefixes,
// 24h-cached PTR rDNS lookups, IATA PoP mapping, carrier org detection, and a
// speed-of-light physical sanity filter.
func (gr *geoResolver) resolveHops(ctx context.Context, raw []common.RawHop) []ResolvedHop {
	if len(raw) == 0 {
		return nil
	}

	resolved := make([]ResolvedHop, len(raw))
	sem := make(chan struct{}, 8)
	var wg sync.WaitGroup

	for i, h := range raw {
		resolved[i] = ResolvedHop{
			TTL:   h.TTL,
			IP:    h.IP,
			RttUs: h.RttUs,
			Loss:  h.Loss,
		}
		if h.Loss || h.IP == "" {
			continue
		}

		// Built-in Chinese ISP backbone prefix match
		if addr, err := netip.ParseAddr(h.IP); err == nil {
			addr = addr.Unmap()
			for _, bp := range cnBackbonePrefixes {
				if bp.prefix.Contains(addr) {
					resolved[i].ASN = bp.asn
					resolved[i].Org = bp.org
					resolved[i].Backbone = bp.backbone
					break
				}
			}
		}

		wg.Add(1)
		go func(idx int, ip string) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				return
			}

			rdns := gr.lookupPTR(ctx, ip)
			if rdns == "" {
				return
			}
			resolved[idx].RDNS = rdns

			// Carrier org detection from rDNS
			if resolved[idx].Org == "" {
				for _, sig := range carrierSignatures {
					if strings.Contains(rdns, sig.substr) {
						resolved[idx].Org = sig.org
						if resolved[idx].ASN == 0 && sig.asn != 0 {
							resolved[idx].ASN = sig.asn
						}
						break
					}
				}
			}

			// IATA 3-letter PoP code extraction from rDNS
			if loc, ok := matchIATAPoP(rdns); ok {
				resolved[idx].City = loc.city
				resolved[idx].Country = loc.country
				resolved[idx].Lat = loc.lat
				resolved[idx].Lon = loc.lon
				resolved[idx].Located = true
			}
		}(i, h.IP)
	}
	wg.Wait()

	applySpeedOfLightFilter(resolved)
	return resolved
}

// matchIATAPoP scans dot/hyphen/underscore-delimited tokens in a lowercase rDNS
// hostname for known 3-letter IATA PoP codes (including suffixed variants like
// "lax01", "nrt2", "fra-1").
func matchIATAPoP(rdns string) (popLocation, bool) {
	labels := strings.Split(rdns, ".")
	// Skip the TLD (last label) and second-level domain if there are >= 3 labels.
	limit := len(labels)
	if limit > 2 {
		limit -= 2
	}
	for i := 0; i < limit; i++ {
		parts := strings.FieldsFunc(labels[i], func(r rune) bool {
			return r == '-' || r == '_'
		})
		for _, token := range parts {
			if len(token) < 3 {
				continue
			}
			// Exact 3-letter match or 3 letters followed solely by digits (e.g. "lax01")
			prefix := token[:3]
			rest := token[3:]
			if rest != "" && !isAllDigits(rest) {
				continue
			}
			if loc, ok := iataPoPTable[prefix]; ok {
				return loc, true
			}
		}
	}
	return popLocation{}, false
}

func isAllDigits(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return len(s) > 0
}

// applySpeedOfLightFilter marks geographically impossible "teleporting" hops as
// Inferred=true while preserving their IP/ASN/RTT for the detail drawer.
func applySpeedOfLightFilter(hops []ResolvedHop) {
	prevIdx := -1
	for i := range hops {
		if !hops[i].Located {
			continue
		}
		if prevIdx < 0 {
			prevIdx = i
			continue
		}
		prev := hops[prevIdx]
		curr := hops[i]
		distKm := haversineKm(prev.Lat, prev.Lon, curr.Lat, curr.Lon)
		deltaRttMs := float64(int64(curr.RttUs)-int64(prev.RttUs)) / 1000.0
		if deltaRttMs < 0 {
			deltaRttMs = 0
		}
		maxPlausibleKm := math.Max(300.0, deltaRttMs*110.0)
		if distKm > maxPlausibleKm {
			hops[i].Inferred = true
			continue
		}
		prevIdx = i
	}
}

func haversineKm(lat1, lon1, lat2, lon2 float64) float64 {
	const earthRadiusKm = 6371.0
	dLat := (lat2 - lat1) * math.Pi / 180.0
	dLon := (lon2 - lon1) * math.Pi / 180.0
	rLat1 := lat1 * math.Pi / 180.0
	rLat2 := lat2 * math.Pi / 180.0

	a := math.Sin(dLat/2)*math.Sin(dLat/2) +
		math.Cos(rLat1)*math.Cos(rLat2)*math.Sin(dLon/2)*math.Sin(dLon/2)
	c := 2 * math.Atan2(math.Sqrt(a), math.Sqrt(1-a))
	return earthRadiusKm * c
}
