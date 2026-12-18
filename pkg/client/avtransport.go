package client

import (
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gesellix/bose-soundtouch/pkg/speaker"
)

// avTransportControlPath is the UPnP AVTransport control endpoint on the
// speaker's MediaRenderer (served on speaker.UPnPPort, not HTTPPort).
const avTransportControlPath = "/AVTransport/Control"

// avTransportServiceType is the UPnP service type used in the SOAPAction header
// and the action element namespace.
const avTransportServiceType = "urn:schemas-upnp-org:service:AVTransport:1"

// soapEnvelope wraps a SOAP action body in the standard envelope.
const soapEnvelope = `<?xml version="1.0" encoding="utf-8"?>` +
	`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"` +
	` s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
	`<s:Body>%s</s:Body></s:Envelope>`

// PlayURLViaUPnP plays an audio URL on the speaker through its UPnP AVTransport
// service: SetAVTransportURI followed by Play.
//
// Unlike the /speaker play_info path (PlayURL/PlayCustom), this needs no app_key
// and no DNS interception, so it works on a plain LAN. The trade-offs: it
// switches the speaker to the UPNP source and replaces the current playback
// (it does not duck and resume like a notification), and the speaker itself must
// be able to reach mediaURL. The speaker auto-plays on SetAVTransportURI on
// current firmware; the explicit Play afterwards makes it robust regardless of
// the speaker's prior transport state.
func (c *Client) PlayURLViaUPnP(mediaURL string) error {
	return c.PlayURLViaUPnPContext(context.Background(), mediaURL)
}

func (c *Client) PlayURLViaUPnPContext(ctx context.Context, mediaURL string) error {
	if err := c.SetAVTransportURIContext(ctx, mediaURL); err != nil {
		return err
	}
	return c.AVTransportPlayContext(ctx)
}

func (c *Client) SetAVTransportURI(mediaURL string) error {
	return c.SetAVTransportURIContext(context.Background(), mediaURL)
}

func (c *Client) SetAVTransportURIContext(ctx context.Context, mediaURL string) error {
	mediaURL = strings.TrimSpace(mediaURL)
	u, err := url.Parse(mediaURL)
	if err != nil || u.Scheme != "http" || u.Hostname() == "" || u.User != nil ||
		strings.ContainsAny(mediaURL, " #\\\t\r\n") || strings.HasSuffix(u.Host, ":") {
		return fmt.Errorf("AVTransport requires an absolute http:// media URL")
	}
	if u.Port() != "" {
		port, err := strconv.ParseUint(u.Port(), 10, 16)
		if err != nil || port == 0 {
			return fmt.Errorf("invalid media port")
		}
	}
	return c.soapAVTransport(ctx, "SetAVTransportURI", "<CurrentURI>"+escapeXMLText(mediaURL)+
		"</CurrentURI><CurrentURIMetaData></CurrentURIMetaData>", nil)
}

func (c *Client) AVTransportPlay() error {
	return c.AVTransportPlayContext(context.Background())
}

func (c *Client) AVTransportPlayContext(ctx context.Context) error {
	return c.soapAVTransport(ctx, "Play", "<Speed>1</Speed>", nil)
}

func (c *Client) AVTransportPause(ctx context.Context) error {
	return c.soapAVTransport(ctx, "Pause", "", nil)
}

func (c *Client) AVTransportStop(ctx context.Context) error {
	return c.soapAVTransport(ctx, "Stop", "", nil)
}

type AVTransportInfo struct {
	State  string `xml:"CurrentTransportState"`
	Status string `xml:"CurrentTransportStatus"`
	Speed  string `xml:"CurrentSpeed"`
}

// AVPositionInfo preserves NOT_IMPLEMENTED and missing clock values.
type AVPositionInfo struct {
	Track         string
	TrackURI      string
	TrackDuration string
	TrackMetaData string
	RelTime       string
	AbsTime       string
}

func (c *Client) GetTransportInfo(ctx context.Context) (AVTransportInfo, error) {
	var reply struct {
		State  []string `xml:"CurrentTransportState"`
		Status []string `xml:"CurrentTransportStatus"`
		Speed  string   `xml:"CurrentSpeed"`
	}
	if err := c.soapAVTransport(ctx, "GetTransportInfo", "", &reply); err != nil {
		return AVTransportInfo{}, err
	}
	if len(reply.State) != 1 || len(reply.Status) != 1 ||
		strings.TrimSpace(reply.State[0]) == "" || strings.TrimSpace(reply.Status[0]) == "" {
		return AVTransportInfo{}, fmt.Errorf("incomplete or ambiguous GetTransportInfo response")
	}
	return AVTransportInfo{State: reply.State[0], Status: reply.Status[0], Speed: reply.Speed}, nil
}

func (c *Client) GetPositionInfo(ctx context.Context) (AVPositionInfo, error) {
	// Stop may explicitly clear TrackURI. A missing or duplicate element
	// cannot establish that the renderer cleared the previous selection.
	var reply struct {
		AVPositionInfo
		TrackURI      []string
		TrackDuration []string
		RelTime       []string
	}
	if err := c.soapAVTransport(ctx, "GetPositionInfo", "", &reply); err != nil {
		return AVPositionInfo{}, err
	}
	if len(reply.TrackURI) != 1 {
		return AVPositionInfo{}, fmt.Errorf("expected one GetPositionInfo TrackURI")
	}
	if len(reply.TrackDuration) > 1 || len(reply.RelTime) > 1 {
		return AVPositionInfo{}, fmt.Errorf("ambiguous GetPositionInfo clocks")
	}
	if len(reply.TrackDuration) == 1 {
		reply.AVPositionInfo.TrackDuration = reply.TrackDuration[0]
	}
	if len(reply.RelTime) == 1 {
		reply.AVPositionInfo.RelTime = reply.RelTime[0]
	}
	reply.AVPositionInfo.TrackURI = reply.TrackURI[0]
	return reply.AVPositionInfo, nil
}

func (c *Client) GetCurrentTransportActions(ctx context.Context) ([]string, error) {
	var result struct{ Actions *string }
	if err := c.soapAVTransport(ctx, "GetCurrentTransportActions", "", &result); err != nil {
		return nil, err
	}
	if result.Actions == nil {
		return nil, fmt.Errorf("missing Actions")
	}
	var actions []string
	for _, action := range strings.Split(*result.Actions, ",") {
		if name := strings.TrimSpace(action); name != "" {
			actions = append(actions, name)
		}
	}
	return actions, nil
}

// AVTransportSeek requests a REL_TIME position only when currently advertised.
func (c *Client) AVTransportSeek(ctx context.Context, seconds int) error {
	if seconds < 0 {
		return fmt.Errorf("negative seek position")
	}
	actions, err := c.GetCurrentTransportActions(ctx)
	if err != nil {
		return err
	}
	for _, action := range actions {
		if strings.EqualFold(action, "Seek") {
			args := fmt.Sprintf("<Unit>REL_TIME</Unit><Target>%02d:%02d:%02d</Target>", seconds/3600, seconds/60%60, seconds%60)
			return c.soapAVTransport(ctx, "Seek", args, nil)
		}
	}
	return fmt.Errorf("Seek unavailable")
}

type AVTransportFault struct {
	Action      string `xml:"-"`
	HTTPStatus  int    `xml:"-"`
	Code        string `xml:"faultcode"`
	Message     string `xml:"faultstring"`
	UPnPCode    int    `xml:"detail>UPnPError>errorCode"`
	Description string `xml:"detail>UPnPError>errorDescription"`
}

func (f *AVTransportFault) Error() string {
	return fmt.Sprintf("%s HTTP %d: %s %s (UPnP %d %s)", f.Action, f.HTTPStatus, f.Code, f.Message, f.UPnPCode, f.Description)
}

func (c *Client) soapAVTransport(ctx context.Context, action, args string, result any) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	innerBody := `<u:` + action + ` xmlns:u="` + avTransportServiceType + `"><InstanceID>0</InstanceID>` +
		args + "</u:" + action + ">"
	controlURL, err := c.avTransportControlURL()
	if err != nil {
		return err
	}

	payload := fmt.Sprintf(soapEnvelope, innerBody)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, controlURL, strings.NewReader(payload))
	if err != nil {
		return fmt.Errorf("create %s request: %w", action, err)
	}

	req.Header.Set("Content-Type", `text/xml; charset="utf-8"`)
	req.Header.Set("User-Agent", c.userAgent)
	// UPnP control points send a SOAPAction header. Write it through the map
	// directly to preserve the exact casing the UPnP convention uses (Set would
	// canonicalise it to "Soapaction"), mirroring how this codebase preserves
	// the speaker-facing ETag header casing.
	req.Header["SOAPAction"] = []string{`"` + avTransportServiceType + "#" + action + `"`}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("execute %s: %w", action, err)
	}

	defer func() { _ = resp.Body.Close() }()

	const limit = 1 << 20
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return fmt.Errorf("read %s: %w", action, err)
	}
	if len(data) > limit {
		return fmt.Errorf("%s response too large", action)
	}

	var envelope struct {
		XMLName xml.Name `xml:"http://schemas.xmlsoap.org/soap/envelope/ Envelope"`
		Bodies  []struct {
			Replies []struct {
				XMLName xml.Name
				Inner   string `xml:",innerxml"`
			} `xml:",any"`
		} `xml:"http://schemas.xmlsoap.org/soap/envelope/ Body"`
	}
	decoder := xml.NewDecoder(bytes.NewReader(data))
	if err := decoder.Decode(&envelope); err != nil {
		return fmt.Errorf("%s HTTP %d: invalid SOAP: %w", action, resp.StatusCode, err)
	}
	if len(bytes.TrimSpace(data[decoder.InputOffset():])) != 0 || len(envelope.Bodies) != 1 || len(envelope.Bodies[0].Replies) != 1 {
		return fmt.Errorf("%s HTTP %d: expected one SOAP reply", action, resp.StatusCode)
	}
	reply := envelope.Bodies[0].Replies[0]
	content := []byte("<reply>" + reply.Inner + "</reply>")
	if reply.XMLName.Local == "Fault" {
		fault := &AVTransportFault{}
		if err := xml.Unmarshal(content, fault); err != nil {
			return fmt.Errorf("%s: malformed fault: %w", action, err)
		}
		fault.Action, fault.HTTPStatus = action, resp.StatusCode
		return fault
	}
	if resp.StatusCode != http.StatusOK || reply.XMLName.Space != avTransportServiceType ||
		reply.XMLName.Local != action+"Response" {
		return fmt.Errorf("%s HTTP %d: unexpected response %v", action, resp.StatusCode, reply.XMLName)
	}
	if result != nil {
		return xml.Unmarshal(content, result)
	}
	if strings.TrimSpace(reply.Inner) != "" {
		return fmt.Errorf("%s: unexpected response payload", action)
	}
	return nil
}

// avTransportControlURL derives the UPnP AVTransport control URL
// (http://<host>:<UPnPPort>/AVTransport/Control) from the client's base URL,
// which targets the :8090 local API. UPnP control lives on a different port.
func (c *Client) avTransportControlURL() (string, error) {
	if c.avTransportURLOverride != "" {
		return c.avTransportURLOverride, nil
	}

	u, err := url.Parse(c.baseURL)
	if err != nil {
		return "", fmt.Errorf("parse base URL %q: %w", c.baseURL, err)
	}

	host := u.Hostname()
	if host == "" {
		return "", fmt.Errorf("no host in base URL %q", c.baseURL)
	}

	hostPort := net.JoinHostPort(host, strconv.Itoa(speaker.UPnPPort))

	return "http://" + hostPort + avTransportControlPath, nil
}

// escapeXMLText XML-escapes a string for safe inclusion as element character
// data (e.g. the media URL inside <CurrentURI>).
func escapeXMLText(s string) string {
	var b bytes.Buffer

	_ = xml.EscapeText(&b, []byte(s))

	return b.String()
}
