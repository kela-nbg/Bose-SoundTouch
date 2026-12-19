package dlna

import (
	"context"
	"errors"
	"math/rand/v2"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

type testRenderer struct {
	current Reading
	ignore  string
	calls   []string
	fault   string
	read    func(context.Context) (Reading, error)
}

func (f *testRenderer) call(ctx context.Context, action string) error {
	if _, ok := ctx.Deadline(); !ok {
		return errors.New("unbounded call")
	}
	f.calls = append(f.calls, action)
	if action == f.fault {
		return errors.New("SOAP fault")
	}
	if action != f.ignore {
		switch action {
		case "play":
			f.current.State = "PLAYING"
		case "pause":
			f.current.State = "PAUSED_PLAYBACK"
		case "stop":
			f.current.State = "STOPPED"
		default:
			f.current = Reading{Source: "UPNP", Status: "OK", State: "STOPPED", URI: action}
		}
	}
	return nil
}

func (f *testRenderer) SetAVTransportURIContext(ctx context.Context, uri string) error {
	return f.call(ctx, uri)
}

func (f *testRenderer) AVTransportPlayContext(ctx context.Context) error {
	return f.call(ctx, "play")
}

func (f *testRenderer) AVTransportPause(ctx context.Context) error {
	return f.call(ctx, "pause")
}

func (f *testRenderer) AVTransportStop(ctx context.Context) error {
	return f.call(ctx, "stop")
}

func (f *testRenderer) ReadPlayback(ctx context.Context) (Reading, error) {
	if read := f.read; read != nil {
		f.read = nil
		return read(ctx)
	}
	return f.current, nil
}

func sessionFolder() BrowseResult {
	f := BrowseResult{Entries: []Entry{{Track: &Item{}}, {Folder: &Container{}}}}
	for _, name := range []string{"a", "b", "c", "d"} {
		f.Entries = append(f.Entries, Entry{Track: &Item{StreamURL: "http://music/" + name, MimeType: "audio/mpeg"}})
	}
	return f
}

func sessionOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func sessionFixture(t *testing.T, index int) (*Session, *testRenderer) {
	t.Helper()
	s, f := NewSessionWithSource(rand.NewPCG(42, 17)), &testRenderer{}
	s.manual = true
	folder := sessionFolder()
	sessionOK(t, s.Select(t.Context(), "ST10", f, folder, index))
	folder.Entries[2].Track.StreamURL = "changed"
	v := s.Snapshot()
	v.Tracks[0].StreamURL = "changed again"
	if len(v.Tracks) != 4 || s.Snapshot().Tracks[0].StreamURL != "http://music/a" {
		t.Fatal("folder alias or filtering error")
	}
	sessionOK(t, s.Play(t.Context()))
	return s, f
}

func playbackSample(s *Session, second int) Reading {
	v := s.Snapshot()
	state := "PLAYING"
	if second >= 10 {
		state = "STOPPED"
		second = 10
	}
	return Reading{"UPNP", v.Tracks[v.Index].StreamURL, state, "OK", second, 10}
}

func sampleAt(s *Session, f *testRenderer, second int, r Reading) {
	if r.ForeignSource() {
		// Takeover fixtures keep the source stable across confirmation reads.
		f.current = r
	}
	f.read = func(context.Context) (Reading, error) { return r, nil }
	s.poll(s.Snapshot().Generation, func() time.Time { return time.Unix(int64(second), 0) })
}

func nearEnd(s *Session, f *testRenderer) {
	for i := 8; i <= 10; i++ {
		sampleAt(s, f, i, playbackSample(s, i))
	}
}

func TestSessionNaturalEnd(t *testing.T) {
	for _, tc := range []struct {
		mode        RepeatMode
		start, want int
		state       PlaybackState
	}{
		{RepeatOff, 0, 1, Playing},
		{RepeatOff, 3, 3, Stopped},
		{RepeatAll, 3, 0, Playing},
		{RepeatOne, 2, 2, Playing},
	} {
		s, f := sessionFixture(t, tc.start)
		sessionOK(t, s.Modes(tc.mode, false))
		gen := s.Snapshot().Generation
		nearEnd(s, f)
		if len(f.calls) != 2 || s.Snapshot().State != Playing {
			t.Fatal("advanced without confirmation")
		}
		sampleAt(s, f, 11, playbackSample(s, 11))
		s.poll(gen, time.Now)
		wantCalls := 4
		if tc.state == Stopped {
			wantCalls = 2
		}
		if v := s.Snapshot(); v.Index != tc.want || v.State != tc.state || len(f.calls) != wantCalls {
			t.Fatalf("mode %d: %+v, %v", tc.mode, v, f.calls)
		}
	}
}

func TestSessionInsufficientEvidence(t *testing.T) {
	for _, change := range []func(*Reading){
		func(r *Reading) { r.Position = 0 },
		func(r *Reading) { r.Duration = 0 },
		func(r *Reading) { r.State = "PAUSED_PLAYBACK" },
		func(r *Reading) { r.State = "TRANSITIONING" },
		func(r *Reading) { r.URI = "http://music/foreign" },
		func(r *Reading) { r.Source = "AUX" },
		func(r *Reading) { r.Status = "ERROR_OCCURRED" },
	} {
		s, f := sessionFixture(t, 0)
		nearEnd(s, f)
		r := playbackSample(s, 11)
		change(&r)
		sampleAt(s, f, 11, r)
		if len(f.calls) != 2 || s.Snapshot().State == Playing {
			t.Fatalf("unsafe response to %+v", r)
		}
		if (r.Source == "AUX" || r.URI == "http://music/foreign") && s.Snapshot().Device != "" {
			t.Fatal("retained foreign source")
		}
	}
	for _, seconds := range [][]int{{10, 11}, {1, 9, 10, 11}, {9, 9, 10, 11}, {8, 9, 10, 20}} {
		s, f := sessionFixture(t, 0)
		for _, i := range seconds {
			sampleAt(s, f, i, playbackSample(s, i))
		}
		if len(f.calls) != 2 {
			t.Fatalf("advanced on %v", seconds)
		}
	}
}

func TestSessionExplicitCommandsCancelConfirmation(t *testing.T) {
	for _, action := range []string{"stop", "pause", "next", "previous", "source", "device"} {
		t.Run(action, func(t *testing.T) {
			s, f := sessionFixture(t, 1)
			nearEnd(s, f)
			gen := s.Snapshot().Generation
			entered, done := make(chan struct{}), make(chan struct{})
			end := playbackSample(s, 11)
			f.read = func(ctx context.Context) (Reading, error) {
				close(entered)
				<-ctx.Done()
				return end, nil
			}
			go func() {
				defer close(done)
				s.poll(gen, func() time.Time { return time.Unix(11, 0) })
			}()
			<-entered
			ctx := t.Context()
			want, index, calls := Stopped, 1, 3
			switch action {
			case "stop":
				sessionOK(t, s.Stop(ctx))
			case "pause":
				sessionOK(t, s.Pause(ctx))
				want = Paused
			case "next":
				sessionOK(t, s.Next(ctx))
				want, index, calls = Playing, 2, 4
			case "previous":
				sessionOK(t, s.Previous(ctx))
				want, index, calls = Playing, 0, 4
			case "source":
				s.SourceChanged(gen)
				index, calls = -1, 2
			case "device":
				other := &testRenderer{}
				sessionOK(t, s.Select(ctx, "WLA", other, sessionFolder(), 1))
				if len(other.calls) != 0 || f.calls[2] != "stop" || s.Snapshot().Device != "WLA" {
					t.Fatal("unsafe device handoff")
				}
			}
			<-done
			s.SourceChanged(gen)
			if v := s.Snapshot(); v.State != want || v.Index != index || len(f.calls) != calls {
				t.Fatalf("late result won: %+v %v", v, f.calls)
			}
		})
	}
}

func TestSessionNavigation(t *testing.T) {
	ctx := t.Context()
	s, f := sessionFixture(t, 0)
	sessionOK(t, s.Previous(ctx))
	sessionOK(t, s.Modes(RepeatOne, false))
	sessionOK(t, s.Next(ctx))
	sessionOK(t, s.Pause(ctx))
	paused := playbackSample(s, 1)
	paused.State = "PAUSED_PLAYBACK"
	f.read = func(context.Context) (Reading, error) { return paused, nil }
	sessionOK(t, s.Play(ctx))
	if !slices.Equal(f.calls, []string{"http://music/a", "play", "http://music/b", "play", "pause", "play"}) {
		t.Fatal(f.calls)
	}
	sessionOK(t, s.Pause(ctx))
	sessionOK(t, s.Next(ctx))
	sessionOK(t, s.Next(ctx))
	sessionOK(t, s.Next(ctx))
	if v := s.Snapshot(); v.Index != 3 || v.State != Stopped || len(f.calls) != 8 {
		t.Fatalf("unexpected paused navigation %+v %v", v, f.calls)
	}
	sessionOK(t, s.Modes(RepeatAll, false))
	sessionOK(t, s.Next(ctx))
	if s.Snapshot().Index != 0 {
		t.Fatal("next did not wrap")
	}
	sessionOK(t, s.Previous(ctx))
	if s.Snapshot().Index != 3 {
		t.Fatal("previous did not wrap")
	}
}

func TestSessionShuffle(t *testing.T) {
	var first []int
	for range 2 {
		s, _ := sessionFixture(t, 2)
		sessionOK(t, s.Modes(RepeatAll, true))
		var order []int
		for range 4 {
			i := s.Snapshot().Index
			if slices.Contains(order, i) {
				t.Fatal("repeated index", i)
			}
			order = append(order, i)
			sessionOK(t, s.Next(t.Context()))
		}
		if s.Snapshot().Index != 2 || (first != nil && !slices.Equal(first, order)) {
			t.Fatal("unstable cycle", first, order)
		}
		sessionOK(t, s.Previous(t.Context()))
		if s.Snapshot().Index != order[3] {
			t.Fatal("lost shuffle history")
		}
		first = order
	}
}

func TestSessionFailureAndOwnership(t *testing.T) {
	s, f := sessionFixture(t, 0)
	other := &testRenderer{}
	f.fault = "stop"
	if s.Select(t.Context(), "WLA", other, sessionFolder(), 0) == nil || s.Play(t.Context()) == nil ||
		s.Snapshot().Device != "ST10" || len(other.calls) != 0 {
		t.Fatal("failed stop released owner")
	}
	f.fault = ""
	sessionOK(t, s.Stop(t.Context()))
	f.fault = "play"
	if s.Play(t.Context()) == nil || s.Snapshot().State != Failed {
		t.Fatal("ignored play fault")
	}
	for _, status := range []string{"OK", "ERROR_OCCURRED"} {
		s, f := sessionFixture(t, 0)
		f.read = func(context.Context) (Reading, error) {
			if status == "OK" {
				return Reading{}, errors.New("SOAP fault")
			}
			r := playbackSample(s, 1)
			r.Status = status
			return r, nil
		}
		s.poll(s.Snapshot().Generation, time.Now)
		if s.Snapshot().State != Failed || s.Play(t.Context()) == nil || len(f.calls) != 2 {
			t.Fatal("retried after status error")
		}
	}
}

func TestSessionConcurrentPlay(t *testing.T) {
	s, f := sessionFixture(t, 0)
	sessionOK(t, s.Stop(t.Context()))
	var wg sync.WaitGroup
	for range 32 {
		wg.Go(func() {
			if err := s.Play(t.Context()); err != nil {
				t.Error(err)
			}
			_ = s.Snapshot()
		})
	}
	wg.Wait()
	if len(f.calls) != 5 {
		t.Fatal(f.calls)
	}
}

func TestSessionStoppedHandoff(t *testing.T) {
	for _, restarted := range []bool{false, true} {
		s, f := sessionFixture(t, 0)
		f.current = playbackSample(s, 10)
		sampleAt(s, f, 10, f.current)
		if restarted {
			f.current.State = "PLAYING"
		}
		other := &testRenderer{}
		err := s.Select(t.Context(), "WLA", other, sessionFolder(), 0)
		if len(f.calls) != 2 || len(other.calls) != 0 {
			t.Fatal(f.calls, other.calls)
		}
		if restarted {
			if !errors.Is(err, ErrOwnership) || s.Snapshot().Device != "" {
				t.Fatal("foreign restart retained", err, s.Snapshot())
			}
			continue
		}
		sessionOK(t, err)
		sessionOK(t, s.Play(t.Context()))
		if !slices.Equal(other.calls, []string{"http://music/a", "play"}) {
			t.Fatal(other.calls)
		}
	}
}

func TestSessionSourceChangedWhilePaused(t *testing.T) {
	s, f := sessionFixture(t, 0)
	sessionOK(t, s.Pause(t.Context()))
	r := playbackSample(s, 1)
	r.Source = "AUX"
	r.State = "PAUSED_PLAYBACK"
	f.current = r
	if s.Play(t.Context()) == nil || s.Snapshot().Device != "" || len(f.calls) != 3 {
		t.Fatal("resumed foreign source", f.calls)
	}
}

func TestSessionBrowserCommands(t *testing.T) {
	s, f := sessionFixture(t, 0)
	apply := func(action string) {
		t.Helper()
		v := s.Snapshot()
		r := playbackSample(s, 1)
		if v.State == Paused {
			r.State = "PAUSED_PLAYBACK"
		}
		if v.State == Stopped {
			r.State = "STOPPED"
		}
		f.read = func(context.Context) (Reading, error) { return r, nil }
		cmd := Command{Device: v.Device, Generation: v.Generation, Action: action}
		sessionOK(t, s.Apply(t.Context(), cmd))
		if s.Apply(t.Context(), cmd) == nil {
			t.Fatalf("replayed %s", action)
		}
	}
	for _, action := range []string{"pause", "play", "next", "previous", "shuffle", "repeat", "repeat"} {
		apply(action)
	}
	if v := s.Snapshot(); v.Index != 0 || !v.Shuffle || v.Repeat != RepeatOne {
		t.Fatal(v)
	}
	apply("repeat")
	apply("stop")
	if v := s.Snapshot(); v.State != Stopped || v.Repeat != RepeatOff {
		t.Fatal(v)
	}
	apply("play")
}

func TestSessionConcurrentHandoff(t *testing.T) {
	s, f := sessionFixture(t, 1)
	r := playbackSample(s, 1)
	f.read = func(context.Context) (Reading, error) { return r, nil }
	other := &testRenderer{}
	cmd := Command{Action: "select", Generation: s.Snapshot().Generation,
		Device: "WLA", Target: other, Folder: sessionFolder(), Index: 3}
	results := make(chan error, 2)
	for range 2 {
		go func() { results <- s.Apply(t.Context(), cmd) }()
	}
	first, second := <-results, <-results
	if (first == nil) == (second == nil) || !slices.Equal(f.calls, []string{"http://music/b", "play", "stop"}) ||
		!slices.Equal(other.calls, []string{"http://music/d", "play"}) {
		t.Fatal(first, second, f.calls, other.calls)
	}
	if s.Apply(t.Context(), Command{Action: "stop", Device: "ST10", Generation: s.Snapshot().Generation}) == nil {
		t.Fatal("wrong renderer accepted")
	}
}

func TestSessionPausedForeignPoll(t *testing.T) {
	for _, source := range []string{"AUX", "BLUETOOTH", "TUNEIN", "OTHER"} {
		s, f := sessionFixture(t, 0)
		sessionOK(t, s.Pause(t.Context()))
		old := s.Snapshot()
		sampleAt(s, f, 1, Reading{Source: source})
		if s.Snapshot().Device != "" || len(f.calls) != 3 ||
			s.Apply(t.Context(), Command{Action: "play", Device: old.Device, Generation: old.Generation}) == nil {
			t.Fatal("foreign source disturbed", source, f.calls)
		}
	}
}

type countedShuffleSource struct {
	rand.Source
	draws int
}

func (r *countedShuffleSource) Uint64() uint64 {
	r.draws++
	return r.Source.Uint64()
}

func TestSessionShuffleDrawsOnNaturalWrap(t *testing.T) {
	source := &countedShuffleSource{Source: rand.NewPCG(1, 2)}
	s := NewSessionWithSource(source)
	s.manual = true
	f := &testRenderer{}
	sessionOK(t, s.Select(t.Context(), "A", f, sessionFolder(), 2))
	sessionOK(t, s.Modes(RepeatAll, true))
	sessionOK(t, s.Play(t.Context()))
	for range 3 {
		sessionOK(t, s.Next(t.Context()))
	}
	before := source.draws
	nearEnd(s, f)
	sampleAt(s, f, 11, playbackSample(s, 11))
	if before == 0 || source.draws <= before || s.cursor != 0 {
		t.Fatal("shuffle did not draw a new cycle")
	}
}

func TestSessionPausedRoundTrip(t *testing.T) {
	for _, clearURI := range []bool{false, true} {
		s, f := sessionFixture(t, 0)
		apply := func(action string) error {
			return s.Apply(t.Context(), Command{Device: "ST10", Action: action, Generation: s.Snapshot().Generation})
		}
		sessionOK(t, apply("pause"))
		old := s.Snapshot().Generation
		entered, done := make(chan struct{}), make(chan struct{})
		f.read = func(ctx context.Context) (Reading, error) {
			close(entered)
			<-ctx.Done()
			return Reading{Source: "AUX"}, nil
		}
		go func() {
			defer close(done)
			s.poll(old, time.Now)
		}()
		<-entered
		sessionOK(t, apply("next"))
		<-done
		if v := s.Snapshot(); v.Index != 1 || v.State != Stopped {
			t.Fatal(v)
		}
		if clearURI {
			f.current.URI = ""
		}
		gen := s.Snapshot().Generation
		s.poll(gen, time.Now)
		sessionOK(t, s.Apply(t.Context(), Command{Device: "ST10", Action: "previous", Generation: gen}))
		if v := s.Snapshot(); v.Index != 0 || v.State != Stopped || v.Device != "ST10" ||
			!slices.Equal(f.calls, []string{"http://music/a", "play", "pause", "stop"}) {
			t.Fatal(v, f.calls)
		}
	}
}

func TestSessionIgnoredAcknowledgements(t *testing.T) {
	for _, action := range []string{"pause", "stop", "play"} {
		s, f := sessionFixture(t, 0)
		if action == "play" {
			sessionOK(t, s.Pause(t.Context()))
		}
		f.ignore = action
		if s.Apply(t.Context(), Command{Action: action, Device: "ST10", Generation: s.Snapshot().Generation}) == nil ||
			s.Snapshot().State != Failed {
			t.Fatal("accepted unverified", action, s.Snapshot())
		}
	}
}

func TestSessionStoppedTakeover(t *testing.T) {
	for _, change := range []func(*Reading){
		func(r *Reading) { r.Source = "AUX" },
		func(r *Reading) { r.URI = "http://music/foreign" },
		func(r *Reading) { r.State = "PLAYING" },
	} {
		s, f := sessionFixture(t, 0)
		sessionOK(t, s.Stop(t.Context()))
		change(&f.current)
		err := s.Apply(t.Context(), Command{Action: "previous", Device: "ST10", Generation: s.Snapshot().Generation})
		if err == nil || s.Snapshot().Device != "" || len(f.calls) != 3 {
			t.Fatal("accepted takeover", err, s.Snapshot(), f.calls)
		}
	}
}

func TestSessionSetURIAutostart(t *testing.T) {
	s, f := sessionFixture(t, 0)
	sessionOK(t, s.Stop(t.Context()))
	f.read = func(context.Context) (Reading, error) {
		// Preflight still sees the stopped selection.
		f.read = func(context.Context) (Reading, error) {
			f.current.State = "PLAYING"
			return f.current, nil
		}
		return f.current, nil
	}
	sessionOK(t, s.Play(t.Context()))
	if s.Snapshot().State != Playing || !slices.Equal(f.calls, []string{"http://music/a", "play", "stop", "http://music/a"}) {
		t.Fatal(f.calls, s.Snapshot())
	}
}

func TestSessionPreviousConflict(t *testing.T) {
	for _, want := range []error{ErrStaleCommand, ErrOwnership, ErrReadback} {
		s, f := sessionFixture(t, 0)
		sessionOK(t, s.Pause(t.Context()))
		sessionOK(t, s.Next(t.Context()))
		cmd := Command{Device: "ST10", Action: "previous", Generation: s.Snapshot().Generation}
		switch want {
		case ErrStaleCommand:
			sampleAt(s, f, 1, Reading{Source: "AUX"})
		case ErrOwnership:
			f.current.Source = "AUX"
		case ErrReadback:
			f.read = func(context.Context) (Reading, error) { return Reading{}, errors.New("timeout") }
		}
		if err := s.Apply(t.Context(), cmd); !errors.Is(err, want) || len(f.calls) != 4 {
			t.Fatal(want, err, f.calls)
		}
	}
}

// Drive only server polls after playback starts. No status request or
// browser command is needed to consume the end of a shuffled track.
func TestSessionServerContinuation(t *testing.T) {
	for _, clearAt := range []int{0, 11, 14} {
		s, f := sessionFixture(t, 0)
		sessionOK(t, s.Modes(RepeatOff, true))
		gen, next := s.view.Generation, s.order[1]
		wantURI := s.view.Tracks[next].StreamURL
		for _, sec := range []int{5, 7, 11, 14} {
			r := playbackSample(s, sec)
			if clearAt != 0 && sec >= clearAt {
				r.URI = ""
			}
			sampleAt(s, f, sec, r)
			t.Logf("t=%ds renderer=%+v generation=%d owned=%t state=%s writes=%v",
				sec, r, s.view.Generation, s.owned, s.view.State, f.calls)
			if sec < 14 && (s.view.Generation != gen || len(f.calls) != 2) {
				t.Fatal("premature transition")
			}
		}
		s.poll(gen, time.Now)
		if s.view.Index != next || s.view.State != Playing || !s.owned ||
			!slices.Equal(f.calls, []string{"http://music/a", "play", wantURI, "play"}) {
			t.Fatal(s.view, f.calls)
		}
	}
}

func TestSessionClearedEndGuards(t *testing.T) {
	for _, change := range []func(*Reading){
		func(r *Reading) { r.Position = -1 },
		func(r *Reading) { r.Position = 0 },
		func(r *Reading) { r.Position, r.Duration = 11, 11 },
		func(r *Reading) { r.Duration = 0 },
		func(r *Reading) { r.Source = "AUX" },
		func(r *Reading) { r.URI = "http://music/other" },
		func(r *Reading) { r.Status = "ERROR_OCCURRED" },
	} {
		s, f := sessionFixture(t, 0)
		for _, sec := range []int{7, 9} {
			sampleAt(s, f, sec, playbackSample(s, sec))
		}
		end := playbackSample(s, 11)
		end.URI = ""
		sampleAt(s, f, 11, end)
		change(&end)
		sampleAt(s, f, 13, end)
		if len(f.calls) != 2 || s.view.State == Playing {
			t.Fatal(end, s.view, f.calls)
		}
	}
}

func TestSessionEndReadFailure(t *testing.T) {
	for _, err := range []error{ErrOwnership, ErrReadback} {
		s, f := sessionFixture(t, 0)
		nearEnd(s, f)
		end := playbackSample(s, 11)
		f.read = func(context.Context) (Reading, error) { return end, err }
		s.poll(s.view.Generation, func() time.Time { return time.Unix(11, 0) })
		sampleAt(s, f, 12, end)
		if len(f.calls) != 2 || (err == ErrOwnership && s.view.Device != "") ||
			(err == ErrReadback && s.view.State != Failed) {
			t.Fatal(err, s.view, f.calls)
		}
	}
}

func TestSessionBoseZeroDuration(t *testing.T) {
	const uri = "http://music/22$@524920"
	for _, device := range []string{"ST10", "Wireless Link"} {
		t.Run(device, func(t *testing.T) {
			folder := sessionFolder()
			for _, name := range []string{"e", "22$@524920", "g"} {
				folder.Entries = append(folder.Entries, Entry{Track: &Item{
					StreamURL: "http://music/" + name, MimeType: "audio/mpeg", DurationSec: 82,
				}})
			}
			s, f := NewSessionWithSource(rand.NewPCG(42, 17)), &testRenderer{}
			s.manual = true
			sessionOK(t, s.Select(t.Context(), device, f, folder, 5))
			sessionOK(t, s.Play(t.Context()))
			gen := s.Snapshot().Generation
			for _, sec := range []int{78, 80, 82, 84} {
				r := Reading{"UPNP", uri, "PLAYING", "OK", sec, 0}
				if sec >= 82 {
					r.State, r.Position = "STOPPED", 82
				} else if device == "Wireless Link" {
					// Also exercise a duration that drops to zero only at STOPPED.
					r.Duration = 82
				}
				f.current = r
				sampleAt(s, f, sec, r)
				t.Logf("t=%ds renderer=%+v generation=%d owned=%t index=%d state=%s writes=%v",
					sec, r, s.view.Generation, s.owned, s.view.Index, s.view.State, f.calls)
				if sec < 84 && len(f.calls) != 2 {
					t.Fatal("advanced without confirmation")
				}
			}
			s.poll(gen, time.Now)
			if s.view.Index != 6 || s.view.State != Playing || !s.owned ||
				!slices.Equal(f.calls, []string{uri, "play", "http://music/g", "play"}) {
				t.Fatal(s.view, f.calls)
			}
		})
	}
}

func TestSessionCatalogEndGuards(t *testing.T) {
	for _, change := range []func(*Reading){
		func(r *Reading) { r.Duration = -1 },
		func(r *Reading) { r.Duration, r.Position = 11, 11 },
		func(r *Reading) { r.Position = 9 },
		func(r *Reading) { r.URI = "" },
		func(r *Reading) { r.URI = "http://music/other" },
		func(r *Reading) { r.Source = "AUX" },
		func(r *Reading) { r.Status = "ERROR_OCCURRED" },
		func(r *Reading) { r.State = "PAUSED_PLAYBACK" },
	} {
		s, f := sessionFixture(t, 0)
		s.view.Tracks[0].DurationSec = 10
		for sec := 8; sec <= 11; sec++ {
			r := playbackSample(s, sec)
			if sec >= 10 {
				r.Duration = 0
			}
			if sec == 11 {
				change(&r)
			}
			sampleAt(s, f, sec, r)
		}
		if len(f.calls) != 2 || s.view.State == Playing {
			t.Fatal(s.view, f.calls)
		}
	}
}

func TestSessionInvalidSourceProgressAndEnd(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		for _, mode := range []RepeatMode{RepeatOff, RepeatAll, RepeatOne} {
			s, f := sessionFixture(t, 3)
			sessionOK(t, s.Modes(mode, true))
			gen := s.view.Generation
			for _, sec := range []int{7, 8, 9, 10, 11} {
				r := playbackSample(s, sec)
				if sec > 7 {
					r.Source = "INVALID_SOURCE"
				}
				f.current = r
				sampleAt(s, f, sec, r)
				if sec < 11 && (s.view.Generation != gen || s.view.State != Playing || len(f.calls) != 2) {
					t.Fatal(sec, s.view, f.calls)
				}
			}
			s.poll(gen, time.Now)
			want := s.order[1]
			if mode == RepeatOne {
				want = 3
			}
			if s.view.Index != want || len(f.calls) != 4 || f.calls[2] != s.view.Tracks[want].StreamURL {
				t.Fatal(mode, s.view, f.calls)
			}
		}
	})
}

