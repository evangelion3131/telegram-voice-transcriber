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
	"sync/atomic"
	"time"
)

const (
	defaultHost       = "127.0.0.1"
	defaultPort       = "8765"
	defaultMaxBytes   = 25 << 20
	ffmpegTimeout     = 2 * time.Minute
	backendTimeout    = 10 * time.Minute
	modelIdleTimeout  = 5 * time.Minute
	workerStopTimeout = 5 * time.Second
	apiKey            = "9a2d3085f3831e75f4b8876f7a3a1d418a19ee4dea74a2e6141b4a8c85732707"
)

var releaseTag = "dev"
var cudaRuntimeSHA256 = ""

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
	model := getenv("GIGAAM_MODEL", "gigaam-v4-e2e-ctc")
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
	cmd.Stderr = log.Writer()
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
	if t.stdin != nil {
		if err := t.stdin.Close(); err != nil {
			log.Printf("close GigaAM worker input: %v", err)
		}
	}
	if t.cmd == nil || t.cmd.Process == nil {
		return nil
	}

	done := make(chan error, 1)
	go func() {
		done <- t.cmd.Wait()
	}()
	timer := time.NewTimer(workerStopTimeout)
	defer timer.Stop()

	select {
	case err := <-done:
		return err
	case <-timer.C:
		killErr := t.cmd.Process.Kill()
		if killErr != nil && !errors.Is(killErr, os.ErrProcessDone) {
			return fmt.Errorf("stop GigaAM worker: %w", killErr)
		}
		waitErr := <-done
		var exitErr *exec.ExitError
		if waitErr != nil && !errors.As(waitErr, &exitErr) {
			return waitErr
		}
		return nil
	}
}

type autoSleepingTranscriber struct {
	mu              sync.Mutex
	current         Transcriber
	factory         func() (Transcriber, error)
	idleTimeout     time.Duration
	idleTimer       *time.Timer
	timerGeneration uint64
	closed          bool
}

func newAutoSleepingTranscriber(
	initial Transcriber,
	factory func() (Transcriber, error),
	idleTimeout time.Duration,
) *autoSleepingTranscriber {
	transcriber := &autoSleepingTranscriber{
		current:     initial,
		factory:     factory,
		idleTimeout: idleTimeout,
	}
	transcriber.mu.Lock()
	transcriber.scheduleIdleTimerLocked()
	transcriber.mu.Unlock()
	log.Printf("GigaAM autosleep enabled idle_timeout=%s", idleTimeout)
	return transcriber
}

func (t *autoSleepingTranscriber) stopIdleTimerLocked() {
	t.timerGeneration++
	if t.idleTimer != nil {
		t.idleTimer.Stop()
		t.idleTimer = nil
	}
}

func (t *autoSleepingTranscriber) scheduleIdleTimerLocked() {
	t.stopIdleTimerLocked()
	generation := t.timerGeneration
	t.idleTimer = time.AfterFunc(t.idleTimeout, func() {
		t.unloadIfIdle(generation)
	})
}

func (t *autoSleepingTranscriber) unloadIfIdle(generation uint64) {
	t.mu.Lock()
	defer t.mu.Unlock()

	if t.closed || generation != t.timerGeneration || t.current == nil {
		return
	}
	closeErr := t.current.Close()
	var exitErr *exec.ExitError
	if closeErr != nil && !errors.As(closeErr, &exitErr) {
		log.Printf("GigaAM autosleep failed to stop worker: %v", closeErr)
		t.scheduleIdleTimerLocked()
		return
	}

	t.current = nil
	t.idleTimer = nil
	if closeErr != nil {
		log.Printf("GigaAM worker exited while unloading: %v", closeErr)
	}
	log.Printf("GigaAM model unloaded after %s of inactivity", t.idleTimeout)
}

