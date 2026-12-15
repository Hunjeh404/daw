"""Local VST3 bounce for DAW 4 Hoon-jay. Run without arguments for file dialogs."""
import argparse
import io
import math
import os
from pathlib import Path
import struct
import sys

import mido
import numpy as np
from pedalboard import load_plugin


def score(path):
    # Mido iterates in seconds, with delta times across ALL messages (including
    # tempo and other meta events). Pedalboard expects absolute times in seconds.
    clock = 0.0
    events = []
    for msg in mido.MidiFile(file=io.BytesIO(path.read_bytes())):
        clock += msg.time
        if clock > 1200:
            raise ValueError("한 파일당 최대 20분까지 지원합니다.")
        if msg.type in ("note_on", "note_off", "control_change", "pitchwheel",
                        "aftertouch", "polytouch"):
            events.append(msg.copy(time=clock))
    if not any(m.type == "note_on" and m.velocity > 0 for m in events):
        raise ValueError("연주할 MIDI 음표가 없습니다.")
    return events, clock


def write_float(path, audio, rate):
    audio = np.asarray(audio, dtype="<f4")
    if audio.ndim != 2 or audio.shape[0] not in (1, 2):
        raise ValueError("모노 또는 스테레오 출력을 선택하세요.")
    channels, frames = audio.shape
    if not np.isfinite(audio).all() or not np.any(audio):
        raise ValueError("악기 출력이 비어 있거나 손상됐습니다. 프리셋과 MIDI 채널을 확인하세요.")
    header = struct.pack(
        "<4sI4s4sIHHIIHHH4sII4sI",
        b"RIFF", audio.nbytes + 50, b"WAVE", b"fmt ", 18, 3, channels,
        rate, rate * channels * 4, channels * 4, 32, 0,
        b"fact", 4, frames, b"data", audio.nbytes,
    )
    # Exclusive create. A pre-existing take is never replaced.
    with path.open("xb") as stream:
        try:
            stream.write(header)
            for i in range(0, frames, 131072):
                stream.write(audio[:, i:i+131072].T.tobytes())
        except BaseException:
            stream.close()
            path.unlink(missing_ok=True)
            raise


def bounce(plugin, midi, target, rate=44100, tail=3.0):
    messages, end = score(midi)
    if not math.isfinite(tail) or not 0 <= tail <= 30:
        raise ValueError("잔향 시간은 0~30초로 지정하세요.")
    if target.exists():
        raise FileExistsError(f"같은 이름의 파일이 있습니다. 다른 이름을 사용하세요. {target}")
    audio = plugin(messages, duration=end+tail, sample_rate=rate, num_channels=2)
    write_float(target, audio, rate)


def main():
    parser = argparse.ArgumentParser(description="보정 MIDI를 PC의 VST3 악기로 재연주합니다.")
    parser.add_argument("--midi", type=Path)
    parser.add_argument("--vst", type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--plugin-name", help="여러 악기가 든 플러그인의 악기 이름")
    parser.add_argument("--rate", type=int, choices=(44100, 48000, 96000), default=44100)
    parser.add_argument("--tail", type=float, default=3)
    parser.add_argument("--no-editor", action="store_true", help="기본 프리셋 사용")
    args = parser.parse_args()
    gui = not (args.midi and args.vst)
    if gui:
        import tkinter as tk
        from tkinter import filedialog, messagebox
        root = tk.Tk()
        root.withdraw()
        if not args.midi:
            name = filedialog.askopenfilename(title="보정 MIDI 선택", filetypes=[("MIDI", "*.mid *.midi")])
            if not name:
                return
            args.midi = Path(name)
        if not args.vst:
            base = Path(os.environ.get("COMMONPROGRAMFILES", "C:/Program Files/Common Files")) / "VST3"
            if sys.platform == "darwin":
                base = Path("/Library/Audio/Plug-Ins/VST3")
            if sys.platform.startswith("linux"):
                base = Path.home() / ".vst3"
            name = filedialog.askopenfilename(title="VST3 가상악기 선택", initialdir=str(base),
                                             filetypes=[("VST3", "*.vst3"), ("All", "*")])
            if not name:
                return
            args.vst = Path(name)
        if not args.out:
            name = filedialog.asksaveasfilename(title="새 WAV 파일 저장", initialdir=str(args.midi.parent),
                                                initialfile=args.midi.stem + "-VST.wav", defaultextension=".wav")
            if not name:
                return
            args.out = Path(name)
        root.destroy()
    target = args.out or args.midi.with_name(args.midi.stem + "-VST.wav")
    if target.suffix.lower() != ".wav" or args.vst.suffix.lower() != ".vst3":
        raise ValueError("가상악기는 .vst3, 출력은 .wav 형식으로 지정하세요.")
    instrument = load_plugin(str(args.vst.resolve()), plugin_name=args.plugin_name)
    if not instrument.is_instrument:
        raise ValueError("이펙트 대신 MIDI 입력을 받는 악기를 선택하세요.")
    if not args.no_editor:
        print("프리셋을 고르고 샘플을 모두 로드한 뒤 악기 창을 닫으세요.", flush=True)
        instrument.show_editor()
    bounce(instrument, args.midi, target, args.rate, args.tail)
    print(target.resolve())
    if gui:
        messagebox.showinfo("재연주 완료", str(target.resolve()))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        if len(sys.argv) == 1:
            from tkinter import messagebox
            messagebox.showerror("재연주 오류", str(exc))
        raise
