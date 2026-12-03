import json
import sys

MODEL_NAME = sys.argv[1] if len(sys.argv) > 1 else "gigaam-v3-e2e-ctc"

try:
    import onnx_asr
except Exception as exc:
    print(json.dumps({"error": f"Cannot import onnx-asr: {exc}"}), flush=True)
    raise SystemExit(1)

try:
    model = onnx_asr.load_model(MODEL_NAME)
except Exception as exc:
    print(json.dumps({"error": f"Cannot load GigaAM ONNX model {MODEL_NAME}: {exc}"}), flush=True)
    raise SystemExit(1)

print(json.dumps({"ready": True, "model": MODEL_NAME}), flush=True)

for line in sys.stdin:
    try:
        request = json.loads(line)
        result = model.recognize(request["path"])
        text = str(result)
        print(json.dumps({"text": text}), flush=True)
    except Exception as exc:
        print(json.dumps({"error": str(exc)}), flush=True)
