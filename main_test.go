package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type fakeTranscriber struct {
	text string
	err  error
}

func (f *fakeTranscriber) Transcribe(context.Context, string) (string, error) {
	return f.text, f.err
}

func (f *fakeTranscriber) Close() error {
	return nil
}

type trackedTranscriber struct {
	closeCount *atomic.Int32
}

func (t *trackedTranscriber) Transcribe(context.Context, string) (string, error) {
	return "recognized", nil
}

func (t *trackedTranscriber) Close() error {
	t.closeCount.Add(1)
	return nil
}

func TestAutoSleepingTranscriberUnloadsAndReloads(t *testing.T) {
	var closeCount atomic.Int32
	var factoryCalls atomic.Int32
	factory := func() (Transcriber, error) {
		factoryCalls.Add(1)
		return &trackedTranscriber{closeCount: &closeCount}, nil
	}
	transcriber := newAutoSleepingTranscriber(
		&trackedTranscriber{closeCount: &closeCount},
		factory,
		20*time.Millisecond,
	)
	defer transcriber.Close()

	if _, err := transcriber.Transcribe(context.Background(), "first.wav"); err != nil {
		t.Fatal(err)
	}

	deadline := time.Now().Add(time.Second)
	for closeCount.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if got := closeCount.Load(); got != 1 {
		t.Fatalf("close count after idle = %d, want 1", got)
	}

	text, err := transcriber.Transcribe(context.Background(), "second.wav")
	if err != nil {
		t.Fatal(err)
	}
	if text != "recognized" {
		t.Fatalf("transcription = %q, want recognized", text)
	}
	if got := factoryCalls.Load(); got != 1 {
		t.Fatalf("factory calls after reload = %d, want 1", got)
	}
}

func TestHealth(t *testing.T) {
	s := &server{transcriber: &fakeTranscriber{}, maxBytes: defaultMaxBytes}
	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	res := httptest.NewRecorder()

	s.routes().ServeHTTP(res, req)

	if res.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", res.Code, http.StatusOK)
	}
	if !strings.Contains(res.Body.String(), `"status":"ok"`) {
		t.Fatalf("unexpected body: %s", res.Body.String())
	}
}

func TestCORSAllowsConfiguredChromeExtension(t *testing.T) {
	s := &server{transcriber: &fakeTranscriber{}, maxBytes: defaultMaxBytes}
	req := httptest.NewRequest(http.MethodOptions, "/transcribe", nil)
	req.Header.Set("Origin", "chrome-extension://cedpkljacgmifoeokaddbogbfmaamkal")
	res := httptest.NewRecorder()

	s.routes().ServeHTTP(res, req)

	if res.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want %d", res.Code, http.StatusNoContent)
	}
	if got := res.Header().Get("Access-Control-Allow-Origin"); got != "chrome-extension://cedpkljacgmifoeokaddbogbfmaamkal" {
		t.Fatalf("allow-origin = %q", got)
	}
	if got := res.Header().Get("Access-Control-Allow-Headers"); got != "Content-Type, X-API-Key, X-Extension-Version" {
		t.Fatalf("allow-headers = %q", got)
	}
}

func TestTranscribeRequiresAPIKey(t *testing.T) {
	s := &server{transcriber: &fakeTranscriber{}, maxBytes: defaultMaxBytes}
	req := httptest.NewRequest(http.MethodPost, "/transcribe", strings.NewReader("audio"))
	res := httptest.NewRecorder()

	s.routes().ServeHTTP(res, req)

	if res.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want %d", res.Code, http.StatusUnauthorized)
	}
}

func TestCORSRejectsUnlistedOrigin(t *testing.T) {
	s := &server{transcriber: &fakeTranscriber{}, maxBytes: defaultMaxBytes}
	req := httptest.NewRequest(http.MethodOptions, "/transcribe", nil)
	req.Header.Set("Origin", "chrome-extension://unlisted")
	res := httptest.NewRecorder()

	s.routes().ServeHTTP(res, req)

	if res.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want %d", res.Code, http.StatusForbidden)
	}
}

func TestConvertToWavRequiresFFmpeg(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err == nil {
		t.Skip("ffmpeg is available")
	}

	input, err := os.CreateTemp("", "voice-input-*")
	if err != nil {
		t.Fatal(err)
	}
	inputPath := input.Name()
	input.Close()
	defer os.Remove(inputPath)

	outputPath := inputPath + ".wav"
	defer os.Remove(outputPath)

	ctx := context.Background()
	err = convertToWav(ctx, inputPath, outputPath)
	if !strings.Contains(err.Error(), "ffmpeg") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestHasMediaSignature(t *testing.T) {
	tests := []struct {
		name string
		data []byte
		want bool
	}{
		{name: "Ogg audio", data: []byte("OggS"), want: true},
		{name: "WebM", data: []byte{0x1a, 0x45, 0xdf, 0xa3}, want: true},
		{name: "plain text", data: []byte("error response"), want: false},
		{name: "short input", data: []byte{0x4f, 0x67, 0x67}, want: false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := hasMediaSignature(test.data); got != test.want {
				t.Fatalf("hasMediaSignature(%x) = %t, want %t", test.data, got, test.want)
			}
		})
	}
}

func TestInspectAudioInputAfterWrite(t *testing.T) {
	input, err := os.CreateTemp(t.TempDir(), "voice-input-*")
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	if _, err := input.Write([]byte("OggS\x00audio")); err != nil {
		t.Fatal(err)
	}

	prefix, contentType, hasSignature, err := inspectAudioInput(input)
	if err != nil {
		t.Fatal(err)
	}
	if !hasSignature {
		t.Fatalf("inspectAudioInput rejected written media prefix %q", prefix)
	}
	if contentType == "" {
		t.Fatal("inspectAudioInput returned empty content type")
	}
}
