package forkupdate

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	// DefaultReleaseBaseURL is the rolling latest GitHub Release base URL for this fork.
	DefaultReleaseBaseURL = "https://github.com/Galaxywine/beszel/releases/download/latest"

	defaultChecksumsTimeout = 15 * time.Second
	defaultDownloadTimeout  = 5 * time.Minute
	maxChecksumsBodyBytes   = 1 << 20 // 1 MiB
)

var allowedBinaries = map[string]struct{}{
	"beszel-hub-linux-amd64":          {},
	"beszel-agent-linux-amd64":        {},
	"beszel-agent-linux-arm64":        {},
	"beszel-agent-windows-amd64.exe":  {},
}

// IsAllowedBinary reports whether name is one of the strictly allowlisted fork release binaries.
func IsAllowedBinary(name string) bool {
	_, ok := allowedBinaries[name]
	return ok
}

// BinaryName resolves the exact release asset filename for the given role and platform.
func BinaryName(role, goos, goarch string) (string, error) {
	switch role {
	case "hub":
		if goos == "linux" && goarch == "amd64" {
			return "beszel-hub-linux-amd64", nil
		}
	case "agent":
		switch {
		case goos == "linux" && goarch == "amd64":
			return "beszel-agent-linux-amd64", nil
		case goos == "linux" && goarch == "arm64":
			return "beszel-agent-linux-arm64", nil
		case goos == "windows" && goarch == "amd64":
			return "beszel-agent-windows-amd64.exe", nil
		}
	default:
		return "", fmt.Errorf("unknown update role %q", role)
	}
	return "", fmt.Errorf("unsupported platform for %s: %s/%s", role, goos, goarch)
}

// ParseSHA256Sums parses a sha256sum-formatted manifest into a map of filename -> lowercase hex sha256.
func ParseSHA256Sums(content string) (map[string]string, error) {
	sums := make(map[string]string)
	for _, rawLine := range strings.Split(content, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		hash := strings.ToLower(fields[0])
		if !isValidSHA256(hash) {
			continue
		}
		name := strings.TrimPrefix(fields[1], "*")
		name = strings.TrimPrefix(name, "./")
		if name == "" {
			continue
		}
		sums[name] = hash
	}
	if len(sums) == 0 {
		return nil, errors.New("no valid SHA256 entries found")
	}
	return sums, nil
}

func isValidSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

// FileSHA256 computes the lowercase hex SHA256 digest of the file at path.
func FileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()

	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func shortSHA(sha string) string {
	if len(sha) > 12 {
		return sha[:12]
	}
	return sha
}

// Options configures a self-update invocation.
type Options struct {
	// Role must be "hub" or "agent".
	Role string
	// HubURL overrides the Hub mirror URL for agent updates.
	// When empty, BESZEL_UPDATE_URL, HUB_URL, and BESZEL_AGENT_HUB_URL are checked.
	HubURL string
	// BaseURL overrides the direct GitHub Release base URL.
	// When empty, BESZEL_UPDATE_BASE_URL and DefaultReleaseBaseURL are used.
	BaseURL string
	// TargetPath overrides the executable path to replace (defaults to resolved os.Executable()).
	TargetPath string
	// GOOS and GOARCH override runtime.GOOS / runtime.GOARCH (primarily for tests).
	GOOS   string
	GOARCH string
	// HTTPClient overrides the HTTP client used for requests (primarily for tests).
	HTTPClient *http.Client
	// Out overrides status output (defaults to os.Stdout).
	Out io.Writer
}

// ResolveEndpoints determines the checksums URL and binary download URL for the given options.
func ResolveEndpoints(opts Options, binaryName string) (checksumsURL, binaryURL string) {
	if opts.Role == "agent" {
		hubURL := strings.TrimSpace(opts.HubURL)
		if hubURL == "" {
			hubURL = strings.TrimSpace(os.Getenv("BESZEL_UPDATE_URL"))
		}
		if hubURL == "" {
			hubURL = strings.TrimSpace(os.Getenv("HUB_URL"))
		}
		if hubURL == "" {
			hubURL = strings.TrimSpace(os.Getenv("BESZEL_AGENT_HUB_URL"))
		}
		if hubURL != "" {
			hubURL = strings.TrimRight(hubURL, "/")
			return hubURL + "/api/beszel/fork-update/checksums", hubURL + "/api/beszel/fork-update/binary/" + binaryName
		}
	}

	baseURL := strings.TrimSpace(opts.BaseURL)
	if baseURL == "" {
		baseURL = strings.TrimSpace(os.Getenv("BESZEL_UPDATE_BASE_URL"))
	}
	if baseURL == "" && opts.Role == "hub" {
		baseURL = strings.TrimSpace(os.Getenv("BESZEL_UPDATE_URL"))
	}
	if baseURL == "" {
		baseURL = DefaultReleaseBaseURL
	}
	baseURL = strings.TrimRight(baseURL, "/")
	return baseURL + "/SHA256SUMS.txt", baseURL + "/" + binaryName
}

