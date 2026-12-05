(() => {
  const CHANNEL = "telegram-voice-transcriber";
  const BRIDGE_VERSION = "0.1.4";
  const MAX_PROGRESSIVE_AUDIO_BYTES = 25 * 1024 * 1024;
  const PROGRESSIVE_AUDIO_PART_BYTES = 512 * 1024;

  console.info(`[Telegram Voice Transcriber] page bridge ${BRIDGE_VERSION} active`);

  const telegramAudioPlayers = new Set();
  const telegramBlobUrls = new Map();
  const telegramMediaSourceUrls = new Map();
  const telegramProgressiveUrls = new Map();
  const mediaSourceCaptures = new WeakMap();
  const activeMediaSourceCaptures = new Map();
  const sourceBufferCaptures = new WeakMap();
  const MAX_CAPTURED_MEDIA_SOURCE_BYTES = 32 * 1024 * 1024;
  const MAX_RETAINED_BLOB_BYTES = 32 * 1024 * 1024;
  let capturedMediaSourceBytes = 0;
  let retainedBlobBytes = 0;
  let createdBlobUrlCount = 0;
  const NativeURL = window.URL;
  window.URL = new Proxy(NativeURL, {
    construct(target, args, newTarget) {
      const url = Reflect.construct(target, args, newTarget);
      if (url.origin === location.origin && url.pathname.includes("/progressive/document")) {
        telegramProgressiveUrls.set(url.href, Date.now());
        while (telegramProgressiveUrls.size > 256) {
          telegramProgressiveUrls.delete(telegramProgressiveUrls.keys().next().value);
        }
      }
      return url;
    },
  });

  function removeOldestBlobUrl() {
    const oldestUrl = telegramBlobUrls.keys().next().value;
    const metadata = telegramBlobUrls.get(oldestUrl);
    if (metadata?.blob) retainedBlobBytes -= metadata.size;
    telegramBlobUrls.delete(oldestUrl);
  }

  function discardMediaSourceCapture(mediaSource, capture) {
    if (capture.discarded) return;
    capture.buffers.forEach((buffer) => {
      buffer.chunks.length = 0;
      buffer.bytes = 0;
    });
    capturedMediaSourceBytes -= capture.bytes;
    capture.bytes = 0;
    capture.discarded = true;
    activeMediaSourceCaptures.delete(mediaSource);
  }

  const nativeAddSourceBuffer = typeof MediaSource === "undefined"
    ? undefined
    : MediaSource.prototype.addSourceBuffer;
  if (nativeAddSourceBuffer && typeof SourceBuffer !== "undefined") {
    const nativeAppendBuffer = SourceBuffer.prototype.appendBuffer;
    MediaSource.prototype.addSourceBuffer = function (type) {
      const sourceBuffer = Reflect.apply(nativeAddSourceBuffer, this, [type]);
      if (!String(type).toLowerCase().startsWith("audio/")) return sourceBuffer;

      let capture = mediaSourceCaptures.get(this);
      if (!capture) {
        capture = { buffers: [], bytes: 0, discarded: false, overflow: false };
        mediaSourceCaptures.set(this, capture);
      }
      activeMediaSourceCaptures.delete(this);
      activeMediaSourceCaptures.set(this, capture);
      while (activeMediaSourceCaptures.size > 64) {
        const [oldestMediaSource, oldestCapture] = activeMediaSourceCaptures.entries().next().value;
        discardMediaSourceCapture(oldestMediaSource, oldestCapture);
      }

      const bufferCapture = { type: String(type), chunks: [], bytes: 0, capture };
      capture.buffers.push(bufferCapture);
      sourceBufferCaptures.set(sourceBuffer, bufferCapture);
      return sourceBuffer;
    };
    SourceBuffer.prototype.appendBuffer = function (data) {
      const bufferCapture = sourceBufferCaptures.get(this);
      const capture = bufferCapture?.capture;
      if (capture && !capture.discarded && !capture.overflow) {
        const bytes = data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : undefined;
        if (bytes) {
          while (capturedMediaSourceBytes + bytes.byteLength > MAX_CAPTURED_MEDIA_SOURCE_BYTES) {
            const oldest = [...activeMediaSourceCaptures.entries()]
              .find(([mediaSource]) => mediaSourceCaptures.get(mediaSource) !== capture);
            if (!oldest) break;
            discardMediaSourceCapture(oldest[0], oldest[1]);
          }
          if (capturedMediaSourceBytes + bytes.byteLength <= MAX_CAPTURED_MEDIA_SOURCE_BYTES) {
            const chunk = bytes.slice();
            bufferCapture.chunks.push(chunk);
            bufferCapture.bytes += chunk.byteLength;
            capture.bytes += chunk.byteLength;
            capturedMediaSourceBytes += chunk.byteLength;
          } else {
            capture.overflow = true;
          }
        }
      }
      return Reflect.apply(nativeAppendBuffer, this, [data]);
    };
  }

  const NativeAudio = window.Audio;
  window.Audio = new Proxy(NativeAudio, {
    construct(target, args, newTarget) {
      const audio = Reflect.construct(target, args, newTarget);
      telegramAudioPlayers.add(audio);
      return audio;
    },
  });
  const nativeCreateElement = Document.prototype.createElement;
  Document.prototype.createElement = function (...args) {
    const element = Reflect.apply(nativeCreateElement, this, args);
    if (String(args[0]).toLowerCase() === "audio" && element instanceof HTMLAudioElement) {
      telegramAudioPlayers.add(element);
    }
    return element;
  };
  const nativeCreateObjectURL = NativeURL.createObjectURL.bind(NativeURL);
  URL.createObjectURL = (object) => {
    const url = nativeCreateObjectURL(object);
    if (
      object &&
      typeof object.size === "number" &&
      typeof object.type === "string" &&
      typeof object.slice === "function"
    ) {
      createdBlobUrlCount += 1;
      const type = object.type.toLowerCase();
      const canRetain =
        object.size > 0 &&
        object.size <= 25 * 1024 * 1024 &&
        !type.startsWith("image/") &&
        !type.startsWith("text/") &&
        retainedBlobBytes + object.size <= MAX_RETAINED_BLOB_BYTES;
      telegramBlobUrls.set(url, {
        type: object.type,
        size: object.size,
        createdAt: Date.now(),
        blob: canRetain ? object : undefined,
        revoked: false,
      });
      if (canRetain) retainedBlobBytes += object.size;
      while (telegramBlobUrls.size > 128) {
        removeOldestBlobUrl();
      }
    }
    if (typeof MediaSource !== "undefined" && object instanceof MediaSource) {
      telegramMediaSourceUrls.set(url, object);
      while (telegramMediaSourceUrls.size > 128) {
        telegramMediaSourceUrls.delete(telegramMediaSourceUrls.keys().next().value);
      }
    }
    return url;
  };
  const nativeRevokeObjectURL = NativeURL.revokeObjectURL.bind(NativeURL);
  URL.revokeObjectURL = (url) => {
    const metadata = telegramBlobUrls.get(url);
    if (metadata) metadata.revoked = true;
    return nativeRevokeObjectURL(url);
  };
  console.info("[Telegram Voice Transcriber] detached audio tracking enabled");

  function hasMediaSignature(bytes) {
    if (bytes.length < 4) return false;
    const startsWith = (...values) => values.every((value, index) => bytes[index] === value);
    if (
      startsWith(0x4f, 0x67, 0x67, 0x53) ||
      startsWith(0x1a, 0x45, 0xdf, 0xa3) ||
      startsWith(0x52, 0x49, 0x46, 0x46) ||
      startsWith(0x66, 0x4c, 0x61, 0x43) ||
      startsWith(0x49, 0x44, 0x33) ||
      (bytes.length >= 8 &&
        bytes[4] === 0x66 &&
        bytes[5] === 0x74 &&
        bytes[6] === 0x79 &&
        bytes[7] === 0x70)
    ) {
      return true;
    }
    return bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
  }

  function getMediaDuration(root, button, isVoiceMessage) {
    const savedDuration = Number(button.dataset.localTranscriberDuration);
    if (Number.isFinite(savedDuration) && savedDuration > 0) return savedDuration;

    if (isVoiceMessage) {
      const text = root.closest(".message-content.voice")?.querySelector(".voice-duration")
        ?.textContent?.trim();
      if (!text) return undefined;
      const parts = text.split(":").map(Number);
      if (parts.length < 2 || parts.length > 3 || parts.some((part) => !Number.isFinite(part))) {
        return undefined;
      }
      return parts.reduce((total, part) => total * 60 + part, 0);
    }

    const video = root.matches("video") ? root : root.querySelector("video");
    return video && Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : undefined;
  }

  function matchesDuration(duration, expectedDuration) {
    if (expectedDuration === undefined) return true;
    const tolerance = Math.max(0.75, Math.min(1, expectedDuration * 0.045));
    return Number.isFinite(duration) && Math.abs(duration - expectedDuration) <= tolerance;
  }

  function readCapturedMediaSource(mediaSource) {
    const capture = mediaSourceCaptures.get(mediaSource);
    if (!capture || capture.discarded) return undefined;
    const buffers = capture.buffers.filter((buffer) => buffer.chunks.length > 0);
    const byteLength = buffers.reduce((total, buffer) => total + buffer.bytes, 0);
    if (byteLength === 0) return undefined;

    const payload = new Uint8Array(byteLength);
    let offset = 0;
    for (const buffer of buffers) {
      for (const chunk of buffer.chunks) {
        payload.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    return {
      payload: payload.buffer,
      contentType: buffers[0].type,
      byteLength,
      segmentCount: buffers.reduce((total, buffer) => total + buffer.chunks.length, 0),
      overflow: capture.overflow,
    };
  }

  function probeMediaDuration(url, mediaType = "audio") {
    return new Promise((resolve) => {
      const probe = Reflect.apply(nativeCreateElement, document, [mediaType]);
      const cleanup = () => {
        clearTimeout(timeout);
        probe.removeEventListener("loadedmetadata", onLoaded);
        probe.removeEventListener("error", onError);
        probe.removeAttribute("src");
      };
      const finish = (duration) => {
        cleanup();
        resolve(duration);
      };
      const onLoaded = () => finish(Number.isFinite(probe.duration) ? probe.duration : undefined);
      const onError = () => finish(undefined);
      const timeout = setTimeout(() => finish(undefined), 3000);
      probe.preload = "metadata";
      probe.addEventListener("loadedmetadata", onLoaded, { once: true });
      probe.addEventListener("error", onError, { once: true });
      probe.src = url;
      probe.load();
    });
  }

  async function readRangedMedia(sourceUrl, firstResponse) {
    const parts = [];
    let totalSize;
    let start = 0;
    let contentType = "неизвестный тип";
    while (totalSize === undefined || start < totalSize) {
      const end = Math.min(start + PROGRESSIVE_AUDIO_PART_BYTES - 1, MAX_PROGRESSIVE_AUDIO_BYTES - 1);
      const response = firstResponse && start === 0
        ? firstResponse
        : await fetch(sourceUrl.href, {
          headers: { Range: `bytes=${start}-${end}` },
        });
      if (response.status !== 206) {
        throw new Error(`Telegram media range request returned HTTP ${response.status}`);
      }

      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") || "");
      if (!range) throw new Error("Telegram media range response omitted Content-Range");

      const rangeStart = Number(range[1]);
      const rangeEnd = Number(range[2]);
      totalSize = Number(range[3]);
      if (
        rangeStart !== start ||
        rangeEnd < rangeStart ||
        totalSize <= rangeEnd ||
        totalSize > MAX_PROGRESSIVE_AUDIO_BYTES
      ) {
        throw new Error("Telegram media range response was invalid or exceeded the 25 MB limit");
      }

      const part = await response.arrayBuffer();
      if (part.byteLength !== rangeEnd - rangeStart + 1) {
        throw new Error("Telegram media range response was incomplete");
      }
      contentType = response.headers.get("content-type") || contentType;
      parts.push(part);
      start = rangeEnd + 1;
    }

    const payload = new Uint8Array(totalSize);
    let offset = 0;
    for (const part of parts) {
      payload.set(new Uint8Array(part), offset);
      offset += part.byteLength;
    }
    return { payload: payload.buffer, contentType };
  }

  async function fetchMediaWithoutPlayback(url) {
    const sourceUrl = new URL(url, location.href);
    const isProgressiveUrl =
      sourceUrl.origin === location.origin && sourceUrl.pathname.includes("/progressive/");
    if (isProgressiveUrl) return readRangedMedia(sourceUrl);

    const response = await fetch(sourceUrl.href);
    if (response.status === 206) return readRangedMedia(sourceUrl, response);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const payload = await response.arrayBuffer();
    if (payload.byteLength > MAX_PROGRESSIVE_AUDIO_BYTES) {
      throw new Error("Telegram media exceeds the 25 MB limit");
    }
    return {
      payload,
      contentType: response.headers.get("content-type") || "неизвестный тип",
    };
  }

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

    const button = [...document.querySelectorAll("[data-local-transcriber-request]")].find(
      (element) => element.dataset.localTranscriberRequest === request.requestId,
    );
    const mediaContainer = [...document.querySelectorAll("[data-local-transcriber-container]")].find(
      (element) => element.dataset.localTranscriberContainer === request.requestId,
    );

    try {
      console.info("[Telegram Voice Transcriber] audio read request", {
        buttonFound: Boolean(button),
        containerFound: Boolean(mediaContainer),
      });
      if (!button || !mediaContainer) {
        const error = new Error("Не найден контейнер кнопки или голосового сообщения");
        error.diagnostics = { buttonFound: Boolean(button), containerFound: Boolean(mediaContainer) };
        throw error;
      }

      const audioCandidates = [];
      const videoCandidates = [];
      const seenUrls = new Set();
      const inspectedNodes = [];
      const addCandidate = (media, kind, candidates) => {
        const url = media?.currentSrc || media?.src;
        if (url && !seenUrls.has(url)) {
          seenUrls.add(url);
          candidates.push({
            url,
            kind,
            duration: Number.isFinite(media.duration) ? media.duration : undefined,
            mediaSource: telegramMediaSourceUrls.get(url),
            blob: telegramBlobUrls.get(url)?.blob,
            sourceOrigin: new URL(url, location.href).origin,
            sourceType: telegramMediaSourceUrls.has(url)
              ? "MediaSource"
              : telegramBlobUrls.has(url)
                ? "Blob"
                : url.startsWith("blob:")
                  ? "Blob URL"
                  : "network URL",
          });
        }
      };

      const root = mediaContainer || button;
      const mediaElements = root.matches("audio, video")
        ? [root]
        : root.querySelectorAll("audio, video");
      for (const media of mediaElements) {
        addCandidate(
          media,
          media instanceof HTMLAudioElement ? "audio-element" : "video-element",
          media instanceof HTMLAudioElement ? audioCandidates : videoCandidates,
        );
      }

      for (let node = root, depth = 0; node && depth < 8; node = node.parentElement, depth += 1) {
        const playerAudio = node.audio;
        inspectedNodes.push({
          tag: node.tagName,
          className: typeof node.className === "string" ? node.className.slice(0, 120) : "",
          playerAudioType: playerAudio?.constructor?.name || typeof playerAudio,
          playerAudioHasSource: Boolean(playerAudio?.currentSrc || playerAudio?.src),
        });
        if (playerAudio && !(playerAudio instanceof HTMLVideoElement)) {
          addCandidate(playerAudio, "player-audio", audioCandidates);
        }
        if (node !== root && node.matches(".bubble, [class*='message']")) {
          break;
        }
      }

      const isVideoMessage = Boolean(
        root.matches("video") || root.querySelector("video") ||
          root.closest(".RoundVideo, .message-content.round"),
      );
      const isVoiceMessage = !isVideoMessage && Boolean(
        root.matches(".audio.is-voice, .message-content.voice .Audio") ||
          root.closest(".audio.is-voice, .message-content.voice"),
      );
      const expectedDuration = getMediaDuration(root, button, isVoiceMessage);
      const availableAudioPlayers = isVoiceMessage
        ? [...telegramAudioPlayers].filter((player) => player.currentSrc || player.src)
        : [];
      const inspectedAudioPlayers = await Promise.all(
        availableAudioPlayers.map(async (player) => {
          const url = player.currentSrc || player.src;
          const duration = matchesDuration(player.duration, expectedDuration)
            ? player.duration
            : await probeMediaDuration(url);
          return { player, duration };
        }),
      );
      const matchingAudioPlayers = inspectedAudioPlayers
        .filter(({ duration }) => matchesDuration(duration, expectedDuration))
        .map(({ player }) => player)
        .sort((left, right) => Number(left.paused) - Number(right.paused));
      const audioPlayersToTry = matchingAudioPlayers.length > 0
        ? matchingAudioPlayers
        : expectedDuration === undefined && availableAudioPlayers.length === 1
          ? availableAudioPlayers
          : [];
      for (const player of audioPlayersToTry) {
        addCandidate(player, "telegram-audio-player", audioCandidates);
      }
      const inspectedBlobUrls = [...telegramBlobUrls.entries()]
        .filter(([, metadata]) =>
          metadata.blob &&
          metadata.size > 0 &&
          !metadata.type.toLowerCase().startsWith("image/") &&
          !metadata.type.toLowerCase().startsWith("text/"))
        .sort((left, right) => right[1].createdAt - left[1].createdAt)
        .slice(0, 64);
      const availableAudioBlobs = (await Promise.all(
        inspectedBlobUrls.map(async ([url, metadata]) => {
          const header = await metadata.blob.slice(0, 16).arrayBuffer();
          if (!hasMediaSignature(new Uint8Array(header))) return undefined;
          return {
            url,
            ...metadata,
            duration: await probeMediaDuration(url, isVideoMessage ? "video" : "audio"),
          };
        }),
      )).filter(Boolean);
      const matchingAudioBlobs = availableAudioBlobs.filter(
        (blob) => matchesDuration(blob.duration, expectedDuration),
      );
      for (const blob of matchingAudioBlobs) {
        addCandidate(
          { src: blob.url, duration: blob.duration },
          isVideoMessage ? "telegram-video-blob" : "telegram-audio-blob",
          isVideoMessage ? videoCandidates : audioCandidates,
        );
      }

      const inspectedProgressiveUrls = [];
      if ((isVoiceMessage || isVideoMessage) && expectedDuration !== undefined) {
        const progressiveUrls = [...telegramProgressiveUrls.entries()]
          .sort((left, right) => right[1] - left[1])
          .slice(0, 64);
        for (let offset = 0; offset < progressiveUrls.length; offset += 16) {
          const batch = await Promise.all(
            progressiveUrls.slice(offset, offset + 16).map(async ([url]) => ({
              url,
              duration: await probeMediaDuration(url, isVideoMessage ? "video" : "audio"),
            })),
          );
          inspectedProgressiveUrls.push(...batch);
          const matches = batch.filter(({ duration }) =>
            matchesDuration(duration, expectedDuration));
          for (const match of matches) {
            addCandidate(
              { src: match.url, duration: match.duration },
              isVideoMessage ? "telegram-progressive-video" : "telegram-progressive-audio",
              isVideoMessage ? videoCandidates : audioCandidates,
            );
          }
          if (matches.length > 0) break;
        }
      }

      const candidates = isVideoMessage
        ? [...videoCandidates, ...audioCandidates]
        : audioCandidates;
      if (candidates.length === 0) {
        const error = new Error(
          (isVoiceMessage || isVideoMessage) && expectedDuration !== undefined
            ? `${isVideoMessage ? "Видео" : "Аудио"} этого сообщения недоступно без воспроизведения в Telegram`
            : "Не найден источник медиа у сообщения Telegram",
        );
        error.diagnostics = {
          rootTag: root.tagName,
          rootClass: typeof root.className === "string" ? root.className : "",
          voiceMessage: isVoiceMessage,
          videoMessage: isVideoMessage,
          audioElementCount: root.querySelectorAll("audio").length,
          videoElementCount: root.querySelectorAll("video").length,
          expectedDuration,
          trackedAudioPlayerCount: telegramAudioPlayers.size,
          availableAudioPlayerCount: availableAudioPlayers.length,
          matchingAudioPlayerCount: matchingAudioPlayers.length,
          createdBlobUrlCount,
          liveBlobUrlCount: telegramBlobUrls.size,
          inspectedBlobUrlCount: inspectedBlobUrls.length,
          availableBlobCandidateCount: availableAudioBlobs.length,
          matchingBlobCandidateCount: matchingAudioBlobs.length,
          capturedProgressiveUrlCount: telegramProgressiveUrls.size,
          inspectedProgressiveUrlCount: inspectedProgressiveUrls.length,
          matchingProgressiveUrlCount: inspectedProgressiveUrls.filter(({ duration }) =>
            matchesDuration(duration, expectedDuration)).length,
          progressiveAudioDurations: inspectedProgressiveUrls.map(({ duration }) =>
            Number.isFinite(duration) ? duration : null),
          blobCandidates: availableAudioBlobs.map(({ type, size, duration }) => ({
            type,
            size,
            duration: Number.isFinite(duration) ? duration : null,
          })),
          audioPlayers: availableAudioPlayers.map((player) => ({
            duration: Number.isFinite(player.duration) ? player.duration : null,
            paused: player.paused,
            readyState: player.readyState,
            sourceType: (player.currentSrc || player.src).startsWith("blob:")
              ? "blob"
              : new URL(player.currentSrc || player.src, location.href).pathname.includes("/progressive/")
                ? "Telegram progressive URL"
                : "url",
          })),
          probedAudioPlayerDurations: inspectedAudioPlayers.map(({ duration }) =>
            Number.isFinite(duration) ? duration : null),
          inspectedNodes,
        };
        throw error;
      }

      let audio = null;
      let selectedCandidate = null;
      let selectedContentType = null;
      let lastFailure = "источник не содержит аудио";
      let fallbackUrl;
      const diagnostics = [];
      for (const candidate of candidates) {
        try {
          let payload;
          let contentType;
          let sourceBufferCount;
          let fetchError;
          try {
            const fetched = await fetchMediaWithoutPlayback(candidate.url);
            payload = fetched.payload;
            contentType = fetched.contentType;
          } catch (error) {
            fetchError = error;
          }

          let signatureValid =
            payload?.byteLength > 0 && hasMediaSignature(new Uint8Array(payload));
          if (!signatureValid && candidate.blob) {
            payload = await candidate.blob.arrayBuffer();
            contentType = candidate.blob.type || "неизвестный тип";
            signatureValid =
              payload.byteLength > 0 && hasMediaSignature(new Uint8Array(payload));
          }
          if (!signatureValid && candidate.mediaSource) {
            const captured = readCapturedMediaSource(candidate.mediaSource);
            if (captured) {
              payload = captured.payload;
              contentType = captured.contentType;
              sourceBufferCount = captured.segmentCount;
              signatureValid =
                payload.byteLength > 0 && hasMediaSignature(new Uint8Array(payload));
            }
          }
          if (!payload) throw fetchError || new Error("Источник аудио пуст");

          diagnostics.push({
            kind: candidate.kind,
            duration: candidate.duration,
            sourceOrigin: candidate.sourceOrigin,
            sourceType: candidate.sourceType,
            sourceBufferCount,
            contentType,
            bytes: payload.byteLength,
            mediaSignature: signatureValid,
          });
          if (signatureValid) {
            audio = payload;
            selectedCandidate = candidate;
            selectedContentType = contentType;
            break;
          }
          lastFailure = `${contentType}, ${payload.byteLength} байт`;
        } catch (error) {
          lastFailure = `${candidate.kind}: ${error.message}`;
          if (
            !fallbackUrl &&
            candidate.sourceType === "network URL" &&
            /^https:\/\//i.test(candidate.url)
          ) {
            fallbackUrl = candidate.url;
          }
          diagnostics.push({
            kind: candidate.kind,
            duration: candidate.duration,
            sourceType: candidate.sourceType,
            error: error.message,
          });
        }
      }

      if (!audio) {
        const details = diagnostics
          .map(({ kind, duration, status, error, contentType, bytes, mediaSignature, sourceType, sourceOrigin }) => {
            const sourceDuration = Number.isFinite(duration) ? ` ${duration.toFixed(2)}s` : "";
            const outcome = error || (status ? `HTTP ${status}` :
              `${contentType || "response"} ${bytes || 0}B signature=${Boolean(mediaSignature)}`);
            return `${kind}${sourceDuration}${sourceType ? ` ${sourceType}` : ""}` +
              `${sourceOrigin ? ` (${sourceOrigin})` : ""}: ${outcome}`;
          })
          .join("; ");
        const error = new Error(`Telegram не вернул аудио (${details || lastFailure})`);
        error.diagnostics = diagnostics;
        error.fallbackUrl = fallbackUrl;
        throw error;
      }

      console.info(
        "[Telegram Voice Transcriber] selected media source",
        JSON.stringify({
          kind: selectedCandidate.kind,
          contentType: selectedContentType,
          bytes: audio.byteLength,
          voiceMessage: isVoiceMessage,
          videoMessage: isVideoMessage,
          expectedDuration,
          sourceDuration: selectedCandidate.duration,
          sourceType: selectedCandidate.sourceType,
        }),
      );
      window.postMessage(
        {
          channel: CHANNEL,
          type: "audio-response",
          requestId: request.requestId,
          ok: true,
          audio,
          sourceKind: selectedCandidate.kind,
          contentType: selectedContentType,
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
          diagnostics: error.diagnostics,
          fallbackUrl: error.fallbackUrl,
        },
        location.origin,
      );
    }
  });
})();
