"""Live map (wide computers, Radio screen) and DX Cluster (copied from Radio Remote): who hears whom right now (PSK Reporter's live feed) and the DX cluster's spots.

PSK Reporter publishes every reception report live over MQTT (mqtt.pskreporter.info, no login): topic
pskr/filter/v2/<band>/<mode>/<sender>/<receiver>/<sender loc>/<receiver loc>/<sender country>/<receiver country>, JSON payload.
Only the bands the page asks for are subscribed (the radios' bands), and only while the page is asking: the feed is busy.

The DX cluster is a telnet service (default dxc.ve7cc.net:23): it asks for a callsign to log in, then sends lines like
"DX de EA8XYZ:    14025.0  K1ABC        CW 22 dB                     2031Z".

Both are kept on this Pi; the page reads them with GET /api/livemap and GET /api/dxcluster. No MQTT or telnet library is needed:
the little MQTT 3.1.1 subscriber below speaks just CONNECT, SUBSCRIBE, PUBLISH (QoS 0) and PING.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import secrets
import struct
import time
from collections import deque

from . import cty

log = logging.getLogger("livemap")

BANDS = {"160m": (1.8, 2.0), "80m": (3.5, 4.0), "60m": (5.06, 5.45), "40m": (7.0, 7.3), "30m": (10.1, 10.15), "20m": (14.0, 14.35),
         "17m": (18.068, 18.168), "15m": (21.0, 21.45), "12m": (24.89, 24.99), "10m": (28.0, 29.7), "6m": (50.0, 54.0), "2m": (144.0, 148.0)}


def band_of(mhz: float) -> str:
    return next((b for b, (lo, hi) in BANDS.items() if lo <= mhz <= hi), "")


def grid_to_latlon(loc: str) -> list | None:
    """Maidenhead locator (4 or 6 characters) -> [lat, lon] of the square's centre."""
    g = (loc or "").strip().upper()
    if not re.fullmatch(r"[A-R]{2}[0-9]{2}([A-X]{2})?.*", g):
        return None
    lon = (ord(g[0]) - 65) * 20 - 180 + int(g[2]) * 2
    lat = (ord(g[1]) - 65) * 10 - 90 + int(g[3])
    if len(g) >= 6 and g[4:6].isalpha():
        lon += (ord(g[4]) - 65) * (2 / 24) + 1 / 24
        lat += (ord(g[5]) - 65) * (1 / 24) + 1 / 48
    else:
        lon, lat = lon + 1, lat + 0.5
    return [round(lat, 3), round(lon, 3)]


# ---------------------------------------------------------------- PSK Reporter (MQTT)

def _mqtt_str(s: str) -> bytes:
    b = s.encode()
    return struct.pack("!H", len(b)) + b


def _mqtt_len(n: int) -> bytes:
    out = bytearray()
    while True:
        d, n = n % 128, n // 128
        out.append(d | (0x80 if n else 0))
        if not n:
            return bytes(out)


