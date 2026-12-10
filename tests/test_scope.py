"""Filter scale on tablets and the desktop (from Radio Remote): the audio scope (audio/scope.py) and the hub's per-page subscription."""
import asyncio
import base64
import json

import numpy as np

from radio_remote.audio.levels import RATE
from radio_remote.audio.scope import ROW_COLS, SPAN_HZ, AudioScope
from radio_remote.common import K_HUB


def tone(hz, seconds, amp=0.3):
    n = np.arange(int(RATE * seconds))
    return (np.sin(2 * np.pi * hz * n / RATE) * amp * 32767 + np.random.default_rng(1).normal(0, 30, len(n))).astype("<i2").tobytes()


def test_a_tone_is_a_bright_column_at_its_audio_frequency():
    sc, rows, pcm = AudioScope(), [], tone(1000, 1.0)
    for i in range(0, len(pcm), 1920):                                 # 20 ms frames, as the audio service delivers them
        rows += sc.feed(pcm[i:i + 1920])
    assert len(rows) == 20 and all(len(r) == ROW_COLS for r in rows)
    r = np.frombuffer(rows[-1], dtype=np.uint8)
    peak = int(np.argmax(r))
    assert abs(peak - 1000 / SPAN_HZ * ROW_COLS) <= 2 and r[peak] > np.median(r) + 80


class FakeAudio:
    available, reason = True, ""

    def __init__(self):
        self.scope_feed, self.holds = None, set()

    async def hold_capture(self, on, who="ftx"):
        (self.holds.add if on else self.holds.discard)(who)


class FakeWs:
    closed = False

    def __init__(self):
        self.sent = []

    async def send_str(self, s):
        self.sent.append(json.loads(s))


class FakeClient:
    def __init__(self):
        self.ws = FakeWs()


async def test_rows_go_only_to_pages_that_show_the_filter_scale(client):
    hub = client.app[K_HUB]
    hub.audio = FakeAudio()
    a, b = FakeClient(), FakeClient()
    hub.clients.update({"ca": a, "cb": b})
    try:
        await hub.scope("ca", True)
        assert hub.audio.holds == {"scope"} and hub.audio.scope_feed is not None
        pcm = tone(700, 0.2)
        for i in range(0, len(pcm), 1920):
            hub.audio.scope_feed(pcm[i:i + 1920])
        await asyncio.sleep(0)
        assert len(a.ws.sent) == 4 and not b.ws.sent and a.ws.sent[0]["t"] == "scope" and a.ws.sent[0]["hz"] == SPAN_HZ
        assert len(base64.b64decode(a.ws.sent[0]["r"])) == ROW_COLS
        await hub.scope("ca", False)
        assert hub.audio.holds == set() and hub.audio.scope_feed is None
    finally:
        hub.clients.pop("ca", None); hub.clients.pop("cb", None)