func (t *autoSleepingTranscriber) Transcribe(ctx context.Context, wavPath string) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()

	if t.closed {
		return "", errors.New("transcriber is closed")
	}
	t.stopIdleTimerLocked()
	if t.current == nil {
		transcriber, err := t.factory()
		if err != nil {
			return "", fmt.Errorf("reload GigaAM worker: %w", err)
		}
		t.current = transcriber
		log.Printf("GigaAM worker reloaded after idle")
	}

	text, err := t.current.Transcribe(ctx, wavPath)
	t.scheduleIdleTimerLocked()
	return text, err
}

func (t *autoSleepingTranscriber) Close() error {
	t.mu.Lock()
	defer t.mu.Unlock()

	if t.closed {
		return nil
	}
	t.closed = true
	t.stopIdleTimerLocked()
	if t.current == nil {
		return nil
	}

	current := t.current
	t.current = nil
	return current.Close()
}

type server struct {
	transcriber     Transcriber
	maxBytes        int64
	requestSequence atomic.Uint64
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
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-API-Key, X-Extension-Version")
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
	requestID := s.requestSequence.Add(1)
	if r.Method != http.MethodPost {
		log.Printf("transcribe request=%d event=rejected reason=method method=%s", requestID, r.Method)
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-API-Key")), []byte(apiKey)) != 1 {
		log.Printf("transcribe request=%d event=rejected reason=api_key", requestID)
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid API key"})
		return
	}
	started := time.Now()
	log.Printf(
		"transcribe request=%d event=started content_length=%d extension_version=%q",
		requestID, r.ContentLength, r.Header.Get("X-Extension-Version"),
	)

	r.Body = http.MaxBytesReader(w, r.Body, s.maxBytes)
	audio, err := os.CreateTemp("", "telegram-voice-*")
	if err != nil {
		log.Printf("transcribe request=%d stage=create_input error=%q", requestID, err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "cannot create temporary input"})
		return
	}
	audioPath := audio.Name()
	defer os.Remove(audioPath)
	defer audio.Close()

	audioBytes, err := io.Copy(audio, r.Body)
	if err != nil {
		var maxError *http.MaxBytesError
		if errors.As(err, &maxError) {
			log.Printf("transcribe request=%d stage=read_input bytes=%d error=audio_too_large", requestID, audioBytes)
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "audio is too large"})
			return
		}
		log.Printf("transcribe request=%d stage=read_input bytes=%d error=%q", requestID, audioBytes, err)
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "cannot read audio"})
		return
	}
	prefix, contentType, mediaSignature, err := inspectAudioInput(audio)
	if err != nil {
		log.Printf("transcribe request=%d stage=inspect_input error=%q", requestID, err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "cannot inspect audio"})
		return
	}
	log.Printf(
		"transcribe request=%d event=input_received bytes=%d detected_content_type=%q media_signature=%t prefix_hex=%x",
		requestID, audioBytes, contentType, mediaSignature, prefix[:min(len(prefix), 8)],
	)
	if !mediaSignature {
		log.Printf("transcribe request=%d stage=validate_input error=unrecognized_media_signature", requestID)
		writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{
			"error": "Telegram returned data without a recognized audio signature",
		})
		return
	}
	if _, err := audio.Seek(0, io.SeekStart); err != nil {
		log.Printf("transcribe request=%d stage=prepare_input error=%q", requestID, err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "cannot prepare audio"})
		return
	}

	wavFile, err := os.CreateTemp("", "telegram-voice-*.wav")
	if err != nil {
		log.Printf("transcribe request=%d stage=create_output error=%q", requestID, err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "cannot create temporary output"})
		return
	}
	wavPath := wavFile.Name()
	wavFile.Close()
	defer os.Remove(wavPath)

	ctx, cancel := context.WithTimeout(r.Context(), ffmpegTimeout)
	defer cancel()
	stageStarted := time.Now()
	if err := convertToWav(ctx, audioPath, wavPath); err != nil {
		log.Printf("transcribe request=%d stage=conversion duration=%s error=%q", requestID, time.Since(stageStarted), err)
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("transcribe request=%d event=conversion_complete duration=%s", requestID, time.Since(stageStarted))

	ctx, cancel = context.WithTimeout(r.Context(), backendTimeout)
	defer cancel()
	stageStarted = time.Now()
	text, err := s.transcriber.Transcribe(ctx, wavPath)
	if err != nil {
		log.Printf("transcribe request=%d stage=inference duration=%s error=%q", requestID, time.Since(stageStarted), err)
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("transcribe request=%d event=completed duration=%s inference_duration=%s text_length=%d", requestID, time.Since(started), time.Since(stageStarted), len(text))
	writeJSON(w, http.StatusOK, map[string]string{"text": text})
}

func convertToWav(ctx context.Context, inputPath, outputPath string) error {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		return errors.New("ffmpeg is not installed or not in PATH")
	}

	cmd := exec.CommandContext(ctx,
		"ffmpeg", "-y", "-v", "error",
		"-i", inputPath,
		"-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000",
		"-f", "wav", outputPath,
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return errors.New("audio conversion timed out")
		}
		message := strings.TrimSpace(stderr.String())
		log.Printf("ffmpeg conversion failed exit=%q stderr=%q", err, message)
		if strings.Contains(message, "matches no streams") ||
			strings.Contains(message, "does not contain any stream") {
			return errors.New("audio conversion failed: Telegram media contains no audio stream")
		}
		if message == "" {
			message = err.Error()
		}
		return fmt.Errorf("audio conversion failed: %s", message)
	}
	return nil
}

