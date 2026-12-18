package soundtouchweb

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gesellix/bose-soundtouch/pkg/discovery"
	"github.com/gesellix/bose-soundtouch/pkg/dlna"
	"github.com/gesellix/bose-soundtouch/pkg/dlna/dlnatest"
	"github.com/gesellix/bose-soundtouch/pkg/models"
	"github.com/gesellix/bose-soundtouch/pkg/service/soundtouchweb/webtypes"
)

func TestDLNACompleteFolderSelection(t *testing.T) {
	folder := dlna.BrowseResult{Entries: []dlna.Entry{{Folder: &dlna.Container{ID: "child"}}}}
	for i := range 212 {
		item := &dlna.Item{ParentID: "parent", ID: fmt.Sprint(i), Title: fmt.Sprint(i),
			Artist: "artist", Album: "album", StreamURL: "http://music/private", MimeType: "audio/mpeg"}
		if i == 2 {
			item.MimeType = "video/mp4"
		}
		folder.Entries = append(folder.Entries, dlna.Entry{Track: item})
	}
	rows, index, err := dlnaRows(folder, "parent", "201")
	if err != nil || len(rows) != 213 || index != 200 || rows[202]["name"] != "201" || rows[212]["name"] != "211" {
		t.Fatal(err, index, len(rows))
	}
	raw, err := json.Marshal(rows)
	if err != nil || strings.Contains(string(raw), "private") {
		t.Fatal("stream leaked")
	}
	if _, index, _ := dlnaRows(folder, "parent", "2"); index != -1 {
		t.Fatal("video selected")
	}
	if _, _, err := dlnaRows(folder, "other", "201"); err == nil {
		t.Fatal("wrong parent")
	}
}

func TestDLNARejectURLAndMissingGeneration(t *testing.T) {
	app := &WebApp{}
	for _, body := range []string{
		`{"action":"select","generation":0,"streamURL":"http://untrusted"}`,
		`{"action":"select","generation":0,"tracks":[]}`,
		`{"action":"play"}`, `{"action":"pause","generation":1}{}`,
	} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		app.handleDLNA(w, r)
		if w.Code != http.StatusBadRequest {
			t.Fatal(body, w.Code)
		}
	}
}

func TestDLNAEligibility(t *testing.T) {
	d := webtypes.NewDeviceConnection(nil, &models.DeviceInfo{DeviceID: "A"})
	app := &WebApp{devices: map[string]*webtypes.DeviceConnection{"one": d}}
	q := dlnaRequest{Device: "A", Epoch: d.Status().Epoch}
	d.SetStatus(&webtypes.DeviceStatus{IsConnected: true})
	if app.dlnaEligible("one", d, q) != nil {
		t.Fatal("eligible device rejected")
	}
	for _, status := range []*webtypes.DeviceStatus{
		{}, {IsConnected: true, Group: &models.Group{ID: "pair"}},
		{IsConnected: true, Zone: &models.ZoneInfo{Master: "A", Members: []models.Member{{DeviceID: "B"}}}},
		{IsConnected: true, NowPlaying: &models.NowPlaying{DeviceID: "B"}},
	} {
		d.SetStatus(status)
		if app.dlnaEligible("one", d, q) == nil {
			t.Fatal("unsafe device accepted")
		}
	}
	d.SetStatus(&webtypes.DeviceStatus{IsConnected: true})
	q.Epoch++
	if app.dlnaEligible("one", d, q) == nil {
		t.Fatal("stale epoch accepted")
	}
}

func TestDLNAWebPagedSelection(t *testing.T) {
	album := &dlnatest.Container{ID: "album", ParentID: "0", Title: "Album", Class: "object.container"}
	for i := range 207 {
		album.Children = append(album.Children, &dlnatest.Item{
			ID: fmt.Sprintf("song-%d", i), ParentID: album.ID, Title: fmt.Sprint(i),
			Class: "object.item.audioItem.musicTrack", MimeType: "audio/mpeg", DurSec: 180,
		})
	}
	ts, _ := dlnatest.NewHTTPTest(dlnatest.WithTree(&dlnatest.Tree{Containers: []*dlnatest.Container{album}}))
	defer ts.Close()
	server := discovery.MediaServer{CDSControlURL: ts.URL + "/ctl/ContentDir"}
	folder, err := dlna.BrowseFolder(t.Context(), server, album.ID)
	if err != nil {
		t.Fatal(err)
	}
	rows, index, err := dlnaRows(folder, album.ID, "song-202")
	if err != nil || len(rows) != 207 || index != 202 || rows[0]["name"] != "0" || rows[206]["name"] != "206" {
		t.Fatal(err, index, len(rows))
	}
}

func TestDLNAWebBrowseFromRegisteredSpeaker(t *testing.T) {
	media, _ := dlnatest.NewHTTPTest(dlnatest.WithUDN("uuid:nas-udn"))
	defer media.Close()
	speaker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/sources":
			_, _ = w.Write([]byte(cannedSourcesResponse))
		case "/listMediaServers":
			_, _ = fmt.Fprintf(w, `<ListMediaServersResponse><media_server id="uuid:nas-udn" location="%s/rootDesc.xml"/></ListMediaServersResponse>`, media.URL)
		default:
			t.Errorf("unexpected speaker request %s", r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer speaker.Close()
	app := newLibraryTestApp(speaker.URL)
	d, _ := app.GetDevice("lib-device")
	body := fmt.Sprintf(`{"action":"browse","device":"AABBCCDDEEFF","epoch":%d,"server":"uuid:nas-udn","parent":"0"}`, d.Status().Epoch)
	r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	app.handleDLNA(w, withChiParams(r, map[string]string{"id": "lib-device"}))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"name":"Music"`) {
		t.Fatal(w.Code, w.Body.String())
	}
}

func TestDLNAConflictReasons(t *testing.T) {
	app := newLibraryTestApp("http://unused.invalid")
	d, _ := app.GetDevice("lib-device")
	for _, tc := range []struct {
		epoch int64
		want  string
	}{
		{d.Status().Epoch + 1, "Stale speaker epoch"},
		{d.Status().Epoch, "Stale session"},
	} {
		body := fmt.Sprintf(`{"action":"previous","device":"AABBCCDDEEFF","epoch":%d,"generation":%d}`,
			tc.epoch, dlnaSession.Snapshot().Generation+1)
		r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		app.handleDLNA(w, withChiParams(r, map[string]string{"id": "lib-device"}))
		if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), tc.want) {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	for err, want := range map[error]string{
		dlna.ErrStaleCommand: "Stale session",
		dlna.ErrReadback:     "Playback could not be verified",
		dlna.ErrOwnership:    "Playback ownership changed",
	} {
		if dlnaConflict(err) != want {
			t.Fatal(err)
		}
	}
}
