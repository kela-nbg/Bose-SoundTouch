package dlna

import (
	"context"
	"errors"
	"math/rand/v2"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var (
	ErrStaleCommand = errors.New("stale DLNA command")
	ErrOwnership    = errors.New("DLNA ownership changed")
	ErrReadback     = errors.New("DLNA playback unconfirmed")
)

type RepeatMode int

const (
	RepeatOff RepeatMode = iota
	RepeatAll
	RepeatOne
)

type PlaybackState string

const (
	Stopped PlaybackState = "stopped"
	Playing PlaybackState = "playing"
	Paused  PlaybackState = "paused"
	Failed  PlaybackState = "error"
)

type Reading struct {
	Source, URI, State, Status string
	Position, Duration         int // seconds, negative for unknown
}

// ForeignSource is independent of transport status. Bose can report an
// unavailable source while AVTransport is still playing the selected URI.
func (r Reading) ForeignSource() bool {
	return r.Source != "" && r.Source != "UPNP" && r.Source != "INVALID_SOURCE"
}

type Renderer interface {
	SetAVTransportURIContext(context.Context, string) error
	AVTransportPlayContext(context.Context) error
	AVTransportPause(context.Context) error
	AVTransportStop(context.Context) error
	ReadPlayback(context.Context) (Reading, error)
}

type Playback struct {
	Epoch      int64
	Device     string
	Tracks     []Item
	Index      int
	State      PlaybackState
	Repeat     RepeatMode
	Shuffle    bool
	Generation uint64
	LastError  string
}

// Session serializes writes. A read may overlap a command, but only its
// originating generation may consume the result.
type Session struct {
	mu       sync.Mutex
	failed   atomic.Pointer[Playback] // immutable event-time ownership, without the queue
	view     Playback
	target   Renderer
	owned    bool // SetURI may start playback even if the request times out
	order    []int
	cursor   int
	timer    *time.Timer
	cancel   context.CancelFunc
	evidence progress
	previous Reading // last confirmed transport sample in this generation
	lastURI  string // retain source evidence across Stop and paused navigation
	random   *rand.Rand
	manual   bool // deterministic polling in package tests
}

const (
	interval = time.Second
	budget   = 5 * time.Second
)

func NewSession() *Session {
	return NewSessionWithSource(rand.NewPCG(rand.Uint64(), rand.Uint64()))
}

func NewSessionWithSource(source rand.Source) *Session {
	return &Session{random: rand.New(source), view: Playback{Index: -1, State: Stopped}}
}

func (s *Session) Snapshot() Playback {
	s.mu.Lock()
	defer s.mu.Unlock()
	v := s.view
	v.Tracks = append([]Item(nil), v.Tracks...)
	return v
}

func (s *Session) invalidate() {
	s.failed.Store(nil)
	s.view.Generation++
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
	}
	if s.cancel != nil {
		s.cancel()
		s.cancel = nil
	}
	s.evidence = progress{}
	s.previous = Reading{}
}

func (s *Session) fail(err error) error {
	if errors.Is(err, ErrOwnership) {
		s.release()
		return ErrOwnership
	}
	s.invalidate()
	s.view.State = Failed
	s.view.LastError = err.Error()
	v := s.view
	v.Tracks = nil
	s.failed.Store(&v)
	return err
}

// Select prepares a folder without starting it. Index refers to playable items.
func (s *Session) Select(ctx context.Context, device string, target Renderer, folder BrowseResult, index int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.selectFolder(ctx, device, target, folder, index)
}

func (s *Session) selectFolder(ctx context.Context, device string, target Renderer, folder BrowseResult, index int) error {
	var tracks []Item
	for _, entry := range folder.Entries {
		if entry.Track != nil && entry.Track.IsAudioItem() {
			tracks = append(tracks, *entry.Track)
		}
	}
	if strings.TrimSpace(device) == "" || target == nil || index < 0 || index >= len(tracks) {
		return errors.New("invalid DLNA selection")
	}

	if err := s.stop(ctx); err != nil {
		return err
	}
	s.invalidate()
	s.lastURI = ""
	s.target = target
	s.view = Playback{Device: device, Tracks: tracks, Index: index, State: Stopped, Generation: s.view.Generation}
	s.reorder()
	return nil
}

