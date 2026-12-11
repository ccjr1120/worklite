import logging
import os
import shutil
import subprocess
import tempfile
import wave
from contextlib import asynccontextmanager
from pathlib import Path
from threading import Lock

from fastapi import FastAPI, HTTPException, UploadFile
from mlx_audio.stt import load

MODEL = "mlx-community/Qwen3-ASR-1.7B-8bit"
MAX_BYTES = 25 * 1024 * 1024
MAX_SECONDS = 120
SAMPLE_RATE = 16000
inference_lock = Lock()
logger = logging.getLogger("uvicorn.error")


@asynccontextmanager
async def lifespan(app):
    ffmpeg = os.environ.get("ASR_FFMPEG", "ffmpeg")
    if not shutil.which(ffmpeg):
        raise RuntimeError("ffmpeg was not found. Install it or set ASR_FFMPEG.")
    app.state.ffmpeg = ffmpeg
    app.state.model = load(MODEL)
    yield


app = FastAPI(lifespan=lifespan)


@app.get("/health")
def health():
    return {"status": "ok", "model": MODEL}


def normalize(audio, output):
    # Decode at most one second beyond the limit so oversized audio can be rejected.
    command = [
        app.state.ffmpeg, "-nostdin", "-v", "error", "-xerror",
        "-protocol_whitelist", "file",
        "-format_whitelist", "matroska,webm,wav,mov,mp4,m4a,3gp,3g2,mj2,ogg,mp3,flac,aiff,aac",
        "-i", audio, "-map", "0:a:0", "-t", str(MAX_SECONDS + 1),
        "-ac", "1", "-ar", str(SAMPLE_RATE), "-c:a", "pcm_s16le", output,
    ]
    try:
        subprocess.run(command, check=True, capture_output=True, timeout=15)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as cause:
        raise HTTPException(422, "无法解码录音，请确认音频格式或重新录制。") from cause

    with wave.open(str(output), "rb") as wav:
        frames = wav.getnframes()
    if frames == 0:
        raise HTTPException(400, "录音为空。")
    if frames > MAX_SECONDS * SAMPLE_RATE:
        raise HTTPException(413, "录音超过 120 秒。")


@app.post("/transcribe")
def transcribe(audio: UploadFile):
    if not audio.size:
        raise HTTPException(400, "录音为空。")
    if audio.size > MAX_BYTES:
        raise HTTPException(413, "录音超过 25 MiB。")
    if not inference_lock.acquire(blocking=False):
        raise HTTPException(503, "本地语音服务正在转写，请稍后重试。")

    try:
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "upload"
            output = Path(directory) / "normalized.wav"
            with source.open("wb") as target:
                shutil.copyfileobj(audio.file, target)
            normalize(source, output)
            try:
                result = app.state.model.generate(str(output))
            except Exception as cause:
                logger.exception("ASR inference failed")
                raise HTTPException(503, "本地语音识别失败，请查看 ASR 服务日志。") from cause
            return {"text": result.text.strip()}
    finally:
        inference_lock.release()
