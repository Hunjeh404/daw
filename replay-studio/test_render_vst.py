import tempfile
import unittest
from pathlib import Path

import mido
import numpy as np
from pedalboard.io import AudioFile

from render_vst import bounce, score


class LocalBounce(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.midi = Path(folder.name) / "keys.mid"
        self.wav = self.midi.with_suffix(".wav")
        midi = mido.MidiFile(ticks_per_beat=480)
        part = midi.add_track()
        part.append(mido.Message("program_change", program=0))
        part.append(mido.Message("note_on", note=65, velocity=83, time=480))
        part.append(mido.MetaMessage("set_tempo", tempo=600000, time=480))
        part.append(mido.Message("control_change", control=64, value=127))
        part.append(mido.Message("pitchwheel", pitch=-200, time=240))
        part.append(mido.Message("note_off", note=65, time=240))
        part.append(mido.Message("control_change", control=64, value=0, time=480))
        midi.save(self.midi)

    def test_timing_and_float_file(self):
        events, length = score(self.midi)
        np.testing.assert_allclose([m.time for m in events], [.5, 1., 1.3, 1.6, 2.2])
        self.assertAlmostEqual(length, 2.2)

        def test_voice(messages, duration, sample_rate, num_channels):
            self.assertEqual(messages, events)
            self.assertAlmostEqual(duration, 2.5)
            x = np.zeros((num_channels, round(sample_rate * duration)), dtype=np.float32)
            x[0, 24000], x[1, 25000] = 1.25, -.23
            return x

        bounce(test_voice, self.midi, self.wav, 48000, .3)
        with AudioFile(str(self.wav)) as src:
            self.assertEqual(src.samplerate, 48000)
            result = src.read(src.frames)
            self.assertEqual(result.shape, (2, 120000))
            self.assertAlmostEqual(result[0, 24000], 1.25)
            self.assertAlmostEqual(result[1, 25000], -.23)
        with self.assertRaises(FileExistsError):
            bounce(test_voice, self.midi, self.wav, 48000, .3)

    def test_silence_not_written(self):
        with self.assertRaises(ValueError):
            bounce(lambda *a, **k: np.zeros((2, 200)), self.midi, self.wav)
        self.assertFalse(self.wav.exists())


if __name__ == "__main__":
    unittest.main()