func TestSessionInvalidSourceBounded(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		for _, uri := range []string{"", "NOT_IMPLEMENTED", "http://invalidHost.com/invalidUri.mp3", "http://music/b"} {
			s, f := sessionFixture(t, 1)
			f.current = Reading{"INVALID_SOURCE", uri, "PLAYING", "OK", 0, 10}
			reads := 0
			var stalled func(context.Context) (Reading, error)
			stalled = func(context.Context) (Reading, error) {
				reads++
				f.read = stalled
				return f.current, nil
			}
			f.read = stalled
			s.poll(s.view.Generation, time.Now)
			s.poll(s.view.Generation, time.Now)
			if reads != 3 || s.view.State != Failed || s.view.Index != 1 || len(s.view.Tracks) != 4 || len(f.calls) != 2 {
				t.Fatal(reads, s.view, f.calls)
			}
		}
	})
}

func TestSessionInvalidSourceRecoveryAndFences(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s, f := sessionFixture(t, 0)
		gen := s.view.Generation
		f.current = Reading{"INVALID_SOURCE", s.lastURI, "PLAYING", "OK", 3, 10}
		f.read = func(context.Context) (Reading, error) {
			f.read = func(context.Context) (Reading, error) {
				r := f.current
				r.Position = 2
				return r, nil
			}
			return Reading{"INVALID_SOURCE", "NOT_IMPLEMENTED", "TRANSITIONING", "OK", -1, -1}, nil
		}
		s.poll(gen, time.Now)
		if s.view.State != Playing || s.view.Generation != gen || len(f.calls) != 2 {
			t.Fatal(s.view, f.calls)
		}
		cmd := Command{Device: "ST10", Epoch: 1, Generation: gen, Action: "next"}
		if !errors.Is(s.Apply(t.Context(), cmd), ErrStaleCommand) {
			t.Fatal("accepted a different device epoch")
		}
		f.current.Source = "AUX"
		s.poll(gen, time.Now)
		if s.view.Device != "" || len(f.calls) != 2 {
			t.Fatal(s.view, f.calls)
		}
	})
}

