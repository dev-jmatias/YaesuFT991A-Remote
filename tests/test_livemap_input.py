"""Live map / DX cluster: data from PSK Reporter and the cluster is untrusted; bad input must be skipped, never stop the feed."""
import json

from radio_remote.livemap import PskFeed, parse_spot


def _feed():
    return PskFeed(clock=lambda: 1000.0)


def test_good_report_is_kept():
    f = _feed()
    f._take(json.dumps({"sc": "K1ABC", "rc": "EA1XYZ", "sl": "FN42", "rl": "IN73", "b": "20m", "md": "FT8", "f": 14074000, "t": 990}).encode())
    assert len(f.reports) == 1


def test_malformed_reports_are_skipped():
    f = _feed()
    for payload in (b"not json", b"[1, 2]", b'"text"',
                    json.dumps({"sl": "FN42", "rl": "IN73", "f": "abc"}).encode(),
                    json.dumps({"sl": "FN42", "rl": "IN73", "b": "20m", "t": "soon"}).encode(),
                    json.dumps({"sl": 5, "rl": None}).encode()):
        f._take(payload)                                     # must not raise
    assert f.reports == {}


def test_long_fields_are_cut():
    f = _feed()
    f._take(json.dumps({"sc": "X" * 500, "rc": "Y" * 500, "sl": "FN42", "rl": "IN73", "b": "20m", "md": "M" * 500}).encode())
    (r,) = f.reports.values()
    assert len(r["sc"]) <= 20 and len(r["rc"]) <= 20 and len(r["md"]) <= 12


def test_spot_comment_is_cut():
    s = parse_spot("DX de EA8XYZ:    14025.0  K1ABC        <script>alert(1)</script>" + "x" * 200 + " 2031Z")
    assert s is not None and len(s["comment"]) <= 60
