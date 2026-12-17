// Package dlna is a minimal DLNA / UPnP ContentDirectory browse client.
// It talks to a MediaServer's ContentDirectory:1 service via SOAP Browse
// actions, and parses the DIDL-Lite responses into structured Go types.
//
// Device discovery lives in pkg/discovery; this package is only the browse half.
package dlna

import (
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gesellix/bose-soundtouch/pkg/discovery"
)

// Entry preserves the original DIDL order. Exactly one field is set.
type Entry struct {
	Folder *Container
	Track  *Item
}

// BrowseResult holds one page of a ContentDirectory Browse response.
type BrowseResult struct {
	Entries      []Entry
	UpdateID     string
	Containers   []Container
	Items        []Item
	TotalMatches int
	Returned     int
}

// Container is a folder / album / playlist node in the DLNA content tree.
type Container struct {
	ID         string
	ParentID   string
	Title      string
	ChildCount int
	// AlbumArtURL is the container's own cover, which album containers
	// generally carry: MiniDLNA reports it on every musicAlbum container (but
	// not on its synthetic "- All Albums -" node). It is the only source of
	// art for a folder, since a SoundTouch speaker's /navigate response
	// carries no artwork at all.
	AlbumArtURL string
}

// Item describes a DIDL item and its first eligible HTTP audio resource, if any.
type Item struct {
	ID          string
	ParentID    string
	Title       string
	Artist      string
	AlbumArtist string
	Album       string
	Class       string
	MimeType    string
	StreamURL   string
	AlbumArtURL string
	DurationSec int
}

// IsAudioItem requires a usable resource even for musicTrack objects.
func (it Item) IsAudioItem() bool {
	class := strings.ToLower(strings.TrimSpace(it.Class))
	if class != "" && class != "object.item" && class != "object.item.musictrack" &&
		class != "object.item.audioitem" && !strings.HasPrefix(class, "object.item.audioitem.") {
		return false
	}

	media, _, err := mime.ParseMediaType(it.MimeType)
	if err != nil || !strings.HasPrefix(media, "audio/") || strings.Contains(media, "*") {
		return false
	}

	u, err := url.Parse(it.StreamURL)
	if err != nil || u.Scheme != "http" || u.Hostname() == "" || u.User != nil ||
		strings.ContainsAny(it.StreamURL, " #\\\t\r\n") || strings.HasSuffix(u.Host, ":") {
		return false
	}
	if u.Port() != "" {
		port, err := strconv.ParseUint(u.Port(), 10, 16)
		return err == nil && port > 0
	}
	return true
}

// BrowseFolder reads one folder, failing atomically on inconsistent pages.
// Returned counts all objects, including items without playable audio.
func BrowseFolder(ctx context.Context, srv discovery.MediaServer, id string) (BrowseResult, error) {
	var out BrowseResult
	seen := make(map[string]bool)
	for page := 0; page < 100; page++ {
		part, err := Browse(ctx, srv, id, out.Returned, 100)
		if err != nil {
			return BrowseResult{}, err
		}
		if page == 0 {
			out.TotalMatches, out.UpdateID = part.TotalMatches, part.UpdateID
		} else if part.TotalMatches != out.TotalMatches || part.UpdateID != out.UpdateID {
			return BrowseResult{}, fmt.Errorf("dlna: folder changed during browse")
		}
		for _, entry := range part.Entries {
			var key string
			if entry.Folder != nil {
				key = entry.Folder.ID
			} else {
				key = entry.Track.ID
			}
			if seen[key] {
				return BrowseResult{}, fmt.Errorf("dlna: repeated object %q", key)
			}
			seen[key] = true
		}
		out.Entries = append(out.Entries, part.Entries...)
		out.Items = append(out.Items, part.Items...)
		out.Containers = append(out.Containers, part.Containers...)
		out.Returned += part.Returned
		if out.Returned == out.TotalMatches {
			return out, nil
		}
		if part.Returned == 0 {
			return BrowseResult{}, fmt.Errorf("dlna: browse made no progress")
		}
	}
	return BrowseResult{}, fmt.Errorf("dlna: folder exceeds page limit")
}

// Browse calls ContentDirectory:Browse on srv and returns one page of results.
// objectID "0" is the server root. start is the page offset, count the page
// size (0 defaults to 50 on the caller side so the request is always bounded).
func Browse(ctx context.Context, srv discovery.MediaServer, objectID string, start, count int) (BrowseResult, error) {
	if start < 0 || count > 1000 {
		return BrowseResult{}, fmt.Errorf("dlna: invalid page bounds")
	}
	if count <= 0 {
		count = 50
	}

	return browse(ctx, srv, objectID, "BrowseDirectChildren", start, count)
}

// Metadata calls ContentDirectory:Browse with BrowseMetadata, which describes
// one object rather than listing its children. The result holds exactly one
// container or one item, so it is the cheapest way to answer a question about
// a single known object ID (e.g. "what is this album's cover?") without
// paging through its parent.
func Metadata(ctx context.Context, srv discovery.MediaServer, objectID string) (BrowseResult, error) {
	return browse(ctx, srv, objectID, "BrowseMetadata", 0, 1)
}