func TestSessionInvalidSourceManualCommands(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		for _, action := range []string{"pause", "stop"} {
			s, f := sessionFixture(t, 0)
			f.current.Source = "INVALID_SOURCE"
			f.current.Position = 1
			var advancing func(context.Context) (Reading, error)
			advancing = func(context.Context) (Reading, error) {
				if f.current.State == "PLAYING" {
					f.current.Position++
					f.read = advancing
				}
				return f.current, nil
			}
			f.read = advancing
			cmd := Command{Device: "ST10", Action: action, Generation: s.view.Generation}
			sessionOK(t, s.Apply(t.Context(), cmd))
			if !errors.Is(s.Apply(t.Context(), cmd), ErrStaleCommand) {
				t.Fatal("duplicate command accepted")
			}
			s.poll(cmd.Generation, time.Now)
			s.poll(s.view.Generation, time.Now)
			want := Paused
			if action == "stop" {
				want = Stopped
			}
			if s.view.State != want || !slices.Equal(f.calls, []string{"http://music/a", "play", action}) {
				t.Fatal(action, s.view, f.calls)
			}
		}
	})
}

func TestSessionDelayedSetURIInvalidSourceAutostart(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s, f := sessionFixture(t, 0)
		old := f.current
		// The first read checks ownership before Next. The renderer then
		// returns the old URI once before exposing the new running clock.
		f.read = func(context.Context) (Reading, error) {
			f.read = func(context.Context) (Reading, error) {
				f.current.Source = "INVALID_SOURCE"
				f.current.State = "PLAYING"
				f.current.Position = 2
				f.read = func(context.Context) (Reading, error) {
					first := f.current
					first.Position = 1
					return first, nil
				}
				return old, nil
			}
			return old, nil
		}
		sessionOK(t, s.Next(t.Context()))
		if s.view.State != Playing || s.view.Index != 1 ||
			!slices.Equal(f.calls, []string{"http://music/a", "play", "http://music/b"}) {
			t.Fatal(s.view, f.calls)
		}
	})
}

