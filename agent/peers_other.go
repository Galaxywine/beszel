//go:build !linux && !windows

package agent

func scanActiveTCPSockets() ([]observedSocket, error) {
	return nil, nil
}
