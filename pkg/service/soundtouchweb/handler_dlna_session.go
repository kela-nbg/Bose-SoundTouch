package soundtouchweb

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"time"

	"github.com/gesellix/bose-soundtouch/pkg/discovery"
	"github.com/gesellix/bose-soundtouch/pkg/dlna"
	"github.com/gesellix/bose-soundtouch/pkg/service/soundtouchweb/webtypes"
	"github.com/go-chi/chi/v5"
)

type dlnaRequest struct {
	Action     string
	Device     string
	Epoch      int64
	Generation *uint64
	Server     string
	Parent     string
	Item       string
}

func dlnaReply(w http.ResponseWriter, data any) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(webtypes.APIResponse{Success: true, Data: data})
}

func dlnaTrack(item *dlna.Item) map[string]any {
	return map[string]any{
		"name": item.Title, "location": item.ID, "type": "track",
		"artist": item.Artist, "albumArtist": item.AlbumArtist, "album": item.Album,
		"art": item.AlbumArtURL, "duration": item.DurationSec, "playable": item.IsAudioItem(),
	}
}

func (app *WebApp) handleDLNAStatus(w http.ResponseWriter, _ *http.Request) {
	v := dlnaSession.Snapshot()
	data := map[string]any{
		"epoch": v.Epoch, "generation": v.Generation, "device": v.Device, "state": v.State,
		"shuffle": v.Shuffle, "repeat": v.Repeat, "index": v.Index, "count": len(v.Tracks),
	}
	if v.Index >= 0 {
		data["track"] = dlnaTrack(&v.Tracks[v.Index])
	}
	dlnaReply(w, data)
}

var errDLNATarget = errors.New("DLNA speaker unavailable or changed")

func (app *WebApp) dlnaEligible(id string, d *webtypes.DeviceConnection, q dlnaRequest) error {
	current, ok := app.GetDevice(id)
	status := d.Status()
	if !ok || current != d || settingsTargetIdentity(d) != q.Device || q.Device == "" ||
		status == nil || q.Epoch <= 0 || status.Epoch != q.Epoch || projectedConnectivity(status) != "online" ||
		(status.NowPlaying != nil && status.NowPlaying.DeviceID != "" && status.NowPlaying.DeviceID != q.Device) ||
		(status.Volume != nil && status.Volume.DeviceID != "" && status.Volume.DeviceID != q.Device) ||
		(status.Group != nil && !status.Group.IsEmpty()) {
		return errDLNATarget
	}
	for _, entry := range app.DeviceSnapshot() {
		if entry.ID != id && settingsTargetIdentity(entry.Device) == q.Device {
			return errDLNATarget
		}
		peer := entry.Device.Status()
		if peer == nil {
			continue
		}
		if peer.Group != nil {
			if peer.Group.MasterDeviceID == q.Device {
				return errDLNATarget
			}
			for _, role := range peer.Group.Roles.Roles {
				if role.DeviceID == q.Device {
					return errDLNATarget
				}
			}
		}
		if peer.Zone != nil && !peer.Zone.IsStandalone() && peer.Zone.IsInZone(q.Device) {
			return errDLNATarget
		}
	}
	return nil
}

func (app *WebApp) dlnaFolder(ctx context.Context, d *webtypes.DeviceConnection, q dlnaRequest) (dlna.BrowseResult, error) {
	sources, err := d.Client.GetSources()
	if err == nil && sources != nil && (sources.DeviceID == "" || sources.DeviceID == q.Device) {
		for _, server := range storedMusicServers(sources) {
			if server.Ready && server.UDN == q.Server && q.Server != "" {
				location := app.mediaServerLocation(d, normalizeUDN(q.Server))
				if location == "" {
					break
				}
				srv, ok, err := discovery.MediaServerAt(ctx, location)
				if err == nil && ok && normalizeUDN(srv.UDN) == normalizeUDN(q.Server) {
					return dlna.BrowseFolder(ctx, srv, q.Parent)
				}
			}
		}
	}
	return dlna.BrowseResult{}, errors.New("library server unavailable")
}

func dlnaRows(folder dlna.BrowseResult, parent, selected string) ([]map[string]any, int, error) {
	rows := make([]map[string]any, 0, len(folder.Entries))
	index, playable := -1, 0
	for _, entry := range folder.Entries {
		if f := entry.Folder; f != nil {
			rows = append(rows, map[string]any{"isDir": true, "name": f.Title, "location": f.ID, "art": f.AlbumArtURL, "type": "folder"})
			continue
		}
		item := entry.Track
		if item == nil || item.ParentID != parent {
			return nil, -1, errors.New("inconsistent DLNA parent")
		}
		rows = append(rows, dlnaTrack(item))
		if item.IsAudioItem() {
			if item.ID == selected {
				index = playable
			}
			playable++
		}
	}
	return rows, index, nil
}