func TestSessionSourceRaceBeforePause(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		for _, tc := range []struct {
			sources []string
			want    error
		}{
			{[]string{"AUX", "UPNP", "UPNP"}, nil},
			{[]string{"AUX", "UPNP", "AUX"}, ErrReadback},
			{[]string{"AUX", "AUX"}, ErrOwnership},
			{[]string{"INVALID_SOURCE", "INVALID_SOURCE", "INVALID_SOURCE"}, ErrReadback},
		} {
			s, f := sessionFixture(t, 1)
			reads := 0
			var read func(context.Context) (Reading, error)
			read = func(context.Context) (Reading, error) {
				if len(f.calls) != 2 {
					t.Fatal("write during stabilization", tc.sources, f.calls)
				}
				r := f.current
				r.Source = tc.sources[reads]
				if r.Source == "INVALID_SOURCE" {
					r.URI = "http://invalidHost.com/invalidUri.mp3"
				}
				reads++
				if reads < len(tc.sources) {
					f.read = read
				}
				return r, nil
			}
			f.read = read
			cmd := Command{Device: "ST10", Action: "pause", Generation: s.view.Generation}
			err := s.Apply(t.Context(), cmd)
			if !errors.Is(err, tc.want) || reads != len(tc.sources) {
				t.Fatal(tc.sources, reads, err)
			}
			if tc.want == nil {
				if s.view.State != Paused || len(f.calls) != 3 || f.calls[2] != "pause" {
					t.Fatal(s.view, f.calls)
				}
				continue
			}
			if len(f.calls) != 2 || (tc.want == ErrOwnership && s.view.Device != "") ||
				(tc.want == ErrReadback && (s.view.State != Failed || s.view.Index != 1 || len(s.view.Tracks) != 4)) {
				t.Fatal(tc.sources, s.view, f.calls)
			}
		}
	})
}

