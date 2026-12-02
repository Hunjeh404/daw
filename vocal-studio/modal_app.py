from __future__ import annotations

import os
import uuid
from pathlib import Path
from typing import Any

import modal
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse

APPLIO_REV = "b04a24baec709cbfac1e4bb9e960dde730906b62"
LEAP_REV = "main"
LEAP_DIR = "/opt/leap"

# DAW(GitHub Pages)에서 부르는 서버. 잔향 제거, 원곡 보컬 분리(Leap Xe), 목소리 변환(RVC)을 한다.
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
        "mkdir -p /opt/external",
        f"git init /opt/external/Applio && cd /opt/external/Applio && git fetch --depth 1 https://github.com/IAHispano/Applio.git {APPLIO_REV} && git checkout --detach FETCH_HEAD",
        "cd /opt/external/Applio && python -m venv .venv && .venv/bin/pip install -r requirements-engine.txt",
        "cd /opt/external/Applio && .venv/bin/python core.py infer --help && .venv/bin/python core.py prerequisites --no-pretraineds-hifigan --models --no-exe",
        "cd /opt/external/Applio && test -s rvc/models/predictors/rmvpe.pt && test -s rvc/models/embedders/contentvec/pytorch_model.bin && test -s rvc/models/embedders/contentvec/config.json",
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
MODELS_DIR = MOUNT_DIR / "models"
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


@app.function(gpu="L4", volumes={"/data": vol}, timeout=1200)
def smoke_model(model: str):
    from pipeline.smoke import verify_model
    from pipeline.voice_engine import MultiVoiceEngine

    vol.reload()
    return verify_model(MultiVoiceEngine(models_dir=str(MODELS_DIR)), model)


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


@app.function(gpu="L4", volumes={"/data": vol}, timeout=1200)
def worker_convert(job_id: str, in_wav: str, model_name: str, pitch_shift: int, index_rate: float, protect: float, model_revision: str = ""):
    from pipeline.voice_engine import MultiVoiceEngine

    job_dir = JOBS_DIR / job_id
    try:
        vol.reload()
        _set_job(job_id, "running", 30, f"[{model_name}] 목소리로 바꾸는 중")
        engine = MultiVoiceEngine(applio_dir="/opt/external/Applio", models_dir=str(MODELS_DIR))
        engine.convert_vocal_chunked(
            input_wav=in_wav,
            output_wav=str(job_dir / "result.wav"),
            model_name=model_name,
            pitch_shift=pitch_shift,
            index_rate=index_rate,
            protect=protect,
            model_revision=model_revision,
        )
        vol.commit()
        _set_job(job_id, "done", 100, "목소리 변환 완료")
    except Exception as e:
        _set_job(job_id, "failed", 0, f"변환 오류: {e}")


web = FastAPI(title="My Vocal Studio")
web.add_middleware(
    CORSMiddleware,
    allow_origins=DAW_ORIGINS,
    allow_methods=["GET", "POST", "DELETE"],
    allow_headers=["X-App-Pin"],
)


def _engine():
    from pipeline.voice_engine import MultiVoiceEngine

    return MultiVoiceEngine(applio_dir="/opt/external/Applio", models_dir=str(MODELS_DIR))


async def _save_input(file: UploadFile) -> tuple[str, Path]:
    job_id = uuid.uuid4().hex[:10]
    job_dir = JOBS_DIR / job_id
    job_dir.mkdir(parents=True, exist_ok=True)
    in_path = job_dir / "input.wav"
    in_path.write_bytes(await file.read())
    vol.commit()
    return job_id, in_path


@web.get("/api/models", dependencies=[Depends(verify_pin)])
def list_models():
    vol.reload()
    return {"models": [info.to_dict() for info in _engine().list_models().values()]}


@web.post("/api/models/upload", dependencies=[Depends(verify_pin)])
async def upload_model(
    model_name: str = Form(...),
    pth_file: UploadFile = File(...),
    index_file: UploadFile | None = File(default=None),
):
    vol.reload()
    pth_bytes = await pth_file.read()
    idx_bytes = await index_file.read() if (index_file and index_file.filename) else None
    info = _engine().register_uploaded_model(model_name=model_name, pth_bytes=pth_bytes, index_bytes=idx_bytes)
    vol.commit()
    return {"ok": True, "model": info.to_dict()}


@web.delete("/api/models/{model_name}", dependencies=[Depends(verify_pin)])
def delete_model(model_name: str):
    vol.reload()
    engine = _engine()
    if model_name not in engine.list_models() or not engine.delete_model(model_name):
        raise HTTPException(status_code=404, detail="모델을 찾을 수 없습니다.")
    vol.commit()
    return {"ok": True}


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


@web.post("/api/convert", dependencies=[Depends(verify_pin)])
async def start_convert(
    file: UploadFile = File(...),
    model_name: str = Form(...),
    pitch_shift: int = Form(0),
    index_rate: float = Form(0.65),
    model_revision: str = Form(""),
    protect: float = Form(0.38),
):
    job_id, in_path = await _save_input(file)
    _set_job(job_id, "queued", 5, "GPU 깨우는 중")
    worker_convert.spawn(job_id, str(in_path), model_name, pitch_shift, index_rate, protect, model_revision)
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
