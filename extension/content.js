const BUTTON_CLASS = "telegram-voice-transcriber-button";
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

function fetchAudioFromPage(button) {
  const requestId = crypto.randomUUID();
  button.dataset.localTranscriberRequest = requestId;

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      window.removeEventListener("message", onMessage);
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
      window.removeEventListener("message", onMessage);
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

async function getAudioBytes(button) {
  return fetchAudioFromPage(button);
}

function ensureResult(container) {
  const parent = container.parentElement || container;
  let result = parent.querySelector(`:scope > .${RESULT_CLASS}`);
  if (!result) {
    result = document.createElement("div");
    result.className = RESULT_CLASS;
    result.hidden = true;
    container.insertAdjacentElement("afterend", result);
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
    getAudioBytes(button)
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
  const nativeButtons = [];
  if (root instanceof Element && root.matches(TELEGRAM_BUTTON_SELECTOR)) {
    nativeButtons.push(root);
  }
  nativeButtons.push(...root.querySelectorAll(TELEGRAM_BUTTON_SELECTOR));

  for (const button of nativeButtons) {
    const container = findMediaContainer(button);
    if (container) transcribeFromButton(button, container);
  }

  const audioElements = [];
  if (root instanceof HTMLAudioElement) audioElements.push(root);
  audioElements.push(...root.querySelectorAll("audio"));

  for (const audio of audioElements) {
    const container = findMediaContainer(audio);
    if (!container || container.querySelector(TELEGRAM_BUTTON_SELECTOR)) continue;
    if (container.querySelector(`.${BUTTON_CLASS}`)) continue;

    const button = document.createElement("button");
    button.type = "button";
    button.className = BUTTON_CLASS;
    button.textContent = "Расшифровать";
    button.setAttribute("aria-label", "Расшифровать голосовое сообщение");
    container.appendChild(button);
    transcribeFromButton(button, container);
  }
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
