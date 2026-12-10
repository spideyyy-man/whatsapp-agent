# Writes out one voice note for Buddy (voice.mjs): faster-whisper on the CPU, English, from the local model cache only.
# Usage: python -I transcribe.py <audio file> <model size>
import subprocess
import sys

import numpy as np
from faster_whisper import WhisperModel

sys.stdout.reconfigure(encoding="utf-8")
audio, size = sys.argv[1], sys.argv[2]
# ffmpeg decodes: faster-whisper 1.2.1's own decoder passes PyAV 19 an argument it no longer takes (metadata_errors)
decoded = subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-i", audio, "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
                         capture_output=True)
if decoded.returncode != 0:
    sys.exit("ffmpeg could not read the audio: " + decoded.stderr.decode(errors="replace").strip()[-200:])
model = WhisperModel(size, device="cpu", compute_type="int8")
# the prompt makes "Buddy" and the command words likelier than look-alikes such as "body"
segments, _ = model.transcribe(np.frombuffer(decoded.stdout, np.float32), language="en", beam_size=1, vad_filter=True,
                               initial_prompt="Buddy run, Buddy start, Buddy status, Buddy runs, Buddy remind, Buddy note.")
print(" ".join(s.text.strip() for s in segments).strip())