func (s *Session) reorder() {
	s.order = make([]int, len(s.view.Tracks))
	for i := range s.order {
		s.order[i] = i
	}
	s.cursor = s.view.Index
	if s.view.Shuffle {
		r := s.random
		r.Shuffle(len(s.order), func(i, j int) {
			s.order[i], s.order[j] = s.order[j], s.order[i]
		})
		for i, index := range s.order {
			if index == s.view.Index {
				s.order[0], s.order[i] = index, s.order[0]
				s.cursor = 0
				break
			}
		}
	}
}

func (s *Session) Modes(repeat RepeatMode, shuffle bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.modes(repeat, shuffle)
}

func (s *Session) modes(repeat RepeatMode, shuffle bool) error {
	if repeat < RepeatOff || repeat > RepeatOne || s.target == nil {
		return errors.New("invalid DLNA modes or no selection")
	}
	s.invalidate()
	if s.lastURI != "" {
		s.schedule()
	}
	s.view.Repeat = repeat
	if s.view.Shuffle != shuffle {
		s.view.Shuffle = shuffle
		s.reorder()
	}
	return nil
}

func (s *Session) Play(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.view.State == Stopped && s.lastURI != "" {
		check, cancel := context.WithTimeout(ctx, budget)
		defer cancel()
		r, err := s.observe(check)
		if err != nil {
			return err
		}
		if r.State != "STOPPED" {
			return s.fail(ErrOwnership)
		}
	}
	return s.play(ctx)
}

func (s *Session) play(ctx context.Context) error {
	if s.view.State == Playing {
		return nil
	}
	if s.target == nil || s.view.State == Failed {
		return errors.New("select a DLNA folder or stop failed playback first")
	}
	return s.start(ctx, s.view.State == Paused)
}

func (s *Session) start(ctx context.Context, resume bool) error {
	prior, oldURI := s.previous, s.lastURI
	s.invalidate()
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	if !resume {
		s.owned = true
		s.lastURI = s.view.Tracks[s.view.Index].StreamURL
		var err error
		if guarded, ok := s.target.(interface {
			SetSessionURI(context.Context, string, Reading) error
		}); ok {
			err = guarded.SetSessionURI(ctx, s.lastURI, prior)
		} else {
			err = s.target.SetAVTransportURIContext(ctx, s.lastURI)
		}
		if err != nil {
			return s.fail(err)
		}
	}
	// Some renderers start on SetURI. Never send a redundant Play.
	r, err := readStable(ctx, s.target, s.lastURI, Reading{}, readPhase{loading: true, oldURI: oldURI})
	if err != nil {
		return s.fail(err)
	}
	if err := s.checkOwner(r); err != nil {
		return err
	}
	if r.State != "PLAYING" {
		if (resume && r.State != "PAUSED_PLAYBACK") || (!resume && r.State != "STOPPED" && r.State != "PAUSED_PLAYBACK") {
			return s.fail(ErrReadback)
		}
		if err := s.target.AVTransportPlayContext(ctx); err != nil {
			return s.fail(err)
		}
		if err := s.confirm(ctx, "PLAYING"); err != nil {
			return err
		}
	}
	s.view.State = Playing
	s.schedule()
	return nil
}

func (s *Session) Pause(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pause(ctx)
}

func (s *Session) pause(ctx context.Context) error {
	if s.view.State != Playing {
		return nil
	}
	s.invalidate()
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	if err := s.confirm(ctx, "PLAYING"); err != nil {
		return err
	}
	if err := s.target.AVTransportPause(ctx); err != nil {
		return s.fail(err)
	}
	if err := s.confirm(ctx, "PAUSED_PLAYBACK"); err != nil {
		return err
	}
	s.view.State = Paused
	s.schedule()
	return nil
}

func (s *Session) Stop(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.stop(ctx)
}

func (s *Session) stop(ctx context.Context) error {
	s.invalidate()
	if s.owned {
		ctx, cancel := context.WithTimeout(ctx, budget)
		defer cancel()
		r, err := s.observe(ctx)
		if err != nil {
			return err
		}
		if (s.view.State == Paused && r.State == "PLAYING") ||
			(s.view.State == Stopped && r.State != "STOPPED") {
			return s.fail(ErrOwnership)
		}
		if r.State != "STOPPED" {
			if r.State != "PLAYING" && r.State != "PAUSED_PLAYBACK" {
				return s.fail(ErrReadback)
			}
			if err := s.target.AVTransportStop(ctx); err != nil {
				return s.fail(err)
			}
			if err := s.confirm(ctx, "STOPPED"); err != nil {
				return err
			}
		}
	}
	s.view.State = Stopped
	s.owned = false
	s.view.LastError = ""
	if s.lastURI != "" {
		s.schedule()
	}
	return nil
}

