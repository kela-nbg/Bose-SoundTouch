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
	if err != nil || reading.Source != "UPNP" {
		return reading, err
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
	if len(expected) > 0 && playing.Device != "" && playing.Device != expected[0] {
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
func (b *boseRenderer) beforeWrite(ctx context.Context, replacing bool) error {
	if err := b.verify(); err != nil {
		return err
	}
	expected := "UPNP"
	if b.initialSource != "" {
		expected = b.initialSource
		b.initialSource = ""
	}
	if b.expectedURI != "" {
		position, err := b.GetPositionInfo(ctx)
		if err != nil {
			return errDLNATarget
		}
		if replacing && position.TrackURI == "" {
			info, err := b.GetTransportInfo(ctx)
			if err != nil || info.Status != "OK" || info.State != "STOPPED" {
				return errDLNATarget
			}
		} else if position.TrackURI != b.expectedURI {
			return errDLNATarget
		}
	}
	now, err := b.Client.GetNowPlaying()
	if err != nil || now.Source != expected || (now.DeviceID != "" && now.DeviceID != b.identity) {
		return errDLNATarget
	}
	return nil
}

func (b *boseRenderer) SetAVTransportURIContext(ctx context.Context, uri string) error {
	if err := b.beforeWrite(ctx, true); err != nil {
		return err
	}
	b.expectedURI = uri
	return b.Client.SetAVTransportURIContext(ctx, uri)
}

func (b *boseRenderer) AVTransportPlayContext(ctx context.Context) error {
	if err := b.beforeWrite(ctx, false); err != nil {
		return err
	}
	return b.Client.AVTransportPlayContext(ctx)
}

func (b *boseRenderer) AVTransportPause(ctx context.Context) error {
	if err := b.beforeWrite(ctx, false); err != nil {
		return err
	}
	return b.Client.AVTransportPause(ctx)
}

func (b *boseRenderer) AVTransportStop(ctx context.Context) error {
	if err := b.beforeWrite(ctx, false); err != nil {
		return err
	}
	// Keep the URI guard across Stop, including a failed Stop readback.
	return b.Client.AVTransportStop(ctx)
}
