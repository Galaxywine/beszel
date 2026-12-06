package geo

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync/atomic"
	"testing"
)

func TestCountryForIP(t *testing.T) {
	for _, s := range []string{"192.168.1.1", "10.0.0.1", "127.0.0.1", "100.64.1.1", "192.0.2.1", "::1", "0.0.0.0"} {
		if c := CountryForIP(netip.MustParseAddr(s)); c != "" {
			t.Errorf("%s: want empty, got %q", s, c)
		}
	}
	for ip, want := range map[string]string{"8.8.8.8": "US", "223.5.5.5": "CN"} {
		if c := CountryForIP(netip.MustParseAddr(ip)); c != want {
			t.Errorf("%s: want %s, got %q", ip, want, c)
		}
	}
}

func TestCountryForHost(t *testing.T) {
	for _, h := range []string{"", "/var/run/agent.sock", "  "} {
		if c := CountryForHost(context.Background(), h); c != "" {
			t.Errorf("%q: want empty, got %q", h, c)
		}
	}
	if c := CountryForHost(context.Background(), "8.8.8.8"); c != "US" {
		t.Errorf("want US, got %q", c)
	}
}

func TestLookupIPOnlineAndCache(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"success":true,"country_code":"JP","city":"Tokyo","latitude":35.6762,"longitude":139.6503}`))
	}))
	defer srv.Close()

	u := New(nil)
	u.onlineEnabled = true
	u.onlineURLs = []string{srv.URL + "/%s"}

	ip := netip.MustParseAddr("1.1.1.1")
	r1 := u.LookupIP(context.Background(), ip)
	if r1.Country != "JP" || r1.City != "Tokyo" || r1.Lat != 35.6762 || r1.Lon != 139.6503 {
		t.Fatalf("unexpected result: %+v", r1)
	}
	// Second lookup must hit cache
	r2 := u.LookupIP(context.Background(), ip)
	if r2 != r1 {
		t.Fatalf("cache mismatch: %+v vs %+v", r2, r1)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected 1 HTTP hit, got %d", hits.Load())
	}
}

func TestLookupIPOnlineFallbackToIpApiAndEmbedded(t *testing.T) {
	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer failSrv.Close()

	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"status":"success","countryCode":"DE","city":"Frankfurt","lat":50.1109,"lon":8.6821}`))
	}))
	defer okSrv.Close()

	u := New(nil)
	u.onlineEnabled = true
	u.onlineURLs = []string{failSrv.URL + "/%s", okSrv.URL + "/%s"}

	res := u.LookupIP(context.Background(), netip.MustParseAddr("8.8.4.4"))
	if res.Country != "DE" || res.City != "Frankfurt" || res.Lat != 50.1109 {
		t.Fatalf("expected fallback to second online endpoint, got %+v", res)
	}

	// When all online endpoints fail, must still fall back to embedded iploc
	u2 := New(nil)
	u2.onlineEnabled = true
	u2.onlineURLs = []string{failSrv.URL + "/%s"}
	res2 := u2.LookupIP(context.Background(), netip.MustParseAddr("223.5.5.5"))
	if res2.Country != "CN" || res2.City != "" {
		t.Fatalf("expected embedded CN fallback, got %+v", res2)
	}
}