class PskFeed:
    HOST, PORT = "mqtt.pskreporter.info", 1883
    KEEP_S = 600            # reports older than this are dropped
    KEEP_MINE_S = 1800      # ... except those of our own signal
    IDLE_S = 180            # no page asked for this long: disconnect (the feed is busy)
    MAX_PACKET = 64 * 1024  # larger MQTT packets are refused (the connection is dropped and retried)

    def __init__(self, open_conn=None, clock=time.time):
        self._open = open_conn or asyncio.open_connection
        self.clock = clock
        self.reports: dict[tuple, dict] = {}       # (sender, receiver, band) -> latest report
        self.bands: set[str] = set()
        self.status = "off"
        self.asked = 0.0
        self._task: asyncio.Task | None = None
        self._writer = None
        self._mid = 1
        self._pruned = 0.0
        self.mine = ""                                # our callsign: our own signals are subscribed on every band

    def want(self, bands: set[str], mine: str = "") -> None:
        """The page wants these bands: start the feed if needed and (re)subscribe."""
        self.asked = self.clock()
        bands = {b for b in bands if b in BANDS}
        mine = mine.upper() if re.fullmatch(r"[A-Za-z0-9/]{3,15}", mine or "") else ""
        if mine and mine != self.mine:
            self.mine = mine
            if self._writer is not None:
                self._subscribe_topic(f"pskr/filter/v2/+/+/{mine.replace('/', '_')}/#")
        if bands - self.bands and self._writer is not None:
            for b in sorted(bands - self.bands):
                self._subscribe(b)
        self.bands |= bands
        if self._task is None or self._task.done():
            self._task = asyncio.get_running_loop().create_task(self._run())

    def _subscribe(self, band: str) -> None:
        self._subscribe_topic(f"pskr/filter/v2/{band}/#")

    def _subscribe_topic(self, topic: str) -> None:
        self._mid = self._mid % 65000 + 1
        body = struct.pack("!H", self._mid) + _mqtt_str(topic) + b"\x00"
        self._writer.write(b"\x82" + _mqtt_len(len(body)) + body)

    async def _run(self) -> None:
        backoff = 5
        while self.clock() - self.asked < self.IDLE_S:
            try:
                self.status = "connecting"
                reader, writer = await asyncio.wait_for(self._open(self.HOST, self.PORT), 20)
                self._writer = writer
                cid = "rr-" + secrets.token_hex(6)
                var = _mqtt_str("MQTT") + b"\x04\x02" + struct.pack("!H", 60)        # protocol 4, clean session, keep-alive 60 s
                payload = _mqtt_str(cid)
                writer.write(b"\x10" + _mqtt_len(len(var) + len(payload)) + var + payload)
                for b in sorted(self.bands):
                    self._subscribe(b)
                if self.mine:
                    self._subscribe_topic(f"pskr/filter/v2/+/+/{self.mine.replace('/', '_')}/#")
                await writer.drain()
                self.status = "live"
                log.info("PSK Reporter feed: connected (bands %s)", ",".join(sorted(self.bands)) or "-")
                backoff = 5
                last_ping = self.clock()
                while self.clock() - self.asked < self.IDLE_S:
                    if self.clock() - last_ping > 30:
                        writer.write(b"\xc0\x00")                                     # PINGREQ
                        last_ping = self.clock()
                    try:
                        head = await asyncio.wait_for(reader.readexactly(1), 35)
                    except asyncio.TimeoutError:
                        continue
                    n, mult = 0, 1
                    for _ in range(4):                                                # MQTT: the length is at most 4 bytes
                        d = (await reader.readexactly(1))[0]
                        n += (d & 0x7F) * mult
                        mult *= 128
                        if not d & 0x80:
                            break
                    else:
                        raise ValueError("bad MQTT packet length")
                    if n > self.MAX_PACKET:                                           # a report is a few hundred bytes: never buffer a huge one
                        raise ValueError(f"MQTT packet too large ({n} bytes)")
                    body = await reader.readexactly(n) if n else b""
                    if head[0] >> 4 == 3 and len(body) >= 2:                          # PUBLISH (QoS 0)
                        tl = struct.unpack("!H", body[:2])[0]
                        self._take(body[2 + tl:])
                writer.close()
                self.status = "off"
            except (OSError, asyncio.IncompleteReadError, asyncio.TimeoutError, ValueError) as e:
                self.status = "offline"
                log.info("PSK Reporter feed: %s; retrying in %ss", e, backoff)
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 120)
            finally:
                self._writer = None
        self.status = "off"
        self.bands.clear()

    def _take(self, payload: bytes) -> None:
        try:
            m = json.loads(payload)
            if not isinstance(m, dict):
                return
            s, r = grid_to_latlon(str(m.get("sl", ""))), grid_to_latlon(str(m.get("rl", "")))
            if not s or not r:
                return
            now = self.clock()
            band = str(m.get("b") or band_of(float(m.get("f", 0)) / 1e6))
            sc, rc = str(m.get("sc", ""))[:20], str(m.get("rc", ""))[:20]
            report = {"sc": sc, "rc": rc, "s": s, "r": r, "b": band[:8], "md": str(m.get("md", ""))[:12], "rp": m.get("rp"),
                      "f": m.get("f"), "t": int(m.get("t", now)), "at": now}
        except (ValueError, TypeError):                                       # a malformed report is skipped; it must not stop the feed
            return
        self.reports[(sc, rc, band)] = report
        if len(self.reports) > 20000 or now - self._pruned > 30:
            self._pruned = now
            self._prune()

    def _prune(self) -> None:
        cut, cut_mine = self.clock() - self.KEEP_S, self.clock() - self.KEEP_MINE_S     # our own signal: kept for the "Heard me" map's 30 minutes
        for k in [k for k, v in self.reports.items() if v["at"] < (cut_mine if self.mine and v["sc"] == self.mine else cut)]:
            del self.reports[k]
        if len(self.reports) > 20000:                                                 # keep the newest
            for k, _ in sorted(self.reports.items(), key=lambda kv: kv[1]["at"])[: len(self.reports) - 15000]:
                del self.reports[k]

    async def stop(self) -> None:
        if self._task and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):
                pass

    def recent(self, bands: set[str], minutes: float, limit: int, mine: str = "") -> list[dict]:
        cut = self.clock() - minutes * 60
        mine = mine.upper()
        rows = [v for v in self.reports.values() if v["at"] >= cut and (v["sc"] == mine if mine else (not bands or v["b"] in bands))]
        rows.sort(key=lambda v: v["at"], reverse=True)
        return [{k: v[k] for k in ("sc", "rc", "s", "r", "b", "md", "rp", "f", "t")} for v in rows[:limit]]


