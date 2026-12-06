// Package geo resolves a system's country, city, and coordinates from its
// host/IP using (1) an optional local MaxMind/DB-IP City MMDB database,
// (2) cached free online GeoIP lookup, and (3) an embedded offline country
// database as instant fallback, storing the result in systems.geo_*.
package geo

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"

	"ganigeorgiev.com/pocketbase/dbx"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
	"github.com/henrygd/beszel/internal/hub/utils"
	"github.com/oschwald/maxminddb-golang"
	"github.com/phuslu/iploc"
)

var nonPublicPrefixes = []netip.Prefix{
	netip.MustParsePrefix("100.64.0.0/10"),   // CGNAT
	netip.MustParsePrefix("192.0.2.0/24"),    // TEST-NET-1
	netip.MustParsePrefix("198.51.100.0/24"), // TEST-NET-2
	netip.MustParsePrefix("203.0.113.0/24"),  // TEST-NET-3
}

// Result holds an auto-detected GeoIP location.
type Result struct {
	Country string
	City    string
	Lat     float64
	Lon     float64
}

func isPublicIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsValid() || ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return false
	}
	for _, p := range nonPublicPrefixes {
		if p.Contains(ip) {
			return false
		}
	}
	return true
}

func normalizeCountry(code string) string {
	c := strings.ToUpper(strings.TrimSpace(code))
	if len(c) != 2 || c == "ZZ" {
		return ""
	}
	return c
}

// CountryForIP returns the uppercase ISO2 country code for a public IP using
// the embedded offline database, or "" for private / local / unknown addresses.
func CountryForIP(ip netip.Addr) string {
	ip = ip.Unmap()
	if !isPublicIP(ip) {
		return ""
	}
	return normalizeCountry(iploc.IPCountry(ip))
}

// CountryForHost resolves a hostname or IP literal and returns its country code
// using the embedded offline database.
func CountryForHost(ctx context.Context, host string) string {
	for _, ip := range resolveHostIPs(ctx, host) {
		if c := CountryForIP(ip); c != "" {
			return c
		}
	}
	return ""
}

func resolveHostIPs(ctx context.Context, host string) []netip.Addr {
	host = strings.TrimSpace(host)
	if host == "" || strings.HasPrefix(host, "/") {
		return nil
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		return []netip.Addr{ip.Unmap()}
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil
	}
	out := make([]netip.Addr, 0, len(ips))
	for _, ip := range ips {
		out = append(out, ip.Unmap())
	}
	return out
}

type mmdbCityRecord struct {
	Country struct {
		ISOCode string `maxminddb:"iso_code"`
	} `maxminddb:"country"`
	City struct {
		Names map[string]string `maxminddb:"names"`
	} `maxminddb:"city"`
	Location struct {
		Latitude  float64 `maxminddb:"latitude"`
		Longitude float64 `maxminddb:"longitude"`
	} `maxminddb:"location"`
}

// Updater keeps systems.geo_* columns up to date.
type Updater struct {
	app           core.App
	mmdb          *maxminddb.Reader
	onlineEnabled bool
	httpClient    *http.Client
	onlineURLs    []string // format templates with %s for IP; overridable in tests

	mu            sync.Mutex
	cache         map[netip.Addr]Result
	lastOnlineReq time.Time
}