func inspectAudioInput(audio *os.File) ([]byte, string, bool, error) {
	if _, err := audio.Seek(0, io.SeekStart); err != nil {
		return nil, "", false, err
	}
	prefix := make([]byte, 512)
	n, err := audio.Read(prefix)
	if err != nil && err != io.EOF {
		return nil, "", false, err
	}
	prefix = prefix[:n]
	return prefix, http.DetectContentType(prefix), hasMediaSignature(prefix), nil
}

func hasMediaSignature(data []byte) bool {
	if len(data) < 4 {
		return false
	}
	if bytes.HasPrefix(data, []byte("OggS")) ||
		bytes.HasPrefix(data, []byte{0x1a, 0x45, 0xdf, 0xa3}) ||
		bytes.HasPrefix(data, []byte("RIFF")) ||
		bytes.HasPrefix(data, []byte("fLaC")) ||
		bytes.HasPrefix(data, []byte("ID3")) {
		return true
	}
	if len(data) >= 8 && bytes.Equal(data[4:8], []byte("ftyp")) {
		return true
	}
	return data[0] == 0xff && data[1]&0xe0 == 0xe0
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

func configureLogging() (*os.File, error) {
	path := getenv("LOG_FILE", "transcriber.log")
	file, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return nil, fmt.Errorf("open log file %q: %w", path, err)
	}
	log.SetFlags(log.Ldate | log.Ltime | log.Lmicroseconds | log.Lshortfile)
	log.SetOutput(io.MultiWriter(os.Stderr, file))
	log.Printf("logging to %s", path)
	return file, nil
}

func main() {
	logFile, err := configureLogging()
	if err != nil {
		log.Fatalf("Cannot initialize logging: %v", err)
	}
	defer logFile.Close()

	host := getenv("HOST", defaultHost)
	port := getenv("PORT", defaultPort)

	prepareCudaRuntime()
	initialTranscriber, err := newGigaAMTranscriber()
	if err != nil {
		log.Fatalf("Cannot initialize GigaAM: %v", err)
	}
	transcriber := newAutoSleepingTranscriber(initialTranscriber, func() (Transcriber, error) {
		return newGigaAMTranscriber()
	}, modelIdleTimeout)
	defer func() {
		if err := transcriber.Close(); err != nil {
			log.Printf("stop GigaAM transcriber: %v", err)
		}
	}()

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
