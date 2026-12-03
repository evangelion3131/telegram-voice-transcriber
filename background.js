const BACKEND_URL = "http://127.0.0.1:8765/transcribe";
const API_KEY = "9a2d3085f3831e75f4b8876f7a3a1d418a19ee4dea74a2e6141b4a8c85732707";

async function transcribeAudio(audioBase64) {
  if (typeof audioBase64 !== "string" || audioBase64.length === 0) {
    throw new Error("Audio payload is empty");
  }

  const binary = atob(audioBase64);
  const audio = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    audio[i] = binary.charCodeAt(i);
  }

  const backendResponse = await fetch(BACKEND_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-API-Key": API_KEY,
    },
    body: audio,
  });

  const payload = await backendResponse.json();
  if (!backendResponse.ok) {
    throw new Error(payload.error || `Backend error: HTTP ${backendResponse.status}`);
  }

  return payload.text;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "TRANSCRIBE_VOICE") {
    return;
  }

  transcribeAudio(message.audioBase64)
    .then((text) => sendResponse({ ok: true, text }))
    .catch((error) => sendResponse({ ok: false, error: error.message }));

  return true;
});
