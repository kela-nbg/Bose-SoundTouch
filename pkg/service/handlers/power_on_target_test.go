package handlers

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gesellix/bose-soundtouch/pkg/service/datastore"
)

func TestPowerOnSpotifyTarget(t *testing.T) {
	tests := []struct {
		name, remoteAddr, want string
	}{
		{"IPv4", "192.0.2.10:12345", "192.0.2.10"},
		{"IPv6", "[fd00::10]:12345", "fd00::10"},
		{"mapped IPv4", "[::ffff:192.0.2.10]:12345", "192.0.2.10"},
		{"empty", "", ""},
		{"hostname", "speaker.invalid:12345", ""},
		{"bare IP", "192.0.2.10", ""},
		{"bad port", "192.0.2.10:bad", ""},
		{"zero port", "192.0.2.10:0", ""},
		{"unspecified IPv4", "0.0.0.0:12345", ""},
		{"reserved network", "0.1.2.3:12345", ""},
		{"reserved upper range", "240.0.0.1:12345", ""},
		{"unspecified IPv6", "[::]:12345", ""},
		{"mapped unspecified", "[::ffff:0.0.0.0]:12345", ""},
		{"broadcast", "255.255.255.255:12345", ""},
		{"multicast IPv4", "224.0.0.1:12345", ""},
		{"multicast IPv6", "[ff02::1]:12345", ""},
		{"loopback", "127.0.0.1:12345", ""},
		{"scoped link-local", "[fe80::1%eth0]:12345", ""},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := powerOnSpotifyTarget(test.remoteAddr); got != test.want {
				t.Errorf("target = %q, want %q", got, test.want)
			}
		})
	}
}

type powerOnReadError struct{}

func (powerOnReadError) Read([]byte) (int, error) {
	return 0, errors.New("synthetic read failure")
}

func TestMargePowerOnTransportPriming(t *testing.T) {
	const payload = `<device-data><device id="test-speaker"/><diagnostic-data><device-landscape><ip-address>198.51.100.40</ip-address></device-landscape></diagnostic-data></device-data>`

	tests := []struct {
		name, remoteAddr, want string
		body                   io.Reader
		persists               bool
	}{
		{"valid XML with forwarded IP", "192.0.2.10:12345", "192.0.2.10", strings.NewReader(payload), true},
		{"valid XML without transport IP", "", "", strings.NewReader(payload), true},
		{"malformed XML with IPv6 peer", "[fd00::10]:12345", "fd00::10", strings.NewReader("<device-data>"), false},
		{"malformed XML without transport IP", "bad:12345", "", strings.NewReader("<device-data>"), false},
		{"read failure", "192.0.2.10:12345", "", powerOnReadError{}, false},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			ds := datastore.NewDataStore(t.TempDir())
			if err := ds.Initialize(); err != nil {
				t.Fatal("could not initialize fixture datastore")
			}
			s := &Server{ds: ds}
			var calls []string
			handler := buildClientIPMiddleware(true, []string{"192.0.2.0/24"})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if test.remoteAddr == "192.0.2.10:12345" && clientHost(r) != "203.0.113.20" {
					t.Fatal("fixture did not install the forwarded address")
				}
				s.handleMargePowerOn(w, r, func(target string) {
					calls = append(calls, target)
				})
			}))

			req := httptest.NewRequest(http.MethodPost, "/support/power_on", test.body)
			req.RemoteAddr = test.remoteAddr
			req.Header.Set("X-Forwarded-For", "203.0.113.20")
			req.Header.Set("Forwarded", "for=203.0.113.21")
			req.Header.Set("X-Real-IP", "203.0.113.22")
			res := httptest.NewRecorder()
			handler.ServeHTTP(res, req)

			if res.Code != http.StatusOK || res.Body.Len() != 0 {
				t.Fatalf("expected an empty 200 response, got status %d", res.Code)
			}

			if test.want == "" {
				if len(calls) != 0 {
					t.Fatal("priming ran without an eligible transport address and readable body")
				}
			} else if len(calls) != 1 || calls[0] != test.want {
				t.Fatal("priming did not receive exactly the transport IP")
			}

			if test.persists {
				info, err := ds.GetDeviceInfo("default", "test-speaker")
				if err != nil || info.IPAddress != "198.51.100.40" || info.DiscoveryMethod != "power_on" {
					t.Fatal("the reported device IP and discovery method were not persisted")
				}
			}
		})
	}
}
