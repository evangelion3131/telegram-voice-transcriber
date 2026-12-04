const BUTTON_CLASS = "telegram-voice-transcriber-button";
const MEDIA_ROW_CLASS = "telegram-voice-transcriber-row";
const CONTROLS_CLASS = "telegram-voice-transcriber-controls";
const RESULT_CLASS = "telegram-voice-transcriber-result";
const CONTENT_VERSION = "0.1.37";
const VOICE_CONTAINER_SELECTOR = ".audio.is-voice, .message-content.voice .Audio";
const TELEGRAM_BUTTON_SELECTOR =
  ".audio-to-text-button, .bubble-beside-button--transcribe, .transcribe-button";
const TELEGRAM_TRANSCRIBE_ICON_SELECTOR = ".transcribe-icon";

console.info(`[Telegram Voice Transcriber] content script ${CONTENT_VERSION} active`);

function hasMediaSignature(buffer) {
  const bytes = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 16));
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

function getVoiceDuration(container) {
  const text = container.closest(".message-content.voice")
    ?.querySelector(".voice-duration")?.textContent?.trim();
  if (!text) return undefined;
  const parts = text.split(":").map(Number);
  if (parts.length < 2 || parts.length > 3 || parts.some((part) => !Number.isFinite(part))) {
    return undefined;
  }
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function getVideoDuration(container) {
  const video = container.matches("video") ? container : container.querySelector("video");
  return video && Number.isFinite(video.duration) && video.duration > 0
    ? video.duration
    : undefined;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function findMediaContainer(element) {
  const voiceMessage = element.closest(".message-content.voice");
  const voicePlayer = voiceMessage?.querySelector(".Audio");
  if (voicePlayer) return voicePlayer;

  const roundVideo = element.closest(".RoundVideo");
  if (roundVideo) return roundVideo;

  let messageContainer = null;
  let current = element.parentElement;

  for (let depth = 0; current && depth < 12; depth += 1, current = current.parentElement) {
    if (
      current.querySelector("audio, video, source") ||
      current.matches("audio, video, source, [class*='voice']")
    ) {
      return current;
    }
    if (!messageContainer && current.matches("[class*='message']")) {
      messageContainer = current;
    }
  }

  return messageContainer || element.parentElement;
}

function collect(root, selector) {
  const elements = [];
  if (root instanceof Element && root.matches(selector)) elements.push(root);
  elements.push(...root.querySelectorAll(selector));
  return elements;
}

function hasTelegramButton(container) {
  const message = container.closest(".bubble, .Message, .message-content") || container;
  const nativeButtons = message.querySelectorAll(TELEGRAM_BUTTON_SELECTOR);
  if ([...nativeButtons].some(isVisible)) return true;

  const transcribeIcon = message.querySelector(TELEGRAM_TRANSCRIBE_ICON_SELECTOR);
  const button = transcribeIcon?.closest("button, [role='button']");
  return isVisible(button || transcribeIcon);
}

function isVisible(element) {
  if (!element) return false;
  const style = getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden" &&
    element.getClientRects().length > 0;
}

function ensureMediaRow(container) {
  const parent = container.parentElement;
  if (parent?.classList.contains(MEDIA_ROW_CLASS)) return parent;
  if (!parent) return null;

  const row = document.createElement("div");
  row.className = MEDIA_ROW_CLASS;
  parent.insertBefore(row, container);
  row.appendChild(container);

  const existingControls = row.nextElementSibling;
  if (existingControls?.classList.contains(CONTROLS_CLASS)) {
    row.appendChild(existingControls);
  }
  return row;
}

function ensureControls(container) {
  const mediaKind = container.dataset.localTranscriberMediaKind || "other";
  const row = ensureMediaRow(container);
  if (!row) return null;
  row.dataset.mediaKind = mediaKind;

  const adjacent = container.nextElementSibling;
  let controls = container.querySelector(`.${CONTROLS_CLASS}`) ||
    (adjacent?.classList.contains(CONTROLS_CLASS) ? adjacent : null);

  if (!controls) {
    controls = document.createElement("div");
    controls.className = CONTROLS_CLASS;
  }
  controls.dataset.mediaKind = mediaKind;

  if (controls.parentElement !== row || controls.previousElementSibling !== container) {
    row.insertBefore(controls, container.nextElementSibling);
  }

  return controls;
}

function removeFallbackButton(container) {
  const row = container.parentElement?.classList.contains(MEDIA_ROW_CLASS)
    ? container.parentElement
    : null;
  const adjacentControls = container.nextElementSibling;
  const controls = adjacentControls?.classList.contains(CONTROLS_CLASS)
    ? adjacentControls
    : row?.querySelector(`.${CONTROLS_CLASS}`) || container.querySelector(`.${CONTROLS_CLASS}`);
  if (!controls?.classList.contains(CONTROLS_CLASS)) return;

  controls.querySelector(`.${BUTTON_CLASS}`)?.remove();
  if (controls.childElementCount === 0) {
    controls.remove();
    delete container.dataset.localTranscriberMediaKind;
    if (row?.childElementCount === 1 && row.firstElementChild === container) {
      row.replaceWith(container);
    }
  }
}

function fetchAudioFromPage(button, container) {
  const requestId = crypto.randomUUID();
  button.dataset.localTranscriberRequest = requestId;
  container.dataset.localTranscriberContainer = requestId;

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      delete button.dataset.localTranscriberRequest;
      delete container.dataset.localTranscriberContainer;
    };
    const duration = Number(button.dataset.localTranscriberDuration);
    const timeoutMs = Number.isFinite(duration) && duration > 0
      ? Math.min(300000, Math.max(60000, (duration + 60) * 1000))
      : 300000;
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Таймаут при чтении медиа из плеера Telegram"));
    }, timeoutMs);

    function onMessage(event) {
      const data = event.data;
      if (
        event.source !== window ||
        event.origin !== location.origin ||
        data?.channel !== "telegram-voice-transcriber" ||
        data?.type !== "audio-response" ||
        data?.requestId !== requestId
      ) {
        return;
      }

      clearTimeout(timeout);
      cleanup();
      if (!data.ok) {
        if (data.diagnostics) {
          console.warn(
            "[Telegram Voice Transcriber] media source diagnostics",
            JSON.stringify(data.diagnostics),
          );
        }
        if (typeof data.fallbackUrl === "string") {
          resolve({ sourceUrl: data.fallbackUrl });
          return;
        }
        reject(new Error(data.error || "Плеер Telegram не вернул медиа"));
        return;
      }
      if (!(data.audio instanceof ArrayBuffer) || data.audio.byteLength === 0) {
        reject(new Error("Плеер Telegram вернул пустые медиа-данные"));
        return;
      }
      if (!hasMediaSignature(data.audio)) {
        const prefix = [...new Uint8Array(data.audio, 0, Math.min(data.audio.byteLength, 8))]
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join(" ");
        console.error(
          "[Telegram Voice Transcriber] rejected non-media payload",
          { bytes: data.audio.byteLength, prefix },
        );
        reject(new Error("Telegram вернул текст вместо аудио. Подробности — в консоли страницы."));
        return;
      }
      console.info("[Telegram Voice Transcriber] received media source", {
        kind: data.sourceKind,
        contentType: data.contentType,
        bytes: data.audio.byteLength,
      });
      resolve({ audio: data.audio });
    }

    window.addEventListener("message", onMessage);
    window.postMessage(
      { channel: "telegram-voice-transcriber", type: "read-audio", requestId },
      location.origin,
    );
  });
}