func browse(ctx context.Context, srv discovery.MediaServer, objectID, flag string, start, count int) (BrowseResult, error) {
	if srv.CDSControlURL == "" {
		return BrowseResult{}, fmt.Errorf("dlna: server %q has no ContentDirectory control URL", srv.FriendlyName)
	}

	if objectID == "" {
		objectID = "0"
	}

	body := fmt.Sprintf(
		`<?xml version="1.0" encoding="utf-8"?>`+
			`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" `+
			`s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">`+
			`<s:Body>`+
			`<u:Browse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1">`+
			`<ObjectID>%s</ObjectID>`+
			`<BrowseFlag>%s</BrowseFlag>`+
			`<Filter>*</Filter>`+
			`<StartingIndex>%d</StartingIndex>`+
			`<RequestedCount>%d</RequestedCount>`+
			`<SortCriteria></SortCriteria>`+
			`</u:Browse>`+
			`</s:Body>`+
			`</s:Envelope>`,
		xmlEscape(objectID), flag, start, count,
	)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.CDSControlURL, strings.NewReader(body))
	if err != nil {
		return BrowseResult{}, fmt.Errorf("dlna: build Browse request: %w", err)
	}

	req.Header.Set("Content-Type", `text/xml; charset="utf-8"`)
	req.Header.Set("SOAPACTION", `"urn:schemas-upnp-org:service:ContentDirectory:1#Browse"`)

	client := &http.Client{Timeout: 10 * time.Second}

	resp, err := client.Do(req)
	if err != nil {
		return BrowseResult{}, fmt.Errorf("dlna: Browse request: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, (4<<20)+1))
	if err != nil {
		return BrowseResult{}, fmt.Errorf("dlna: read Browse response: %w", err)
	}

	if resp.StatusCode != http.StatusOK {
		return BrowseResult{}, fmt.Errorf("dlna: Browse status %d: %s", resp.StatusCode, truncate(string(raw), 240))
	}

	if len(raw) > 4<<20 {
		return BrowseResult{}, fmt.Errorf("dlna: oversized response")
	}
	result, err := parseBrowseResponse(raw)
	if err != nil {
		return BrowseResult{}, err
	}
	if result.Returned > count || (result.Returned > 0 && start > result.TotalMatches-result.Returned) {
		return BrowseResult{}, fmt.Errorf("dlna: inconsistent page bounds")
	}
	return result, nil
}

// soapBrowseEnvelope is the relevant subset of the Browse SOAP response.
type soapBrowseEnvelope struct {
	XMLName xml.Name `xml:"http://schemas.xmlsoap.org/soap/envelope/ Envelope"`
	Bodies  []struct {
		Responses []struct {
			XMLName        xml.Name
			Result         *string `xml:"Result"`
			NumberReturned *int    `xml:"NumberReturned"`
			TotalMatches   *int    `xml:"TotalMatches"`
			UpdateID       string  `xml:"UpdateID"`
		} `xml:",any"`
	} `xml:"http://schemas.xmlsoap.org/soap/envelope/ Body"`
}

type didlLite struct {
	XMLName xml.Name     `xml:"DIDL-Lite"`
	Objects []didlObject `xml:",any"`
}

type didlObject struct {
	XMLName     xml.Name
	ID          string `xml:"id,attr"`
	ParentID    string `xml:"parentID,attr"`
	ChildCount  int    `xml:"childCount,attr"`
	Title       string `xml:"title"`
	Class       string `xml:"class"`
	Album       string `xml:"album"`
	AlbumArtist string `xml:"albumArtist"`
	AlbumArt    string `xml:"albumArtURI"`
	Res         []didlR `xml:"res"`
	Artists     []struct {
		Role string `xml:"role,attr"`
		Name string `xml:",chardata"`
	} `xml:"artist"`
}

type didlR struct {
	XMLName      xml.Name
	ProtocolInfo string `xml:"protocolInfo,attr"`
	Duration     string `xml:"duration,attr"`
	Value        string `xml:",chardata"`
}

func decodeDocument(raw []byte, target any) error {
	decoder := xml.NewDecoder(bytes.NewReader(raw))
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if len(bytes.TrimSpace(raw[decoder.InputOffset():])) != 0 {
		return fmt.Errorf("unexpected trailing XML")
	}
	return nil
}

// parseBrowseResponse is a pure function: it parses raw SOAP Browse response
// bytes (including the nested DIDL-Lite inside <Result>) into a BrowseResult.
// Testable without HTTP.
func parseBrowseResponse(raw []byte) (BrowseResult, error) {
	var env soapBrowseEnvelope

	if err := decodeDocument(raw, &env); err != nil {
		return BrowseResult{}, fmt.Errorf("dlna: parse SOAP envelope: %w", err)
	}

	if len(env.Bodies) != 1 || len(env.Bodies[0].Responses) != 1 {
		return BrowseResult{}, fmt.Errorf("dlna: expected one SOAP response")
	}
	r := env.Bodies[0].Responses[0]
	if r.XMLName.Local != "BrowseResponse" || r.XMLName.Space != "urn:schemas-upnp-org:service:ContentDirectory:1" ||
		r.Result == nil || r.NumberReturned == nil || r.TotalMatches == nil || *r.TotalMatches < *r.NumberReturned {
		return BrowseResult{}, fmt.Errorf("dlna: invalid BrowseResponse")
	}
	var didl didlLite
	if *r.Result != "" {
		if err := decodeDocument([]byte(*r.Result), &didl); err != nil {
			return BrowseResult{}, fmt.Errorf("dlna: parse DIDL-Lite: %w", err)
		}
	}
	if didl.XMLName.Space != "" && didl.XMLName.Space != "urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" {
		return BrowseResult{}, fmt.Errorf("dlna: unexpected DIDL namespace")
	}
	if len(didl.Objects) != *r.NumberReturned {
		return BrowseResult{}, fmt.Errorf("dlna: inconsistent NumberReturned")
	}

	out := BrowseResult{TotalMatches: *r.TotalMatches, Returned: *r.NumberReturned, UpdateID: r.UpdateID}
	for _, obj := range didl.Objects {
		if obj.XMLName.Space != didl.XMLName.Space {
			return BrowseResult{}, fmt.Errorf("dlna: unexpected object namespace")
		}
		if strings.TrimSpace(obj.ID) == "" {
			return BrowseResult{}, fmt.Errorf("dlna: missing object ID")
		}
		art := strings.TrimSpace(obj.AlbumArt)
		switch obj.XMLName.Local {
		case "container":
			folder := Container{ID: obj.ID, ParentID: obj.ParentID, Title: obj.Title, ChildCount: obj.ChildCount, AlbumArtURL: art}
			out.Containers = append(out.Containers, folder)
			out.Entries = append(out.Entries, Entry{Folder: &folder})
		case "item":
			track := Item{ID: obj.ID, ParentID: obj.ParentID, Title: obj.Title, Class: obj.Class,
				Album: obj.Album, AlbumArtist: obj.AlbumArtist, AlbumArtURL: art}
			for _, artist := range obj.Artists {
				switch strings.ToLower(strings.TrimSpace(artist.Role)) {
				case "albumartist", "album artist":
					if track.AlbumArtist == "" {
						track.AlbumArtist = artist.Name
					}
				case "", "performer", "artist":
					if track.Artist == "" {
						track.Artist = artist.Name
					}
				}
			}
			for _, res := range obj.Res {
				fields := strings.SplitN(res.ProtocolInfo, ":", 4)
				if res.XMLName.Space != didl.XMLName.Space || len(fields) != 4 || !strings.EqualFold(fields[0], "http-get") ||
					strings.TrimSpace(fields[1]) == "" || strings.TrimSpace(fields[3]) == "" {
					continue
				}
				candidate := track
				candidate.MimeType = strings.TrimSpace(fields[2])
				candidate.StreamURL = strings.TrimSpace(res.Value)
				if candidate.IsAudioItem() {
					candidate.DurationSec = ParseHMS(res.Duration)
					track = candidate
					break
				}
			}
			out.Items = append(out.Items, track)
			out.Entries = append(out.Entries, Entry{Track: &track})
		default:
			return BrowseResult{}, fmt.Errorf("dlna: unexpected DIDL object %q", obj.XMLName.Local)
		}
	}
	return out, nil
}

// MimeFromProtocolInfo extracts the MIME type from a DLNA protocolInfo string.
// Format is "protocol:network:contentType:additionalInfo", e.g.
// "http-get:*:audio/mpeg:*". Returns the third colon-separated field.
func MimeFromProtocolInfo(pi string) string {
	parts := strings.Split(pi, ":")
	if len(parts) < 3 {
		return ""
	}

	return parts[2]
}

// ParseHMS converts a DIDL-Lite duration string in "H:MM:SS[.mmm]" format
// to a total number of seconds.
func ParseHMS(d string) int {
	parts := durationPattern.FindStringSubmatch(d)
	if parts == nil {
		return 0
	}
	h, err := strconv.Atoi(parts[1])
	if err != nil || h > (int(^uint(0)>>1)-3599)/3600 {
		return 0
	}
	m, _ := strconv.Atoi(parts[2])
	sec, _ := strconv.Atoi(parts[3])
	return h*3600 + m*60 + sec
}

var durationPattern = regexp.MustCompile(`^([0-9]+):([0-5][0-9]):([0-5][0-9])([.][0-9]+)?$`)

// xmlEscape returns s as XML-safe text (escapes &, <, >, ", ').
func xmlEscape(s string) string {
	var b strings.Builder

	xml.EscapeText(&b, []byte(s)) //nolint:errcheck // strings.Builder never errors

	return b.String()
}

// truncate returns the first n bytes of s followed by "..." when len(s) > n.
func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}

	return s[:n] + "..."
}
