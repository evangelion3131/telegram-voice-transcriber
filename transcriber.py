import array
import json
import logging
import math
import sys
import time
import wave

MODEL_NAME = sys.argv[1] if len(sys.argv) > 1 else "gigaam-v4-e2e-ctc"

logging.basicConfig(
    stream=sys.stderr,
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
)
logger = logging.getLogger("gigaam-worker")


def inspect_wav(path):
    with wave.open(path, "rb") as audio:
        sample_rate = audio.getframerate()
        channels = audio.getnchannels()
        frame_count = audio.getnframes()
        sample_width = audio.getsampwidth()
        frames = audio.readframes(frame_count)

    peak = None
    rms = None
    if sample_width == 2 and frames:
        samples = array.array("h")
        samples.frombytes(frames)
        if sys.byteorder != "little":
            samples.byteswap()
        peak = max(abs(sample) for sample in samples)
        rms = round(math.sqrt(sum(sample * sample for sample in samples) / len(samples)), 2)

    return {
        "duration": round(frame_count / sample_rate, 2) if sample_rate else 0,
        "sample_rate": sample_rate,
        "channels": channels,
        "sample_width": sample_width,
        "peak": peak,
        "rms": rms,
    }

try:
    import onnx_asr
except Exception as exc:
    logger.exception("failed to import onnx-asr")
    print(json.dumps({"error": f"Cannot import onnx-asr: {exc}"}), flush=True)
    raise SystemExit(1)

try:
    model = onnx_asr.load_model(MODEL_NAME)
except Exception as exc:
    logger.exception("failed to load model %s", MODEL_NAME)
    print(json.dumps({"error": f"Cannot load GigaAM ONNX model {MODEL_NAME}: {exc}"}), flush=True)
    raise SystemExit(1)

logger.info("model ready: %s", MODEL_NAME)
print(json.dumps({"ready": True, "model": MODEL_NAME}), flush=True)

for request_id, line in enumerate(sys.stdin, start=1):
    started = time.monotonic()
    try:
        request = json.loads(line)
        if not isinstance(request, dict) or not isinstance(request.get("path"), str):
            raise ValueError("request must contain a string 'path'")
        logger.info("request=%d started", request_id)
        result = model.recognize(request["path"])
        text = str(result).strip()
        if not text:
            stats = inspect_wav(request["path"])
            logger.warning(
                "request=%d empty_result audio_stats=%s result_type=%s",
                request_id,
                stats,
                type(result).__name__,
            )
            print(
                json.dumps({"error": "No speech detected; recognition returned empty text"}),
                flush=True,
            )
            continue

        print(json.dumps({"text": text}), flush=True)
        logger.info(
            "request=%d completed duration=%.3fs text_length=%d",
            request_id,
            time.monotonic() - started,
            len(text),
        )
    except Exception as exc:
        logger.exception(
            "request=%d failed duration=%.3fs",
            request_id,
            time.monotonic() - started,
        )
        print(json.dumps({"error": str(exc)}), flush=True)
