#!/usr/bin/env python3
"""
ProAudio Local XTTS-v2 Server
Provides free, offline AI voice synthesis using Coqui TTS (XTTS-v2 model).

SETUP (one time):
  pip install TTS fastapi uvicorn soundfile

RUN:
  python server.py

Then in ProAudio, set provider to "Local XTTS" and server URL to http://localhost:7860

VOICES:
  Drop any .wav reference files into the samples/ folder.
  They appear as selectable voices after clicking "Load Speakers".
  Aim for 6-30 seconds of clean, noise-free audio per reference file.

NOTE:
  First run downloads the XTTS-v2 model (~2 GB) from Hugging Face.
  GPU (CUDA) speeds generation up significantly but CPU works fine.
"""

import io
import os
import sys
import logging

logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
log = logging.getLogger(__name__)

try:
    from fastapi import FastAPI, HTTPException
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.responses import StreamingResponse
    from pydantic import BaseModel
    import uvicorn
except ImportError:
    sys.exit("Missing dependencies. Run:  pip install fastapi uvicorn")

try:
    import soundfile as sf
except ImportError:
    sys.exit("Missing soundfile. Run:  pip install soundfile")

app = FastAPI(title="ProAudio Local TTS", version="1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

SAMPLES_DIR = os.path.join(os.path.dirname(__file__), "samples")
os.makedirs(SAMPLES_DIR, exist_ok=True)

# Lazy-load the TTS model on first request (avoids slow startup)
_tts = None

def get_tts():
    global _tts
    if _tts is None:
        log.info("Loading XTTS-v2 model (first run downloads ~2 GB)...")
        try:
            import torch
            from TTS.api import TTS
            use_gpu = torch.cuda.is_available()
            log.info(f"Using {'GPU' if use_gpu else 'CPU'}")
            _tts = TTS("tts_models/multilingual/multi-dataset/xtts_v2", gpu=use_gpu)
            log.info("Model loaded successfully.")
        except ImportError:
            raise HTTPException(status_code=500, detail="TTS not installed. Run: pip install TTS")
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"Model load failed: {e}")
    return _tts


# ── Routes ────────────────────────────────────────────────────────────────────

@app.get("/health")
def health():
    """Connection test endpoint — does NOT load the model."""
    return {"status": "ok", "model": "xtts_v2", "samples_dir": SAMPLES_DIR}


@app.get("/speakers")
def list_speakers():
    """Return all .wav files in the samples/ directory as available voices."""
    exts = (".wav", ".mp3", ".m4a", ".flac")
    files = [
        f for f in os.listdir(SAMPLES_DIR)
        if os.path.splitext(f)[1].lower() in exts
    ]
    files.sort()
    speakers = [{"id": f, "name": os.path.splitext(f)[0]} for f in files]
    return {"speakers": speakers, "count": len(speakers)}


class TTSRequest(BaseModel):
    text: str
    speaker_wav: str | None = None   # filename relative to samples/
    language: str = "en"


@app.post("/tts")
def synthesize(req: TTSRequest):
    """Generate speech from text, optionally cloned from a reference speaker file."""
    if not req.text.strip():
        raise HTTPException(status_code=400, detail="text cannot be empty")

    tts = get_tts()

    speaker_path = None
    if req.speaker_wav:
        candidate = os.path.join(SAMPLES_DIR, req.speaker_wav)
        if os.path.exists(candidate):
            speaker_path = candidate
        else:
            log.warning(f"Speaker file not found: {candidate}")

    try:
        if speaker_path:
            log.info(f"Generating '{req.text[:60]}' with speaker '{req.speaker_wav}' [{req.language}]")
            wav = tts.tts(text=req.text, speaker_wav=speaker_path, language=req.language)
        else:
            log.info(f"Generating '{req.text[:60]}' (no reference) [{req.language}]")
            # Use a built-in speaker when no reference provided
            speakers = tts.speakers if hasattr(tts, "speakers") and tts.speakers else None
            if speakers:
                wav = tts.tts(text=req.text, speaker=speakers[0], language=req.language)
            else:
                wav = tts.tts(text=req.text, language=req.language)

        # Encode to WAV in memory
        sample_rate = tts.synthesizer.output_sample_rate
        buf = io.BytesIO()
        sf.write(buf, wav, sample_rate, format="WAV", subtype="PCM_16")
        buf.seek(0)

        return StreamingResponse(
            buf,
            media_type="audio/wav",
            headers={"Content-Disposition": "inline; filename=tts.wav"},
        )

    except Exception as e:
        log.error(f"Synthesis failed: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# ── Entry point ───────────────────────────────────────────────────────────────

if __name__ == "__main__":
    print()
    print("=" * 60)
    print("  ProAudio Local XTTS-v2 Server")
    print("=" * 60)
    print(f"  Samples folder : {SAMPLES_DIR}")
    print(f"  Server address : http://localhost:7860")
    print()
    print("  Drop .wav reference files into the samples/ folder,")
    print("  then click 'Load Speakers' in ProAudio.")
    print()
    print("  Press Ctrl+C to stop.")
    print("=" * 60)
    print()

    uvicorn.run(app, host="0.0.0.0", port=7860, reload=False, log_level="warning")
