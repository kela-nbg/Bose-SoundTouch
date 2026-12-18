package soundtouchweb

import (
	"context"
	"encoding/xml"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gesellix/bose-soundtouch/pkg/client"
	"github.com/gesellix/bose-soundtouch/pkg/dlna"
)

// Shared by all web service instances. No polling until explicit Play.
var dlnaSession = dlna.NewSession()

type boseRenderer struct {
	*client.Client
	verify        func() error
	identity      string
	initialSource string
	expectedURI   string
}

var _ dlna.Renderer = (*boseRenderer)(nil)

func (b *boseRenderer) ReadPlayback(ctx context.Context) (dlna.Reading, error) {
	if err := b.verify(); err != nil {
		return dlna.Reading{}, err
	}
	info, transportErr := b.GetTransportInfo(ctx)
	pos, positionErr := b.GetPositionInfo(ctx)
	// AVTransport can continue reporting a previous track after switching to AUX.
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, b.BaseURL()+"/now_playing", nil)
	if err != nil {
		return dlna.Reading{}, err
	}
	hc := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	resp, err := hc.Do(req)
	if err != nil {
		return dlna.Reading{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return dlna.Reading{}, errors.New("Bose now_playing unavailable")
	}
	reading, err := playbackReading(info, pos, resp.Body, b.identity)
	if err != nil {
		return dlna.Reading{}, err
	}
	if err := b.verify(); err != nil {
		return dlna.Reading{}, err
	}
	if reading.ForeignSource() {
		return reading, nil
	}
	return reading, errors.Join(transportErr, positionErr)
}

func playbackReading(info client.AVTransportInfo, pos client.AVPositionInfo, body io.Reader, expected ...string) (dlna.Reading, error) {
	var playing struct {
		XMLName xml.Name `xml:"nowPlaying"`
		Device  string   `xml:"deviceID,attr"`
		Source  string   `xml:"source,attr"`
	}
	if err := xml.NewDecoder(io.LimitReader(body, 1<<20)).Decode(&playing); err != nil {
		return dlna.Reading{}, err
	}
	if len(expected) > 0 && playing.Device == "" {
		return dlna.Reading{}, dlna.ErrReadback
	}
	if len(expected) > 0 && playing.Device != expected[0] {
		return dlna.Reading{}, dlna.ErrOwnership
	}
	return dlna.Reading{
		Source: strings.TrimSpace(playing.Source), URI: pos.TrackURI,
		Status: info.Status, State: info.State,
		Position: transportSeconds(pos.RelTime), Duration: transportSeconds(pos.TrackDuration),
	}, nil
}

// ParseHMS also returns zero for absent or invalid clocks. Only an explicit
// zero duration can enable the selected track's catalog fallback.
func transportSeconds(clock string) int {
	seconds := dlna.ParseHMS(clock)
	if seconds == 0 && clock != "0:00:00" && clock != "00:00:00" {
		return -1
	}
	return seconds
}

// Session serializes all writes. Only the first explicit selection may
// switch away from the source observed before the folder was resolved.
func (b *boseRenderer) beforeWrite(ctx context.Context, action, expectedState string) error {
	if b.initialSource != "" && action == "set" {
		if err := b.verify(); err != nil {
			return err
		}
		now, err := b.Client.GetNowPlaying()
		if err != nil || now == nil || now.DeviceID != b.identity || now.Source != b.initialSource {
			return errDLNATarget
		}
		b.initialSource = ""
		return b.verify()
	}
	r, err := b.ReadPlayback(ctx)
	if err != nil {
		return err
	}
	if err := guardTransport(r, b.expectedURI, action); err != nil {
		return err
	}
	if expectedState != "" && r.State != expectedState {
		return dlna.ErrReadback
	}
	return ctx.Err()
}

var errAlreadyPlaying = errors.New("renderer started before Play")

// The session has already established ownership. Veto a changed target
// or transport between that observation and the actual SOAP write.
func guardTransport(r dlna.Reading, uri, action string) error {
	if r.ForeignSource() {
		// A single last-moment mismatch vetoes the write without proving takeover.
		return dlna.ErrReadback
	}
	if uri == "" || r.Status != "OK" || r.Source == "" {
		return dlna.ErrReadback
	}
	if r.URI != uri && !(action == "set" && r.Source == "UPNP" && r.State == "STOPPED" && r.URI == "") {
		return dlna.ErrReadback
	}
	switch action {
	case "set":
		if r.State == "STOPPED" || r.State == "PLAYING" {
			return nil
		}
	case "play":
		if r.State == "PLAYING" {
			return errAlreadyPlaying
		}
		if r.State == "STOPPED" || r.State == "PAUSED_PLAYBACK" {
			return nil
		}
	case "pause":
		if r.State == "PLAYING" {
			return nil
		}
	case "stop":
		if r.State == "PLAYING" || r.State == "PAUSED_PLAYBACK" {
			return nil
		}
	}
	return dlna.ErrReadback
}

func (b *boseRenderer) SetAVTransportURIContext(ctx context.Context, uri string) error {
	return b.SetSessionURI(ctx, uri, dlna.Reading{})
}

// A natural advance must still see STOPPED. Manual navigation while
// playing must still see PLAYING, even when both tracks have the same URI.
func (b *boseRenderer) SetSessionURI(ctx context.Context, uri string, prior dlna.Reading) error {
	if err := b.beforeWrite(ctx, "set", prior.State); err != nil {
		return err
	}
	b.expectedURI = uri
	return b.Client.SetAVTransportURIContext(ctx, uri)
}

func (b *boseRenderer) AVTransportPlayContext(ctx context.Context) error {
	if err := b.beforeWrite(ctx, "play", ""); err != nil {
		if errors.Is(err, errAlreadyPlaying) {
			// Session still requires an independent PLAYING confirmation.
			return nil
		}
		return err
	}
	return b.Client.AVTransportPlayContext(ctx)
}

func (b *boseRenderer) AVTransportPause(ctx context.Context) error {
	if err := b.beforeWrite(ctx, "pause", ""); err != nil {
		return err
	}
	return b.Client.AVTransportPause(ctx)
}

func (b *boseRenderer) AVTransportStop(ctx context.Context) error {
	if err := b.beforeWrite(ctx, "stop", ""); err != nil {
		return err
	}
	// Keep the URI guard across Stop, including a failed Stop readback.
	return b.Client.AVTransportStop(ctx)
}
