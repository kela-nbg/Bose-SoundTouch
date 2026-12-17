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
}

var _ dlna.Renderer = boseRenderer{}

func (b boseRenderer) ReadPlayback(ctx context.Context) (dlna.Reading, error) {
	info, err := b.GetTransportInfo(ctx)
	if err != nil {
		return dlna.Reading{}, err
	}
	pos, err := b.GetPositionInfo(ctx)
	if err != nil {
		return dlna.Reading{}, err
	}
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
	return playbackReading(info, pos, resp.Body)
}

func playbackReading(info client.AVTransportInfo, pos client.AVPositionInfo, body io.Reader) (dlna.Reading, error) {
	var playing struct {
		XMLName xml.Name `xml:"nowPlaying"`
		Source  string   `xml:"source,attr"`
	}
	if err := xml.NewDecoder(io.LimitReader(body, 1<<20)).Decode(&playing); err != nil {
		return dlna.Reading{}, err
	}
	position := dlna.ParseHMS(pos.RelTime)
	if position == 0 && pos.RelTime != "0:00:00" && pos.RelTime != "00:00:00" {
		position = -1
	}
	return dlna.Reading{
		Source: strings.TrimSpace(playing.Source), URI: pos.TrackURI,
		Status: info.Status, State: info.State,
		Position: position, Duration: dlna.ParseHMS(pos.TrackDuration),
	}, nil
}
