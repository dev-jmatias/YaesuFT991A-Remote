"""Configuration: TOML file with validated, safe defaults.

Defaults are deliberately safe: mock radio, PTT to real hardware disabled,
listening on loopback only.
"""
from __future__ import annotations

import copy
import os
import re
import tomllib
from pathlib import Path
from typing import Any

DEFAULTS: dict[str, dict[str, Any]] = {
    "server": {"host": "127.0.0.1", "port": 8080, "allowed_origins": []},
    "radio": {
        "model": "mock",
        "serial_port": "auto",
        "baud": 38400,
        "hamlib_model": 0,
        "app_preset": False,                 # set the radio's menu items the app needs (menu.py APP_PRESET) when an operator connects
    },
    "safety": {
        "allow_ptt": False,
        "tx_timeout_s": 120,
        "tx_warn": True,                     # beep on the operating device shortly before the transmit time limit
        "tx_warn_s": 10,                     # ... this many seconds before it
        "ptt_heartbeat_timeout_s": 1.0,
        "control_request_timeout_s": 10,     # a request for control passes automatically after this long unanswered
    },
    "audio": {
        "enabled": True, "backend": "auto", "input_device": "", "output_device": "",
        "rx_gain_db": 0.0, "tx_gain_db": 0.0, "opus_bitrate": 32000, "max_peers": 3,
        # true = never run the radio's receive and transmit audio at the same moment: receive stops while PTT is held, and the transmit audio opens only then.
        # BENCH-FOUND on an FT-710: its USB audio chip resets when receive and transmit audio run together with the CAT port open. Leave false on other radios.
        "half_duplex": False,
    },
    "ui": {
        "tuning_steps_hz": [10, 100, 500, 1000, 5000, 10000],
        # Raw CAT meter value (0..255) that corresponds to the radio's own full-scale ALC / compression display. PROVISIONAL:
        # the manual gives no calibration; set from what your radio's meter shows (see docs/05-ui.md).
        "meter_alc_full": 160,
        "meter_comp_full": 255,
        # SWR warning: the SWR meter turns red and a message appears while transmitting at or above this ratio (0 = off). Radios that
        # report a ratio (the newer HF radios) are compared directly; the FT-991A reports only a raw 0..255 value, which is turned into an
        # estimated ratio with a straight line through "1:1 = 0" and "3:1 = swr_raw_at_3". PROVISIONAL: the CAT manual gives no
        # calibration, so set swr_raw_at_3 from what the radio's own meter shows (see docs/05-ui.md).
        "swr_warn": 3.0,
        "swr_raw_at_3": 100,
    },
    "logging": {"level": "INFO"},
    # update check: once a day the server asks GitHub (api.github.com, anonymous, read-only) for the newest release and tells the
    # administrators when it is newer than this program. Nothing is downloaded or installed automatically. check = false switches it off.
    "updates": {"check": True, "repo": "dev-jmatias/YaesuFT991A-Remote"},
    # Hamlib "NET rigctl" link for a logbook on the home network (see rigctl.py). Off by default. It can read frequency/mode and set
    # frequency/mode (set = false makes it read-only); it can never transmit or power the radio off. allow = "private" (this machine and
    # the home-network ranges) or a comma-separated list of addresses / networks, e.g. "192.168.1.0/24, 100.64.0.0/10".
    "rigctl": {"enabled": False, "port": 4532, "allow": "private", "set": True},
    # FreeDV digital voice (RADE V1 = "RADE", RADE V2 = "RADE2"; both from the optional RADE library) done on the Pi: see audio/freedv.py and docs/freedv.md.
    # mode = the one used when the FreeDV button is pressed; tx_level_db = level of the modem tones sent to the radio (keep the ALC barely moving); channels = the preset
    # list shown on the FreeDV tab, each "name|frequency in Hz|mode". Frequencies below 10 MHz use LSB, above use USB (the FreeDV convention).
    "freedv": {"mode": "RADE", "tx_level_db": -3.0, "data_mode": False, "auto_width": True, "callsign": "", "channels": [
        "160m|1997000|RADE", "80m|3625000|RADE", "80m (2)|3643000|RADE", "40m|7177000|RADE", "40m (2)|7197000|RADE",
        "20m|14236000|RADE", "20m (2)|14240000|RADE", "17m|18118000|RADE", "15m|21313000|RADE", "12m|24933000|RADE",
        "10m|28330000|RADE", "10m (2)|28720000|RADE"]},
    # FreeDV Reporter (qso.freedv.org): announce this station while FreeDV is on and show who else is on the air (see freedv_reporter.py, docs/freedv.md).
    # Off by default. callsign and grid square are shown publicly on that site. host/tls are for tests and file editing only.
    "reporter": {"enabled": False, "announce": True, "watch": True, "callsign": "", "grid_square": "", "message": "", "host": "qso.freedv.org", "tls": True,
                 "psk": False},          # psk: also send the stations heard to PSK Reporter (see pskreporter.py); needs the callsign and grid square above
    # FT8 / FT4 (the FT8/FT4 tab; see ftx_engine.py and audio/ftx.py). callsign / grid_square are sent in the messages (callsign empty = the FreeDV Reporter callsign);
    # tx_freq_hz = the audio frequency of our transmissions; tx_level_db = level of the tones sent to the radio (keep the ALC at zero); max_tx_repeats = how many times the
    # same message is repeated unanswered before transmitting stops by itself; cq_only = list only CQ calls; clock_check = warn when the Pi's clock is not synchronised.
    "dxcluster": {"enabled": True, "host": "dxc.ve7cc.net", "port": 23, "callsign": "", "same_continent": True, "commands": ""},      # DX Cluster key (wide computers); commands: sent after login, one per line
    "ftx": {"mode": "FT8", "callsign": "", "grid_square": "", "tx_freq_hz": 1500, "tx_level_db": -6.0, "max_tx_repeats": 6, "cq_only": False, "clock_check": True},
    # Uploading logged FT8/FT4 contacts (see uploaders.py). Credentials stay in this file (readable by the service only) and are never shown again in the web page.
    # auto_* = upload a contact as soon as it is logged. clublog_api = the application key Club Log issues to a program.
    "upload": {"qrz_key": "", "eqsl_user": "", "eqsl_password": "", "clublog_email": "", "clublog_password": "", "clublog_api": "",
               "auto_qrz": False, "auto_eqsl": False, "auto_clublog": False},
    # SSTV (the SSTV tab; see sstv_engine.py and audio/sstv.py). tx_level_db = level of the tones sent to the radio (keep the ALC at zero); keep = how many received pictures are kept on the Pi.
    "sstv": {"tx_level_db": -6.0, "keep": 60},
    # CW (the CW tab; see cw_engine.py). The FT-991A's CAT can only play its stored keyer memories, so typed text is written into keyer memory `keyer_slot` (1-5; its old text is put back afterwards)
    # and played, in pieces of at most `chunk_chars` characters (the memory holds 50).
    "cw": {"keyer_slot": 5, "chunk_chars": 24},
    # RTTY (the RTTY tab; see rtty_engine.py). tx_level_db = level of the tones sent to the radio (keep the ALC at zero).
    "rtty": {"tx_level_db": -6.0},
    # JS8 (the JS8 screen; see js8_engine.py). tx_level_db = level of JS8Call's audio sent to the radio (JS8Call's own output is at full scale: keep the ALC at zero).
    "js8": {"tx_level_db": -14.0},
    "storage": {"data_dir": "data"},
}