// FailedSnapshot captures ownership at event arrival. Never wait behind a
// selection or Stop and attribute an older notification to its result.
func (s *Session) FailedSnapshot() (Playback, bool) {
	if v := s.failed.Load(); v != nil {
		return *v, true
	}
	return Playback{}, false
}

// SourceChanged releases a confirmed external takeover without stopping it.
func (s *Session) SourceChanged(generation uint64) {
	s.SourceChangedIf(generation, func() bool { return true })
}

// SourceChangedIf validates external evidence under the same lock as commands.
// The predicate must not call back into the session.
func (s *Session) SourceChangedIf(generation uint64, current func() bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if generation == s.view.Generation && current() {
		diagnostic := s.view.LastError
		s.release()
		s.view.LastError = diagnostic
	}
}

func (s *Session) release() {
	s.invalidate()
	s.lastURI = ""
	s.target = nil
	s.owned = false
	s.order = nil
	s.view = Playback{Index: -1, State: Stopped, Generation: s.view.Generation}
}

func (s *Session) Next(ctx context.Context) error {
	return s.move(ctx, 1)
}

func (s *Session) Previous(ctx context.Context) error {
	return s.move(ctx, -1)
}

func (s *Session) move(ctx context.Context, delta int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.view.State == Playing {
		check, cancel := context.WithTimeout(ctx, budget)
		defer cancel()
		if err := s.confirm(check, "PLAYING"); err != nil {
			return err
		}
	}
	return s.moveLocked(ctx, delta)
}

func (s *Session) moveLocked(ctx context.Context, delta int) error {
	if s.target == nil || s.view.State == Failed {
		return errors.New("DLNA session unavailable")
	}
	return s.step(ctx, delta, false)
}

func (s *Session) step(ctx context.Context, delta int, natural bool) error {
	next := s.cursor + delta
	if natural && s.view.Repeat == RepeatOne {
		next = s.cursor
	} else if next < 0 || next >= len(s.order) {
		if s.view.Repeat == RepeatAll {
			next = (next + len(s.order)) % len(s.order)
			if natural && s.view.Shuffle {
				s.random.Shuffle(len(s.order), func(i, j int) {
					s.order[i], s.order[j] = s.order[j], s.order[i]
				})
			}
		} else if delta < 0 {
			s.invalidate()
			if s.lastURI != "" {
				s.schedule()
			}
			return nil
		} else if natural {
			s.invalidate()
			s.owned = false
			s.view.State = Stopped
			s.schedule()
			return nil
		} else {
			return s.stop(ctx)
		}
	}
	active := s.view.State == Playing
	if !active {
		if err := s.stop(ctx); err != nil {
			return err
		}
	}
	s.cursor = next
	s.view.Index = s.order[next]
	if active {
		return s.start(ctx, false)
	}
	return nil
}

func (s *Session) schedule() {
	if !s.manual {
		generation := s.view.Generation
		s.timer = time.AfterFunc(interval, func() { s.poll(generation, time.Now) })
	}
}

type readPhase struct {
	want         string
	loading      bool
	oldURI       string
	allowCleared bool
}

