package client

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestAVTransportControlURL(t *testing.T) {
	tests := []struct {
		name string
		host string
		want string
	}{
		{name: "host only", host: "192.0.2.10", want: "http://192.0.2.10:8091/AVTransport/Control"},
		{name: "host with api port", host: "http://192.0.2.10:8090", want: "http://192.0.2.10:8091/AVTransport/Control"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c := NewClientFromHost(tt.host)

			got, err := c.avTransportControlURL()
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}

			if got != tt.want {
				t.Errorf("control URL = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestPlayURLViaUPnPRejectsHTTPS(t *testing.T) {
	called := false

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		called = true
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	c := NewClientFromHost("192.0.2.10")
	c.avTransportURLOverride = server.URL

	// The speaker rejects https:// URIs, so we should fail fast without even
	// contacting it, with a message that names the constraint.
	err := c.PlayURLViaUPnP("https://example.com/clip.mp3")
	if err == nil {
		t.Fatal("expected an error for an https:// URL")
	}

	if !strings.Contains(err.Error(), "http://") {
		t.Errorf("error should explain the http:// requirement, got: %v", err)
	}

	if called {
		t.Error("no SOAP request should be sent for an https:// URL")
	}
}

func TestPlayURLViaUPnP(t *testing.T) {
	type capture struct {
		path        string
		soapAction  string
		contentType string
		body        string
	}

	var calls []capture

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		calls = append(calls, capture{
			path:        r.URL.Path,
			soapAction:  r.Header.Get("SOAPAction"),
			contentType: r.Header.Get("Content-Type"),
			body:        string(b),
		})
		_, action, _ := strings.Cut(r.Header.Get("SOAPAction"), "#")
		_, _ = io.WriteString(w, avReply(strings.TrimSuffix(action, `"`), ""))
	}))
	defer server.Close()

	c := NewClientFromHost("192.0.2.10")
	c.avTransportURLOverride = server.URL // route SOAP at the test server

	mediaURL := "http://192.0.2.99/tts/hello.mp3?a=1&b=2"
	if err := c.PlayURLViaUPnP(mediaURL); err != nil {
		t.Fatalf("PlayURLViaUPnP: %v", err)
	}

	// Two SOAP actions in order: SetAVTransportURI then Play.
	if len(calls) != 2 {
		t.Fatalf("expected 2 SOAP calls, got %d", len(calls))
	}

	set, play := calls[0], calls[1]

	if !strings.Contains(set.soapAction, "AVTransport:1#SetAVTransportURI") {
		t.Errorf("first SOAPAction = %q, want SetAVTransportURI", set.soapAction)
	}

	if !strings.Contains(play.soapAction, "AVTransport:1#Play") {
		t.Errorf("second SOAPAction = %q, want Play", play.soapAction)
	}

	if !strings.HasPrefix(set.contentType, "text/xml") {
		t.Errorf("Content-Type = %q, want text/xml", set.contentType)
	}

	// The media URL must be XML-escaped inside <CurrentURI> (the & becomes &amp;).
	if !strings.Contains(set.body, "http://192.0.2.99/tts/hello.mp3?a=1&amp;b=2") {
		t.Errorf("SetAVTransportURI body missing escaped media URL, got: %s", set.body)
	}

	if strings.Contains(set.body, "a=1&b=2") {
		t.Errorf("media URL was not XML-escaped in the body: %s", set.body)
	}
}

func avReply(action, payload string) string {
	return fmt.Sprintf(soapEnvelope, `<u:`+action+`Response xmlns:u="`+avTransportServiceType+`">`+
		payload+"</u:"+action+"Response>")
}

func TestAVTransportActions(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, suffix, _ := strings.Cut(r.Header.Get("SOAPAction"), "#")
		action := strings.TrimSuffix(suffix, `"`)
		body, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(body), "<InstanceID>0</InstanceID>") || !strings.Contains(string(body), "<u:"+action+" ") {
			t.Errorf("bad %s request %s", action, body)
		}
		var payload string
		switch action {
		case "GetTransportInfo":
			payload = "<CurrentTransportState>PLAYING</CurrentTransportState><CurrentTransportStatus>OK</CurrentTransportStatus><CurrentSpeed>1</CurrentSpeed>"
		case "GetPositionInfo":
			payload = "<TrackURI>http://m/a?a=1&amp;b=2</TrackURI><RelTime>0:00:02</RelTime><TrackDuration>NOT_IMPLEMENTED</TrackDuration>"
		case "GetCurrentTransportActions":
			payload = "<Actions>Play, Seek,Stop</Actions>"
		case "Seek":
			if !strings.Contains(string(body), "<Unit>REL_TIME</Unit><Target>01:01:01</Target>") {
				t.Errorf("bad seek %s", body)
			}
		case "Pause", "Stop":
		default:
			t.Errorf("unexpected action %q", action)
		}
		_, _ = io.WriteString(w, avReply(action, payload))
	}))
	defer server.Close()
	c := NewClientFromHost("192.0.2.10")
	c.avTransportURLOverride = server.URL
	ctx := context.Background()
	info, err := c.GetTransportInfo(ctx)
	if err != nil || info.State != "PLAYING" || info.Status != "OK" || info.Speed != "1" {
		t.Fatalf("transport %+v %v", info, err)
	}
	pos, err := c.GetPositionInfo(ctx)
	if err != nil || pos.TrackURI != "http://m/a?a=1&b=2" || pos.RelTime != "0:00:02" || pos.TrackDuration != "NOT_IMPLEMENTED" {
		t.Fatalf("position %+v %v", pos, err)
	}
	for _, err := range []error{c.AVTransportPause(ctx), c.AVTransportSeek(ctx, 3661), c.AVTransportStop(ctx)} {
		if err != nil {
			t.Fatal(err)
		}
	}
}

