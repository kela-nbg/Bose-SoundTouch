package soundtouchweb

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
)

func TestPrototypeDeviceConfig(t *testing.T) {
	tests := []struct {
		name string
		file string
		want *prototypeDeviceConfig
	}{
		{name: "missing"},
		{name: "malformed", file: `{"soundtouch-10":`},
		{name: "partial", file: `{"soundtouch-10":"test-id-a"}`},
		{name: "blank", file: `{"soundtouch-10":" ", "wireless-link":"test-id-b"}`},
		{name: "duplicate", file: `{"soundtouch-10":"test-id-a", "wireless-link":" test-id-a "}`},
		{name: "wrong type", file: `{"soundtouch-10":42, "wireless-link":"test-id-b"}`},
		{
			name: "valid and safely embedded",
			file: `{"soundtouch-10":" test-id-a ", "wireless-link":"</script><script>test</script>", "extra":"ignored"}`,
			want: &prototypeDeviceConfig{SoundTouch10: "test-id-a", WirelessLink: "</script><script>test</script>"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			t.Setenv("DATA_DIR", dir)
			if tt.file != "" {
				if err := os.WriteFile(filepath.Join(dir, "aftertouch-devices.json"), []byte(tt.file), 0o600); err != nil {
					t.Fatal(err)
				}
			}

			router := chi.NewRouter()
			NewWebApp().MountWeb(router, nil)
			for _, path := range []string{"/app", "/app?ui=legacy", "/app?ui=prototype", "/app/device/test-id-a"} {
				recorder := httptest.NewRecorder()
				router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, path, nil))
				if recorder.Code != http.StatusOK || recorder.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("%s: status=%d headers=%v", path, recorder.Code, recorder.Header())
				}
				_, after, found := strings.Cut(recorder.Body.String(), `id="aftertouch-device-config">`)
				payload, _, closed := strings.Cut(after, "</script>")
				if !found || !closed || strings.Contains(payload, "ignored") {
					t.Fatalf("%s: unexpected config payload %q", path, payload)
				}
				var got *prototypeDeviceConfig
				if err := json.Unmarshal([]byte(payload), &got); err != nil {
					t.Fatalf("%s: decode config: %v", path, err)
				}
				if (got == nil) != (tt.want == nil) || (got != nil && *got != *tt.want) {
					t.Fatalf("%s: got %+v, want %+v", path, got, tt.want)
				}
			}
		})
	}
}
