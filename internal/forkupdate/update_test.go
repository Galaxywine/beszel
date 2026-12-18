package forkupdate

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func TestIsAllowedBinary(t *testing.T) {
	allowed := []string{
		"beszel-hub-linux-amd64",
		"beszel-agent-linux-amd64",
		"beszel-agent-linux-arm64",
		"beszel-agent-windows-amd64.exe",
	}
	for _, name := range allowed {
		if !IsAllowedBinary(name) {
			t.Errorf("expected %q to be allowed", name)
		}
	}

	rejected := []string{
		"",
		"beszel-hub-linux-arm64",
		"beszel-agent-darwin-arm64",
		"../beszel-agent-linux-amd64",
		"beszel-agent-linux-amd64.tar.gz",
		"SHA256SUMS.txt",
		"BESZEL-HUB-LINUX-AMD64",
	}
	for _, name := range rejected {
		if IsAllowedBinary(name) {
			t.Errorf("expected %q to be rejected", name)
		}
	}
}

func TestBinaryName(t *testing.T) {
	tests := []struct {
		role    string
		goos    string
		goarch  string
		want    string
		wantErr bool
	}{
		{"hub", "linux", "amd64", "beszel-hub-linux-amd64", false},
		{"agent", "linux", "amd64", "beszel-agent-linux-amd64", false},
		{"agent", "linux", "arm64", "beszel-agent-linux-arm64", false},
		{"agent", "windows", "amd64", "beszel-agent-windows-amd64.exe", false},
		{"hub", "linux", "arm64", "", true},
		{"agent", "darwin", "arm64", "", true},
		{"unknown", "linux", "amd64", "", true},
	}

	for _, tt := range tests {
		got, err := BinaryName(tt.role, tt.goos, tt.goarch)
		if tt.wantErr {
			if err == nil {
				t.Errorf("BinaryName(%q, %q, %q) expected error, got %q", tt.role, tt.goos, tt.goarch, got)
			}
			continue
		}
		if err != nil {
			t.Errorf("BinaryName(%q, %q, %q) unexpected error: %v", tt.role, tt.goos, tt.goarch, err)
		}
		if got != tt.want {
			t.Errorf("BinaryName(%q, %q, %q) = %q, want %q", tt.role, tt.goos, tt.goarch, got, tt.want)
		}
	}
}

func TestParseSHA256Sums(t *testing.T) {
	h1 := sha256Hex([]byte("hub-bin"))
	h2 := sha256Hex([]byte("agent-bin"))
	h3 := strings.ToUpper(sha256Hex([]byte("win-bin")))

	manifest := fmt.Sprintf(`
# comment line
%s  beszel-hub-linux-amd64
%s *./beszel-agent-linux-arm64
%s  beszel-agent-windows-amd64.exe
not-a-valid-line
deadbeef  too-short-hash
`, h1, h2, h3)

	sums, err := ParseSHA256Sums(manifest)
	if err != nil {
		t.Fatalf("ParseSHA256Sums returned error: %v", err)
	}
	if len(sums) != 3 {
		t.Fatalf("expected 3 entries, got %d: %v", len(sums), sums)
	}
	if sums["beszel-hub-linux-amd64"] != h1 {
		t.Errorf("hub hash = %q, want %q", sums["beszel-hub-linux-amd64"], h1)
	}
	if sums["beszel-agent-linux-arm64"] != h2 {
		t.Errorf("agent hash = %q, want %q", sums["beszel-agent-linux-arm64"], h2)
	}
	if sums["beszel-agent-windows-amd64.exe"] != strings.ToLower(h3) {
		t.Errorf("windows hash = %q, want %q", sums["beszel-agent-windows-amd64.exe"], strings.ToLower(h3))
	}

	if _, err := ParseSHA256Sums("# empty\n\ninvalid"); err == nil {
		t.Error("expected error for manifest with no valid entries")
	}
}

