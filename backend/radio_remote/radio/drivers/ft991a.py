"""FT-991A driver: native CAT over USB serial.

Session lifecycle (re-run after every disconnect):
  open port -> ID; must be 0670 -> AI1; -> full read-out -> poll loops
The radio is authoritative: every set is followed by a read-back and state only
changes from frames the radio sends (answers or auto-information).
"""
from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass

from .. import controls
from ..bands import band_for
from ..base import Capabilities, RadioDriver, RadioError
from ..cat import frame
from ..cat.proto import calibrate_meters, proto_for
from ..cat.client import (PRIO_METER, PRIO_POLL, PRIO_PTT, PRIO_USER, CatClient, CatError, CatRejected,
                          CatTimeout)
from ..cat.transport import SerialTransport, Transport, scan_ports

log = logging.getLogger("cat")


@dataclass
class Timings:
    meter_s: float = 0.12        # S-meter (RX) / one TX meter per cycle
    backstop_s: float = 1.0      # IF; + TX; in case auto-information is missed
    slow_s: float = 0.4          # one slow setting per tick (round-robin)
    timeout_s: float = 1.0       # per-command answer timeout
    max_timeouts: int = 3        # consecutive timeouts before declaring the link dead
    backoff_min_s: float = 1.0
    backoff_max_s: float = 10.0
    healthy_after_s: float = 5.0
    settle_s: float = 0.35       # the radio needs a moment after VFO operations before its answers are current
    wake_gap_s: float = 1.4      # PS1: dummy data first, then the command "after one second and before two seconds" (manual p.15)
    prefetch_s: float = 4.0      # read the memory list this long after connecting, so the first tap on Memories is instant (0 = never)