func (app *WebApp) handleDLNA(w http.ResponseWriter, r *http.Request) {
	var q dlnaRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384))
	dec.DisallowUnknownFields()
	mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if dec.Decode(&q) != nil || dec.Decode(new(any)) != io.EOF ||
		mediaType != "application/json" ||
		(q.Action != "browse" && q.Generation == nil) {
		app.sendError(w, "Invalid DLNA request", http.StatusBadRequest)
		return
	}
	id := chi.URLParam(r, "id")
	d, ok := app.GetDevice(id)
	if ok && d != nil && settingsTargetIdentity(d) == q.Device {
		if status := d.Status(); status != nil && status.Epoch != q.Epoch {
			app.sendError(w, "Stale speaker epoch", http.StatusConflict)
			return
		}
	}
	if !ok || d == nil || d.Client == nil || app.dlnaEligible(id, d, q) != nil {
		app.sendError(w, "Speaker changed", http.StatusConflict)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	if q.Action != "browse" && *q.Generation != dlnaSession.Snapshot().Generation {
		app.sendError(w, "Stale session", http.StatusConflict)
		return
	}
	var initialSource string
	if q.Action == "select" {
		now, err := d.Client.GetNowPlaying()
		if err != nil || now == nil || now.Source == "" || now.DeviceID != q.Device {
			app.sendError(w, "Unknown speaker source", http.StatusConflict)
			return
		}
		initialSource = now.Source
	}
	cmd := dlna.Command{Device: q.Device, Epoch: q.Epoch, Action: q.Action}
	if q.Action == "browse" || q.Action == "select" {
		if q.Parent == "" {
			q.Parent = "0"
		}
		folder, err := app.dlnaFolder(ctx, d, q)
		if err != nil {
			app.sendError(w, "Could not read complete folder", http.StatusBadGateway)
			return
		}
		rows, index, err := dlnaRows(folder, q.Parent, q.Item)
		if err != nil || app.dlnaEligible(id, d, q) != nil {
			app.sendError(w, "Folder or speaker changed", http.StatusConflict)
			return
		}
		if q.Action == "browse" {
			dlnaReply(w, map[string]any{"entries": rows, "totalItems": len(rows)})
			return
		}
		if index < 0 || q.Item == "" {
			app.sendError(w, "Track unavailable", http.StatusConflict)
			return
		}
		cmd.Folder, cmd.Index = folder, index
	}
	verify := func() error {
		current, ok := app.GetDevice(id)
		if !ok || current != d || settingsTargetIdentity(d) != q.Device {
			return dlna.ErrOwnership
		}
		if status := d.Status(); status != nil && status.Epoch != q.Epoch {
			return dlna.ErrOwnership
		}
		if app.dlnaEligible(id, d, q) != nil || liveSettingsTargetError(d, q.Device) != nil {
			return errDLNATarget
		}
		if stereoPairCapable(d.DeviceInfo) {
			group, err := d.Client.GetGroup()
			if err != nil || group == nil || !group.IsEmpty() {
				return errDLNATarget
			}
		}
		zone, err := d.Client.GetZone()
		if err != nil || zone == nil || !zone.IsStandalone() || (zone.Master != "" && zone.Master != q.Device) {
			return errDLNATarget
		}
		return app.dlnaEligible(id, d, q)
	}
	cmd.Generation = *q.Generation
	cmd.Target = &boseRenderer{Client: d.Client, verify: verify, identity: q.Device, initialSource: initialSource}
	if verify() != nil || ctx.Err() != nil {
		app.sendError(w, "Speaker changed", http.StatusConflict)
		return
	}
	// Once accepted, closing the tab must not interrupt a stop/set/play sequence.
	writeCtx, finish := context.WithTimeout(context.WithoutCancel(ctx), 20*time.Second)
	defer finish()
	if err := dlnaSession.Apply(writeCtx, cmd); err != nil {
		app.sendError(w, dlnaConflict(err), http.StatusConflict)
		return
	}
	app.handleDLNAStatus(w, r)
}

func dlnaConflict(err error) string {
	switch {
	case errors.Is(err, dlna.ErrStaleCommand):
		return "Stale session"
	case errors.Is(err, dlna.ErrOwnership):
		return "Playback ownership changed"
	case errors.Is(err, dlna.ErrReadback):
		return "Playback could not be verified"
	default:
		return "Playback changed or unavailable"
	}
}
