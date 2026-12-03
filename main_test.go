package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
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
	if got := res.Header().Get("Access-Control-Allow-Headers"); got != "Content-Type, X-API-Key" {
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
