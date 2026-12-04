# Repository Guide

`PROMPT.md` describes the implementation. The repository contains the Chrome MV3 extension, Go HTTP backend, and GigaAM ONNX worker.

## Project Layout

- `extension/manifest.json`: Chrome Manifest V3 extension metadata and permissions.
- `extension/content.js`: Telegram Web DOM integration.
- `extension/page-bridge.js`: minimal MAIN-world bridge for Telegram's page-owned media object/blob URL.
- `extension/styles.css`: injected Telegram UI styles.
- `extension/background.js`: extension service worker and backend client.
- `main.go`: local Go HTTP server and audio-processing entry point.
- `backend/` or a similarly named Go package directory: if the Go server grows, keep audio conversion and transcription interfaces separate from the HTTP transport.
- `model/`: optional GigaAM model cache/configuration location; do not commit model binaries.
- `transcriber.py`: persistent GigaAM worker process using stdin/stdout JSON lines.
- `main_test.go`: focused Go HTTP/CORS/converter checks.

Keep browser-specific logic in the extension files and model/media logic in Go or `transcriber.py`.

## Build, Test, and Run Commands

There is no npm build: the Chrome files are loaded directly as unpacked extension sources.

Implementation commands:

- `go run .` for the Go backend.
- `go test ./...` for all Go tests.
- `go test ./... -run TestHealth` for a single targeted Go test.
- `go vet ./...` for Go static checks.
- `ffmpeg -version` to verify the audio conversion dependency.
- Chrome `chrome://extensions` for loading an unpacked extension during development.
- Load the unpacked extension from `extension/`; reload the Telegram Web tab after changes to `extension/content.js` or `extension/styles.css`, and reload the extension after changes to `extension/manifest.json` or `extension/background.js`.

## Architecture

The target system has two processes:

1. **Chrome MV3 extension**
   - Runs a content script on `https://web.telegram.org/a/*` and `https://web.telegram.org/k/*`.
   - Detects dynamically inserted voice-message controls with `MutationObserver`.
   - Uses Telegram's built-in transcription controls when present and adds a local fallback button to voice/video messages where they are absent. The MAIN-world `extension/page-bridge.js` reads Telegram's page-owned audio/video media object; `extension/content.js` sends the bytes to the service worker and renders status plus transcript text beside/below the media.
   - Uses a local HTTP server for the initial implementation. Native Messaging is more setup-intensive and less convenient for binary HTTP payloads, while a loopback JSON/audio API is sufficient for a single-user desktop app. Keep CORS restricted to the extension origin and only listen on loopback.

2. **Go local backend**
   - Accepts uploaded audio through a local HTTP endpoint.
   - Converts supported input such as OGG/Opus to 16 kHz mono WAV with `ffmpeg`.
   - Runs GigaAM v3 inference.
   - Defines a small `Transcriber` interface so ONNX Runtime, an external Python/C++ process, or another runtime can be substituted without changing the HTTP transport.
   - Returns recognized text as JSON.

Keep transport, media conversion, and model inference as separate concerns. Do not place Telegram DOM parsing or browser-specific behavior in Go.

## Key Conventions

- Target Manifest V3: keep browser files under `extension/`; use the service worker for network calls and extension coordination; do not put runtime logic that requires persistent page context in the service worker.
- Keep Telegram UI injection scoped to voice/audio elements. Avoid broad DOM rewrites or assumptions that only one Telegram Web implementation (`a` or `k`) exists.
- Treat Telegram DOM and blob/network internals as unstable: isolate extraction in a small content-script module and preserve element-to-result mapping.
- Extension-origin and backend-origin communication must use an explicit extension ID or allowlist. Do not make the local backend publicly reachable.
- Audio payloads are binary. In JSON responses use a stable text/status shape rather than embedding browser-only objects or DOM nodes.
- GigaAM model loading and ffmpeg availability are runtime dependencies. Surface backend startup failures and per-request conversion/inference errors to the service worker.
- Temporary converted files should be cleaned up even on ffmpeg or inference failure.
- Add only the host and permissions needed by the implementation. The exact manifest permission set depends on the selected blob/network extraction mechanism.
