package dlna

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"time"
)

type testRenderer struct {
	calls []string
	fault string
	read  func(context.Context) (Reading, error)
}

func (f *testRenderer) call(ctx context.Context, action string) error {
	if _, ok := ctx.Deadline(); !ok {
		return errors.New("unbounded call")
	}
	f.calls = append(f.calls, action)
	if action == f.fault {
		return errors.New("SOAP fault")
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
	return f.read(ctx)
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
	s, f := NewSession(), &testRenderer{}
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

func TestSessionUnconfirmedStopStillRequiresRelease(t *testing.T) {
	s, f := sessionFixture(t, 0)
	sampleAt(s, f, 10, playbackSample(s, 10))
	other := &testRenderer{}
	sessionOK(t, s.Select(t.Context(), "WLA", other, sessionFolder(), 0))
	if !slices.Equal(f.calls, []string{"http://music/a", "play", "stop"}) || len(other.calls) != 0 {
		t.Fatal(f.calls, other.calls)
	}
	sessionOK(t, s.Play(t.Context()))
	if !slices.Equal(other.calls, []string{"http://music/a", "play"}) {
		t.Fatal(other.calls)
	}
}

func TestSessionSourceChangedWhilePaused(t *testing.T) {
	s, f := sessionFixture(t, 0)
	sessionOK(t, s.Pause(t.Context()))
	r := playbackSample(s, 1)
	r.Source = "AUX"
	r.State = "PAUSED_PLAYBACK"
	f.read = func(context.Context) (Reading, error) { return r, nil }
	if s.Play(t.Context()) == nil || s.Snapshot().Device != "" || len(f.calls) != 3 {
		t.Fatal("resumed foreign source", f.calls)
	}
}
