package agent

import (
	"testing"

	"github.com/henrygd/beszel/internal/common"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestValidateProbeTargetIP(t *testing.T) {
	allowed := []string{
		"1.1.1.1",
		"8.8.8.8",
		"2606:4700:4700::1111",
		"::ffff:1.1.1.1",
	}
	for _, ip := range allowed {
		addr, err := validateProbeTargetIP(ip)
		assert.NoError(t, err, "expected %s to be allowed", ip)
		assert.True(t, addr.IsValid())
	}

	rejected := []string{
		"",
		"not-an-ip",
		"127.0.0.1",
		"::1",
		"10.0.0.1",
		"172.16.0.1",
		"192.168.1.1",
		"fc00::1",
		"100.64.0.1",
		"100.127.255.254",
		"169.254.169.254",
		"fe80::1",
		"fe80::1%eth0",
		"224.0.0.1",
		"ff02::1",
		"0.0.0.0",
		"::",
		"198.18.0.1",
		"198.19.255.254",
		"255.255.255.255",
		"::ffff:127.0.0.1",
		"::ffff:10.0.0.1",
		"::ffff:100.64.0.1",
		"::ffff:198.18.0.1",
	}
	for _, ip := range rejected {
		_, err := validateProbeTargetIP(ip)
		assert.Error(t, err, "expected %s to be rejected", ip)
	}
}

func TestNormalizeProbeParams(t *testing.T) {
	p, err := normalizeProbeParams(common.ProbePathRequest{
		TargetIP: "1.1.1.1",
	})
	require.NoError(t, err)
	assert.Equal(t, uint16(443), p.port)
	assert.Equal(t, uint8(24), p.maxHops)
	assert.Equal(t, "auto", p.mode)
	assert.Equal(t, int64(1500), p.hopTimeout.Milliseconds())

	p2, err := normalizeProbeParams(common.ProbePathRequest{
		TargetIP:   "8.8.8.8",
		TargetPort: 8443,
		Mode:       "UDP_RECVERR",
		MaxHops:    99,
		TimeoutMs:  50,
	})
	require.NoError(t, err)
	assert.Equal(t, uint16(8443), p2.port)
	assert.Equal(t, uint8(30), p2.maxHops)
	assert.Equal(t, "udp_recverr", p2.mode)
	assert.Equal(t, int64(200), p2.hopTimeout.Milliseconds())

	_, err = normalizeProbeParams(common.ProbePathRequest{
		TargetIP: "1.1.1.1",
		Mode:     "invalid_mode",
	})
	assert.Error(t, err)
}

func TestProbePathHandlerRegistered(t *testing.T) {
	reg := NewHandlerRegistry()
	h, ok := reg.GetHandler(common.ProbePath)
	assert.True(t, ok)
	assert.NotNil(t, h)
}
