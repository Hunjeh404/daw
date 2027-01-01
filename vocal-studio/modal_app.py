from __future__ import annotations

import os
import uuid
from pathlib import Path
from typing import Any

import modal
from fastapi import Depends, FastAPI, File, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse

LEAP_REV = "main"
LEAP_DIR = "/opt/leap"

# DAW(GitHub Pages)에서 부르는 서버. 잔향 제거, 원곡 보컬 분리(Leap Xe)를 한다.
DAW_ORIGINS = ["https://hunjeh404.github.io"]

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "git", "libsndfile1", "build-essential", "wget", "libportaudio2", "libgomp1", "libgl1", "libglib2.0-0")
    .pip_install(
        "torch==2.4.1",
        "torchaudio==2.4.1",
        "torchvision==0.19.1",
        extra_index_url="https://download.pytorch.org/whl/cu121",
    )
    .pip_install(
        "fastapi[standard]",
        "python-multipart",
        "numpy<2.0",
        "soundfile",
        "audio-separator[gpu]",
    )
    .run_commands(
        f"mkdir -p {LEAP_DIR}",
        f"wget -q -O {LEAP_DIR}/bs_roformer_leap_xe_voc.ckpt https://huggingface.co/pcunwa/BS-Roformer-Leap/resolve/{LEAP_REV}/Xe/bs_leap_xe_voc.ckpt",
        f"wget -q -O {LEAP_DIR}/bs_roformer_leap_xe_voc.yaml https://huggingface.co/pcunwa/BS-Roformer-Leap/resolve/{LEAP_REV}/Xe/leap_xe_config_voc.yaml",
        f"test -s {LEAP_DIR}/bs_roformer_leap_xe_voc.ckpt && test -s {LEAP_DIR}/bs_roformer_leap_xe_voc.yaml",
    )
    .add_local_dir("pipeline", remote_path="/root/pipeline")
)

app = modal.App("my-personal-vocal-app", image=image)
vol = modal.Volume.from_name("my-vocal-storage", create_if_missing=True)
job_store = modal.Dict.from_name("my-vocal-jobs", create_if_missing=True)

MOUNT_DIR = Path("/data")
JOBS_DIR = MOUNT_DIR / "jobs"
CACHE_DIR = MOUNT_DIR / "model_cache"

pin_secret = modal.Secret.from_name("my-vocal-pin", required_keys=["MY_VOCAL_PIN"])


def verify_pin(x_app_pin: str = Header(default="")):
    if x_app_pin != os.environ.get("MY_VOCAL_PIN", "123456"):
        raise HTTPException(status_code=401, detail="PIN 번호가 일치하지 않습니다.")


def _set_job(job_id: str, status: str, progress: int, message: str, extra: dict[str, Any] | None = None):
    data = {"job_id": job_id, "status": status, "progress": progress, "message": message}
    if extra:
        data.update(extra)
    job_store[job_id] = data


@app.function(gpu="L4", volumes={"/data": vol}, timeout=900)
def worker_dereverb(job_id: str, in_wav: str):
    import shutil

    from pipeline.neural_bridges import remove_reverb

    job_dir = JOBS_DIR / job_id
    try:
        vol.reload()
        _set_job(job_id, "running", 30, "잔향 제거 중")
        dry = remove_reverb(in_wav, work_dir=str(job_dir / "sep"), model_cache_dir=str(CACHE_DIR / "audio_separator"))
        shutil.copy2(dry, job_dir / "result.wav")
        vol.commit()
        _set_job(job_id, "done", 100, "잔향 제거 완료")
    except Exception as e:
        _set_job(job_id, "failed", 0, f"잔향 제거 오류: {e}")


@app.function(gpu="L4", volumes={"/data": vol}, timeout=1200)
def worker_vocals(job_id: str, in_wav: str):
    import shutil

    from pipeline.neural_bridges import extract_vocals

    job_dir = JOBS_DIR / job_id
    try:
        vol.reload()
        _set_job(job_id, "running", 30, "원곡에서 보컬 분리 중")
        vocals = extract_vocals(in_wav, work_dir=str(job_dir / "sep"), model_dir=LEAP_DIR)
        shutil.copy2(vocals, job_dir / "result.wav")
        vol.commit()
        _set_job(job_id, "done", 100, "보컬 분리 완료")
    except Exception as e:
        _set_job(job_id, "failed", 0, f"보컬 분리 오류: {e}")


web = FastAPI(title="My Vocal Studio")
web.add_middleware(
    CORSMiddleware,
    allow_origins=DAW_ORIGINS,
    allow_methods=["GET", "POST"],
    allow_headers=["X-App-Pin"],
)


async def _save_input(file: UploadFile) -> tuple[str, Path]:
    job_id = uuid.uuid4().hex[:10]
    job_dir = JOBS_DIR / job_id
    job_dir.mkdir(parents=True, exist_ok=True)
    in_path = job_dir / "input.wav"
    in_path.write_bytes(await file.read())
    vol.commit()
    return job_id, in_path


@web.post("/api/dereverb", dependencies=[Depends(verify_pin)])
async def start_dereverb(file: UploadFile = File(...)):
    job_id, in_path = await _save_input(file)
    _set_job(job_id, "queued", 5, "GPU 깨우는 중")
    worker_dereverb.spawn(job_id, str(in_path))
    return {"job_id": job_id}


@web.post("/api/vocals", dependencies=[Depends(verify_pin)])
async def start_vocals(file: UploadFile = File(...)):
    job_id, in_path = await _save_input(file)
    _set_job(job_id, "queued", 5, "GPU 깨우는 중")
    worker_vocals.spawn(job_id, str(in_path))
    return {"job_id": job_id}


@web.get("/api/jobs/{job_id}", dependencies=[Depends(verify_pin)])
def job_status(job_id: str):
    if job_id not in job_store:
        return JSONResponse({"status": "failed", "progress": 0, "message": "작업을 찾을 수 없습니다."}, status_code=404)
    return job_store[job_id]


@web.get("/api/jobs/{job_id}/audio", dependencies=[Depends(verify_pin)])
def get_audio(job_id: str):
    vol.reload()
    path = JOBS_DIR / job_id / "result.wav"
    if not path.exists():
        raise HTTPException(status_code=404, detail="결과 파일이 없습니다.")
    return FileResponse(str(path), media_type="audio/wav", filename=f"{job_id}.wav")


@app.function(volumes={"/data": vol}, secrets=[pin_secret])
@modal.asgi_app()
def fastapi_app():
    return web