FREEDV_MODES = ("RADE", "RADE2")        # keep in step with audio/freedv.py ALL_MODES (a test checks it)
OLD_FREEDV_MODES = ("1600", "700D", "700E")             # removed from the program: a config that still names one of them is read as RADE
KNOWN_MODELS = {"mock", "ft991a", "ftdx101d", "ftdx101mp", "ftdx10", "ft710"}
LOG_LEVELS = {"DEBUG", "INFO", "WARNING", "ERROR"}


class ConfigError(ValueError):
    pass


def _merge(base: dict, over: dict) -> dict:
    out = copy.deepcopy(base)
    for section, values in over.items():
        if section not in out:
            raise ConfigError(f"unknown config section [{section}]")
        if not isinstance(values, dict):
            raise ConfigError(f"[{section}] must be a table")
        for k, v in values.items():
            if k not in out[section]:
                raise ConfigError(f"unknown key {section}.{k}")
            if type(v) is not type(out[section][k]) and not (
                isinstance(v, int) and isinstance(out[section][k], float)
            ):
                raise ConfigError(f"{section}.{k} has wrong type ({type(v).__name__})")
            out[section][k] = v
    return out


def validate(cfg: dict) -> dict:
    if cfg["radio"]["model"] not in KNOWN_MODELS:
        raise ConfigError(f"radio.model must be one of {sorted(KNOWN_MODELS)}")
    if not 1 <= cfg["server"]["port"] <= 65535:
        raise ConfigError("server.port out of range")
    if cfg["radio"]["baud"] not in (4800, 9600, 19200, 38400, 115200):
        raise ConfigError("radio.baud must be a standard CAT rate")
    if not 5 <= cfg["safety"]["tx_timeout_s"] <= 600:
        raise ConfigError("safety.tx_timeout_s must be 5..600")
    if not isinstance(cfg["radio"]["app_preset"], bool):
        raise ConfigError("radio.app_preset must be true or false")
    if not isinstance(cfg["safety"]["tx_warn"], bool):
        raise ConfigError("safety.tx_warn must be true or false")
    if not 1 <= cfg["safety"]["tx_warn_s"] <= 60:
        raise ConfigError("safety.tx_warn_s must be 1..60")
    if not 0.3 <= cfg["safety"]["ptt_heartbeat_timeout_s"] <= 5:
        raise ConfigError("safety.ptt_heartbeat_timeout_s must be 0.3..5")
    if not 3 <= cfg["safety"]["control_request_timeout_s"] <= 120:
        raise ConfigError("safety.control_request_timeout_s must be 3..120")
    for k in ("meter_alc_full", "meter_comp_full"):
        if not 10 <= cfg["ui"][k] <= 255:
            raise ConfigError(f"ui.{k} must be 10..255")
    if not (cfg["ui"]["swr_warn"] == 0 or 1.2 <= cfg["ui"]["swr_warn"] <= 10):
        raise ConfigError("ui.swr_warn must be 0 (off) or 1.2..10")
    if not 10 <= cfg["ui"]["swr_raw_at_3"] <= 255:
        raise ConfigError("ui.swr_raw_at_3 must be 10..255")
    a = cfg["audio"]
    for k in ("input_device", "output_device"):          # "auto" typed into the device field (its placeholder says auto) means: find the radio's sound card
        if isinstance(a.get(k), str) and a[k].strip().lower() in ("auto", "default-auto"):
            a[k] = ""
    if a["backend"] not in ("auto", "alsa", "test"):
        raise ConfigError("audio.backend must be auto, alsa or test")
    if not 6000 <= a["opus_bitrate"] <= 128000:
        raise ConfigError("audio.opus_bitrate must be 6000..128000")
    if not 1 <= a["max_peers"] <= 8:
        raise ConfigError("audio.max_peers must be 1..8")
    if not isinstance(a["half_duplex"], bool):
        raise ConfigError("audio.half_duplex must be true or false")
    for k in ("rx_gain_db", "tx_gain_db"):
        if not -30 <= a[k] <= 30:
            raise ConfigError(f"audio.{k} must be -30..30")
    for k in ("input_device", "output_device"):
        if a[k] and not all(c.isalnum() or c in ":=,._-" for c in a[k]):
            raise ConfigError(f"audio.{k} contains invalid characters")
        if a[k].isdigit():
            raise ConfigError(f"audio.{k} = {a[k]!r} is not an ALSA device name: leave it empty for auto-detection, or use e.g. plughw:CARD=CODEC,DEV=0 (see `aplay -l`)")
    if cfg["logging"]["level"].upper() not in LOG_LEVELS:
        raise ConfigError("logging.level invalid")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,38}/[A-Za-z0-9._-]{1,100}", cfg["updates"]["repo"]):
        raise ConfigError("updates.repo must look like owner/name")
    dx = cfg["dxcluster"]
    if not re.fullmatch(r"[A-Za-z0-9.-]{1,100}", str(dx["host"])):
        raise ConfigError("dxcluster.host must be a host name such as dxc.ve7cc.net")
    if isinstance(dx["port"], bool) or not isinstance(dx["port"], int) or not 1 <= dx["port"] <= 65535:
        raise ConfigError("dxcluster.port must be 1..65535")
    if not re.fullmatch(r"[A-Za-z0-9/]{0,15}", str(dx["callsign"])):
        raise ConfigError("dxcluster.callsign: at most 15 letters, digits or /")
    cmds = dx.get("commands", "")
    if not isinstance(cmds, str) or len(cmds) > 500 or any(len(x) > 120 or not x.isprintable() for x in cmds.splitlines()):
        raise ConfigError("dxcluster.commands: plain text, one cluster command per line (at most 500 characters)")
    if not isinstance(dx.get("enabled", True), bool) or not isinstance(dx.get("same_continent", True), bool):
        raise ConfigError("dxcluster.enabled and dxcluster.same_continent must be true or false")
    rp = cfg["reporter"]
    if rp["callsign"] and not re.fullmatch(r"[A-Za-z0-9/]{3,15}", rp["callsign"]):
        raise ConfigError("reporter.callsign: 3 to 15 letters, digits or /")
    if rp["grid_square"] and not re.fullmatch(r"[A-Ra-r]{2}[0-9]{2}([A-Xa-x]{2}([0-9]{2})?)?", rp["grid_square"]):
        raise ConfigError("reporter.grid_square must be a Maidenhead locator such as IO91 or IO91wm")
    if not isinstance(rp.get("psk"), bool):
        raise ConfigError("reporter.psk must be true or false")
    if len(rp["message"]) > 100 or any(ord(ch) < 32 for ch in rp["message"]):
        raise ConfigError("reporter.message: at most 100 characters, no control characters")
    if not re.fullmatch(r"[A-Za-z0-9.-]{1,100}(:\d{1,5})?", rp["host"]):
        raise ConfigError("reporter.host must be a host name, optionally with :port")
    fd = cfg["freedv"]
    if fd["mode"] in OLD_FREEDV_MODES:
        fd["mode"] = "RADE"
    fd["channels"] = [re.sub(r"\|(" + "|".join(OLD_FREEDV_MODES) + r")$", "|RADE", c) if isinstance(c, str) else c for c in fd["channels"]]
    if fd["mode"] not in FREEDV_MODES:
        raise ConfigError("freedv.mode must be one of " + ", ".join(FREEDV_MODES))
    if not isinstance(fd.get("auto_width", True), bool):
        raise ConfigError("freedv.auto_width must be true or false")
    if not -40 <= fd["tx_level_db"] <= 3:
        raise ConfigError("freedv.tx_level_db must be -40..3")
    if not isinstance(fd.get("callsign", ""), str) or not re.fullmatch(r"[A-Za-z0-9/]{0,8}", fd.get("callsign", "")):
        raise ConfigError("freedv.callsign: at most 8 letters, digits or /")
    if len(fd["channels"]) > 40 or not all(isinstance(c, str) and re.fullmatch(r"[^|\n\r]{1,40}\|\d{5,9}\|(RADE|RADE2)", c) for c in fd["channels"]):
        raise ConfigError("freedv.channels: up to 40 entries, each like \"20m|14236000|RADE\"")
    fx = cfg["ftx"]
    if fx["mode"] not in ("FT8", "FT4"):
        raise ConfigError("ftx.mode must be FT8 or FT4")
    if not re.fullmatch(r"[A-Za-z0-9/]{0,13}", fx["callsign"]):
        raise ConfigError("ftx.callsign: at most 13 letters, digits or /")
    if fx["grid_square"] and not re.fullmatch(r"[A-Ra-r]{2}[0-9]{2}([A-Xa-x]{2})?", fx["grid_square"]):
        raise ConfigError("ftx.grid_square must be a Maidenhead locator such as IO91 or IO91wm")
    if not 200 <= fx["tx_freq_hz"] <= 2900:
        raise ConfigError("ftx.tx_freq_hz must be 200..2900")
    if not -40 <= fx["tx_level_db"] <= 0:
        raise ConfigError("ftx.tx_level_db must be -40..0")
    if not 1 <= fx["max_tx_repeats"] <= 30:
        raise ConfigError("ftx.max_tx_repeats must be 1..30")
    sv = cfg["sstv"]
    if not -40 <= sv["tx_level_db"] <= 0:
        raise ConfigError("sstv.tx_level_db must be -40..0")
    if not 5 <= sv["keep"] <= 500:
        raise ConfigError("sstv.keep must be 5..500")
    if not -40 <= cfg["rtty"]["tx_level_db"] <= 0:
        raise ConfigError("rtty.tx_level_db must be -40..0")
    if not -40 <= cfg["js8"]["tx_level_db"] <= 0:
        raise ConfigError("js8.tx_level_db must be -40..0")
    cwc = cfg["cw"]
    if isinstance(cwc["keyer_slot"], bool) or cwc["keyer_slot"] not in (1, 2, 3, 4, 5):
        raise ConfigError("cw.keyer_slot must be 1..5")
    if isinstance(cwc["chunk_chars"], bool) or not isinstance(cwc["chunk_chars"], int) or not 10 <= cwc["chunk_chars"] <= 50:
        raise ConfigError("cw.chunk_chars must be 10..50")
    up = cfg["upload"]
    for k, v in up.items():
        if isinstance(v, str) and (len(v) > 200 or any(ord(ch) < 32 for ch in v)):
            raise ConfigError(f"upload.{k}: at most 200 characters, no control characters")
    r = cfg["rigctl"]
    if not 1024 <= r["port"] <= 65535 or r["port"] == cfg["server"]["port"]:
        raise ConfigError("rigctl.port must be 1024..65535 and different from server.port")
    try:
        from .rigctl import parse_allow
        parse_allow(r["allow"])
    except ValueError as e:
        raise ConfigError(f"rigctl.allow: {e}") from None
    return cfg


