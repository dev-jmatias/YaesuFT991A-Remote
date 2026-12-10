"""Country of a callsign, from the AD1C country files (data/cty.json, built by scripts/build_cty.py). Used by the FT8/FT4 tab to show where a decoded station is."""
from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path

DATA = Path(__file__).resolve().parent / "data" / "cty.json"
SUFFIXES = {"P", "M", "MM", "AM", "QRP", "LH", "A", "B", "T", "R", "J", "AA", "AG", "AE", "KT"}          # after the slash: portable, mobile, maritime... (not a country)


# the country files give some entities long official names: the list on the screen is narrow, so a few are shortened
SHORT = {"Fed. Rep. of Germany": "Germany", "Republic of Korea": "South Korea", "Dem. People's Rep. of Korea": "North Korea", "European Russia": "Russia",
         "Asiatic Russia": "Russia (Asia)", "Dem. Rep. of the Congo": "DR Congo", "Republic of the Congo": "Congo", "United Arab Emirates": "UAE",
         "Central African Republic": "C. African Rep.", "Dominican Republic": "Dominican Rep.", "Bosnia-Herzegovina": "Bosnia-Herz.", "Sov Mil Order of Malta": "SMO Malta"}


@lru_cache(maxsize=1)
def _table() -> tuple[list[str], dict[str, int], dict[str, int]]:
    try:
        d = json.loads(DATA.read_text(encoding="utf-8"))
        return [SHORT.get(n, n) for n in d["entities"]], d["p"], d["x"]
    except (OSError, ValueError, KeyError):
        return [], {}, {}


def _longest(prefixes: dict[str, int], s: str) -> int | None:
    for n in range(min(len(s), 7), 0, -1):
        i = prefixes.get(s[:n])
        if i is not None:
            return i
    return None


@lru_cache(maxsize=1)
def _coords() -> list:
    try:
        return json.loads(DATA.read_text(encoding="utf-8")).get("ll", [])
    except (OSError, ValueError):
        return []


def locate(call: str) -> tuple[str, list | None]:
    """(country, [lat, lon] of that country's reference point) for a callsign; ("", None) when unknown."""
    i = _index(call)
    if i is None:
        return "", None
    ll = _coords()
    return _table()[0][i], (ll[i] if i < len(ll) else None)


@lru_cache(maxsize=1)
def _extra() -> tuple[list, list]:
    try:
        d = json.loads(DATA.read_text(encoding="utf-8"))
        return d.get("ct", []), d.get("dx", [])
    except (OSError, ValueError):
        return [], []


@lru_cache(maxsize=1)
def entities() -> list[dict]:
    """Every entity of the country files: name, continent, and whether it counts for DXCC (a few are on the WAE list only)."""
    names = _table()[0]
    ct, dx = _extra()
    return [{"name": n, "continent": ct[i] if i < len(ct) else "", "dxcc": bool(dx[i]) if i < len(dx) else True} for i, n in enumerate(names)]


def info(call: str) -> dict | None:
    """{"name", "continent", "dxcc"} of a callsign's entity, None when unknown."""
    i = _index(call)
    return entities()[i] if i is not None else None


def country(call: str) -> str:
    """The country (DXCC entity) name for a callsign, "" when unknown. Handles /P, /QRP, /M and the CALL/PREFIX and PREFIX/CALL forms."""
    i = _index(call)
    return _table()[0][i] if i is not None else ""


def _index(call: str) -> int | None:
    names, prefixes, exact = _table()
    c = re.sub(r"[<>\s]", "", call.upper())
    if not names or not c or c == "...":
        return None
    if c in exact:
        return exact[c]
    parts = [p for p in c.split("/") if p]
    if len(parts) > 1:
        keep = [p for p in parts if p not in SUFFIXES and not (len(p) == 1 and p.isdigit())]
        parts = keep or parts[:1]
        if len(parts) > 1:                                    # DL/K1ABC or K1ABC/KH6: the shorter part is the prefix
            parts = [min(parts, key=len)] if len(min(parts, key=len)) < len(max(parts, key=len)) else parts[:1]
    return _longest(prefixes, parts[0]) if parts else None


def sender_of(text: str) -> str:
    """The callsign that SENT an FT8/FT4 message: the caller in a CQ, the second callsign otherwise."""
    t = text.upper().split()
    if not t:
        return ""
    if t[0] == "CQ":
        if len(t) >= 4 and re.fullmatch(r"[A-Z]{1,4}", t[1]):
            return t[2]
        return t[1] if len(t) > 1 else ""
    return t[1] if len(t) >= 3 else ""
