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


async def test_reverse_on_a_memory_channel_stays_in_memory_mode(rig):
    """Jorge, 11 Dec 2026: REV on a memory channel left memory mode (an FA set does that on a real FT-991A). It now moves the channel with the dial
    (memory tune, the channel number stays), REV again is V/M back to the stored channel, and Back to VFO still works from there."""
    d, sim = rig.driver, rig.sim
    sim.menu_vals["082"] = "0600"
    sim.mem_tone[11] = {"CT": "0", "OS": "2", "CN0": "000", "CN1": "000"}               # channel 11: 145.500 FM, minus shift
    await d.memory_channels()
    await d.memory_select(11)
    r = await d.reverse()
    assert r["on"] is True and r["hz"] == 144_900_000 and r["memory_channel"] == 11
    assert sim.mem_ch == 11 and sim.mem_tune and sim.rx_freq() == 144_900_000 and sim.tune_os == "1"
    assert d.state["vfo_memory"] == "memory_tune" and d.state["memory_channel"] == 11 and d.state["reverse_hz"] == d.state["frequency"] == 144_900_000
    assert sim.fast == 0                                                                # the dial's FAST is put back
    assert not any(cmd.startswith("FA") and len(cmd) > 2 for cmd in sim.log)           # never an FA set (that leaves memory mode)
    r = await d.reverse()
    assert r["on"] is False and sim.mem_ch == 11 and not sim.mem_tune and sim.rx_freq() == 145_500_000
    assert d.state["vfo_memory"] == "memory" and d.state["frequency"] == 145_500_000 and d.state["reverse_hz"] is None
    await d.reverse()
    await d.memory_to_vfo()                                                             # from memory tune: V/M twice
    assert sim.mem_ch == 0 and d.state["vfo_memory"] == "vfo" and d.state["reverse_hz"] is None


async def test_reverse_on_a_simplex_memory_channel_leaves_it_as_it_was(rig):
    d, sim = rig.driver, rig.sim
    await d.memory_channels()
    await d.memory_select(11)                                                           # 145.500 FM, no shift
    with pytest.raises(RadioError, match="simplex"):
        await d.reverse()
    assert sim.mem_ch == 11 and not sim.mem_tune and sim.rx_freq() == 145_500_000