func TestFailedTakeoverGeneration(t *testing.T) {
	s, f := sessionFixture(t, 0)
	for _, state := range []PlaybackState{Playing, Paused, Stopped} {
		s.view.State = state
		if _, ok := s.FailedSnapshot(); ok {
			t.Fatalf("unexpected takeover candidate: %s", state)
		}
	}
	s.fail(ErrReadback)
	v, ok := s.FailedSnapshot()
	if !ok || v.LastError == "" {
		t.Fatal("missing failure diagnostic")
	}
	calls := len(f.calls)
	s.SourceChanged(v.Generation - 1)
	if s.Snapshot().State != Failed {
		t.Fatal("stale event released failure")
	}
	s.SourceChanged(v.Generation)
	got := s.Snapshot()
	if got.Device != "" || got.Index != -1 || got.LastError != v.LastError ||
		got.Generation != v.Generation+1 || len(f.calls) != calls {
		t.Fatalf("unsafe release: %+v", got)
	}
	sessionOK(t, s.Select(t.Context(), v.Device, f, sessionFolder(), 1))
	s.SourceChanged(v.Generation)
	if s.Snapshot().Index != 1 {
		t.Fatal("delayed takeover released new selection")
	}
}

func TestDelayedFailedTakeoverAfterStop(t *testing.T) {
	s, f := sessionFixture(t, 0)
	s.fail(ErrReadback)
	v, ok := s.FailedSnapshot()
	if !ok {
		t.Fatal("expected failure")
	}
	sessionOK(t, s.Stop(t.Context()))
	calls := len(f.calls)
	s.SourceChangedIf(v.Generation, func() bool {
		t.Fatal("stale generation reached event validation")
		return true
	})
	if _, failed := s.FailedSnapshot(); failed || s.Snapshot().Index != 0 || len(f.calls) != calls {
		t.Fatal("delayed source change overrode Stop")
	}
}
