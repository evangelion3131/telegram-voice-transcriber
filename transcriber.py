import array
import json
import logging
import math
import os
import sys
import time
import wave

json_fd = os.dup(1)
json_out = os.fdopen(json_fd, "w", buffering=1, encoding="utf-8")

os.dup2(2, 1)
sys.stdout = sys.stderr

MODEL_NAME = sys.argv[1] if len(sys.argv) > 1 else "gigaam-v4-e2e-ctc"

os.environ.setdefault("ORT_LOG_SEVERITY_LEVEL", "3")
logging.basicConfig(
    stream=sys.stderr,
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
)
logger = logging.getLogger("gigaam-worker")

_cuda_dll_directory_handles = []
cuda_lib_dir = os.environ.get("GIGAAM_CUDA_LIB_DIR")
if sys.platform == "win32" and cuda_lib_dir:
    try:
        _cuda_dll_directory_handles.append(os.add_dll_directory(cuda_lib_dir))
    except OSError:
        logger.warning("could not register CUDA runtime DLL directory", exc_info=True)


def send_json(payload):
    json_out.write(json.dumps(payload, ensure_ascii=False) + "\n")
    json_out.flush()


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
    import onnxruntime as ort
    import onnx_asr
except Exception as exc:
    logger.exception("failed to import onnxruntime/onnx-asr")
    send_json({"error": f"Cannot import onnx-asr: {exc}"})
    raise SystemExit(1)


def load_model():
    sess_options = ort.SessionOptions()
    sess_options.enable_cpu_mem_arena = False
    sess_options.enable_mem_pattern = False

    available_providers = ort.get_available_providers()
    if "CUDAExecutionProvider" in available_providers:
        preload_dlls = getattr(ort, "preload_dlls", None)
        if preload_dlls:
            try:
                preload_dlls(directory=cuda_lib_dir or None)
            except Exception:
                logger.warning("could not preload CUDA/cuDNN libraries", exc_info=True)
        try:
            model = onnx_asr.load_model(
                MODEL_NAME,
                providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
                sess_options=sess_options,
            )
            logger.info("loaded model with CUDA provider; available providers: %s", available_providers)
            return model
        except Exception as exc:
            logger.warning("CUDA model initialization failed; falling back to CPU: %s", exc)
    else:
        logger.info("CUDA provider is unavailable; using CPU")

    return onnx_asr.load_model(
        MODEL_NAME,
        providers=["CPUExecutionProvider"],
        sess_options=sess_options,
    )


try:
    model = load_model()
except Exception as exc:
    logger.exception("failed to load model %s", MODEL_NAME)
    send_json({"error": f"Cannot load GigaAM ONNX model {MODEL_NAME}: {exc}"})
    raise SystemExit(1)

logger.info("model ready: %s | available ort providers: %s", MODEL_NAME, ort.get_available_providers())
send_json({"ready": True, "model": MODEL_NAME})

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
            send_json({"error": "No speech detected; recognition returned empty text"})
            continue

        send_json({"text": text})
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
        send_json({"error": str(exc)})
