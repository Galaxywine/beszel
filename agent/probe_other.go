//go:build !linux && !windows

package agent

import (
	"context"

	"github.com/henrygd/beszel/internal/common"
)

func probePathPlatform(ctx context.Context, p probeParams) (common.ProbePathResult, error) {
	rttUs, reached := probeTCPConnect(ctx, p.target, p.port, p.hopTimeout)
	res := common.ProbePathResult{
		ModeUsed:   "tcp_connect",
		TotalRttUs: rttUs,
		Reached:    reached,
	}
	if reached {
		res.Hops = []common.RawHop{{
			TTL:   1,
			IP:    p.target.String(),
			RttUs: rttUs,
		}}
	}
	return res, nil
}
