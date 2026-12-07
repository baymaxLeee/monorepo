package providerhttp

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"time"

	"github.com/example/monorepo/ai-gateway/internal/providerurl"
)

func NewClient(timeout time.Duration) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = safeDialer{dialer: net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}}.DialContext
	return &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

type safeDialer struct{ dialer net.Dialer }

func (d safeDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, fmt.Errorf("invalid provider address: %w", err)
	}
	addresses, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil || len(addresses) == 0 {
		return nil, fmt.Errorf("resolve provider host %q: %w", host, err)
	}
	for _, candidate := range addresses {
		if !providerurl.IsPublicIP(candidate.IP) {
			return nil, fmt.Errorf("provider host %q resolved to a private or reserved address", host)
		}
	}
	return d.dialer.DialContext(ctx, network, net.JoinHostPort(addresses[0].IP.String(), port))
}