func TestAVTransportBadReplies(t *testing.T) {
	fault := fmt.Sprintf(soapEnvelope, `<s:Fault><faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring>
<detail><UPnPError><errorCode>710</errorCode><errorDescription>Unsupported</errorDescription></UPnPError></detail></s:Fault>`)
	for _, tc := range []struct {
		status int
		body   string
	}{
		{200, ""}, {200, "<broken"}, {200, avReply("Stop", "")},
		{200, avReply("Pause", "<unexpected/>")}, {503, avReply("Pause", "")},
		{500, fault}, {200, fault}, {200, strings.Repeat("x", 1<<20+1)},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = io.WriteString(w, tc.body)
		}))
		c := NewClientFromHost("192.0.2.10")
		c.avTransportURLOverride = server.URL
		err := c.AVTransportPause(context.Background())
		server.Close()
		if err == nil {
			t.Errorf("accepted unexpected reply HTTP %d", tc.status)
		}
		var f *AVTransportFault
		if tc.body == fault && (!errors.As(err, &f) || f.UPnPCode != 710 || f.Description != "Unsupported" || f.HTTPStatus != tc.status || f.Action != "Pause") {
			t.Errorf("fault details lost: %v", err)
		}
	}
}

func TestAVTransportContextAndUnsupportedSeek(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.Header.Get("SOAPAction"), "#GetCurrentTransportActions") {
			_, _ = io.WriteString(w, avReply("GetCurrentTransportActions", "<Actions>Play,Stop</Actions>"))
			return
		}
		if !strings.Contains(r.Header.Get("SOAPAction"), "#Play") {
			t.Errorf("unexpected request %s", r.Header.Get("SOAPAction"))
		}
		_, _ = io.Copy(io.Discard, r.Body)
		select {
		case <-r.Context().Done():
		case <-time.After(time.Second):
		}
	}))
	defer server.Close()
	c := NewClientFromHost("192.0.2.10")
	c.avTransportURLOverride = server.URL
	if c.AVTransportSeek(context.Background(), 1) == nil {
		t.Fatal("unsupported Seek succeeded")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := c.AVTransportPlayContext(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel: %v", err)
	}
	ctx, cancel = context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := c.AVTransportPlayContext(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timeout: %v", err)
	}
}

func TestAVTransportClearedURI(t *testing.T) {
	for _, payload := range []string{"<TrackURI/>", "<Track>0</Track>", "<TrackURI/><TrackURI>other</TrackURI>"} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.WriteString(w, avReply("GetPositionInfo", payload))
		}))
		c := NewClientFromHost("192.0.2.10")
		c.avTransportURLOverride = server.URL
		pos, err := c.GetPositionInfo(t.Context())
		server.Close()
		if (err == nil) != (payload == "<TrackURI/>") || pos.TrackURI != "" {
			t.Fatal(payload, pos, err)
		}
	}
}

func TestAVTransportContradictoryEvidence(t *testing.T) {
	for _, tc := range []struct{ action, payload string }{
		{"GetPositionInfo", "<TrackURI/><RelTime>0:00:00</RelTime><RelTime>0:00:10</RelTime>"},
		{"GetPositionInfo", "<TrackURI/><TrackDuration>0:00:11</TrackDuration><TrackDuration>0:00:10</TrackDuration>"},
		{"GetTransportInfo", "<CurrentTransportState>PLAYING</CurrentTransportState><CurrentTransportState>STOPPED</CurrentTransportState><CurrentTransportStatus>OK</CurrentTransportStatus>"},
		{"GetTransportInfo", "<CurrentTransportState>STOPPED</CurrentTransportState><CurrentTransportStatus>ERROR_OCCURRED</CurrentTransportStatus><CurrentTransportStatus>OK</CurrentTransportStatus>"},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.WriteString(w, avReply(tc.action, tc.payload))
		}))
		c := NewClientFromHost("192.0.2.10")
		c.avTransportURLOverride = server.URL
		var err error
		if tc.action == "GetPositionInfo" {
			_, err = c.GetPositionInfo(t.Context())
		} else {
			_, err = c.GetTransportInfo(t.Context())
		}
		server.Close()
		if err == nil {
			t.Fatal("accepted contradictory evidence", tc.payload)
		}
	}
}
