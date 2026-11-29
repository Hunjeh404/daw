"""Run both inference paths using an existing model without modifying its registry."""
import subprocess
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

from .voice_engine import MultiVoiceEngine


def verify_model(engine: MultiVoiceEngine, model_name: str) -> dict:
    model = engine.list_models()[model_name]
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        local = MultiVoiceEngine(str(engine.applio_dir), str(work / "models"), engine.python_bin)
        folder = local.models_dir / model.name
        folder.mkdir()
        (folder / "voice.pth").symlink_to(model.pth_path)
        meta = model.pth_path.parent / "meta.json"
        if meta.exists():
            (folder / "meta.json").symlink_to(meta)

        sr = 44100
        t = np.arange(3 * sr) / sr
        source = work / "input.wav"
        sf.write(source, .2 * np.sin(2*np.pi*(165*t+14*t*t)) * (.4+.6*np.sin(4*np.pi*t)**2), sr)
        result = {}
        for use_index in (False, True):
            if use_index:
                index = folder / "voice.index"
                if model.index_path:
                    index.symlink_to(model.index_path)
                else:
                    # A throwaway index verifies the optional CLI path on first deployment.
                    script = (
                        "import sys, torch, faiss, numpy as np; "
                        "version=torch.load(sys.argv[1],map_location='cpu',weights_only=True).get('version','v1'); "
                        "n=768 if version=='v2' else 256; idx=faiss.IndexFlatL2(n); "
                        "idx.add(np.random.default_rng(11).normal(size=(30,n)).astype('float32')); "
                        "faiss.write_index(idx,sys.argv[2])"
                    )
                    subprocess.run([engine.python_bin, "-c", script, str(model.pth_path), str(index)], check=True)
            out = work / ("with.wav" if use_index else "without.wav")
            local.convert_vocal_chunked(str(source), str(out), model.name)
            samples, rate = sf.read(out)
            if len(samples) != 3 * rate or not np.isfinite(samples).all() or np.max(np.abs(samples)) < 1e-6:
                raise RuntimeError("시험 WAV 검증에 실패했습니다.")
            result[out.stem] = {"frames": len(samples), "sample_rate": rate}
        return result
