"""Reverse (Jorge, 10 Dec 2026): on an FM repeater, listen on its input. The FT-991A's CAT has no REV command: the driver moves the VFO by the
band's repeater offset (menus 080..083) and turns the shift the other way, and pressing it again comes back."""
import pytest
from test_cat import rig  # noqa: F401  (driver + simulated FT-991A)

from radio_remote.radio.base import RadioError


async def _fm(d, sim, hz, shift):
    await d.set_mode("FM")
    await d.set_frequency(hz)
    sim.vfo_tone["OS"] = shift


async def test_reverse_goes_to_the_repeater_input_and_back(rig):
    d, sim = rig.driver, rig.sim
    sim.menu_vals["082"] = "0600"                                                       # 2m offset 600 kHz
    await _fm(d, sim, 145_600_000, "2")                                                # minus shift: the repeater listens on 145.000
    r = await d.reverse()
    assert r == {"on": True, "hz": 145_000_000, "offset_hz": 600_000}
    assert d.state["frequency"] == 145_000_000 and sim.vfo_tone["OS"] == "1" and d.state["reverse_hz"] == 145_000_000
    r = await d.reverse()
    assert r["on"] is False and d.state["frequency"] == 145_600_000 and sim.vfo_tone["OS"] == "2" and d.state["reverse_hz"] is None


async def test_reverse_needs_a_shift_and_fm(rig):
    d, sim = rig.driver, rig.sim
    await _fm(d, sim, 145_500_000, "0")
    with pytest.raises(RadioError, match="simplex"):
        await d.reverse()
    await d.set_mode("USB")
    with pytest.raises(RadioError, match="FM"):
        await d.reverse()