# ---------------------------------------------------------------- "Heard me": who received our callsign (PSK Reporter's query service)

HEARD_URL = "https://retrieve.pskreporter.info/query?senderCallsign={call}&flowStartSeconds=-{secs}&rronly=1"
REPORT_RE = re.compile(r"<receptionReport\s([^>]*?)/?>")
ATTR_RE = re.compile(r'(\w+)="([^"]*)"')


def parse_heard(xml: str) -> list[dict]:
    """PSK Reporter's XML answer -> reports: receiver, its locator, frequency (Hz), time, mode, SNR."""
    out = []
    for m in REPORT_RE.finditer(xml or ""):
        a = dict(ATTR_RE.findall(m[1]))
        rc, rl = a.get("receiverCallsign", "").upper(), a.get("receiverLocator", "")
        ll = grid_to_latlon(rl)
        if not rc or not ll:
            continue
        try:
            f, t = int(a.get("frequency") or 0), int(a.get("flowStartSeconds") or 0)
        except ValueError:
            continue
        rp = a.get("sNR")
        out.append({"rc": rc, "rl": rl[:6], "r": ll, "f": f, "b": band_of(f / 1e6), "t": t, "md": a.get("mode", ""), "rp": int(rp) if rp and rp.lstrip("-").isdigit() else None,
                    "sl": a.get("senderLocator", "")})
    return out


class HeardQuery:
    """Asks PSK Reporter who heard our callsign in the last 30 minutes. Its rule: no more than one query every five minutes, so the
    answer is kept that long; between queries the live feed (our callsign is subscribed on every band) adds what comes in."""
    EVERY_S = 300

    def __init__(self, fetch=None, clock=time.time):
        self._fetch = fetch or self._http_get
        self.clock = clock
        self.call = ""
        self.items: list[dict] = []
        self.at = 0.0
        self.error = ""
        self._lock = asyncio.Lock()

    @staticmethod
    async def _http_get(url: str) -> str:
        import aiohttp
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=40), headers={"User-Agent": "RadioRemote (two-radio screen)"}) as s:
            async with s.get(url) as r:
                if r.status == 503:
                    raise OSError("PSK Reporter is busy (asked too often); trying again in 5 minutes")
                r.raise_for_status()
                return await r.text()

    async def get(self, call: str) -> list[dict]:
        async with self._lock:
            if call != self.call:
                self.call, self.items, self.at = call, [], 0.0
            if call and self.clock() - self.at >= self.EVERY_S:
                self.at = self.clock()                                          # also after a failure: never more often than every 5 minutes
                try:
                    self.items = parse_heard(await self._fetch(HEARD_URL.format(call=call.replace("/", "%2F"), secs=1800)))
                    self.error = ""
                except Exception as e:                                          # noqa: BLE001
                    self.error = f"PSK Reporter: {e}"
                    log.info("heard-me query: %s", e)
        cut = self.clock() - 1800
        return [x for x in self.items if x["t"] >= cut]