async function getAudioBytes(button, container) {
  return fetchAudioFromPage(button, container);
}

function ensureResult(container) {
  const row = ensureMediaRow(container);
  const controls = ensureControls(container);
  if (!row || !controls) throw new Error("Не удалось подготовить контейнер сообщения");
  let result = controls.querySelector(`.${RESULT_CLASS}`) ||
    row.querySelector(`.${RESULT_CLASS}`);
  if (!result && row.nextElementSibling?.classList.contains(RESULT_CLASS)) {
    result = row.nextElementSibling;
  }
  if (!result) {
    result = document.createElement("div");
    result.className = RESULT_CLASS;
    result.hidden = true;
  }
  if (result.parentElement !== row.parentElement || result.previousElementSibling !== row) {
    row.insertAdjacentElement("afterend", result);
  }
  return result;
}

function getMediaKind(container) {
  if (container.closest(".message-content.voice, .audio.is-voice")) return "voice";
  if (container.matches(".RoundVideo") || container.closest(".RoundVideo")) return "round-video";
  if (container.matches("video") || container.querySelector("video")) return "video";
  return "audio";
}

function createTranscribeIcon() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");

  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M6 3.75h8l4 4v12.5H6zM14 3.75v4h4M9 12h6M9 15h6");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.7");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  return svg;
}

