package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

const (
	defaultHost     = "127.0.0.1"
	defaultPort     = "8765"
	defaultMaxBytes = 25 << 20
	ffmpegTimeout   = 2 * time.Minute
	backendTimeout  = 10 * time.Minute
	apiKey          = "9a2d3085f3831e75f4b8876f7a3a1d418a19ee4dea74a2e6141b4a8c85732707"
)

var allowedOrigins = map[string]struct{}{
	"chrome-extension://cedpkljacgmifoeokaddbogbfmaamkal": {},
}

type Transcriber interface {
	Transcribe(ctx context.Context, wavPath string) (string, error)
	Close() error
}

type gigaAMTranscriber struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout *bufio.Reader
	mu     sync.Mutex
}

func newGigaAMTranscriber() (*gigaAMTranscriber, error) {
	model := getenv("GIGAAM_MODEL", "gigaam-v3-e2e-ctc")
	var cmd *exec.Cmd
	if worker := os.Getenv("GIGAAM_WORKER"); worker != "" {
		cmd = exec.Command(worker, model)
	} else {
		python := getenv("GIGAAM_PYTHON", "python3")
		script := getenv("GIGAAM_SCRIPT", "transcriber.py")
		cmd = exec.Command(python, script, model)
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		return nil, err
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		stdin.Close()
		stdout.Close()
		return nil, fmt.Errorf("start GigaAM worker: %w", err)
	}

	t := &gigaAMTranscriber{cmd: cmd, stdin: stdin, stdout: bufio.NewReader(stdout)}
	line, err := t.readLine()
	if err != nil {
		t.Close()
		return nil, fmt.Errorf("start GigaAM worker: %w", err)
	}
	var ready map[string]any
	if err := json.Unmarshal(line, &ready); err != nil {
		t.Close()
		return nil, fmt.Errorf("invalid GigaAM worker response: %w", err)
	}
	if ready["ready"] != true {
		t.Close()
		return nil, fmt.Errorf("GigaAM worker failed to load: %v", ready["error"])
	}
	return t, nil
}

func (t *gigaAMTranscriber) readLine() ([]byte, error) {
	line, err := t.stdout.ReadBytes('\n')
	if err != nil {
		return nil, err
	}
	return bytes.TrimSpace(line), nil
}

func (t *gigaAMTranscriber) Transcribe(ctx context.Context, wavPath string) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()

	request, err := json.Marshal(map[string]string{"path": wavPath})
	if err != nil {
		return "", err
	}
	request = append(request, '\n')
	if _, err := t.stdin.Write(request); err != nil {
		return "", fmt.Errorf("send request to GigaAM worker: %w", err)
	}

	done := make(chan struct {
		line []byte
		err  error
	}, 1)
	go func() {
		line, err := t.readLine()
		done <- struct {
			line []byte
			err  error
		}{line, err}
	}()

	select {
	case <-ctx.Done():
		t.stdin.Close()
		if t.cmd.Process != nil {
			_ = t.cmd.Process.Kill()
		}
		return "", ctx.Err()
	case result := <-done:
		if result.err != nil {
			return "", fmt.Errorf("read GigaAM worker response: %w", result.err)
		}
		var payload map[string]string
		if err := json.Unmarshal(result.line, &payload); err != nil {
			return "", fmt.Errorf("invalid GigaAM worker response: %w", err)
		}
		if payload["error"] != "" {
			return "", errors.New(payload["error"])
		}
		return payload["text"], nil
	}
}

func (t *gigaAMTranscriber) Close() error {
	t.stdin.Close()
	if t.cmd.Process != nil {
		_ = t.cmd.Process.Kill()
	}
	_, err := t.cmd.Process.Wait()
	return err
}

type server struct {
	transcriber Transcriber
	maxBytes    int64
}

func (s *server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", s.health)
	mux.HandleFunc("/transcribe", s.transcribe)
	return s.withCORS(mux)
}

func (s *server) withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" {
			if _, allowed := allowedOrigins[origin]; !allowed {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "origin is not allowed"})
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Methods", "POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-API-Key")
		}

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *server) health(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *server) transcribe(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-API-Key")), []byte(apiKey)) != 1 {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid API key"})
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, s.maxBytes)
	audio, err := os.CreateTemp("", "telegram-voice-*")
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "cannot create temporary input"})
		return
	}
	audioPath := audio.Name()
	defer os.Remove(audioPath)
	defer audio.Close()

	if _, err := io.Copy(audio, r.Body); err != nil {
		var maxError *http.MaxBytesError
		if errors.As(err, &maxError) {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "audio is too large"})
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "cannot read audio"})
		return
	}
	if _, err := audio.Seek(0, io.SeekStart); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "cannot prepare audio"})
		return
	}

	wavFile, err := os.CreateTemp("", "telegram-voice-*.wav")
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "cannot create temporary output"})
		return
	}
	wavPath := wavFile.Name()
	wavFile.Close()
	defer os.Remove(wavPath)

	ctx, cancel := context.WithTimeout(r.Context(), ffmpegTimeout)
	defer cancel()
	if err := convertToWav(ctx, audioPath, wavPath); err != nil {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": err.Error()})
		return
	}

	ctx, cancel = context.WithTimeout(r.Context(), backendTimeout)
	defer cancel()
	text, err := s.transcriber.Transcribe(ctx, wavPath)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"text": text})
}

func convertToWav(ctx context.Context, inputPath, outputPath string) error {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		return errors.New("ffmpeg is not installed or not in PATH")
	}

	cmd := exec.CommandContext(ctx,
		"ffmpeg", "-y", "-v", "error",
		"-i", inputPath,
		"-vn", "-ac", "1", "-ar", "16000",
		"-f", "wav", outputPath,
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return errors.New("audio conversion timed out")
		}
		message := strings.TrimSpace(stderr.String())
		if message == "" {
			message = err.Error()
		}
		return fmt.Errorf("audio conversion failed: %s", message)
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func getenv(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func main() {
	host := getenv("HOST", defaultHost)
	port := getenv("PORT", defaultPort)

	transcriber, err := newGigaAMTranscriber()
	if err != nil {
		log.Fatalf("Cannot initialize GigaAM: %v", err)
	}
	defer transcriber.Close()

	s := &server{transcriber: transcriber, maxBytes: defaultMaxBytes}
	httpServer := &http.Server{
		Addr:              net.JoinHostPort(host, port),
		Handler:           s.routes(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	log.Printf("Telegram Voice Transcriber is listening on http://%s", httpServer.Addr)
	if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
