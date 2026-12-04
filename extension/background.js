const BACKEND_URL = "http://127.0.0.1:8765/transcribe";
const API_KEY = "9a2d3085f3831e75f4b8876f7a3a1d418a19ee4dea74a2e6141b4a8c85732707";
const EXTENSION_VERSION = "0.1.37";
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

function hasMediaSignature(bytes) {
  if (bytes.length < 4) return false;
  const startsWith = (...values) => values.every((value, index) => bytes[index] === value);
  return (
    startsWith(0x4f, 0x67, 0x67, 0x53) ||
    startsWith(0x1a, 0x45, 0xdf, 0xa3) ||
    startsWith(0x52, 0x49, 0x46, 0x46) ||
    startsWith(0x66, 0x4c, 0x61, 0x43) ||
    startsWith(0x49, 0x44, 0x33) ||
    (bytes.length >= 8 &&
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70) ||
    (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
  );
}

console.info(`[Telegram Voice Transcriber] service worker ${EXTENSION_VERSION} active`);

async function fetchTelegramAudio(sourceUrl) {
  let url;
  try {
    url = new URL(sourceUrl);
  } catch {
    throw new Error("Invalid Telegram media URL");
  }
  const isAllowedTelegramHost = (hostname) =>
    hostname === "telegram.org" || hostname.endsWith(".telegram.org");
  if (
    url.protocol !== "https:" ||
    !isAllowedTelegramHost(url.hostname.toLowerCase()) ||
    url.username ||
    url.password
  ) {
    throw new Error("Telegram media URL is outside the permitted Telegram origins");
  }

  let credentials = "include";
  let response;
  for (let redirectCount = 0; redirectCount <= 5; redirectCount++) {
    response = await fetch(url.href, { credentials, redirect: "manual" });
    if (response.type === "opaqueredirect" || response.status === 0) {
      throw new Error("Telegram redirect response is opaque");
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) break;

    const location = response.headers.get("location");
    if (!location) {
      throw new Error(`Telegram HTTP ${response.status} redirect has no readable location`);
    }
    const nextUrl = new URL(location, url);
    if (
      nextUrl.protocol !== "https:" ||
      !isAllowedTelegramHost(nextUrl.hostname.toLowerCase()) ||
      nextUrl.username ||
      nextUrl.password
    ) {
      throw new Error("Telegram redirected media outside the permitted Telegram origins");
    }
    credentials = nextUrl.origin === url.origin ? credentials : "omit";
    url = nextUrl;
    if (redirectCount === 5) {
      throw new Error("Telegram media exceeded the redirect limit");
    }
  }
  if (!response) throw new Error("Telegram media request returned no response");
  const responseUrl = new URL(response.url || url.href);
  if (responseUrl.protocol !== "https:" || !isAllowedTelegramHost(responseUrl.hostname.toLowerCase())) {
    throw new Error("Telegram redirected media outside the permitted Telegram origins");
  }
  if (!response.ok) {
    throw new Error(`Telegram media request failed: HTTP ${response.status}`);
  }
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_AUDIO_BYTES) {
    throw new Error("Telegram audio exceeds the 25 MB size limit");
  }
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Telegram audio response cannot be streamed");
  }
  const chunks = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_AUDIO_BYTES) {
      await reader.cancel();
      throw new Error("Telegram audio exceeds the 25 MB size limit");
    }
    chunks.push(value);
  }
  if (totalBytes === 0) {
    throw new Error("Telegram audio is empty or exceeds the 25 MB size limit");
  }
  const audio = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    audio.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return audio;
}

async function transcribeAudio(audioBase64, sourceUrl) {
  let audio;
  if (typeof sourceUrl === "string" && sourceUrl.length > 0) {
    audio = await fetchTelegramAudio(sourceUrl);
  } else {
    if (typeof audioBase64 !== "string" || audioBase64.length === 0) {
      throw new Error("Audio payload is empty");
    }

    const binary = atob(audioBase64);
    audio = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      audio[i] = binary.charCodeAt(i);
    }
  }
  if (audio.byteLength > MAX_AUDIO_BYTES) {
    throw new Error("Audio exceeds the 25 MB size limit");
  }

  const prefix = [...audio.subarray(0, 8)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join(" ");
  if (!hasMediaSignature(audio)) {
    console.error("[Telegram Voice Transcriber] blocked non-media upload", {
      bytes: audio.byteLength,
      prefix,
    });
    throw new Error("Перед отправкой обнаружены не аудиоданные; запрос в бэкенд не отправлен.");
  }
  console.info("[Telegram Voice Transcriber] uploading media", {
    bytes: audio.byteLength,
    prefix,
  });

  const backendResponse = await fetch(BACKEND_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-API-Key": API_KEY,
      "X-Extension-Version": EXTENSION_VERSION,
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

  transcribeAudio(message.audioBase64, message.sourceUrl)
    .then((text) => sendResponse({ ok: true, text }))
    .catch((error) => sendResponse({ ok: false, error: error.message }));

  return true;
});