// readStable never writes. Bose samples transport, position and source
// separately. A missing source or placeholder is not evidence of takeover.
func readStable(ctx context.Context, target Renderer, uri string, previous Reading, phase readPhase) (Reading, error) {
	var foreign string
	confirmLocal := false
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return Reading{}, ErrReadback
			case <-time.After(600 * time.Millisecond):
			}
		}
		r, err := target.ReadPlayback(ctx)
		if errors.Is(err, ErrOwnership) {
			return Reading{}, ErrOwnership
		}
		if err != nil || ctx.Err() != nil {
			return Reading{}, ErrReadback
		}
		// A source switch can leave AVTransport reporting the old URI.
		// Require consecutive source samples before relinquishing control.
		if r.ForeignSource() {
			if foreign == r.Source {
				return Reading{}, ErrOwnership
			}
			foreign, confirmLocal = r.Source, true
			previous = Reading{}
			continue
		}
		foreign = ""
		if strings.EqualFold(r.URI, "http://invalidHost.com/invalidUri.mp3") {
			previous = Reading{}
			continue
		}
		if r.Status == "" || r.Source == "" {
			previous = Reading{}
			continue
		}
		if r.Status != "OK" {
			return Reading{}, ErrReadback
		}
		if phase.loading && r.URI != uri && (r.URI == "" || r.URI == phase.oldURI) {
			previous = Reading{}
			continue
		}
		if r.URI != uri && (strings.HasPrefix(r.URI, "http://") || strings.HasPrefix(r.URI, "https://")) {
			return Reading{}, ErrOwnership
		}
		if phase.want != "" && r.State != phase.want {
			previous = Reading{}
			continue
		}
		match := uri != "" && r.URI == uri
		// After conflicting source evidence, one local snapshot can
		// also be stale. INVALID_SOURCE already requires a pair below.
		if confirmLocal && r.Source == "UPNP" &&
			(previous.Source != "UPNP" || previous.URI != r.URI || previous.State != r.State) {
			previous = r
			continue
		}
		switch r.State {
		case "PLAYING":
			if match && r.Source == "UPNP" {
				return r, nil
			}
			// A stale AVTransport snapshot can survive a source change.
			// Require actual progress when Bose cannot identify its source.
			if match && r.Source == "INVALID_SOURCE" && previous.URI == uri &&
				(previous.Source == "UPNP" || previous.Source == "INVALID_SOURCE") &&
				previous.State == "PLAYING" && previous.Position >= 0 &&
				r.Position > previous.Position && r.Position-previous.Position <= 5 &&
				(r.Duration <= 0 || r.Position <= r.Duration) {
				return r, nil
			}
		case "STOPPED", "PAUSED_PLAYBACK":
			if r.Source == "UPNP" && (match || (r.State == "STOPPED" && r.URI == "")) {
				return r, nil
			}
			if r.Source == "INVALID_SOURCE" && previous == r &&
				(match || (r.State == "STOPPED" && r.URI == "" && phase.allowCleared)) {
				return r, nil
			}
		}
		previous = r
	}
	return Reading{}, ErrReadback
}

func (s *Session) observe(ctx context.Context) (Reading, error) {
	r, err := readStable(ctx, s.target, s.lastURI, s.previous, readPhase{})
	if err != nil {
		return Reading{}, s.fail(err)
	}
	return r, s.checkOwner(r)
}

func (s *Session) confirm(ctx context.Context, state string) error {
	r, err := readStable(ctx, s.target, s.lastURI, s.previous, readPhase{want: state, allowCleared: state == "STOPPED"})
	if err != nil {
		return s.fail(err)
	}
	return s.checkOwner(r)
}

func (s *Session) checkOwner(r Reading) error {
	// A stopped selection is local. Playback restarting independently
	// with even the same URI does not belong to this session.
	if !s.owned && r.State != "STOPPED" {
		return s.fail(ErrOwnership)
	}
	s.previous = r
	return nil
}

func (s *Session) poll(generation uint64, now func() time.Time) {
	s.mu.Lock()
	if generation != s.view.Generation || s.view.State == Failed || s.lastURI == "" || s.cancel != nil {
		s.mu.Unlock()
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), budget)
	s.cancel = cancel
	target, uri, previous := s.target, s.lastURI, s.previous
	phase := readPhase{allowCleared: s.view.State == Stopped}
	s.mu.Unlock()

	r, err := readStable(ctx, target, uri, previous, phase)
	if err == nil {
		err = ctx.Err()
	}
	cancel()
	s.mu.Lock()
	defer s.mu.Unlock()
	if generation != s.view.Generation {
		return
	}
	s.cancel = nil
	if errors.Is(err, ErrOwnership) {
		s.release()
		return
	}
	if err != nil {
		s.fail(err)
		return
	}
	if s.checkOwner(r) != nil {
		return
	}
	if s.view.State == Stopped && r.State != "STOPPED" {
		s.release()
		return
	}
	if s.view.State == Paused && r.State != "PAUSED_PLAYBACK" {
		if r.State != "STOPPED" {
			s.release()
			return
		}
		s.invalidate()
		s.owned = false
		s.view.State = Stopped
	}
	if s.view.State != Playing {
		s.schedule()
		return
	}
	// A restarted clock between end observations is not a continuation.
	if !s.evidence.confirm.IsZero() && r.State == "PLAYING" {
		s.fail(ErrReadback)
		return
	}
	switch {
	case r.State == "PAUSED_PLAYBACK":
		s.invalidate()
		s.view.State = Paused
		s.schedule()
	case r.State == "PLAYING" || r.State == "STOPPED":
		// Bose can retain the selected URI and RelTime but report a zero
		// TrackDuration throughout playback. checkOwner verified the source
		// and any nonempty URI. Never substitute for a conflicting clock.
		catalog := s.view.Tracks[s.view.Index].DurationSec
		switch {
		case r.Duration == 0 && catalog > 0 && r.URI == s.lastURI:
			r.Duration = catalog
		case catalog > 0 && r.Duration != catalog:
			r.Duration = -1
		}
		if s.evidence.ended(r, now()) {
			_ = s.step(context.Background(), 1, true)
		} else if r.State == "STOPPED" && s.evidence.confirm.IsZero() {
			s.invalidate()
			s.view.State = Stopped
			s.schedule()
		} else {
			s.schedule()
		}
	default:
		s.fail(errors.New("ambiguous DLNA transport state"))
	}
}