# Radios whose ALC meter does not use the FT-991A's full scale of 160 (what the config default is). Applies only when the file does not set it.
# Old model defaults: a settings save writes the whole config, so the file can hold a model's previous default as if the user had chosen it.
# Read as "not chosen" so a corrected default still applies. FT-991A (from Radio Remote, Dec 2026): the real radio on a dummy load read raw ALC
# peak 80 while its own ALC meter read 57 %, so its full scale is about 140; 160 (the old general default) and 255 count as not chosen.
ALC_FULL_STALE = {"ft991a": (160, 255)}
ALC_FULL_BY_MODEL = {"ft991a": 140, "ftdx10": 48, "ft710": 240}              # real FTDX10: a normal SSB voice sat just under the 50 % mark of the radio's ALC zone; real FT-710: voice into the radio's mic read raw ALC 110-130 with the radio's bar at the middle


def load(path: str | os.PathLike | None) -> dict:
    cfg = copy.deepcopy(DEFAULTS)
    if path and Path(path).exists():
        with open(path, "rb") as f:
            user = tomllib.load(f)
        cfg = _merge(cfg, user)
        model = cfg["radio"].get("model")
        saved = user.get("ui", {}).get("meter_alc_full")
        if saved is None or saved in ALC_FULL_STALE.get(model, ()):     # never set, or an old model default that a settings save wrote into the file
            cfg["ui"]["meter_alc_full"] = ALC_FULL_BY_MODEL.get(model, cfg["ui"]["meter_alc_full"])
    return validate(cfg)