function transcribeFromButton(button, container) {
  if (button.dataset.localTranscriberBound === "true") return;
  button.dataset.localTranscriberBound = "true";
  const voiceDuration = getVoiceDuration(container);
  if (voiceDuration !== undefined) {
    button.dataset.localTranscriberDuration = String(voiceDuration);
  } else {
    const videoDuration = getVideoDuration(container);
    if (videoDuration !== undefined) {
      button.dataset.localTranscriberDuration = String(videoDuration);
    }
  }
  button.setAttribute("aria-label", "Расшифровать локально");
  button.title = "Расшифровать локально с помощью GigaAM";

  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    console.info("[Telegram Voice Transcriber] transcribe button clicked", {
      buttonClass: button.className,
      containerTag: container.tagName,
      containerClass: container.className,
    });

    const result = ensureResult(container);
    if (button.getAttribute("aria-busy") === "true") return;
    button.setAttribute("aria-busy", "true");
    result.hidden = false;
    result.dataset.status = "loading";
    result.textContent = "Распознавание...";

    const resetBusy = () => button.setAttribute("aria-busy", "false");
    getAudioBytes(button, container)
      .then(
        (source) =>
          new Promise((resolve) => {
            const message = { type: "TRANSCRIBE_VOICE" };
            if (source.audio) {
              message.audioBase64 = arrayBufferToBase64(source.audio);
            } else {
              message.sourceUrl = source.sourceUrl;
            }
            chrome.runtime.sendMessage(
              message,
              (response) => resolve({ response, runtimeError: chrome.runtime.lastError }),
            );
          }),
      )
      .then(({ response, runtimeError }) => {
        resetBusy();
        if (runtimeError) {
          result.dataset.status = "error";
          result.textContent = `Ошибка: ${runtimeError.message}`;
          return;
        }
        if (!response?.ok) {
          result.dataset.status = "error";
          result.textContent = `Ошибка: ${response?.error || "Неизвестная ошибка"}`;
          return;
        }
        result.dataset.status = "done";
        result.textContent = response.text;
      })
      .catch((error) => {
        resetBusy();
        result.dataset.status = "error";
        result.textContent = `Ошибка: ${error.message}`;
      });
  }, true);
}

function scan(root) {
  const voiceContainers = collect(root, VOICE_CONTAINER_SELECTOR);
  for (const container of voiceContainers) {
    if (hasTelegramButton(container)) {
      removeFallbackButton(container);
    } else {
      addLocalButton(container);
    }
  }

  const audioElements = collect(root, "audio");
  for (const audio of audioElements) {
    if (audio.closest(".audio.is-voice, .message-content.voice")) continue;
    const container = findMediaContainer(audio);
    if (!container) continue;
    if (hasTelegramButton(container)) {
      removeFallbackButton(container);
    } else {
      addLocalButton(container);
    }
  }

  const videoElements = collect(root, "video");
  for (const video of videoElements) {
    const message = video.closest(".message-content");
    const linkPreview = video.closest(".WebPage, .message-content.web-page");
    const hasLinkPreviewMedia = Boolean(
      linkPreview &&
      (video.currentSrc || video.src || video.querySelector("source[src]")),
    );
    if (linkPreview && !hasLinkPreviewMedia) continue;
    const isRoundVideo = Boolean(video.closest(".RoundVideo") || message?.classList.contains("round"));
    const isVideoAttachment = Boolean(
      message?.classList.contains("media") ||
      video.closest(".attachment.media-container, .media-video") ||
      hasLinkPreviewMedia,
    );
    if (!isRoundVideo && !isVideoAttachment) continue;

    const container = findMediaContainer(video);
    if (!container) continue;
    if (hasTelegramButton(container)) {
      removeFallbackButton(container);
    } else {
      addLocalButton(container);
    }
  }
}

function addLocalButton(container) {
  const mediaKind = getMediaKind(container);
  container.dataset.localTranscriberMediaKind = mediaKind;
  const controls = ensureControls(container);
  if (!controls) {
    console.error("[Telegram Voice Transcriber] cannot attach controls to detached media");
    return;
  }
  const existingButton = controls.querySelector(`.${BUTTON_CLASS}`);
  if (existingButton) {
    if (!existingButton.querySelector("svg")) {
      existingButton.textContent = "";
      existingButton.appendChild(createTranscribeIcon());
      existingButton.setAttribute("aria-label", "Расшифровать сообщение локально");
      existingButton.title = "Расшифровать локально";
    }
    return;
  }

  const button = document.createElement("button");
  button.type = "button";
  button.className = BUTTON_CLASS;
  button.appendChild(createTranscribeIcon());
  button.setAttribute("aria-label", "Расшифровать сообщение локально");
  button.title = "Расшифровать локально";
  controls.prepend(button);
  transcribeFromButton(button, container);
}

scan(document);

const observer = new MutationObserver((mutations) => {
  for (const mutation of mutations) {
    if (mutation.type === "attributes") {
      const media = mutation.target;
      if (!(media instanceof HTMLMediaElement) && !(media instanceof HTMLSourceElement)) continue;
      scan(media);
      const linkPreview = media.closest(".WebPage, .message-content.web-page");
      if (linkPreview) scan(linkPreview);
      continue;
    }

    for (const node of mutation.addedNodes) {
      if (!(node instanceof HTMLElement)) continue;
      scan(node);
      const voiceMessage = node.closest(".message-content.voice, .audio.is-voice");
      if (voiceMessage) scan(voiceMessage);
    }
  }
});

observer.observe(document.documentElement, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["src"],
});