def merge_heard(queried: list[dict], live: list[dict], home_ll) -> list[dict]:
    """One row per receiver and band (the newest), from the query and the live feed together, with the distance from home."""
    best: dict[tuple, dict] = {}
    for x in queried + [{"rc": v["rc"].upper(), "rl": "", "r": v["r"], "f": v.get("f") or 0, "b": v["b"], "t": v["t"], "md": v.get("md", ""), "rp": v.get("rp")} for v in live]:
        k = (x["rc"], x["b"])
        if k not in best or x["t"] > best[k]["t"]:
            best[k] = x
    import math
    rows = []
    for x in best.values():
        km = None
        if home_ll:
            la1, lo1, la2, lo2 = map(math.radians, (home_ll[0], home_ll[1], x["r"][0], x["r"][1]))
            km = round(6371 * 2 * math.asin(math.sqrt(math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2)))
        rows.append({**x, "km": km, "country": cty.country(x["rc"])})
    rows.sort(key=lambda v: v["t"], reverse=True)
    return rows


# ---------------------------------------------------------------- DX cluster (telnet)

SPOT_RE = re.compile(r"^DX de\s+([A-Z0-9/#\-]+?)-?#?:?\s+(\d+(?:\.\d+)?)\s+([A-Z0-9/]+)\s+(.*?)\s*(\d{4})Z", re.I)


# the answer to "sh/dx" (the cluster's latest spots), e.g. " 14074.0  K1ABC       1-Dec-2026 2031Z  FT8 -12 dB          <W3LPL>"
SHDX_RE = re.compile(r"^\s*(\d+(?:\.\d+)?)\s+([A-Z0-9/]+)\s+\d{1,2}-[A-Za-z]{3}-\d{4}\s+(\d{4})Z\s+(.*?)\s*<([A-Z0-9/#\-]+)>", re.I)


def mode_of(comment: str, mhz: float) -> str:
    c = comment.upper()
    for m in ("FT8", "FT4", "RTTY", "PSK", "JS8", "SSTV", "CW", "SSB", "USB", "LSB", "AM", "FM", "C4FM"):
        if re.search(rf"\b{m}\b", c):
            return "SSB" if m in ("USB", "LSB") else m
    ft8 = {1.840, 3.573, 5.357, 7.074, 10.136, 14.074, 18.100, 21.074, 24.915, 28.074, 50.313}
    if any(abs(mhz - f) < 0.003 for f in ft8):
        return "FT8"
    lo = {"160m": 1.840, "80m": 3.600, "40m": 7.040, "30m": 10.150, "20m": 14.100, "17m": 18.110, "15m": 21.150, "12m": 24.930, "10m": 28.300, "6m": 50.100}
    b = band_of(mhz)
    return ("CW" if mhz < lo[b] else "SSB") if b in lo else ""


def parse_spot(line: str, clock=time.time) -> dict | None:
    m = SPOT_RE.match(line.strip())
    if m:
        spotter, khz, dx, comment, hhmm = m.groups()
    else:
        m = SHDX_RE.match(line)
        if not m:
            return None
        khz, dx, hhmm, comment, spotter = m.groups()
    mhz = float(khz) / 1000
    dxc, dxll = cty.locate(dx)
    spc, spll = cty.locate(spotter.split("-")[0])
    return {"dx": dx.upper(), "mhz": round(mhz, 4), "band": band_of(mhz), "mode": mode_of(comment, mhz), "comment": comment.strip()[:60],
            "spotter": spotter.upper().rstrip("-#:"), "time": hhmm, "country": dxc, "ll": dxll, "spotter_ll": spll, "spotter_country": spc,
            "at": int(clock())}