// New creates an Updater configured from environment variables:
//   - GEOIP_CITY_DB (or BESZEL_HUB_GEOIP_CITY_DB): optional path to GeoLite2-City.mmdb / DB-IP City Lite .mmdb
//   - DISABLE_ONLINE_GEOIP=true / GEOIP_ONLINE=false: disable online city GeoIP fallback
func New(app core.App) *Updater {
	u := &Updater{
		app:           app,
		onlineEnabled: true,
		httpClient:    &http.Client{Timeout: 4 * time.Second},
		onlineURLs: []string{
			"https://ipwho.is/%s",
			"http://ip-api.com/json/%s?fields=status,countryCode,city,lat,lon",
		},
		cache: make(map[netip.Addr]Result),
	}

	if v, ok := utils.GetEnv("DISABLE_ONLINE_GEOIP"); ok && strings.EqualFold(strings.TrimSpace(v), "true") {
		u.onlineEnabled = false
	}
	if v, ok := utils.GetEnv("GEOIP_ONLINE"); ok && strings.EqualFold(strings.TrimSpace(v), "false") {
		u.onlineEnabled = false
	}

	if dbPath, ok := utils.GetEnv("GEOIP_CITY_DB"); ok && strings.TrimSpace(dbPath) != "" {
		db, err := maxminddb.Open(strings.TrimSpace(dbPath))
		if err != nil {
			if app != nil {
				app.Logger().Warn("Failed to open GEOIP_CITY_DB, falling back to online/embedded GeoIP", "path", dbPath, "err", err)
			}
		} else {
			u.mmdb = db
		}
	}

	return u
}

// LookupIP resolves country + city + coordinates for a public IP using:
// 1. Optional local MMDB city database
// 2. Cached online GeoIP API (if enabled)
// 3. Embedded offline country database
func (u *Updater) LookupIP(ctx context.Context, ip netip.Addr) Result {
	ip = ip.Unmap()
	if !isPublicIP(ip) {
		return Result{}
	}

	u.mu.Lock()
	if cached, ok := u.cache[ip]; ok {
		u.mu.Unlock()
		return cached
	}
	u.mu.Unlock()

	var res Result
	if u.mmdb != nil {
		res = u.lookupMMDB(ip)
	}
	if res.Country == "" || (res.Lat == 0 && res.Lon == 0) {
		if u.onlineEnabled {
			if online := u.lookupOnline(ctx, ip); online.Country != "" {
				res = online
			}
		}
	}
	if res.Country == "" {
		if cc := CountryForIP(ip); cc != "" {
			res.Country = cc
		}
	}

	if res.Country != "" {
		u.mu.Lock()
		u.cache[ip] = res
		u.mu.Unlock()
	}
	return res
}

func (u *Updater) lookupMMDB(ip netip.Addr) Result {
	var rec mmdbCityRecord
	if err := u.mmdb.Lookup(net.IP(ip.AsSlice()), &rec); err != nil {
		return Result{}
	}
	cc := normalizeCountry(rec.Country.ISOCode)
	if cc == "" {
		return Result{}
	}
	city := strings.TrimSpace(rec.City.Names["en"])
	if len(city) > 64 {
		city = city[:64]
	}
	return Result{
		Country: cc,
		City:    city,
		Lat:     rec.Location.Latitude,
		Lon:     rec.Location.Longitude,
	}
}

func (u *Updater) lookupOnline(ctx context.Context, ip netip.Addr) Result {
	// Gentle throttle so bulk backfill doesn't trip free API rate limits
	u.mu.Lock()
	if wait := 250*time.Millisecond - time.Since(u.lastOnlineReq); wait > 0 {
		u.mu.Unlock()
		select {
		case <-time.After(wait):
		case <-ctx.Done():
			return Result{}
		}
		u.mu.Lock()
	}
	u.lastOnlineReq = time.Now()
	u.mu.Unlock()

	for _, tmpl := range u.onlineURLs {
		reqURL := fmt.Sprintf(tmpl, ip.String())
		if res := u.fetchOnlineEndpoint(ctx, reqURL); res.Country != "" {
			return res
		}
	}
	return Result{}
}

