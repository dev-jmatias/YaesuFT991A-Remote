"""Audio scope (from Radio Remote): the filter scale on tablets and the desktop draws these rows inside the passband. The spectrum of the radio's receive audio, twenty rows a second.

The Yaesu FTDX101D and FT-991A do not send their own band scope over CAT, so what is shown is the receive passband as it comes out of the
radio's USB sound card: 0 to SPAN_HZ of audio, which in USB is the dial frequency up to dial + SPAN_HZ (in LSB the same, downwards).

Each row is ROW_COLS columns, the loudest FFT bin of each, as absolute levels: 0..255 is -140..0 dB (full scale) in steps of 140/255 dB. The page
finds the noise floor itself and colours the waterfall from it.
"""
from __future__ import annotations

import numpy as np

from .levels import RATE

SPAN_HZ = 4000                     # 0..4 kHz of audio: all of a voice or data passband
ROW_COLS = 512
ROW_EVERY = RATE // 20             # one row per 50 ms of audio (the FFT windows overlap)
FFT_N = 8192                       # 5.9 Hz bins at 48 kHz
AVG = 3                            # each row is the average power of AVG windows, HOP apart (as the RF waterfall averages its FFTs): a calm noise floor
HOP = 1200
DB_MIN = -140.0


class AudioScope:
    def __init__(self):
        self._buf = np.zeros(0, dtype=np.float32)
        # Blackman-Harris: its skirts fall away fast (-92 dB), so a strong signal stays a narrow line and weaker ones beside it still show
        n = np.arange(FFT_N) / (FFT_N - 1)
        self._win = (0.35875 - 0.48829 * np.cos(2 * np.pi * n) + 0.14128 * np.cos(4 * np.pi * n) - 0.01168 * np.cos(6 * np.pi * n)).astype(np.float32)
        self._norm = float(np.sum(self._win)) / 2.0                 # a full-scale sine reads 0 dB
        self._top = int(SPAN_HZ / (RATE / FFT_N)) + 1
        self._edges = np.linspace(0, self._top, ROW_COLS + 1).round().astype(int)
        self._fresh = 0

    def feed(self, pcm: bytes) -> list[bytes]:
        """Add a frame of 16-bit audio; returns the rows that are complete (usually none or one)."""
        x = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
        self._buf = np.concatenate([self._buf, x])[-(FFT_N + (AVG - 1) * HOP):]
        self._fresh += len(x)
        rows = []
        while self._fresh >= ROW_EVERY:
            self._fresh -= ROW_EVERY
            rows.append(self.row())
        return rows

    def row(self) -> bytes:
        need = FFT_N + (AVG - 1) * HOP
        buf = self._buf if len(self._buf) == need else np.concatenate([np.zeros(need - len(self._buf), dtype=np.float32), self._buf])
        segs = np.stack([buf[k * HOP:k * HOP + FFT_N] for k in range(AVG)]) * self._win
        p = np.mean((np.abs(np.fft.rfft(segs, axis=1))[:, :self._top] / self._norm) ** 2, axis=0)
        cols = np.maximum.reduceat(p, self._edges[:-1])             # the loudest bin of each column (a narrow CW signal stays bright)
        db = 10 * np.log10(cols + 1e-16)
        return np.clip((db - DB_MIN) * (255 / -DB_MIN), 0, 255).astype(np.uint8).tobytes()
