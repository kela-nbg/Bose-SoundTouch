package handlers

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/tls"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gesellix/bose-soundtouch/pkg/models"
	"github.com/gesellix/bose-soundtouch/pkg/service/datastore"
	"github.com/gesellix/bose-soundtouch/pkg/service/logbuf"
)

func TestDiagnosticArchiveRedactsLocalFixtures(t *testing.T) {
	const account, device = "fixture-account", "fixture-device"
	ds := datastore.NewDataStore(t.TempDir())
	if err := ds.Initialize(); err != nil {
		t.Fatal("could not initialize fixture datastore")
	}
	if err := ds.SaveDeviceInfo(account, device, &models.ServiceDeviceInfo{
		AccountID: account,
		DeviceID:  device,
		Name:      "Fixture Kitchen",
	}); err != nil {
		t.Fatal("could not store fixture device")
	}
	if err := ds.SaveSettings(datastore.Settings{
		ServerURL:           "https://service.invalid",
		SpotifyClientSecret: "fixture-private-settings",
	}); err != nil {
		t.Fatal("could not store fixture settings")
	}
	if err := ds.RecordActivity("fixture-event", "fixture-handle", map[string]any{
		"X-API-Key": "fixture-private-activity",
		"serial":    "fixture-serial",
	}); err != nil {
		t.Fatal("could not store fixture activity")
	}

	dir := ds.AccountDeviceDir(account, device)
	for name, content := range map[string]string{
		"Sources.xml": `<?xml version="1.0"?>
<sources xmlns:x="urn:fixture"><source id="fixture-source" SeCrEt="fixture-private-attribute">
  <credential type="token"><nested value="fixture-private-nested"/></credential>
  <sourceKey type="SPOTIFY" account="fixture-handle"/>
  <credentials source="SPOTIFY"><user>fixture-handle</user><PaSs>fixture-private-pass</PaSs></credentials>
  <OAuthCredentials source="SPOTIFY"><Code>fixture-private-code</Code></OAuthCredentials>
  <x:Access_Key>fixture-private-key</x:Access_Key>
  <property name="X-API-Key" value="fixture-private-property">fixture-private-text</property>
  <sourceSettings>fixture-private-opaque</sourceSettings>
  <serialNumber>fixture-serial</serialNumber>
  <location>https://media.invalid/?%61pi%5fkey=fixture-private-percent</location>
  <other>Authori<!-- deliberately split -->zation: Bearer fixture-private-xml-text</other>
  <!-- fixture-private-comment -->
</source></sources>`,
		"Broken.xml": `<credential>fixture-private-malformed`,
		"token=fixture-private-filename.xml": `<fixture/>`,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
			t.Fatal("could not write fixture XML")
		}
	}

	logs := logbuf.New(10)
	if _, err := io.WriteString(logs, "2026/12/30 09:00:00 device ready\n"+
		"2026/12/30 09:00:01 [Spotify Proxy] Found account for secret fixture-private-spotify-log: fixture-handle\n"+
		"2026/12/30 09:00:02 Authorization:\n"+
		"  fixture-private-continuation\n"+
		"2026/12/30 09:00:03 device online\n"); err != nil {
		t.Fatal("could not write fixture logs")
	}
	s := &Server{ds: ds, logBuf: logs, deprecatedRoutes: newDeprecatedRouteTracker()}
	devices, err := ds.ListAllDevices()
	if err != nil || len(devices) != 1 {
		t.Fatal("fixture device was not listed")
	}

	archive, err := writeDiagnosticArchive(func(tw *tar.Writer) error {
		if err := s.addDiagnosticReport(tw, map[string]*redirectConfig{
			device: {
				Source:         "ssh",
				MargeServerURL: "https://user:fixture-private-userinfo@service.invalid",
				StatsServerURL: "https://stats.invalid",
			},
		}); err != nil {
			return err
		}

		s.addDatastoreXML(tw, devices)
		s.addServiceLog(tw)
		s.addSettingsJSON(tw)
		s.addActivityLog(tw)
		return addTarBytes(tw, "ssh/speaker/fixture-device/logread.txt", []byte(
			"Wed Dec 30 09:00:00 speaker online\n"+
				"Wed Dec 30 09:00:01 a%75thorization: b&#97;sic fixture-private-ssh\n"))
	})
	if err != nil {
		t.Fatal("could not build fixture archive")
	}

	gz, err := gzip.NewReader(bytes.NewReader(archive))
	if err != nil {
		t.Fatal("could not open gzipped fixture archive")
	}
	defer func() { _ = gz.Close() }()

	entries := make(map[string]string)
	tr := tar.NewReader(gz)
	for {
		header, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal("could not read fixture tar header")
		}
		body, err := io.ReadAll(tr)
		if err != nil {
			t.Fatal("could not read fixture tar entry")
		}
		if strings.Contains(header.Name, "fixture-private-") || bytes.Contains(body, []byte("fixture-private-")) {
			t.Fatal("credential marker escaped into the archive")
		}

		name := header.Name
		if strings.HasPrefix(name, "stats/activity/fixture-event/") {
			name = "activity"
		}
		entries[name] = string(body)
	}
	if _, err := io.Copy(io.Discard, gz); err != nil {
		t.Fatal("could not verify fixture gzip stream")
	}

	xmlName := "datastore/accounts/" + account + "/devices/" + device + "/Sources.xml"
	if _, exists := entries["datastore/accounts/"+account+"/devices/"+device+"/Broken.xml"]; exists {
		t.Fatal("malformed XML was included")
	}
	if err := xml.Unmarshal([]byte(entries[xmlName]), new(struct{})); err != nil {
		t.Fatal("sanitized XML is missing or malformed")
	}
	for i, entry := range []struct {
		name string
		want []string
	}{
		{xmlName, []string{`account="fixture-handle"`, `<x:Access_Key>[REDACTED]</x:Access_Key>`, "<serialNumber>fixture-serial</serialNumber>", "<user>fixture-handle</user>"}},
		{"diagnostic.json", []string{"Fixture Kitchen", "https://stats.invalid", `"marge_server_url": "[REDACTED]"`}},
		{"settings.json", []string{"https://service.invalid", `"spotify_client_secret": "[REDACTED]"`}},
		{"logs/service.txt", []string{"device ready", "device online", diagnosticRedaction}},
		{"ssh/speaker/fixture-device/logread.txt", []string{"speaker online", diagnosticRedaction}},
		{"activity", []string{"fixture-handle", "fixture-serial", diagnosticRedaction}},
	} {
		body := entries[entry.name]
		if (strings.HasSuffix(entry.name, ".json") || entry.name == "activity") && !json.Valid([]byte(body)) {
			t.Errorf("archive entry %d is missing or contains invalid JSON", i)
		}
		for _, want := range entry.want {
			if !strings.Contains(body, want) {
				t.Errorf("archive entry %d lost expected diagnostic information", i)
			}
		}
	}
}

func TestDiagnosticHTTPClientTLS(t *testing.T) {
	client := diagHTTPClient()
	transport, ok := client.Transport.(*http.Transport)
	if !ok || transport.TLSClientConfig == nil {
		t.Fatal("diagnostic HTTP client lost its dedicated TLS transport")
	}

	config := transport.TLSClientConfig
	if config.MinVersion != tls.VersionTLS12 || !config.InsecureSkipVerify || client.Timeout != 5*time.Second {
		t.Fatal("diagnostic HTTP client TLS settings or timeout changed unexpectedly")
	}
}