class DxCluster:
    """Connected only while the page is asking (GET /api/dxcluster), so only the copy that serves the page logs in."""
    IDLE_S = 900

    def __init__(self, get_cfg, callsign_of, open_conn=None, clock=time.time):
        self.get_cfg, self.callsign_of = get_cfg, callsign_of
        self._open = open_conn or asyncio.open_connection
        self.clock = clock
        self.spots: deque = deque(maxlen=400)
        self.status, self.message = "off", ""
        self.asked = 0.0
        self._task: asyncio.Task | None = None
        self._writer = None                                   # the logged-in connection, for sending a spot
        self.call = ""

    def cfg(self) -> dict:
        return self.get_cfg().get("dxcluster", {})

    def want(self) -> None:
        self.asked = self.clock()
        if not self.cfg().get("enabled", True):
            self.status, self.message = "off", "switched off (Settings > Logbook > DX cluster)"
            return
        if self._task is None or self._task.done():
            self._task = asyncio.get_running_loop().create_task(self._run())

    def apply(self) -> None:
        """Settings changed: reconnect (to the new server or as the new callsign) if it was running."""
        running = self._task is not None and not self._task.done()
        if running:
            self._task.cancel()
            self._task = None
            self.spots.clear()
            self.want()

    async def stop(self) -> None:
        if self._task and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):
                pass

    async def _run(self) -> None:
        backoff = 10
        while self.clock() - self.asked < self.IDLE_S:
            c = self.cfg()
            call = (c.get("callsign") or self.callsign_of() or "").upper()
            if not call:
                self.status, self.message = "off", "set a login callsign first (DX Cluster > Cluster settings)"
                return
            writer = None
            try:
                self.status, self.message = "connecting", f"{c['host']}:{c['port']}"
                reader, writer = await asyncio.wait_for(self._open(c["host"], int(c["port"])), 20)
                logged_in, buf = False, b""
                while self.clock() - self.asked < self.IDLE_S:
                    try:
                        chunk = await asyncio.wait_for(reader.read(4096), 300)
                    except asyncio.TimeoutError:
                        writer.write(b"\r\n")                       # keep the line open on a quiet cluster
                        continue
                    if not chunk:
                        raise ConnectionError("the cluster closed the connection")
                    buf += chunk
                    if len(buf) > 16384 and b"\n" not in buf[-16384:]:
                        buf = buf[-4096:]                               # a cluster that never ends its lines: keep only the tail
                    if not logged_in and re.search(rb"(login|call|enter your)[^\n]*[:>]\s*$", buf[-200:], re.I):
                        writer.write(call.encode() + b"\r\n")
                        await writer.drain()
                        logged_in = True
                        self._writer, self.call = writer, call
                        self.status, self.message = "live", f"{c['host']} as {call}"
                        log.info("DX cluster: logged in to %s:%s as %s", c["host"], c["port"], call)
                        backoff = 10
                        await asyncio.sleep(1)
                        writer.write(b"sh/dx 50\r\n")                    # the latest spots now, instead of waiting for new ones
                        await writer.drain()
                        for cmd in str(c.get("commands") or "").splitlines():     # the operator's own commands (filters, settings), Settings > DX cluster
                            if cmd.strip():
                                writer.write(cmd.strip().encode("latin-1", "replace") + b"\r\n")
                                await writer.drain()
                    *lines, buf = buf.split(b"\n")
                    for raw in lines:
                        s = parse_spot(raw.decode("latin-1", "replace"), self.clock)
                        if s and not any(x["dx"] == s["dx"] and x["mhz"] == s["mhz"] and x["time"] == s["time"] for x in list(self.spots)[:80]):
                            if not logged_in:
                                logged_in = True
                                self.status, self.message = "live", f"{c['host']} as {call}"
                            self.spots.appendleft(s)
            except asyncio.CancelledError:
                raise
            except (OSError, ConnectionError, asyncio.TimeoutError, asyncio.IncompleteReadError, ValueError, KeyError) as e:
                self.status, self.message = "offline", f"{c.get('host')}: {e or type(e).__name__}; retrying"
                log.info("DX cluster: %s; retrying in %ss", e, backoff)
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 300)
            finally:
                self._writer = None
                if writer is not None:
                    writer.close()
        self.status, self.message = "off", "idle (no page open)"

    async def send_spot(self, khz: float, dx: str, comment: str = "") -> str:
        """Post a spot to the cluster as this station: "DX <kHz> <call> <comment>". Only while logged in."""
        w = self._writer
        if w is None or self.status != "live":
            raise ConnectionError("the DX cluster is not connected (open the DX Cluster list first)")
        comment = re.sub(r"[^ -~]", "", comment or "").strip()[:30]
        line = f"DX {khz:.1f} {dx} {comment}".rstrip()
        w.write(line.encode("ascii") + b"\r\n")
        await w.drain()
        log.info("DX cluster: sent spot: %s", line)
        return line

    def recent(self, bands: set[str], limit: int) -> list[dict]:
        now = time.strftime("%H%M", time.gmtime(self.clock()))
        newest = lambda s: ("0" if s["time"] > now else "1") + s["time"]      # a time after "now" is from yesterday
        return sorted((s for s in self.spots if not bands or s["band"] in bands), key=newest, reverse=True)[:limit]
