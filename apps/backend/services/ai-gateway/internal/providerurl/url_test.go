package providerurl

import (
	"net"
	"testing"
)

func TestIsPublicIPRejectsPrivateAndReservedRanges(t *testing.T) {
	t.Parallel()
	for _, raw := range []string{"127.0.0.1", "10.0.0.1", "169.254.169.254", "100.64.0.1", "192.0.2.1", "198.18.0.1", "203.0.113.1", "::1", "fc00::1", "fe80::1", "2001:db8::1"} {
		if IsPublicIP(net.ParseIP(raw)) {
			t.Errorf("IsPublicIP(%s) = true", raw)
		}
	}
	if !IsPublicIP(net.ParseIP("8.8.8.8")) || !IsPublicIP(net.ParseIP("2606:4700:4700::1111")) {
		t.Fatal("public resolver addresses were rejected")
	}
}
