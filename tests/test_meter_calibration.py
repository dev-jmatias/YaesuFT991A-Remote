"""FT-991A meter calibration carried over from Radio Remote (Dec 2026): ALC full scale 140 and the power meter in watts."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from radio_remote.radio.cat.proto import PO_CURVES, calibrate_meters, po_watts  # noqa: E402


def test_ft991a_power_in_watts():
    assert calibrate_meters("ft991a", {"po_raw": 150}, 100)["rf_power_out"] == 50      # real radio: 50 W read 54 W on Hamlib's table
    assert calibrate_meters("ft991a", {"po_raw": 255}, 100)["rf_power_out"] == 100     # never above the radio's top power
    assert calibrate_meters("ft991a", {"po_raw": 0}, 100)["rf_power_out"] == 0


def test_radio_without_a_table_keeps_raw_values_and_ft710_unchanged():
    assert calibrate_meters("ftdx10", {"po_raw": 100, "swr_raw": 50}, 100) == {"po_raw": 100, "swr_raw": 50}
    assert po_watts(PO_CURVES["ft710"], 149, 100) == 50
    assert calibrate_meters("ft710", {"po_raw": 149, "rf_power_out": 50}, 100)["rf_power_out"] == 50   # already converted by its decoder


def test_ft991a_alc_full_scale_from_the_real_radio(tmp_path):
    from radio_remote import config
    p = tmp_path / "c.toml"
    for saved in ("", "[ui]\nmeter_alc_full = 160\n", "[ui]\nmeter_alc_full = 255\n"):
        p.write_text('[radio]\nmodel = "ft991a"\n' + saved)
        assert config.load(p)["ui"]["meter_alc_full"] == 140         # raw peak 80 while the radio's own ALC meter read 57 %
    p.write_text('[radio]\nmodel = "ft991a"\n[ui]\nmeter_alc_full = 120\n')   # a value the user chose stays
    assert config.load(p)["ui"]["meter_alc_full"] == 120


def test_ft991a_default_alc_full_is_not_written_back(tmp_path):
    from radio_remote import config
    p = tmp_path / "c.toml"
    p.write_text('[radio]\nmodel = "ft991a"\n')
    cfg = config.load(p)
    config.save(cfg, p)
    assert "meter_alc_full" not in p.read_text() and config.load(p)["ui"]["meter_alc_full"] == 140
