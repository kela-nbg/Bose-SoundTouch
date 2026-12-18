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