def _toml_value(v: Any) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return repr(v)
    if isinstance(v, str):
        return '"' + v.replace("\\", "\\\\").replace('"', '\\"') + '"'
    if isinstance(v, list):
        return "[" + ", ".join(_toml_value(x) for x in v) + "]"
    raise ConfigError(f"cannot serialise {v!r}")


def dumps(cfg: dict) -> str:
    lines = []
    for section, values in cfg.items():
        lines.append(f"[{section}]")
        for k, v in values.items():
            lines.append(f"{k} = {_toml_value(v)}")
        lines.append("")
    return "\n".join(lines)


def save(cfg: dict, path: str | os.PathLike) -> None:
    """Atomic write with a .bak of the previous file."""
    validate(cfg)
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + ".tmp")
    out = cfg
    if cfg.get("ui", {}).get("meter_alc_full") == ALC_FULL_BY_MODEL.get(cfg.get("radio", {}).get("model")):
        out = copy.deepcopy(cfg)                   # the model's own default is not written, so a later correction of it still applies
        del out["ui"]["meter_alc_full"]
    tmp.write_text(dumps(out), encoding="utf-8")
    if p.exists():
        p.replace(p.with_suffix(p.suffix + ".bak"))
    tmp.replace(p)
    try:
        os.chmod(p, 0o600)
    except OSError:
        pass


def ftx_callsign(cfg: dict) -> str:
    """The station callsign of the FT8/FT4 tab: [ftx] callsign, else the FreeDV Reporter callsign, else [freedv] callsign."""
    return (cfg.get("ftx", {}).get("callsign") or cfg.get("reporter", {}).get("callsign") or cfg.get("freedv", {}).get("callsign") or "").upper()


def ftx_grid(cfg: dict) -> str:
    """The 4-character grid square of the FT8/FT4 tab: [ftx] grid_square, else the FreeDV Reporter's."""
    return (cfg.get("ftx", {}).get("grid_square") or cfg.get("reporter", {}).get("grid_square") or "").upper()[:6]


def freedv_callsign(cfg: dict) -> str:
    """The callsign sent at the end of every FreeDV (RADE V1) transmission: [freedv] callsign, else the FreeDV Reporter callsign, at most 8 characters (the text channel's limit)."""
    c = (cfg.get("freedv", {}).get("callsign") or cfg.get("reporter", {}).get("callsign") or "").upper()
    return re.sub(r"[^A-Z0-9/]", "", c)[:8]