func (u *Updater) fetchOnlineEndpoint(ctx context.Context, reqURL string) Result {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return Result{}
	}
	req.Header.Set("User-Agent", "Beszel-GeoIP/1.0")
	resp, err := u.httpClient.Do(req)
	if err != nil {
		return Result{}
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Result{}
	}

	// Unified struct covering both ipwho.is and ip-api.com payloads
	var payload struct {
		// ipwho.is
		Success     *bool   `json:"success"`
		CountryCode string  `json:"country_code"`
		Latitude    float64 `json:"latitude"`
		Longitude   float64 `json:"longitude"`
		// ip-api.com
		Status         string  `json:"status"`
		CountryCodeAlt string  `json:"countryCode"`
		Lat            float64 `json:"lat"`
		Lon            float64 `json:"lon"`
		// shared
		City string `json:"city"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return Result{}
	}
	if payload.Success != nil && !*payload.Success {
		return Result{}
	}
	if payload.Status != "" && payload.Status != "success" {
		return Result{}
	}

	cc := normalizeCountry(payload.CountryCode)
	if cc == "" {
		cc = normalizeCountry(payload.CountryCodeAlt)
	}
	if cc == "" {
		return Result{}
	}
	lat := payload.Latitude
	lon := payload.Longitude
	if lat == 0 && lon == 0 {
		lat = payload.Lat
		lon = payload.Lon
	}
	city := strings.TrimSpace(payload.City)
	if len(city) > 64 {
		city = city[:64]
	}
	return Result{Country: cc, City: city, Lat: lat, Lon: lon}
}

// set writes geo fields with a raw query on purpose: saving the record would
// trigger the system manager hooks (restarting monitoring for pending systems).
func (u *Updater) set(systemID string, res Result) {
	if res.Country == "" || u.app == nil {
		return
	}
	_, _ = u.app.DB().NewQuery(
		"UPDATE systems SET geo_country = {:c}, geo_city = {:city}, geo_lat = {:lat}, geo_lon = {:lon} "+
			"WHERE id = {:id} AND (geo_country != {:c} OR geo_city != {:city} OR geo_lat != {:lat} OR geo_lon != {:lon})",
	).Bind(dbx.Params{
		"c":    res.Country,
		"city": res.City,
		"lat":  res.Lat,
		"lon":  res.Lon,
		"id":   systemID,
	}).Execute()
}

// UpdateFromHost resolves host and stores the location. Blocking.
func (u *Updater) UpdateFromHost(systemID, host string) {
	ctx := context.Background()
	for _, ip := range resolveHostIPs(ctx, host) {
		if res := u.LookupIP(ctx, ip); res.Country != "" {
			u.set(systemID, res)
			return
		}
	}
}

// UpdateFromIP stores the location of an agent's connecting IP. Blocking.
func (u *Updater) UpdateFromIP(systemID, ip string) {
	addr, err := netip.ParseAddr(strings.TrimSpace(ip))
	if err != nil {
		return
	}
	if res := u.LookupIP(context.Background(), addr); res.Country != "" {
		u.set(systemID, res)
	}
}

// Bind registers record and lifecycle hooks.
func (u *Updater) Bind() {
	u.app.OnRecordAfterCreateSuccess("systems").BindFunc(func(e *core.RecordEvent) error {
		id, host := e.Record.Id, e.Record.GetString("host")
		go u.UpdateFromHost(id, host)
		return e.Next()
	})
	u.app.OnRecordUpdate("systems").BindFunc(func(e *core.RecordEvent) error {
		// only resolve when the host actually changed; system records are updated on every poll
		changed := e.Record.Original().GetString("host") != e.Record.GetString("host")
		if changed {
			e.Record.Set("geo_country", "")
			e.Record.Set("geo_city", "")
			e.Record.Set("geo_lat", 0)
			e.Record.Set("geo_lon", 0)
		}
		err := e.Next()
		if err == nil && changed {
			id, host := e.Record.Id, e.Record.GetString("host")
			go u.UpdateFromHost(id, host)
		}
		return err
	})
	u.app.OnTerminate().BindFunc(func(e *core.TerminateEvent) error {
		if u.mmdb != nil {
			_ = u.mmdb.Close()
		}
		return e.Next()
	})
}

// Backfill fills in missing country/city locations for existing systems. Blocking.
func (u *Updater) Backfill() {
	var rows []struct {
		Id   string `db:"id"`
		Host string `db:"host"`
	}
	if err := u.app.DB().NewQuery(
		"SELECT id, host FROM systems WHERE geo_country = '' OR geo_country IS NULL OR (geo_lat = 0 AND geo_lon = 0)",
	).All(&rows); err != nil {
		return
	}
	for _, r := range rows {
		u.UpdateFromHost(r.Id, r.Host)
	}
}