type progress struct {
	last, confirm time.Time
	pos, duration int
	advanced      bool
}

func (p *progress) ended(r Reading, now time.Time) bool {
	if r.Duration <= 0 || r.Position < 0 || r.Position > r.Duration {
		*p = progress{}
		return false
	}
	// Polling waits an interval *after* each renderer read. Bound each
	// interval separately, including the two STOPPED observations.
	previous := p.last
	if !p.confirm.IsZero() {
		previous = p.confirm
	}
	gap := now.Sub(previous)
	consistent := p.duration == r.Duration && gap >= interval && gap <= 4*interval
	if r.State == "PLAYING" {
		delta := r.Position - p.pos
		advanced := consistent && p.confirm.IsZero() && delta > 0 && delta <= int(gap/time.Second)+1
		*p = progress{last: now, pos: r.Position, duration: r.Duration, advanced: advanced}
		return false
	}
	// checkOwner permits an explicitly cleared URI only while stopped.
	// Require the same positive end clock twice, even if the URI clears.
	// A reset to zero is indistinguishable from an external Stop.
	if !consistent || !p.advanced || r.Position != r.Duration {
		*p = progress{}
		return false
	}
	if !p.confirm.IsZero() {
		return true
	}
	if p.duration-p.pos > int(gap/time.Second) {
		*p = progress{}
		return false
	}
	p.confirm = now
	return false
}

// Command is checked and applied under the same lock as automatic transitions.
// Folder and Target are supplied exclusively by the server.
type Command struct {
	Epoch      int64
	Generation uint64
	Device     string
	Action     string
	Target     Renderer
	Folder     BrowseResult
	Index      int
}

func (s *Session) Apply(ctx context.Context, c Command) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx.Err() != nil || c.Generation != s.view.Generation {
		return ErrStaleCommand
	}
	if c.Device == "" || (c.Action != "select" && c.Device != s.view.Device) {
		return ErrOwnership
	}
	if s.view.State == Failed && c.Action != "stop" && c.Action != "select" {
		return ErrReadback
	}
	if c.Action != "select" && c.Epoch != s.view.Epoch {
		return ErrStaleCommand
	}
	if s.lastURI != "" && (s.owned || c.Action != "select") {
		check, cancel := context.WithTimeout(ctx, budget)
		defer cancel()
		r, err := s.observe(check)
		if err != nil {
			return err
		}
		if (s.view.State == Paused && r.State == "PLAYING") || (s.view.State == Stopped && r.State != "STOPPED") {
			s.release()
			return ErrOwnership
		}
		if r.State == "STOPPED" && s.view.State != Failed && s.view.State != Stopped {
			s.invalidate()
			s.schedule()
			s.owned = false
			s.view.State = Stopped
		} else if s.view.State == Playing && r.State == "PAUSED_PLAYBACK" {
			s.invalidate()
			s.schedule()
			s.view.State = Paused
		} else if r.State != "PLAYING" && r.State != "PAUSED_PLAYBACK" && r.State != "STOPPED" {
			return s.fail(ErrReadback)
		}
	}
	switch c.Action {
	case "select":
		if err := s.selectFolder(ctx, c.Device, c.Target, c.Folder, c.Index); err != nil {
			return err
		}
		s.view.Epoch = c.Epoch
		return s.play(ctx)
	case "play":
		return s.play(ctx)
	case "pause":
		return s.pause(ctx)
	case "stop":
		return s.stop(ctx)
	case "next":
		return s.moveLocked(ctx, 1)
	case "previous":
		return s.moveLocked(ctx, -1)
	case "shuffle":
		return s.modes(s.view.Repeat, !s.view.Shuffle)
	case "repeat":
		return s.modes((s.view.Repeat+1)%3, s.view.Shuffle)
	}
	return errors.New("unknown DLNA command")
}
