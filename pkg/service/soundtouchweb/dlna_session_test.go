package soundtouchweb

import (
	"strings"
	"testing"

	"github.com/gesellix/bose-soundtouch/pkg/client"
	"github.com/gesellix/bose-soundtouch/pkg/dlna"
)

func TestDLNASessionAdapter(t *testing.T) {
	if v := dlnaSession.Snapshot(); v.State != dlna.Stopped || v.Device != "" || v.Index != -1 {
		t.Fatalf("unexpected initial session %+v", v)
	}
	info := client.AVTransportInfo{State: "PLAYING", Status: "OK"}
	pos := client.AVPositionInfo{TrackURI: "http://music/a", TrackDuration: "0:03:00", RelTime: "0:02:59"}
	r, err := playbackReading(info, pos, strings.NewReader(`<nowPlaying source="AUX"/>`))
	if err != nil || r.Source != "AUX" || r.URI != pos.TrackURI || r.Position != 179 ||
		r.Duration != 180 || r.State != "PLAYING" || r.Status != "OK" {
		t.Fatalf("unexpected reading %+v, %v", r, err)
	}
	pos.RelTime = "NOT_IMPLEMENTED"
	r, err = playbackReading(info, pos, strings.NewReader(`<nowPlaying source="UPNP"/>`))
	if err != nil || r.Position != -1 {
		t.Fatalf("unknown clock %+v, %v", r, err)
	}
	if _, err := playbackReading(info, pos, strings.NewReader("<fault/>")); err == nil {
		t.Fatal("accepted invalid source response")
	}
}

func TestDLNAStatusIdentity(t *testing.T) {
	info := client.AVTransportInfo{Status: "OK"}
	pos := client.AVPositionInfo{TrackURI: "http://music/a"}
	if _, err := playbackReading(info, pos, strings.NewReader(`<nowPlaying deviceID="B" source="UPNP"/>`), "A"); err == nil {
		t.Fatal("accepted another speaker's playback")
	}
}

func TestDLNAStoppedSourceEvidence(t *testing.T) {
	info := client.AVTransportInfo{Status: "OK", State: "STOPPED"}
	for _, source := range []string{"UPNP", "AUX", "BLUETOOTH"} {
		body := strings.NewReader(`<nowPlaying deviceID="A" source="` + source + `"/>`)
		r, err := playbackReading(info, client.AVPositionInfo{}, body, "A")
		if err != nil || r.Source != source || r.URI != "" || r.State != "STOPPED" {
			t.Fatal(r, err)
		}
	}
}

func TestDLNABoseStoppedClocks(t *testing.T) {
	info := client.AVTransportInfo{State: "STOPPED", Status: "OK"}
	pos := client.AVPositionInfo{TrackURI: "http://music/22$@524920", RelTime: "0:01:22"}
	for clock, want := range map[string]int{
		"0:00:00": 0, "00:00:00": 0, "0:01:22": 82,
		"": -1, "NOT_IMPLEMENTED": -1, "0:00:99": -1,
	} {
		pos.TrackDuration = clock
		r, err := playbackReading(info, pos, strings.NewReader(`<nowPlaying source="UPNP"/>`))
		if err != nil || r.Duration != want || r.Position != 82 || r.URI != pos.TrackURI ||
			r.Source != "UPNP" || r.State != "STOPPED" || r.Status != "OK" {
			t.Fatalf("duration %q: %+v, %v", clock, r, err)
		}
	}
}

func TestDLNAInvalidSourceWriteGuard(t *testing.T) {
	const uri = "http://music/a"
	info := client.AVTransportInfo{Status: "OK", State: "PLAYING"}
	pos := client.AVPositionInfo{TrackURI: uri, RelTime: "0:00:12"}
	r, err := playbackReading(info, pos, strings.NewReader(`<nowPlaying deviceID="A" source="INVALID_SOURCE"/>`), "A")
	if err != nil || r.Source != "INVALID_SOURCE" || r.Position != 12 ||
		guardTransport(r, uri, "pause") != nil || guardTransport(r, uri, "play") == nil {
		t.Fatal(r, err)
	}
	for _, change := range []func(*dlna.Reading){
		func(r *dlna.Reading) { r.URI = "NOT_IMPLEMENTED" },
		func(r *dlna.Reading) { r.URI = "http://invalidHost.com/invalidUri.mp3" },
		func(r *dlna.Reading) { r.Source = "AUX" },
		func(r *dlna.Reading) { r.Status = "ERROR_OCCURRED" },
		func(r *dlna.Reading) { r.State = "TRANSITIONING" },
	} {
		mixed := r
		change(&mixed)
		for _, action := range []string{"pause", "stop", "set", "play"} {
			if guardTransport(mixed, uri, action) != dlna.ErrReadback {
				t.Fatal(action, mixed)
			}
		}
	}
	if _, err := playbackReading(info, pos, strings.NewReader(`<nowPlaying source="INVALID_SOURCE"/>`), "A"); err != dlna.ErrReadback {
		t.Fatal("missing device identity", err)
	}
}