class YaesuCatDriver(RadioDriver):
    """One driver for every Yaesu radio with native CAT. The radio model (MODEL, or radio.model in the config) selects its
    capability profile and its protocol object (cat/proto.py), which builds and parses every command."""
    MODEL = "ft991a"

    def __init__(self, cfg: dict | None = None, transport_factory=None, timings: Timings | None = None, model: str | None = None):
        model = model or (cfg or {}).get("radio", {}).get("model") or self.MODEL
        if model == "mock":
            model = self.MODEL
        self.MODEL = model
        self.proto = proto_for(model)
        super().__init__(Capabilities.load(model))
        radio_cfg = (cfg or {}).get("radio", {})
        self._port_cfg = radio_cfg.get("serial_port", "auto")
        self._baud = radio_cfg.get("baud", 38400)
        self._factory = transport_factory
        self.t = timings or Timings()
        self.client: CatClient | None = None
        self._sup: asyncio.Task | None = None
        self._consec_timeouts = 0
        self.last_error: str | None = None
        self._bg: set[asyncio.Task] = set()
        self._port_used: dict | None = None
        self._power_on_req = False
        self._wake: asyncio.Event | None = None
        self._mem_cache: list[dict] | None = None             # memory channels read from the radio (re-read on request)
        self._mem_lock = asyncio.Lock()
        self._mic_menus: dict[str, str] = {}                      # microphone source per mode family (ssb / am / fm / data) as last read: "mic_select" is REAR when any is REAR
        self._mem_write_lock = asyncio.Lock()
        self._mem_edit_blocked = ""                              # set when a write changed another channel: editing stays off until the service restarts
        self._raw_vfo: dict[str, object] = {}                    # FTDX10 (vfo_select): VFO A / B frequency and mode as the radio reports them, by letter
        self._rev_channel: int | None = None                    # the memory channel reversed in memory tune (see _reverse_memory)
        self._last_vfo_freq: int | None = None                  # the VFO frequency and mode last seen outside memory mode (see _on_frame)
        self._last_vfo_mode: str | None = None
        self.state.update(connected=False, model=model, tx=False, tx_source=None)

    def diagnostics(self) -> dict:
        c = self.client
        return {"driver": f"{self.MODEL}-cat", "port": self._port_used, "stats": dict(c.stats) if c else None,
                "last_error": self.last_error, "connected": self.state.get("connected", False)}

    # ------------------------------------------------------------ lifecycle
    async def start(self) -> None:
        self._sup = asyncio.create_task(self._supervise())

    async def stop(self) -> None:
        if self._sup:
            self._sup.cancel()
            await asyncio.gather(self._sup, return_exceptions=True)
            self._sup = None
        await self._teardown()

    async def _teardown(self) -> None:
        c, self.client = self.client, None
        if c:
            await c.close()
        self._update(connected=False)

    async def _supervise(self) -> None:
        backoff = self.t.backoff_min_s
        loop = asyncio.get_running_loop()
        while True:
            began = loop.time()
            try:
                await self._session()
            except asyncio.CancelledError:
                raise
            except Exception as e:
                self.last_error = f"{type(e).__name__}: {e}"
                log.warning("CAT session ended: %s", self.last_error)
            await self._teardown()
            if loop.time() - began > self.t.healthy_after_s:
                backoff = self.t.backoff_min_s
            await self._sleep_or_wake(backoff)
            if self._power_on_req:
                try:
                    await self._send_power_on()
                    backoff = self.t.backoff_min_s          # the radio takes a few seconds to boot: keep retrying quickly
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    self.last_error = f"power-on failed: {type(e).__name__}: {e}"
                    log.warning("%s", self.last_error)
                continue
            backoff = min(backoff * 2, self.t.backoff_max_s)

    async def _sleep_or_wake(self, seconds: float) -> None:
        if self._wake is None:
            self._wake = asyncio.Event()
        try:
            await asyncio.wait_for(self._wake.wait(), seconds)
        except asyncio.TimeoutError:
            pass
        self._wake.clear()

    async def _open_transport(self) -> Transport:
        if self._factory:
            return await self._factory()
        port, baud = self._port_cfg, self._baud
        self._port_used = None
        if port == "auto":
            from ..cat.proto import MODELS
            known = {"0670": "FT-991A", **{m.radio_id: m.name for m in MODELS.values()}}
            found, why = await asyncio.get_running_loop().run_in_executor(None, scan_ports, baud, self.proto.RADIO_ID, known)
            if not found:
                raise RadioError(f"no {self.proto.NAME} (ID{self.proto.RADIO_ID}) found on any USB serial port: {why}")
            port, baud = found
        self._port_used = {"port": port, "baud": baud}
        return SerialTransport(port, baud)

    async def _session(self) -> None:
        transport = await self._open_transport()
        await transport.open()
        self._consec_timeouts = 0
        self.client = c = CatClient(transport, self._on_frame, timeout=self.t.timeout_s)
        await c.start()
        ident = await c.request("ID;", prio=PRIO_USER)
        if ident != f"ID{self.proto.RADIO_ID};":
            raise RadioError(f"unexpected radio ID {ident!r} (expected {self.proto.RADIO_ID} for {self.proto.NAME})")
        await c.send("AI1;")                      # re-sent on every connect: radio resets it at power-off
        await self._full_sync()
        # A previous session may have died while we were keying; never inherit CAT-TX.
        if self.state.get("tx") and self.state.get("tx_source") == "cat":
            log.warning("radio still keyed by CAT after reconnect: releasing")
            await c.send("TX0;", prio=PRIO_PTT)
            await c.request("TX;", prio=PRIO_PTT)
        self._update(connected=True)
        self.last_error = None
        log.info("%s connected", self.proto.NAME)
        if self.caps.has("memories") and hasattr(self.proto, "memory_read"):
            self._mem_cache = None                          # a new connection: the memories may have been changed while the radio was off
            if self.t.prefetch_s > 0:
                t = asyncio.create_task(self._prefetch_memories())
                self._bg.add(t)
                t.add_done_callback(self._bg.discard)
        tasks = [asyncio.create_task(f()) for f in (self._poll_meters, self._poll_backstop, self._poll_slow)]
        waiter = asyncio.create_task(c.closed.wait())
        try:
            done, _ = await asyncio.wait([*tasks, waiter], return_when=asyncio.FIRST_COMPLETED)
            for d in done:
                if d is not waiter and d.exception():
                    raise d.exception()
            raise RadioError("CAT link lost")
        finally:
            for t in (*tasks, waiter):
                t.cancel()
            await asyncio.gather(*tasks, waiter, return_exceptions=True)

    def _control_reads(self) -> list[str]:
        """Read commands for every control this radio profile exposes (width last: depends on mode/NA)."""
        feats = {k: self.caps.has(k) for k in ("width", "if_shift", "contour", "apf", "manual_notch", "auto_notch",
                                              "dnr", "noise_blanker", "ipo", "att", "att_levels", "agc", "rit", "xit", "processor",
                                              "monitor", "tuner", "scan", "dgid", "mic_select", "audio_out_level", "audio_in_level", "amc_level", "cw_keyer", "rear_select", "vfo_tone")}
        reads = []
        for spec in controls.available(feats):
            if spec["name"] in self.proto.ENCODE and self.proto.ENCODE[spec["name"]][0] not in reads:
                reads.append(self.proto.ENCODE[spec["name"]][0])
        if feats["mic_select"]:
            reads += [r for r in getattr(self.proto, "EXTRA_MIC_READS", ()) if r not in reads]
        if feats["width"]:
            reads.append(self.proto.READ_WIDTH)
        if self.caps.has("dual_receiver"):                                   # the SUB receiver's copies of the same controls
            for spec in controls.available(feats):
                sub = self.proto.ENCODE.get(spec["name"] + "_sub")
                if sub and sub[0] not in reads:
                    reads.append(sub[0])
            if feats["width"]:
                reads.append(self.proto.READ_WIDTH_SUB)
        return reads

    async def _full_sync(self) -> None:
        c = self.client
        for cmd in (*self.proto.sync_reads(self.caps), *self._control_reads()):
            try:
                await c.request(cmd)
            except CatRejected:
                log.info("radio rejected %s during sync (not valid in current mode?)", cmd)

    # --------------------------------------------------------------- polling
    async def _read(self, cmd: str, prio: int) -> None:
        c = self.client
        if not c:
            raise RadioError("not connected")
        try:
            await c.request(cmd, prio=prio)
            self._consec_timeouts = 0
        except CatRejected:
            self._consec_timeouts = 0            # the radio answered, it just refuses this read right now
        except CatTimeout:
            self._consec_timeouts += 1
            if self._consec_timeouts >= self.t.max_timeouts:
                raise RadioError("radio stopped answering") from None

    async def read_signal(self, settle_s: float) -> int | None:
        await asyncio.sleep(settle_s)
        await self._read(self.proto.S_METER_READ, PRIO_METER)           # ask now: the periodic reading may still belong to the previous frequency
        return self.state.get("smeter")

    async def _poll_meters(self) -> None:
        tx_cycle = self.proto.TX_METER_CYCLE            # PO, SWR, ALC, COMP
        i = 0
        while True:
            if self.state.get("tx") or self.state.get("tuning"):
                await self._read(tx_cycle[i % 4], PRIO_METER)
                if self.state.get("tuning") and i % 4 == 0:
                    await self._read("TX;", PRIO_METER)        # watch the keyed state closely while the tuner transmits
                i += 1
            else:
                await self._read(self.proto.S_METER_READ, PRIO_METER)
                if self.state.get("scan") and self.caps.has("scan"):
                    await self._read("SC;", PRIO_METER)            # the radio ends a scan by itself (a key on the radio, a transmission): follow it closely
            await asyncio.sleep(self.t.meter_s)

    async def _poll_backstop(self) -> None:
        while True:
            await asyncio.sleep(self.t.backstop_s)
            for cmd in self.proto.backstop_reads(self.caps):    # VFO B / split have no auto-information we rely on
                await self._read(cmd, PRIO_POLL)

    async def _poll_slow(self) -> None:
        cmds = [*self.proto.slow_reads(self.caps), *self._control_reads()]
        i = 0
        while True:
            await asyncio.sleep(self.t.slow_s)
            await self._read(cmds[i % len(cmds)], PRIO_POLL)
            i += 1

    # ---------------------------------------------------------------- frames
    def _present_vfos(self, f: str, fields: dict) -> dict:
        """FTDX10: like the radio's own screen, the MAIN frequency, mode and band shown are those of the VFO the dial operates (VS); the other VFO is the small one. BENCH-FOUND:
        FA and IF always describe VFO A and FB / OI VFO B whichever is operated, while MD0 answers for the operated VFO. So the radio's letters are kept in _raw_vfo and
        the state gets them presented by role."""
        raw = self._raw_vfo
        act = fields.get("active_vfo") or self.state.get("active_vfo") or "a"
        cmd = f[:2]
        if cmd == "MD" and "mode" in fields:                                   # MD0 answers for the operated VFO
            raw["mb" if act == "b" else "ma"] = fields.pop("mode")
        else:
            if "frequency" in fields:
                raw["fa"] = fields.pop("frequency")
            if "mode" in fields:
                raw["ma"] = fields.pop("mode")
        if "frequency_b" in fields:
            raw["fb"] = fields.pop("frequency_b")
        if "mode_b" in fields:
            raw["mb"] = fields.pop("mode_b")
        main, other = ("fb", "mb"), ("fa", "ma")
        if act != "b":
            main, other = ("fa", "ma"), ("fb", "mb")
        for key, src in (("frequency", main[0]), ("mode", main[1]), ("frequency_b", other[0]), ("mode_b", other[1])):
            if src in raw and (key not in self.state or self.state.get(key) != raw[src]):
                fields[key] = raw[src]
        return fields

    def _on_frame(self, f: str) -> None:
        try:
            fields = self.proto.decode(f)
        except frame.FrameError as e:
            log.warning("bad frame from radio: %s (frame %r)", e, f)
            return
        # BENCH-FOUND on a friend's FT-991A: in memory mode its IF answer carries the channel number but still the VFO's frequency (MC009 and MC001 both answered
        # 14.236000), so the page kept showing the VFO frequency. While the radio is in memory mode and only repeats the VFO frequency we last saw, the stored
        # frequency and mode of that channel (read from the radio's own memory list) are shown instead. A frequency that differs from the VFO's is trusted as before.
        if f.startswith("RM"):                                                  # the FT-991A's power meter in watts (proto.PO_CURVES)
            fields = calibrate_meters(self.MODEL, fields, getattr(getattr(self.proto, "m", None), "power_max", 100))
        if self.caps.has("vfo_select"):
            fields = self._present_vfos(f, fields)
        mic_keys = fields.keys() & {"mic_ssb", "mic_am", "mic_fm", "mic_data"}
        if mic_keys:
            self._mic_menus.update({k[4:]: fields[k] for k in mic_keys})
            fields["mic_select"] = "REAR" if "REAR" in [v for k, v in self._mic_menus.items() if k != "data"] else "MIC"   # 070 (data) may stay on REAR for good: see ft991a_controls
        in_memory = fields.get("vfo_memory", self.state.get("vfo_memory")) == "memory"
        if not in_memory:                                                       # (memory tune too: what it reports is what the radio is on, like a VFO; see test_memories)
            if "frequency" in fields:
                self._last_vfo_freq = fields["frequency"]
            if "mode" in fields:
                self._last_vfo_mode = fields["mode"]
        elif in_memory and self._mem_cache:
            ch = fields.get("memory_channel", self.state.get("memory_channel"))
            stored = next((m for m in self._mem_cache if m["channel"] == ch), None)
            if stored:
                if "frequency" in fields and fields["frequency"] == self._last_vfo_freq and stored["frequency"] != fields["frequency"]:
                    fields["frequency"] = stored["frequency"]
                if "mode" in fields and fields["mode"] == self._last_vfo_mode and stored["mode"] != fields["mode"]:
                    fields["mode"] = stored["mode"]
        if "frequency" in fields:
            fields["band"] = band_for(fields["frequency"])
        if "frequency_b" in fields:
            fields["band_b"] = band_for(fields["frequency_b"])
        if fields.get("tx") is False:
            fields.update(po_raw=0, swr_raw=0, alc=0, comp=0)
            if "rf_power_out" in self.state:                                    # a radio whose power is converted to watts (FT-710) must not keep the last transmission's reading
                fields["rf_power_out"] = 0
        old_mode = self.state.get("mode")
        old_mode_b = self.state.get("mode_b")
        self._update(**fields)
        if fields.keys() & {"mode", "narrow", "width_code"}:
            s = self.state
            self._update(width_options=self.proto.width_options(s.get("mode"), s.get("narrow")),
                         width=self.proto.width_hz(s.get("mode"), s.get("narrow"), s.get("width_code")))
        if fields.keys() & {"mode_b", "narrow_sub", "width_code_sub"}:
            s = self.state
            self._update(width_options_sub=self.proto.width_options(s.get("mode_b"), s.get("narrow_sub")),
                         width_sub=self.proto.width_hz(s.get("mode_b"), s.get("narrow_sub"), s.get("width_code_sub")))
        if "mode_b" in fields and old_mode_b is not None and fields["mode_b"] != old_mode_b and self.client and hasattr(self.proto, "NARROW_REREAD_SUB"):
            t = asyncio.get_running_loop().create_task(self._reread(self.proto.NARROW_REREAD_SUB))
            self._bg.add(t)
            t.add_done_callback(self._bg.discard)
        if "mode" in fields and old_mode is not None and fields["mode"] != old_mode and self.client:
            # Filter widths are per mode class: refresh them after any mode change.
            reads = [*self.proto.NARROW_REREAD, *(["CT0;"] if self.caps.has("vfo_tone") else [])]    # the tone mode only exists in the FM modes: read it as soon as one is chosen
            t = asyncio.get_running_loop().create_task(self._reread(reads))
            self._bg.add(t)
            t.add_done_callback(self._bg.discard)

    async def _reread(self, cmds: list[str]) -> None:
        for cmd in cmds:
            try:
                if self.client:
                    await self.client.request(cmd, prio=PRIO_POLL)
            except CatError:
                pass

    # ------------------------------------------------------------------ sets
    def _need_client(self) -> CatClient:
        if not self.client or not self.state.get("connected"):
            raise RadioError("radio not connected")
        return self.client

    async def _guard_cat(self, coro):
        try:
            return await coro
        except CatError as e:
            raise RadioError(str(e)) from None

    async def set_frequency(self, hz: int) -> None:
        c = self._need_client()
        try:
            cmd = self.proto.freq_set(hz)
        except frame.FrameError as e:
            raise RadioError(str(e)) from None
        await self._guard_cat(c.send(cmd))
        await self._guard_cat(c.request("FA;"))            # radio's answer is the truth

    async def set_frequency_b(self, hz: int) -> None:
        c = self._need_client()
        try:
            cmd = self.proto.freq_set(hz, "B")
        except frame.FrameError as e:
            raise RadioError(str(e)) from None
        await self._guard_cat(c.send(cmd))
        await self._settled_reads(["FB;"])

    async def _settled_reads(self, reads: list[str]) -> None:
        """Read back after a short pause (the radio answers with the OLD value if asked too soon), and once more later."""
        c = self._need_client()
        await asyncio.sleep(self.t.settle_s)
        for r in reads:
            await self._guard_cat(c.request(r))
        t = asyncio.get_running_loop().create_task(self._delayed_reread(reads, max(1.0, 3 * self.t.settle_s)))
        self._bg.add(t)
        t.add_done_callback(self._bg.discard)

    async def _delayed_reread(self, reads: list[str], delay: float) -> None:
        await asyncio.sleep(delay)
        await self._reread(reads)

    # Reverse (Jorge, 10 Dec 2026: "a reverse button, because when we are on repeater frequency we sometimes need to check if the contacted
    # person can be contacted direct"): listen on the repeater's input. The FT-991A's CAT has no REV command, so this does what the
    # radio's REV does: the VFO goes to the transmit frequency (its frequency +/- the band's repeater offset, menus 080..083) and the shift
    # turns the other way, so transmitting still goes out on the repeater's output. Pressing it again comes back the same way.
    RPT_OFFSET_MENU = ((28_000_000, 29_700_000, "080"), (50_000_000, 54_000_000, "081"), (144_000_000, 148_000_000, "082"), (430_000_000, 450_000_000, "083"))

    def _rpt_offset_menu(self, hz: int) -> str:
        addr = next((a for lo, hi, a in self.RPT_OFFSET_MENU if lo <= hz < hi), None)
        if addr is None:
            raise RadioError("this band has no repeater shift (10m, 6m, 2m and 70cm have)")
        return addr

    async def reverse(self) -> dict:
        c = self._need_client()
        if self.state.get("mode") not in ("FM", "FM-N", "DATA-FM", "C4FM"):
            raise RadioError("Reverse works in FM, on a repeater frequency")
        ifa = await self._ask(c, "IF;")
        if self._vm_state(ifa) in ("memory", "memory_tune"):
            return await self._reverse_memory(c, ifa)
        hz = self.state.get("frequency") or 0
        addr = self._rpt_offset_menu(hz)
        ans = await self._guard_cat(c.request("OS0;"))
        shift = frame.SHIFTS.get(ans[3]) if isinstance(ans, str) and len(ans) == 5 and ans.startswith("OS0") else None
        if shift not in ("plus", "minus"):
            raise RadioError("no repeater shift is set (simplex): nothing to reverse")
        raw = await self.menu_read(addr)
        if not raw.isdigit():
            raise RadioError(f"unexpected repeater offset {raw!r}")
        off = int(raw) * 1000
        new = hz + off if shift == "plus" else hz - off
        back = self.state.get("reverse_hz") == hz                   # pressed again: coming back to the repeater's output
        await self.set_frequency(new)
        await self._guard_cat(c.send(frame.shift_set("minus" if shift == "plus" else "plus")))
        self._update(reverse_hz=None if back else new)
        log.warning("reverse %s: %d -> %d Hz (offset %d Hz, shift was %s)", "off" if back else "on", hz, new, off, shift)
        return {"on": not back, "hz": new, "offset_hz": off}

    # Reverse on a memory channel (Jorge, 11 Dec 2026: "if I am in memory mode and press the reverse button, the radio comes out of memory and back to VFO; I would like to stay
    # in memory until I press Back to VFO"). BENCH-FOUND on the real FT-991A (11 Dec 2026): ANY FA; set leaves memory mode (also from memory tune), so the channel is moved the way
    # the dial moves it instead: EU/ED (the main dial, 100 Hz a step, 1 kHz with FAST on, 01-99 steps a command) put the radio in MEMORY TUNE (IF P7 = 2) on that channel,
    # and OS sets the memory tune's shift (P7 stays 2). Pressing REV again is the V/M key, which takes memory tune back to the channel's own frequency and shift (P7 = 1);
    # Back to VFO from memory tune is V/M twice. The radio's display shows the channel number with "MT" while reversed; nothing is written to the channel.
    async def _reverse_memory(self, c, ifa: str) -> dict:
        d = self.proto.decode(ifa) or {}
        ch, st = d.get("memory_channel"), d.get("vfo_memory")
        if st == "memory_tune" and self.state.get("reverse_hz") and self.state.get("reverse_hz") == d.get("frequency") and self._rev_channel == ch:
            await self._guard_cat(c.send("VM;"))                          # back to the channel exactly as it is stored
            await asyncio.sleep(self.t.settle_s)
            back = (self.proto.decode(await self._ask(c, "IF;") or "") or {})
            self._rev_channel = None
            self._update(reverse_hz=None)
            await self._settled_reads(["IF;", "MD0;"])
            log.warning("reverse off on memory channel %s: back to %s Hz (V/M from memory tune)", ch, back.get("frequency"))
            return {"on": False, "hz": back.get("frequency"), "offset_hz": None, "memory_channel": ch}
        stored = next((m for m in (self._mem_cache or []) if m["channel"] == ch), None)
        if st == "memory":                                                # one dial step up and down: memory tune on the channel, same frequency
            for attempt in (1, 2):
                await self._dial(c, 100)
                await self._dial(c, -100)
                d = self.proto.decode(await self._guard_cat(c.request("IF;"))) or {}
                if d.get("vfo_memory") == "memory_tune" and (stored is None or d.get("frequency") == stored["frequency"]):
                    break
                # BENCH-FOUND: right after some recalls the dial moves from the VFO's frequency instead of the channel's; V/M (back to the channel) and again cures it
                log.warning("reverse on memory channel %s: memory tune started at %s Hz, not the channel's %s; pressing V/M and trying again", ch, d.get("frequency"),
                            stored and stored["frequency"])
                await self._guard_cat(c.send("VM;"))
                await asyncio.sleep(self.t.settle_s)
            else:
                raise RadioError("the radio did not start memory tune on the channel's frequency: press its V/M key once and try again")
        hz = d.get("frequency") or 0
        try:
            addr = self._rpt_offset_menu(hz)
        except RadioError:
            if st == "memory":
                await self._guard_cat(c.send("VM;"))                      # leave the channel as it was (out of memory tune)
            raise
        ans = await self._ask(c, "OS0;")
        shift = frame.SHIFTS.get(ans[3]) if isinstance(ans, str) and len(ans) == 5 and ans.startswith("OS0") else None
        if shift not in ("plus", "minus"):
            if st == "memory":
                await self._guard_cat(c.send("VM;"))                      # leave the channel as it was (out of memory tune)
            raise RadioError("this channel has no repeater shift (simplex): nothing to reverse")
        raw = await self.menu_read(addr)
        if not raw.isdigit():
            raise RadioError(f"unexpected repeater offset {raw!r}")
        off = int(raw) * 1000
        new = hz + off if shift == "plus" else hz - off
        await self._dial(c, new - hz)
        got = (self.proto.decode(await self._guard_cat(c.request("IF;"))) or {}).get("frequency")
        if got != new and got is not None and (new - got) % 100 == 0 and abs(new - got) < 100_000:
            await self._dial(c, new - got)                                # a step the radio rounded: once more, in 100 Hz steps
            got = (self.proto.decode(await self._guard_cat(c.request("IF;"))) or {}).get("frequency")
        if got != new:
            raise RadioError(f"the radio did not tune the channel to {new} Hz (it reads {got}); press its V/M key to go back to the channel")
        await self._guard_cat(c.send(frame.shift_set("minus" if shift == "plus" else "plus")))
        self._rev_channel = ch
        self._update(reverse_hz=new)
        await self._settled_reads(["IF;", "MD0;"])
        log.warning("reverse on on memory channel %s: %d -> %d Hz in memory tune (offset %d Hz, shift was %s)", ch, hz, new, off, shift)
        return {"on": True, "hz": new, "offset_hz": off, "memory_channel": ch}

    async def _dial(self, c, delta_hz: int) -> None:
        """Turn the main dial by delta_hz (a multiple of 100 Hz): EU/ED with FAST on for whole kHz, then 100 Hz steps; FAST is put back as it was."""
        if delta_hz % 100:
            raise RadioError(f"cannot tune by {delta_hz} Hz with the dial (100 Hz steps)")
        up, n = delta_hz > 0, abs(delta_hz) // 100
        khz, hundreds = divmod(n, 10)
        fs = await self._ask(c, "FS;")
        try:
            for fast, count in ((1, khz), (0, hundreds)):
                if not count:
                    continue
                await self._guard_cat(c.send(f"FS{fast};"))
                while count:
                    k = min(count, 99)
                    await self._guard_cat(c.send(f"{'EU' if up else 'ED'}0{k:02d};"))
                    await asyncio.sleep(0.05)
                    count -= k
        finally:
            if fs in ("FS0;", "FS1;"):
                await self._guard_cat(c.send(fs))
        await asyncio.sleep(self.t.settle_s)

    async def set_split(self, on: bool) -> None:
        """Split = receive on A, transmit on B. FT3; = TX on VFO B, FT2; = TX on VFO A (bench-verified); read FT; -> FT1;/FT0;."""
        c = self._need_client()
        if self.state.get("tx") or self.state.get("tuning"):
            raise RadioError("cannot change split while transmitting")
        await self._guard_cat(c.send(self.proto.split_set(on)))
        await self._guard_cat(c.request(self.proto.SPLIT_READ))

    async def set_receivers(self, main: bool, sub: bool) -> None:
        """FTDX101 only: which receivers are listening (FR P1 P2); at least one must stay on."""
        c = self._need_client()
        if not self.caps.has("dual_receiver") or not hasattr(self.proto, "receivers_set"):
            raise RadioError("this radio has no sub receiver")
        if not (main or sub):
            raise RadioError("at least one receiver must stay on")
        if self.state.get("tx") or self.state.get("tuning"):
            raise RadioError("cannot change the receivers while transmitting")
        await self._guard_cat(c.send(self.proto.receivers_set(main, sub)))
        if main != sub:                                                  # exactly one receiver listens: the USB audio (one receiver at a time) follows it
            for cmd in self.proto.audio_out_set("main" if main else "sub"):
                try:
                    await self._guard_cat(c.send(cmd))
                except RadioError as e:                                  # one menu item refused: the listening change itself already worked
                    log.warning("audio source %s: %s", cmd, e)
        await self._guard_cat(c.request("FR;"))

    async def set_tx_receiver(self, which: str) -> None:
        """FTDX101 only: transmit on the MAIN or the SUB receiver's frequency (FT2; / FT3;). With the receive side on the other one this is split."""
        c = self._need_client()
        if not self.caps.has("dual_receiver") or not hasattr(self.proto, "tx_receiver_set"):
            raise RadioError("this radio has no sub receiver")
        if self.state.get("tx") or self.state.get("tuning"):
            raise RadioError("cannot change the transmit receiver while transmitting")
        try:
            cmd = self.proto.tx_receiver_set(which)
        except frame.FrameError as e:
            raise RadioError(str(e)) from None
        await self._guard_cat(c.send(cmd))
        await self._guard_cat(c.request("FT;"))

    async def set_active_receiver(self, which: str) -> None:
        """FTDX101 only: which receiver the radio's own dial and keys operate (VS0; MAIN, VS1; SUB). It does not transmit and does not change what you hear."""
        c = self._need_client()
        if not self.caps.has("dual_receiver") or not hasattr(self.proto, "active_receiver_set"):
            raise RadioError("this radio has no sub receiver")
        try:
            cmd = self.proto.active_receiver_set(which)
        except frame.FrameError as e:
            raise RadioError(str(e)) from None
        await self._guard_cat(c.send(cmd))
        await self._guard_cat(c.request("VS;"))

    async def set_active_vfo(self, which: str) -> None:
        """FTDX10: VS0; / VS1; choose the VFO the radio's dial (and its mode command) operates, like pressing the radio's A/B key. Nothing is transmitted."""
        c = self._need_client()
        if not self.caps.has("vfo_select"):
            raise RadioError("this radio has no VFO select")
        if self.state.get("tx") or self.state.get("tuning"):
            raise RadioError("cannot change VFOs while transmitting")
        await self._guard_cat(c.send(self.proto.VFO_SELECT[0 if which == "a" else 1]))
        await self._settled_reads(["VS;", "MD0;", "FA;", "FB;", "OI;"])

    async def vfo_op(self, op: str) -> None:
        """SV; swap, AB; copy A to B, BA; copy B to A, QS; quick split (all documented, set-only). No command selects a VFO."""
        c = self._need_client()
        cmd = {"swap": "SV;", "a_to_b": "AB;", "b_to_a": "BA;", "quick_split": "QS;"}.get(op)
        if cmd is None:
            raise RadioError("unknown VFO operation")
        if op == "quick_split" and not self.caps.has("quick_split"):
            raise RadioError("quick split is not enabled for this radio profile")
        if self.state.get("tx") or self.state.get("tuning"):
            raise RadioError("cannot change VFOs while transmitting")
        if op == "swap" and not getattr(self.proto, "sv_swaps", True):
            await self._swap_vfos(c)
        else:
            await self._guard_cat(c.send(cmd))
        await self._settled_reads(self.proto.settled_vfo_reads(self.caps))        # the radio is the truth: re-read what may have changed

    async def _swap_vfos(self, c) -> None:
        """A radio whose SV; does not swap (FTDX10): exchange the modes first (VS selects the VFO the mode command reaches; a mode change can shift the stored
        frequency, e.g. LSB to USB), then the frequencies, and leave the operated VFO as it was."""
        a_sel, b_sel = self.proto.VFO_SELECT
        was = b_sel if self.state.get("active_vfo") == "b" else a_sel
        await self._guard_cat(c.send(a_sel))                                 # MD0 answers for the operated VFO: make it A first
        for r in ("VS;", "FA;", "FB;", "MD0;", "OI;"):
            await self._guard_cat(c.request(r))
        raw = self._raw_vfo
        fa, fb, ma, mb = raw.get("fa"), raw.get("fb"), raw.get("ma"), raw.get("mb")
        if not (fa and fb and ma and mb):
            raise RadioError("the VFOs have not been read yet")
        try:
            if ma != mb:
                await self._guard_cat(c.send(self.proto.mode_set(mb)))
                await self._guard_cat(c.send(b_sel))
                await self._guard_cat(c.send(self.proto.mode_set(ma)))
                await self._guard_cat(c.send(a_sel))
                await asyncio.sleep(self.t.settle_s)
            await self._guard_cat(c.send(self.proto.freq_set(fb)))
            await self._guard_cat(c.send(self.proto.freq_set(fa, "B")))
        except frame.FrameError as e:
            raise RadioError(str(e)) from None
        finally:
            await self._guard_cat(c.send(was))

    async def set_mode(self, mode: str) -> None:
        c = self._need_client()
        try:
            cmd = self.proto.mode_set(mode)
        except frame.FrameError as e:
            raise RadioError(str(e)) from None
        await self._guard_cat(c.send(cmd))
        await self._guard_cat(c.request("MD0;"))

    async def set_level(self, name: str, value: int) -> None:
        c = self._need_client()
        if name not in self.proto.LEVELS:
            raise RadioError(f"unsupported level {name}")
        if name == "rf_power" and self.state.get("band") in ("2m", "70cm") and value > 50:
            raise RadioError("VHF/UHF power is limited to 50 W")
        try:
            cmd = self.proto.level_set(name, value)
        except frame.FrameError as e:
            raise RadioError(str(e)) from None
        await self._guard_cat(c.send(cmd))
        await self._guard_cat(c.request(self.proto.level_read(name)))

    async def set_control(self, name: str, value, receiver: str = "main") -> None:
        c = self._need_client()
        spec = controls.SPEC_BY_NAME.get(name)
        if not spec or not self.caps.has(spec["feature"]):
            raise RadioError(f"control {name} not supported")
        sub = receiver == "sub"
        if receiver not in ("main", "sub"):
            raise RadioError("receiver must be main or sub")
        if sub and (not self.caps.has("dual_receiver") or (name != "width" and name + "_sub" not in self.proto.ENCODE)):
            raise RadioError(f"{name} has no separate SUB receiver setting")
        try:
            value = controls.coerce(spec, value)
        except ValueError as e:
            raise RadioError(f"{name}: {e}") from None
        if name in ("mic_select", "rear_select") and self.state.get("tx"):
            raise RadioError("cannot change the audio input while transmitting")
        if name == "width":
            opts = {o["hz"]: o["code"] for o in self.state.get("width_options_sub" if sub else "width_options", [])}
            if value not in opts:
                raise RadioError("width not available in this mode / filter setting")
            if sub:
                await self._guard_cat(c.send(self.proto.width_set(opts[value], "1")))
                await self._guard_cat(c.request(self.proto.READ_WIDTH_SUB))
            else:
                await self._guard_cat(c.send(self.proto.width_set(opts[value])))
                await self._guard_cat(c.request(self.proto.READ_WIDTH))
            return
        key = name + "_sub" if sub else name
        if key not in self.proto.ENCODE:
            raise RadioError(f"control {name} is not available on the {self.proto.NAME}")
        read, encode = self.proto.ENCODE[key]
        cf = name in ("rit", "xit", "clarifier_hz") and hasattr(self.proto, "clar_cmds") and not self.proto.m.has_rt       # FT-710: the clarifier is the CF command
        cmds = self.proto.clar_cmds(name, value, self.state) if cf else encode(value)
        turned_on = False
        if not cf and name == "clarifier_hz" and value and not (self.state.get("rit") or self.state.get("xit")):
            cmds.insert(1, self.proto.CLARIFIER_ON)                  # RU/RD move the clarifier knob: with no clarifier on they would have no audible effect
            turned_on = True
        for cmd in cmds:
            await self._guard_cat(c.send(cmd))
        await self._guard_cat(c.request(read))
        if cf:
            await self._guard_cat(c.request("CF001;" if read == "CF000;" else "CF000;"))
        if name == "mic_select":
            for extra in getattr(self.proto, "EXTRA_MIC_READS", ()):
                await self._guard_cat(c.request(extra))
        if turned_on:
            await self._guard_cat(c.request("RT;"))
        if name == "narrow":                       # code meanings change with narrow/wide
            await self._guard_cat(c.request(self.proto.READ_WIDTH_SUB if sub else self.proto.READ_WIDTH))

    async def set_band(self, band: str) -> None:
        c = self._need_client()
        code = self.proto.BAND_CODES.get(band)
        if code is None or band not in self.caps.data.get("bands", {}).get("list", []):
            raise RadioError(f"unsupported band {band}")
        await self._guard_cat(c.send(f"BS{code:02d};"))
        await self._guard_cat(c.request("FA;"))
        await self._guard_cat(c.request("MD0;"))
        # The band key leaves memory mode, but nothing says so unless IF is read: the driver went on believing it was in memory mode, so its idea of "the VFO frequency" (used to tell
        # a radio that repeats the VFO frequency in memory mode from one that reports the memory's own) went stale, and the next recall showed the wrong frequency.
        await self._guard_cat(c.request("IF;"))

    # ------------------------------------------------------------ memory channels (read, select and, for an FT-991A, write)
    def _need_memories(self) -> None:
        if not self.caps.has("memories") or not hasattr(self.proto, "memory_read"):
            raise RadioError("memory channels are not enabled for this radio profile")

    async def memory_channels(self, refresh: bool = False) -> list[dict]:
        """The radio's regular memory channels 001-099 (frequency, mode, tag) via the READ form of MT. Cached; refresh=True re-reads."""
        self._need_memories()
        if self._mem_cache is not None and not refresh:
            return self._mem_cache
        async with self._mem_lock:
            if self._mem_cache is not None and not refresh:
                return self._mem_cache
            c = self._need_client()
            out, consecutive, rejected, silent = [], 0, 0, []
            for ch in range(1, 100):
                if self.state.get("tx") or self.state.get("tuning"):
                    raise RadioError("not while transmitting")
                ans, answered = None, False
                for attempt in (1, 2):                           # one retry: a single missed answer must not lose the whole list
                    try:
                        # BENCH-FOUND on a real FT-991A: the answer to MT00N; always says channel 001 in its P1 field, with the data of
                        # channel N. So the answer is matched on "MT" alone (one command is in flight at a time) and the channel
                        # number is taken from the request, never from the answer.
                        ans, answered = await c.request(self.proto.memory_read(ch), prio=PRIO_POLL, expect="MT"), True
                        break
                    except CatRejected:
                        rejected, answered = rejected + 1, True   # an empty channel is answered with ?;
                        break
                    except CatTimeout:
                        log.warning("memory list: no answer to %s (attempt %d)", self.proto.memory_read(ch), attempt)
                notag = False
                if not answered:
                    # MT (with tag) is silent for this channel: try the MR read, which has no tag (frequency and mode only)
                    try:
                        ans, answered, notag = await c.request(self.proto.memory_read_notag(ch), prio=PRIO_POLL, expect="MR"), True, True
                        log.info("memory list: no answer to MT%03d; but MR%03d; -> %s", ch, ch, ans)
                    except CatRejected:
                        answered = True
                        rejected += 1
                        log.info("memory list: no answer to MT%03d;, MR%03d; answered '?;'", ch, ch)
                    except CatTimeout:
                        log.warning("memory list: no answer to MR%03d; either", ch)
                if not answered:
                    silent.append(ch)
                    consecutive += 1
                    if consecutive >= self.t.max_timeouts + 1:
                        raise RadioError(f"the radio stopped answering while reading the memories (no answer for channels {silent[-consecutive:]})") from None
                    continue
                consecutive = 0
                if ans is None:
                    continue
                try:
                    item = self.proto.decode_memory_notag(ans) if notag else self.proto.decode_memory(ans)
                except frame.FrameError as e:
                    log.warning("unreadable memory answer %r: %s", ans, e)
                    continue
                log.info("memory list: %s -> %s", self.proto.memory_read(ch), ans)                  # stored channels are few: log them all
                if item:
                    item["channel"] = ch                                                        # from the request (see above)
                    item["band"] = band_for(item["frequency"])
                    out.append(item)
            self._mem_cache = out
            log.info("memory list: %d stored channel(s): %s; %d channel(s) answered '?;'; no answer for channels %s",
                     len(out), [m["channel"] for m in out][:30], rejected, silent or "none")
            return out

    async def _prefetch_memories(self) -> None:
        """Read the memory list in the background a few seconds after connecting (the live display keeps priority), so the Memories
        list opens at once. Failure is harmless: the list is simply read on first use as before."""
        try:
            await asyncio.sleep(self.t.prefetch_s)
            if self.state.get("tx") or self.state.get("tuning") or self._mem_cache is not None:
                return
            items = await self.memory_channels()
            log.info("memory list pre-read: %d stored channel(s)", len(items))
        except asyncio.CancelledError:
            raise
        except Exception as e:
            log.info("memory list pre-read skipped: %s", e)

    async def memory_select(self, channel: int) -> None:
        """MC P1P1P1; (manual p.11): recall a stored channel, like turning to it with the radio's memory knob."""
        self._need_memories()
        c = self._need_client()
        if self.state.get("tx") or self.state.get("tuning"):
            raise RadioError("cannot change channel while transmitting")
        try:
            cmd = self.proto.memory_select(channel)
        except frame.FrameError as e:
            raise RadioError(str(e)) from None
        if self._mem_cache is not None and not any(m["channel"] == channel for m in self._mem_cache):
            raise RadioError("that memory channel is empty")
        # BENCH-FOUND on a real FT-991A: pressing a band key while a memory is recalled puts the radio in MEMORY TUNE (IF P7 = 2). An MC sent from there changes the channel number and
        # even reports P7 = 1, but the radio does not retune: the display says the new channel while the audio stays on the frequency the band key chose. The V/M key (which the Win4Yaesu
        # manual also names as the way out of this state) brings it back; only then is MC sent.
        before = await self._ask(c, "IF;")
        if self._vm_state(before) in ("other", "memory_tune"):
            log.warning("memory recall: the radio is in a special memory state (IF %s); pressing V/M first so that channel %d really retunes it", before, channel)
            await self._guard_cat(c.send("VM;"))
            await asyncio.sleep(self.t.settle_s * 2)
        await self._guard_cat(c.send(cmd))
        # Logged on purpose (INFO, only when a channel is recalled): what was sent and what the radio says it is on now, so a
        # recall that does not take effect can be diagnosed from the service log.
        await asyncio.sleep(self.t.settle_s)
        ans = await self._guard_cat(c.request("IF;"))
        log.info("memory recall: sent %s, radio answers IF with %s", cmd, ans)
        if not self._recall_took(ans, channel):
            # The Win4Yaesu manual describes it: "occasionally, for no apparent reason, selecting memories will not change the frequency or any parameters ... the radio has entered
            # Memory Check Mode ... click the V/M button again". IF P7 then says Memory Tune / QMB / PMS / HOME instead of Memory. So the recall is never just believed: it is checked, and once
            # retried (V/M pressed first only when the radio is in one of those other states, never when it is plainly in VFO or memory mode, where V/M would toggle the wrong way).
            await asyncio.sleep(self.t.settle_s * 2)                       # the answer may simply have been early
            ans = await self._guard_cat(c.request("IF;"))
            if not self._recall_took(ans, channel):
                state = (self.proto.decode(ans) or {}).get("vfo_memory")
                log.warning("memory recall: the radio did not go to channel %d (state %r, IF %s); %s and sending %s again", channel, state,
                            ans, "pressing V/M once" if state in ("other", "memory_tune") else "no V/M needed", cmd)
                if state in ("other", "memory_tune"):
                    await self._guard_cat(c.send("VM;"))
                    await asyncio.sleep(self.t.settle_s)
                await self._guard_cat(c.send(cmd))
                await asyncio.sleep(self.t.settle_s)
                ans = await self._guard_cat(c.request("IF;"))
                log.warning("memory recall: second try, the radio answers IF with %s", ans)
                if not self._recall_took(ans, channel):
                    raise RadioError(f"the radio did not go to memory channel {channel}; it may be in a special memory mode: press its V/M key once and try again")
        await self._settled_reads(["IF;", "MD0;"])               # IF carries frequency, mode and the memory channel

    def _recall_took(self, answer: str, channel: int) -> bool:
        """Does this IF answer say the radio is in memory mode on this channel?"""
        try:
            d = self.proto.decode(answer) or {}
        except Exception:
            return False
        return d.get("vfo_memory") == "memory" and d.get("memory_channel") == channel

    @staticmethod
    def _mem_sig(m: dict) -> tuple:
        return (m.get("frequency"), m.get("mode"), (m.get("tag") or "").strip(), m.get("tone_mode", "off"), m.get("shift", "simplex"))

    # --- helpers for the operations that borrow the radio's front (VFO-A, memory mode) and must put it back exactly as it was
    async def _ask(self, c, cmd: str) -> str | None:
        """A read command's answer, or None when the radio refuses it (for example the shift in a mode that has none)."""
        try:
            return await self._guard_cat(c.request(cmd))
        except CatRejected:
            return None

    async def _front_state(self, c) -> dict:
        """What is needed to put the radio's front back: the IF answer (V/M state and channel), VFO-A frequency and mode."""
        return {"IF": await self._ask(c, "IF;"), "FA": await self._ask(c, "FA;"), "MD": await self._ask(c, "MD0;")}

    async def _tone_state(self, c) -> dict:
        """The answers of CT0; CN00; CN01; OS0; for whatever the radio is on now (VFO-A, or the recalled channel)."""
        return {"CT": await self._ask(c, "CT0;"), "CN0": await self._ask(c, "CN00;"), "CN1": await self._ask(c, "CN01;"), "OS": await self._ask(c, "OS0;")}

    def _vm_state(self, if_answer: str | None) -> str:
        try:
            return (self.proto.decode(if_answer or "") or {}).get("vfo_memory") or "?"
        except Exception:
            return "?"

    async def _to_vfo(self, c) -> None:
        """Make sure the radio is in VFO mode (the V/M key is a toggle, so it is pressed only from the plain memory mode)."""
        st = self._vm_state(await self._ask(c, "IF;"))
        if st == "vfo":
            return
        if st == "memory_tune":                                          # V/M from memory tune goes back to the channel first (bench-verified)
            await self._guard_cat(c.send("VM;"))
            await asyncio.sleep(self.t.settle_s * 2)
            st = self._vm_state(await self._ask(c, "IF;"))
        if st != "memory":
            raise RadioError("the radio is in a special memory mode: press its V/M key once and try again")
        await self._guard_cat(c.send("VM;"))
        await asyncio.sleep(self.t.settle_s * 2)
        if self._vm_state(await self._ask(c, "IF;")) != "vfo":
            raise RadioError("the radio did not return to VFO mode: press its V/M key once and try again")

    async def _put_front_back(self, c, front: dict, *, skip_channel: int | None = None) -> None:
        """After an operation: back to the VFO or to the memory channel the radio was on, as before."""
        try:
            was = self._vm_state(front.get("IF"))
            if was == "memory":
                ch = (self.proto.decode(front["IF"]) or {}).get("memory_channel")
                if ch and ch != skip_channel:
                    await self.memory_select(ch)
                    return
            await self._to_vfo(c)
        except Exception as e:                                           # never hide the real error of the operation behind this one
            log.warning("could not put the radio's front back as it was: %s", e)

    def _tone_choice(self, tone_mode: str, tone_hz, dcs_code) -> tuple[str, int] | None:
        """('ctcss'|'dcs', number) for a tone mode that needs a tone frequency or code; None for 'off'. A missing value is an error, never a guess: the radio would keep whatever VFO-A holds."""
        try:
            if tone_mode in ("ctcss_enc", "ctcss_encdec"):
                if tone_hz is None:
                    raise frame.FrameError("a tone frequency is needed for this tone mode")
                return "ctcss", frame.tone_index(tone_hz)
            if tone_mode in ("dcs_enc", "dcs_encdec"):
                if dcs_code is None:
                    raise frame.FrameError("a DCS code is needed for this tone mode")
                return "dcs", frame.dcs_index(dcs_code)
        except frame.FrameError as e:
            raise RadioError(str(e)) from None
        return None

    async def memory_tone(self, channel: int) -> dict:
        """The tone mode, tone frequency / DCS code and shift a stored channel holds. The radio shows them only for a recalled channel, so the channel is recalled, read, and the radio put back
        (VFO or the channel it was on). The editor uses it so that editing a name or a frequency keeps the channel's tone frequency."""
        self._need_memories()
        if not 1 <= channel <= 99:
            raise RadioError("memory channel must be 1..99")
        c = self._need_client()
        async with self._mem_write_lock:
            if self.state.get("tx") or self.state.get("tuning"):
                raise RadioError("not while transmitting")
            front = await self._front_state(c)
            try:
                await self.memory_select(channel)
                ts = await self._tone_state(c)
                got = frame.decode_tone_state(ts["CT"], ts["CN0"], ts["CN1"], ts["OS"])
            finally:
                await self._put_front_back(c, front)
            log.info("memory tone: channel %03d reads %s", channel, got)
            return got

    async def memory_write(self, channel: int, frequency: int, mode: str, tone_mode: str = "off", shift: str = "simplex", name: str = "",
                           tone_hz: float | None = None, dcs_code: str | None = None) -> dict:
        """MT P1..P12; (manual p.11 "MT MEMORY CHANNEL WRITE/TAG") stores one channel, and then PROVES it: the whole list is read before and after, the channel must read back as written and
        no other channel may have changed. A real FT-991A answers every MT read with channel 001 in its P1 field (see memory_channels), so nobody can assume that a write goes where P1 says;
        if another channel changed, editing is switched off until the service restarts and the error names the channels, so they can be put back by hand. Takes about 20 s (two list reads).
        THE TONE FREQUENCY (bench-found on a real FT-991A, 2026-10-08): MT has no field for it; the radio stores the tone number that VFO-A holds at the moment of the write, per channel. So for a channel with
        a tone mode, VFO-A is set to the channel's mode, frequency, shift, tone mode and tone number first, the channel is written, read back by recalling it, and VFO-A (and the V/M state) put back as they were."""
        self._need_memories()
        if not self.caps.has("memory_edit") or not hasattr(self.proto, "memory_write"):
            raise RadioError("editing memory channels is not enabled for this radio profile")
        if self._mem_edit_blocked:
            raise RadioError(self._mem_edit_blocked)
        try:
            cmd = self.proto.memory_write(channel, frequency, mode, tone_mode, shift, name)
        except frame.FrameError as e:
            raise RadioError(str(e)) from None
        tone = self._tone_choice(tone_mode, tone_hz, dcs_code)
        c = self._need_client()
        async with self._mem_write_lock:
            if self.state.get("tx") or self.state.get("tuning"):
                raise RadioError("not while transmitting")
            before = {m["channel"]: m for m in await self.memory_channels(refresh=True)}
            log.warning("memory write: channel %03d was %s; sending %s (tone %s)", channel, before.get(channel) or "empty", cmd, tone)
            front = ctx = None
            if tone:
                front = await self._front_state(c)
                await self._to_vfo(c)
                for setter in (frame.mode_set(mode), frame.freq_set(frequency)):    # the shift and the tone belong to the band and mode VFO-A is on
                    await self._guard_cat(c.send(setter))
                    await asyncio.sleep(self.t.settle_s)
                ctx = await self._tone_state(c)                                      # what VFO-A holds there now (put back at the end)
                if mode in ("FM", "FM-N", "DATA-FM"):
                    await self._guard_cat(c.send(frame.shift_set(shift)))
                await self._guard_cat(c.send(frame.tone_mode_set(tone_mode)))
                await self._guard_cat(c.send(frame.tone_set(*tone)))
                await asyncio.sleep(self.t.settle_s)
                key = "CN0" if tone[0] == "ctcss" else "CN1"
                have = (await self._tone_state(c))[key]
                if have != frame.tone_set(*tone):
                    problem = await self._put_tone_back(c, front, ctx)
                    raise RadioError(f"the radio did not accept the tone on VFO-A (it reads {have})" + (f"; also, {problem}" if problem else ""))
            try:
                await self._guard_cat(c.send(cmd))
                await asyncio.sleep(0.6)                                             # the radio stores it
                after = {m["channel"]: m for m in await self.memory_channels(refresh=True)}
                others = sorted(ch for ch in set(before) | set(after) if ch != channel and (ch not in before or ch not in after or self._mem_sig(before[ch]) != self._mem_sig(after[ch])))
                if others:
                    self._mem_edit_blocked = (f"The radio changed other memory channels ({', '.join(str(x) for x in others[:12])}) when channel {channel} was written, so editing is switched off. "
                                              "Put the channels back from your exported list, or restart the service to try again.")
                    log.error("memory write: channel(s) %s changed by a write to %s; editing switched off", others, channel)
                    raise RadioError(self._mem_edit_blocked)
                want = (frequency, mode, name.strip(), tone_mode, shift)
                got = after.get(channel)
                if got is None:
                    raise RadioError(f"the radio did not store channel {channel} (it still reads as empty)")
                have = self._mem_sig(got)
                if have != want:
                    if have[1:] == want[1:]:                                         # only the frequency differs: the radio rounded it to its tuning step
                        log.info("memory write: channel %03d stored at %d Hz (asked for %d)", channel, have[0], frequency)
                    else:
                        raise RadioError(f"the radio stored channel {channel} differently from what was sent: it reads {have}, sent {want}")
                if tone:                                                             # the tone number cannot be read from the list: recall the channel and look
                    await self.memory_select(channel)
                    ts = await self._tone_state(c)
                    key = "CN0" if tone[0] == "ctcss" else "CN1"
                    if ts[key] != frame.tone_set(*tone):
                        raise RadioError(f"the radio stored channel {channel} with a different tone ({ts[key]}, wanted {frame.tone_set(*tone)})")
                log.info("memory write: channel %03d now %s", channel, got)
            finally:
                if tone:
                    problem = await self._put_tone_back(c, front, ctx)
            if tone and problem:                                                     # the channel is stored, but VFO-A may keep the channel's tone squelch: say so (issue #2)
                raise RadioError(f"channel {channel} was stored, but {problem}")
            await self._settled_reads(["IF;"])
            return got

    async def _put_tone_back(self, c, front: dict, ctx: dict) -> str | None:
        """After a write that used VFO-A: leave memory mode, put back VFO-A's own shift/tone for that band and mode, then its frequency and mode, then the V/M state.
        Returns None when that worked, otherwise what went wrong: a tone mode left on VFO-A makes the radio silent for every signal without that tone, so the caller reports it."""
        problem = None
        try:
            await self._to_vfo(c)
            for ans in (ctx["OS"], ctx["CT"], ctx["CN0"], ctx["CN1"]):
                if ans and ans != "?;":
                    await self._guard_cat(c.send(ans))
                    await asyncio.sleep(0.15)
            want_ct = ctx.get("CT")
            if want_ct and want_ct != "?;":
                have_ct = await self._ask(c, "CT0;")
                if have_ct != want_ct:
                    problem = f"VFO-A's tone mode was not put back (it reads {have_ct}, was {want_ct}): check the Tone setting next to the mode"
                    log.warning("memory write: %s", problem)
            for ans in (front["MD"], front["FA"]):
                if ans and ans != "?;":
                    await self._guard_cat(c.send(ans))
                    await asyncio.sleep(self.t.settle_s)
            was = self._vm_state(front.get("IF"))
            if was == "memory":
                ch = (self.proto.decode(front["IF"]) or {}).get("memory_channel")
                if ch:
                    await self.memory_select(ch)
        except Exception as e:
            log.warning("could not put VFO-A back as it was: %s", e)
            return f"VFO-A could not be put back as it was ({e}): check its frequency, mode and the Tone setting next to the mode"
        return problem

    async def memory_delete(self, channel: int) -> None:
        """Empty one channel: recall it (and check that the radio really is on it), then AM; (VFO-A TO MEMORY CHANNEL, which on a recalled channel EMPTIES it: bench-found on a real FT-991A, 2026-10-08).
        Proved like a write: the channel must read as empty afterwards and no other channel may have changed."""
        self._need_memories()
        if not self.caps.has("memory_edit"):
            raise RadioError("editing memory channels is not enabled for this radio profile")
        if self._mem_edit_blocked:
            raise RadioError(self._mem_edit_blocked)
        if not 1 <= channel <= 99:
            raise RadioError("memory channel must be 1..99")
        c = self._need_client()
        async with self._mem_write_lock:
            if self.state.get("tx") or self.state.get("tuning"):
                raise RadioError("not while transmitting")
            before = {m["channel"]: m for m in await self.memory_channels(refresh=True)}
            if channel not in before:
                raise RadioError(f"channel {channel} is already empty")
            front = await self._front_state(c)
            try:
                await self.memory_select(channel)                                    # raises unless the radio really is in memory mode on this channel
                log.warning("memory delete: channel %03d was %s; sending AM;", channel, before[channel])
                await self._guard_cat(c.send("AM;"))
                await asyncio.sleep(1.2)
            finally:
                await self._put_front_back(c, front, skip_channel=channel)
            after = {m["channel"]: m for m in await self.memory_channels(refresh=True)}
            others = sorted(ch for ch in set(before) | set(after) if ch != channel and (ch not in before or ch not in after or self._mem_sig(before[ch]) != self._mem_sig(after[ch])))
            if others:
                self._mem_edit_blocked = (f"The radio changed other memory channels ({', '.join(str(x) for x in others[:12])}) when channel {channel} was deleted, so editing is switched off. "
                                          "Put the channels back from your exported list, or restart the service to try again.")
                log.error("memory delete: channel(s) %s changed by deleting %s; editing switched off", others, channel)
                raise RadioError(self._mem_edit_blocked)
            if channel in after:
                raise RadioError(f"the radio did not delete channel {channel}")
            log.info("memory delete: channel %03d is now empty", channel)

    async def memory_to_vfo(self) -> None:
        """Back from memory mode to the VFO: VM; is the radio's V/M key (a toggle), so it is only sent while the radio is in memory mode."""
        self._need_memories()
        c = self._need_client()
        if self.state.get("vfo_memory") not in ("memory", "memory_tune"):
            return
        if self.state.get("tx") or self.state.get("tuning"):
            raise RadioError("cannot change while transmitting")
        if self._vm_state(await self._ask(c, "IF;")) == "memory_tune":   # memory tune (reversed, or moved with the dial): V/M goes to the channel first, then to the VFO
            await self._guard_cat(c.send("VM;"))
            await asyncio.sleep(self.t.settle_s)
        if self._rev_channel is not None:
            self._rev_channel = None
            self._update(reverse_hz=None)
        await self._guard_cat(c.send("VM;"))
        await asyncio.sleep(self.t.settle_s)
        log.info("back to VFO: sent VM;, radio answers IF with %s", await self._guard_cat(c.request("IF;")))
        await self._settled_reads(["IF;", "FA;", "MD0;"])
        if self.caps.has("vfo_tone"):
            await self._ask(c, "CT0;")                                   # the VFO's own tone mode, not the channel's (a refusal outside FM is fine)

    async def power_on(self) -> None:
        """PS1; (manual p.15): the radio must first receive dummy data, and PS1; follows after one but before two seconds.
        The supervisor does it (it owns the serial port while the radio is off). Bench-verified on an FT-991A (power off, power on, back online in about 3 s)."""
        if not self.caps.has("power_on_cat"):
            raise RadioError("power on is not enabled for this radio profile")
        if self.state.get("connected"):
            raise RadioError("the radio is already on")
        if self._wake is None:
            self._wake = asyncio.Event()
        self._power_on_req = True
        self._wake.set()

    async def _send_power_on(self) -> None:
        self._power_on_req = False
        if self._factory:
            transport = await self._factory()
        else:
            port = self._port_cfg if self._port_cfg != "auto" else (self._port_used or {}).get("port")
            if not port:
                from ..cat.transport import candidate_ports
                found = await asyncio.get_running_loop().run_in_executor(None, candidate_ports)
                port = found[0] if found else None
            if not port:
                raise RadioError("no USB serial port found to wake the radio")
            transport = SerialTransport(port, self._baud)
        await transport.open()
        try:
            await transport.write(b";")                     # dummy data wakes the standby UART
            await asyncio.sleep(self.t.wake_gap_s)
            await transport.write(b"PS1;")
            await asyncio.sleep(0.3)
        finally:
            await transport.close()
        log.warning("power-on sent (PS1)")

    async def power_off(self) -> None:
        """PS0; (p.14). The radio then drops the link; the supervisor keeps retrying quietly."""
        c = self._need_client()
        if self.state.get("tx"):
            raise RadioError("refusing to power off while transmitting")
        try:
            await self._guard_cat(c.send("PS0;"))
        except RadioError:
            if not c.closed.is_set():
                raise              # a real failure; a dropped link right after PS0 is the expected outcome
        log.warning("power-off sent")

    async def tune_start(self) -> None:
        """AC002; = tuner START (manual p.4: P3 2 = tuning start/stop). KEYS THE TRANSMITTER. Only TxGuard calls this."""
        c = self._need_client()
        if not self.caps.has("tuner_tune"):
            raise RadioError("tune is not enabled for this radio profile")
        await self._guard_cat(c.send(self.proto.TUNE_START, prio=PRIO_PTT))

    async def tune_stop(self) -> None:
        """AC002; is a START/STOP toggle: sending it when the radio is NOT transmitting would START a tune.
        So a stop is sent only while the radio itself reports RF going out."""
        c = self.client
        if c is None or not (self.state.get("tx") or (self.state.get("po_raw") or 0) > 0):
            return
        await self._guard_cat(c.send(self.proto.TUNE_STOP, prio=PRIO_PTT))
        log.warning("tune stop sent")

    # --- the radio's own menu (EX): EX P1 P1 P1 P2...; (FT-991A: 001..153) ---
    async def menu_read(self, address: str) -> str:
        if not self.caps.has("menu"):
            raise RadioError("this radio profile has no menu table")
        c = self._need_client()
        ans = await self._guard_cat(c.request(f"EX{address};", prio=PRIO_POLL))
        if not (ans.startswith(f"EX{address}") and ans.endswith(";")):
            raise RadioError(f"unexpected menu answer {ans!r}")
        return ans[2 + len(address):-1]

    async def menu_write(self, address: str, raw: str) -> None:
        if not self.caps.has("menu"):
            raise RadioError("this radio profile has no menu table")
        if not (address.isdigit() and raw and ";" not in raw and len(raw) <= 12):
            raise RadioError("not a menu address and value")
        c = self._need_client()
        await self._guard_cat(c.send(f"EX{address}{raw};", prio=PRIO_USER))

    # --- CW from the keyboard (FT-991A: KM stores a keyer memory, KY plays it; the CAT manual has no KY with free text) ---
    def _need_keyer(self):
        if not self.caps.has("cw_text"):
            raise RadioError("this radio profile cannot send CW from the keyboard")
        return self._need_client()

    async def cw_memory_get(self, slot: int) -> str:
        c = self._need_keyer()
        ans = await self._guard_cat(c.request(f"KM{slot};", prio=PRIO_USER))          # KM P1 P2...;  P1 = memory 1..5
        body = ans[3:-1] if ans.startswith(f"KM{slot}") and ans.endswith(";") else ""
        return body.rstrip()

    async def cw_memory_set(self, slot: int, text: str) -> None:
        c = self._need_keyer()
        if not 1 <= slot <= 5 or not 0 < len(text) <= 50 or ";" in text:
            raise RadioError("keyer memory: slot 1..5, 1..50 characters")
        await self._guard_cat(c.send(f"KM{slot}{text};", prio=PRIO_PTT))

    async def cw_play(self, slot: int) -> None:
        """KY P1; plays keyer memory P1 (1..5). KEYS THE TRANSMITTER (through the radio's break-in). Only TxGuard-protected callers."""
        c = self._need_keyer()
        if not 1 <= slot <= 5:
            raise RadioError("keyer memory: slot 1..5")
        await self._guard_cat(c.send(f"KY{slot};", prio=PRIO_PTT))

    async def cw_keyer_get(self) -> dict:
        """The keyer speed (KS, WPM) and break-in (BI): the sending time of a piece is worked out from the speed the radio really has."""
        c = self._need_keyer()
        ks = await self._guard_cat(c.request("KS;", prio=PRIO_USER))
        bi = await self._guard_cat(c.request("BI;", prio=PRIO_USER))
        if not (ks.startswith("KS") and ks[2:5].isdigit() and bi.startswith("BI") and bi[2:3] in ("0", "1")):
            raise RadioError(f"unexpected keyer answers {ks!r} {bi!r}")
        out = {"speed": int(ks[2:5]), "break_in": bi[2] == "1"}
        self._update(cw_speed=out["speed"], break_in=out["break_in"])
        return out

    async def cw_keyer_set(self, speed: int | None = None, break_in: bool | None = None) -> None:
        c = self._need_keyer()
        if speed is not None:
            if isinstance(speed, bool) or not isinstance(speed, int) or not 4 <= speed <= 60:
                raise RadioError("keyer speed: 4..60 WPM")
            await self._guard_cat(c.send(f"KS{speed:03d};", prio=PRIO_USER))
        if break_in is not None:
            await self._guard_cat(c.send(f"BI{1 if break_in else 0};", prio=PRIO_USER))
        await self.cw_keyer_get()

    async def cw_stop(self) -> None:
        """No CAT command stops the keyer playing: TX0 un-keys the transmitter (as the PTT release does)."""
        c = self.client
        if c is None:
            return
        await self._guard_cat(c.send("TX0;", prio=PRIO_PTT))

    async def set_ptt(self, on: bool) -> None:
        """Only TxGuard calls this. TX1;/TX0; then read back TX; (p.17)."""
        c = self._need_client() if on else self.client
        if c is None:
            raise RadioError("radio not connected")
        await self._guard_cat(c.send("TX1;" if on else "TX0;", prio=PRIO_PTT))
        ans = await self._guard_cat(c.request("TX;", prio=PRIO_PTT))
        if on and ans != "TX1;":
            await self._guard_cat(c.send("TX0;", prio=PRIO_PTT))
            raise RadioError(f"radio did not key (answered {ans})")
        if not on and ans == "TX1;":
            raise RadioError("radio still keyed after TX0")


class FT991ADriver(YaesuCatDriver):
    MODEL = "ft991a"


class FTDX10Driver(YaesuCatDriver):
    MODEL = "ftdx10"            # EXPERIMENTAL: written from the manual, no radio to test with


class FTDX101DDriver(YaesuCatDriver):
    MODEL = "ftdx101d"          # EXPERIMENTAL


class FTDX101MPDriver(YaesuCatDriver):
    MODEL = "ftdx101mp"         # EXPERIMENTAL


class FT710Driver(YaesuCatDriver):
    MODEL = "ft710"             # EXPERIMENTAL


DRIVERS = {"ft991a": FT991ADriver, "ftdx10": FTDX10Driver, "ftdx101d": FTDX101DDriver, "ftdx101mp": FTDX101MPDriver,
           "ft710": FT710Driver}
