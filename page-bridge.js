(() => {
  const CHANNEL = "telegram-voice-transcriber";

  window.addEventListener("message", async (event) => {
    const request = event.data;
    if (
      event.source !== window ||
      event.origin !== location.origin ||
      request?.channel !== CHANNEL ||
      request?.type !== "read-audio" ||
      typeof request.requestId !== "string"
    ) {
      return;
    }

    const button = [...document.querySelectorAll(
      ".audio-to-text-button, .bubble-beside-button--transcribe",
    )].find(
      (element) => element.dataset.localTranscriberRequest === request.requestId,
    );

    try {
      let media = null;
      for (let node = button, depth = 0; node && depth < 8; node = node.parentElement, depth += 1) {
        const playerMedia = node.audio;
        if (playerMedia && (playerMedia.currentSrc || playerMedia.src)) {
          media = playerMedia;
          break;
        }

        const mediaElement = node.matches("audio, video")
          ? node
          : node.querySelector("audio, video");
        if (mediaElement && (mediaElement.currentSrc || mediaElement.src)) {
          media = mediaElement;
          break;
        }
      }
      if (!media) {
        throw new Error("Не найден объект медиа плеера Telegram");
      }

      const mediaUrl = media.currentSrc || media.src;
      if (!mediaUrl) {
        throw new Error("У плеера Telegram пока нет источника аудио");
      }

      const response = await fetch(mediaUrl);
      if (!response.ok) {
        throw new Error(`Не удалось прочитать аудио плеера: HTTP ${response.status}`);
      }

      const audio = await response.arrayBuffer();
      window.postMessage(
        {
          channel: CHANNEL,
          type: "audio-response",
          requestId: request.requestId,
          ok: true,
          audio,
        },
        location.origin,
        [audio],
      );
    } catch (error) {
      window.postMessage(
        {
          channel: CHANNEL,
          type: "audio-response",
          requestId: request.requestId,
          ok: false,
          error: error.message,
        },
        location.origin,
      );
    }
  });
})();