func TestUpdateUpToDateSkip(t *testing.T) {
	currentBytes := []byte("current-agent-binary-v1")
	currentSHA := sha256Hex(currentBytes)

	tmpDir := t.TempDir()
	target := filepath.Join(tmpDir, "beszel-agent")
	if err := os.WriteFile(target, currentBytes, 0o755); err != nil {
		t.Fatal(err)
	}

	var binaryHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/beszel/fork-update/checksums":
			fmt.Fprintf(w, "%s  beszel-agent-linux-amd64\n", currentSHA)
		case "/api/beszel/fork-update/binary/beszel-agent-linux-amd64":
			binaryHits.Add(1)
			w.WriteHeader(http.StatusInternalServerError)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	var out bytes.Buffer
	updated, err := Update(Options{
		Role:       "agent",
		HubURL:     srv.URL,
		TargetPath: target,
		GOOS:       "linux",
		GOARCH:     "amd64",
		HTTPClient: srv.Client(),
		Out:        &out,
	})
	if err != nil {
		t.Fatalf("Update returned error: %v", err)
	}
	if updated {
		t.Fatalf("expected updated=false when already up to date")
	}
	if binaryHits.Load() != 0 {
		t.Fatalf("expected 0 binary downloads on up-to-date skip, got %d", binaryHits.Load())
	}
	wantMsg := fmt.Sprintf("Already up to date (%s)", currentSHA[:12])
	if !strings.Contains(out.String(), wantMsg) {
		t.Errorf("output %q does not contain %q", out.String(), wantMsg)
	}
}

func TestUpdateSuccessViaHubMirror(t *testing.T) {
	oldBytes := []byte("old-agent-binary")
	newBytes := []byte("new-agent-binary-v2")
	newSHA := sha256Hex(newBytes)

	tmpDir := t.TempDir()
	target := filepath.Join(tmpDir, "beszel-agent")
	if err := os.WriteFile(target, oldBytes, 0o755); err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/beszel/fork-update/checksums":
			fmt.Fprintf(w, "%s  beszel-agent-linux-arm64\n", newSHA)
		case "/api/beszel/fork-update/binary/beszel-agent-linux-arm64":
			w.Header().Set("X-Content-SHA256", newSHA)
			_, _ = w.Write(newBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	var out bytes.Buffer
	updated, err := Update(Options{
		Role:       "agent",
		HubURL:     srv.URL,
		TargetPath: target,
		GOOS:       "linux",
		GOARCH:     "arm64",
		HTTPClient: srv.Client(),
		Out:        &out,
	})
	if err != nil {
		t.Fatalf("Update returned error: %v", err)
	}
	if !updated {
		t.Fatalf("expected updated=true")
	}

	gotBytes, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotBytes, newBytes) {
		t.Fatalf("replaced binary content = %q, want %q", gotBytes, newBytes)
	}
}

func TestUpdateSHA256MismatchRejected(t *testing.T) {
	oldBytes := []byte("original-hub-binary")
	expectedBytes := []byte("expected-new-hub-binary")
	corruptedBytes := []byte("corrupted-hub-binary")
	expectedSHA := sha256Hex(expectedBytes)

	tmpDir := t.TempDir()
	target := filepath.Join(tmpDir, "beszel")
	if err := os.WriteFile(target, oldBytes, 0o755); err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/SHA256SUMS.txt":
			fmt.Fprintf(w, "%s  beszel-hub-linux-amd64\n", expectedSHA)
		case "/beszel-hub-linux-amd64":
			_, _ = w.Write(corruptedBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	var out bytes.Buffer
	updated, err := Update(Options{
		Role:       "hub",
		BaseURL:    srv.URL,
		TargetPath: target,
		GOOS:       "linux",
		GOARCH:     "amd64",
		HTTPClient: srv.Client(),
		Out:        &out,
	})
	if err == nil {
		t.Fatalf("expected checksum mismatch error, got nil")
	}
	if !strings.Contains(err.Error(), "checksum mismatch") {
		t.Fatalf("expected checksum mismatch error, got: %v", err)
	}
	if updated {
		t.Fatalf("expected updated=false on checksum mismatch")
	}

	// Verify original binary was not overwritten.
	gotBytes, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotBytes, oldBytes) {
		t.Fatalf("original binary was modified: got %q, want %q", gotBytes, oldBytes)
	}

	// Verify no temp files were left behind.
	entries, err := os.ReadDir(tmpDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "beszel" {
		t.Fatalf("unexpected files remaining in %s: %v", tmpDir, entries)
	}
}
