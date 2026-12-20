import sys
import json
import time
import os
import soundfile as sf
from kokoro_onnx import Kokoro


def main():
    if len(sys.argv) < 3:
        sys.stderr.write("Usage: kokoro_worker.py <model.onnx> <voices.bin>\n")
        sys.exit(1)

    model_path = sys.argv[1]
    voices_path = sys.argv[2]

    t0 = time.time()
    kokoro = Kokoro(model_path, voices_path)
    load_ms = int((time.time() - t0) * 1000)
    sys.stdout.write(json.dumps({"ready": True, "load_ms": load_ms}) + "\n")
    sys.stdout.flush()

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            text = str(req.get("text") or "").strip()
            out_path = str(req.get("out") or "").strip()
            voice = str(req.get("voice") or os.environ.get("KOKORO_VOICE") or "bm_george")
            speed = float(req.get("speed") or 1.05)
            default_lang = "en-gb" if voice.startswith(("bm_", "bf_")) else "en-us"
            lang = str(req.get("lang") or default_lang)

            if not text or not out_path:
                raise ValueError("Missing text or out path")

            ts = time.time()
            samples, sample_rate = kokoro.create(text, voice=voice, speed=speed, lang=lang)
            sf.write(out_path, samples, sample_rate)
            ms = int((time.time() - ts) * 1000)
            sys.stdout.write(json.dumps({"ok": True, "ms": ms, "voice": voice}) + "\n")
            sys.stdout.flush()
        except Exception as err:
            sys.stdout.write(json.dumps({"ok": False, "error": str(err)}) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
