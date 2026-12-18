package hub

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"ganigeorgiev.com/pocketbase/pocketbase/core"
	"github.com/henrygd/beszel/internal/forkupdate"
)

const (
	forkUpdateCacheTTL         = 10 * time.Minute
	forkUpdateChecksumsTimeout = 15 * time.Second
	forkUpdateBinaryTimeout    = 5 * time.Minute
	forkUpdateMaxSumsBytes     = 1 << 20 // 1 MiB
)

// forkUpdateMirror caches the fork's rolling latest release SHA256SUMS.txt in memory
// and caches verified release binaries on disk under <DataDir>/update-cache.
type forkUpdateMirror struct {
	dataDir string

	checksumsMu   sync.Mutex
	cachedBaseURL string
	cachedSumsRaw string
	cachedSumsMap map[string]string
	cachedAt      time.Time

	downloadMu sync.Mutex
}

func newForkUpdateMirror(dataDir string) *forkUpdateMirror {
	return &forkUpdateMirror{
		dataDir: dataDir,
	}
}

func (m *forkUpdateMirror) baseURL() string {
	if raw := strings.TrimSpace(os.Getenv("BESZEL_UPDATE_BASE_URL")); raw != "" {
		return strings.TrimRight(raw, "/")
	}
	return forkupdate.DefaultReleaseBaseURL
}

func (m *forkUpdateMirror) fetchChecksums(ctx context.Context) (string, map[string]string, error) {
	baseURL := m.baseURL()

	m.checksumsMu.Lock()
	defer m.checksumsMu.Unlock()

	if m.cachedBaseURL == baseURL && m.cachedSumsRaw != "" && time.Since(m.cachedAt) < forkUpdateCacheTTL {
		return m.cachedSumsRaw, m.cachedSumsMap, nil
	}

	checksumsURL := baseURL + "/SHA256SUMS.txt"
	client := &http.Client{Timeout: forkUpdateChecksumsTimeout}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, checksumsURL, nil)
	if err != nil {
		return "", nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", nil, fmt.Errorf("upstream checksums returned HTTP %d", resp.StatusCode)
	}

	bodyBytes, err := io.ReadAll(io.LimitReader(resp.Body, forkUpdateMaxSumsBytes))
	if err != nil {
		return "", nil, err
	}
	raw := string(bodyBytes)
	parsed, err := forkupdate.ParseSHA256Sums(raw)
	if err != nil {
		return "", nil, fmt.Errorf("invalid upstream SHA256SUMS.txt: %w", err)
	}

	m.cachedBaseURL = baseURL
	m.cachedSumsRaw = raw
	m.cachedSumsMap = parsed
	m.cachedAt = time.Now()
	return raw, parsed, nil
}

// handleChecksums serves GET /api/beszel/fork-update/checksums.
func (m *forkUpdateMirror) handleChecksums(e *core.RequestEvent) error {
	raw, _, err := m.fetchChecksums(e.Request.Context())
	if err != nil {
		http.Error(e.Response, "failed to fetch release checksums: "+err.Error(), http.StatusBadGateway)
		return nil
	}
	e.Response.Header().Set("Content-Type", "text/plain; charset=utf-8")
	e.Response.Header().Set("Cache-Control", "public, max-age=600")
	e.Response.WriteHeader(http.StatusOK)
	_, err = io.WriteString(e.Response, raw)
	return err
}

// handleBinary serves GET /api/beszel/fork-update/binary/{name}.
func (m *forkUpdateMirror) handleBinary(e *core.RequestEvent) error {
	name := e.Request.PathValue("name")
	if !forkupdate.IsAllowedBinary(name) {
		return e.BadRequestError("invalid binary name", nil)
	}

	_, sums, err := m.fetchChecksums(e.Request.Context())
	if err != nil {
		http.Error(e.Response, "failed to fetch release checksums: "+err.Error(), http.StatusBadGateway)
		return nil
	}

	expectedSHA, ok := sums[name]
	if !ok {
		return e.NotFoundError("binary checksum not found in SHA256SUMS.txt", nil)
	}

	cachePath, err := m.ensureCachedBinary(e.Request.Context(), name, expectedSHA)
	if err != nil {
		http.Error(e.Response, "failed to mirror release binary: "+err.Error(), http.StatusBadGateway)
		return nil
	}

	e.Response.Header().Set("X-Content-SHA256", expectedSHA)
	e.Response.Header().Set("Content-Type", "application/octet-stream")
	e.Response.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", name))
	http.ServeFile(e.Response, e.Request, cachePath)
	return nil
}

func (m *forkUpdateMirror) ensureCachedBinary(ctx context.Context, name, expectedSHA string) (string, error) {
	cacheDir := filepath.Join(m.dataDir, "update-cache")
	cacheFileName := name + "." + expectedSHA
	cachePath := filepath.Join(cacheDir, cacheFileName)

	// Fast path: verified cached file already exists.
	if info, err := os.Stat(cachePath); err == nil && !info.IsDir() {
		return cachePath, nil
	}

	m.downloadMu.Lock()
	defer m.downloadMu.Unlock()

	// Re-check after acquiring lock to deduplicate concurrent downloads.
	if info, err := os.Stat(cachePath); err == nil && !info.IsDir() {
		return cachePath, nil
	}

	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		return "", fmt.Errorf("failed to create update-cache dir: %w", err)
	}

	binaryURL := m.baseURL() + "/" + name
	client := &http.Client{Timeout: forkUpdateBinaryTimeout}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, binaryURL, nil)
	if err != nil {
		return "", err
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("upstream binary returned HTTP %d", resp.StatusCode)
	}

	tmpFile, err := os.CreateTemp(cacheDir, name+".*.tmp")
	if err != nil {
		return "", fmt.Errorf("failed to create temp file: %w", err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	hasher := sha256.New()
	if _, err := io.Copy(io.MultiWriter(tmpFile, hasher), resp.Body); err != nil {
		_ = tmpFile.Close()
		return "", fmt.Errorf("failed to download binary: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return "", fmt.Errorf("failed to close temp file: %w", err)
	}

	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if !strings.EqualFold(actualSHA, expectedSHA) {
		return "", fmt.Errorf("checksum mismatch for %s: expected %s, got %s", name, expectedSHA, actualSHA)
	}

	if err := os.Rename(tmpPath, cachePath); err != nil {
		return "", fmt.Errorf("failed to move verified binary into cache: %w", err)
	}
	cleanupTmp = false

	pruneOldCachedVersions(cacheDir, name, cacheFileName)
	return cachePath, nil
}

func pruneOldCachedVersions(cacheDir, name, keepFileName string) {
	entries, err := os.ReadDir(cacheDir)
	if err != nil {
		return
	}
	prefix := name + "."
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		entryName := entry.Name()
		if entryName == keepFileName || strings.HasSuffix(entryName, ".tmp") {
			continue
		}
		if strings.HasPrefix(entryName, prefix) {
			_ = os.Remove(filepath.Join(cacheDir, entryName))
		}
	}
}