// Update checks for a newer binary in the fork's rolling latest release (or Hub mirror for agents),
// verifies its SHA256 checksum, and atomically replaces the running executable.
// It returns updated=false, err=nil when the running binary already matches the remote SHA256.
func Update(opts Options) (bool, error) {
	goos := opts.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	goarch := opts.GOARCH
	if goarch == "" {
		goarch = runtime.GOARCH
	}
	out := opts.Out
	if out == nil {
		out = os.Stdout
	}

	binaryName, err := BinaryName(opts.Role, goos, goarch)
	if err != nil {
		return false, err
	}

	targetPath := opts.TargetPath
	if targetPath == "" {
		exePath, err := os.Executable()
		if err != nil {
			return false, fmt.Errorf("failed to locate executable: %w", err)
		}
		if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
			exePath = resolved
		}
		targetPath = exePath
	}

	localSHA, err := FileSHA256(targetPath)
	if err != nil {
		return false, fmt.Errorf("failed to hash current binary %s: %w", targetPath, err)
	}

	checksumsURL, binaryURL := ResolveEndpoints(opts, binaryName)

	sumsClient := opts.HTTPClient
	if sumsClient == nil {
		sumsClient = &http.Client{Timeout: defaultChecksumsTimeout}
	}
	sumsBody, err := fetchText(context.Background(), sumsClient, checksumsURL)
	if err != nil {
		return false, fmt.Errorf("failed to fetch checksums from %s: %w", checksumsURL, err)
	}

	sums, err := ParseSHA256Sums(sumsBody)
	if err != nil {
		return false, fmt.Errorf("failed to parse checksums from %s: %w", checksumsURL, err)
	}

	expectedSHA, ok := sums[binaryName]
	if !ok {
		return false, fmt.Errorf("checksum for %s not found in %s", binaryName, checksumsURL)
	}

	if strings.EqualFold(localSHA, expectedSHA) {
		fmt.Fprintf(out, "Already up to date (%s)\n", shortSHA(localSHA))
		return false, nil
	}

	fmt.Fprintf(out, "Updating %s (%s -> %s)...\n", binaryName, shortSHA(localSHA), shortSHA(expectedSHA))

	dlClient := opts.HTTPClient
	if dlClient == nil {
		dlClient = &http.Client{Timeout: defaultDownloadTimeout}
	}

	if err := downloadAndReplace(context.Background(), dlClient, binaryURL, targetPath, expectedSHA, goos); err != nil {
		return false, err
	}

	fmt.Fprintf(out, "Updated %s successfully (%s)\n", binaryName, shortSHA(expectedSHA))
	return true, nil
}

func fetchText(ctx context.Context, client *http.Client, url string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("unexpected HTTP %d from %s", resp.StatusCode, url)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxChecksumsBodyBytes))
	if err != nil {
		return "", err
	}
	return string(body), nil
}

func downloadAndReplace(ctx context.Context, client *http.Client, binaryURL, targetPath, expectedSHA, goos string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, binaryURL, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("failed to download %s: %w", binaryURL, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("unexpected HTTP %d downloading %s", resp.StatusCode, binaryURL)
	}

	targetDir := filepath.Dir(targetPath)
	tmpFile, err := os.CreateTemp(targetDir, ".beszel-update-*.tmp")
	if err != nil {
		return fmt.Errorf("failed to create temp file in %s: %w", targetDir, err)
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
		return fmt.Errorf("failed to write downloaded binary: %w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("failed to sync downloaded binary: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("failed to close downloaded binary: %w", err)
	}

	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if !strings.EqualFold(actualSHA, expectedSHA) {
		return fmt.Errorf("checksum mismatch for %s: expected %s, got %s", binaryURL, expectedSHA, actualSHA)
	}

	if err := os.Chmod(tmpPath, 0o755); err != nil && goos != "windows" {
		return fmt.Errorf("failed to set executable permissions: %w", err)
	}

	if goos == "windows" {
		oldPath := targetPath + ".old"
		_ = os.Remove(oldPath)
		if err := os.Rename(targetPath, oldPath); err != nil {
			return fmt.Errorf("failed to move current binary aside: %w", err)
		}
		if err := os.Rename(tmpPath, targetPath); err != nil {
			_ = os.Rename(oldPath, targetPath)
			return fmt.Errorf("failed to move updated binary into place: %w", err)
		}
		cleanupTmp = false
		_ = os.Remove(oldPath)
		return nil
	}

	if err := os.Rename(tmpPath, targetPath); err != nil {
		return fmt.Errorf("failed to replace binary %s: %w", targetPath, err)
	}
	cleanupTmp = false
	return nil
}
