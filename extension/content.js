const BUTTON_CLASS = "telegram-voice-transcriber-button";
const CONTROLS_CLASS = "telegram-voice-transcriber-controls";
const RESULT_CLASS = "telegram-voice-transcriber-result";
const TELEGRAM_BUTTON_SELECTOR =
  ".audio-to-text-button, .bubble-beside-button--transcribe";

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
  const message = container.closest(".bubble") || container;
  return message.matches(TELEGRAM_BUTTON_SELECTOR) ||
    message.querySelector(TELEGRAM_BUTTON_SELECTOR) !== null;
}

function ensureControls(container) {
  let controls = container.nextElementSibling;
  if (!controls?.classList.contains(CONTROLS_CLASS)) {
    controls = document.createElement("div");
    controls.className = CONTROLS_CLASS;
    container.insertAdjacentElement("afterend", controls);
  }
  return controls;
}

function removeFallbackButton(container) {
  const controls = container.nextElementSibling;
  if (!controls?.classList.contains(CONTROLS_CLASS)) return;

  controls.querySelector(`.${BUTTON_CLASS}`)?.remove();
  if (controls.childElementCount === 0) controls.remove();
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
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Таймаут при чтении медиа из плеера Telegram"));
    }, 15000);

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
        reject(new Error(data.error || "Плеер Telegram не вернул медиа"));
        return;
      }
      if (!(data.audio instanceof ArrayBuffer) || data.audio.byteLength === 0) {
        reject(new Error("Плеер Telegram вернул пустые медиа-данные"));
        return;
      }
      resolve(data.audio);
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
  const controls = ensureControls(container);
  let result = controls.querySelector(`.${RESULT_CLASS}`);
  if (!result) {
    result = document.createElement("div");
    result.className = RESULT_CLASS;
    result.hidden = true;
    controls.appendChild(result);
  }
  return result;
}

function transcribeFromButton(button, container) {
  if (button.dataset.localTranscriberBound === "true") return;
  button.dataset.localTranscriberBound = "true";
  button.setAttribute("aria-label", "Расшифровать локально");
  button.title = "Расшифровать локально с помощью GigaAM";

  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const result = ensureResult(container);
    if (button.getAttribute("aria-busy") === "true") return;
    button.setAttribute("aria-busy", "true");
    result.hidden = false;
    result.dataset.status = "loading";
    result.textContent = "Распознавание...";

    const resetBusy = () => button.setAttribute("aria-busy", "false");
    getAudioBytes(button, container)
      .then(
        (audio) =>
          new Promise((resolve) => {
            chrome.runtime.sendMessage(
              { type: "TRANSCRIBE_VOICE", audioBase64: arrayBufferToBase64(audio) },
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
  for (const button of collect(root, TELEGRAM_BUTTON_SELECTOR)) {
    const container = findMediaContainer(button);
    if (container) transcribeFromButton(button, container);
  }

  const voiceContainers = collect(root, ".audio.is-voice");
  for (const container of voiceContainers) {
    if (hasTelegramButton(container)) {
      removeFallbackButton(container);
    } else {
      addLocalButton(container);
    }
  }

  const videos = collect(root, "video, .media-video");
  for (const video of videos) {
    const container =
      video.closest(".bubble-content") ||
      video.closest(".bubble") ||
      video.closest(".attachment.media-container") ||
      video.parentElement;
    if (container) {
      if (hasTelegramButton(container)) {
        removeFallbackButton(container);
      } else {
        addLocalButton(container);
      }
    }
  }

  const audioElements = collect(root, "audio");
  for (const audio of audioElements) {
    if (audio.closest(".audio.is-voice")) continue;
    const container = findMediaContainer(audio);
    if (!container) continue;
    if (hasTelegramButton(container)) {
      removeFallbackButton(container);
    } else {
      addLocalButton(container);
    }
  }
}

function addLocalButton(container) {
  const controls = ensureControls(container);
  if (controls.querySelector(`.${BUTTON_CLASS}`)) return;

  const button = document.createElement("button");
  button.type = "button";
  button.className = BUTTON_CLASS;
  button.textContent = "Расшифровать";
  button.setAttribute("aria-label", "Расшифровать сообщение локально");
  controls.prepend(button);
  transcribeFromButton(button, container);
}

scan(document);

const observer = new MutationObserver((mutations) => {
  for (const mutation of mutations) {
    for (const node of mutation.addedNodes) {
      if (!(node instanceof HTMLElement)) continue;
      scan(node);
    }
  }
});

observer.observe(document.documentElement, { childList: true, subtree: true });
