import { compactScreen, el, qthLook } from "../util.js";
import { S_TICKS, dbToPos, levelColor, pct, powerColor, rawToDb, sColor, sText, swrColor } from "../meter-cal.js";

// Segmented bar meter on <canvas>: coloured by position, fast attack, slow decay, peak marker.
// The animation loop only runs while something is moving.
class SegBar {
  constructor(host, { label, ticks = [], colorAt, segs = 36, small = false, big = false, holdMs = 0 }) {
    this.holdMs = holdMs; this.held = 0; this.heldAt = 0; this.heldText = "";
    this.ticks = ticks; this.colorAt = colorAt; this.segs = segs;
    this.cur = 0; this.target = 0; this.peak = 0; this.peakAt = 0; this.raf = 0;
    this.root = el(`<div class="seg ${small ? "small" : ""} ${big ? "big" : ""}"><div class="seglbl"><span>${label}</span><b>-</b></div><canvas></canvas></div>`);
    host.append(this.root);
    this.cv = this.root.querySelector("canvas");
    this.val = this.root.querySelector("b");
    new ResizeObserver(() => this.size()).observe(this.cv);
    this.size();
  }

  size() {
    const dpr = window.devicePixelRatio || 1;
    const w = this.cv.clientWidth, h = this.cv.clientHeight;
    if (!w || !h) return;
    this.cv.width = Math.round(w * dpr); this.cv.height = Math.round(h * dpr);
    this.dpr = dpr; this.w = w; this.h = h;
    this.draw();
  }

  setAlarm(on) {
    if (this.alarm === on) return;
    this.alarm = on;
    this.root.classList.toggle("alarm", on);
    this.draw();
  }

  // frac: 0..1 position along the bar; text: readout
  set(frac, text) {
    frac = Math.max(0, Math.min(1, frac));
    // holdMs (phones and tablets): show the highest reading of the last holdMs, like a radio's own ALC/COMP meter. The app reads ALC only every
    // few polls, so with speech most samples land between syllables; without the hold the bar sat a few segments under the radio's
    // (FT-991A: radio 55 %, app about 44 %). Carried over from Radio Remote v186.
    if (this.holdMs && compactScreen()) {
      const now = performance.now();
      if (frac >= this.held || now - this.heldAt > this.holdMs) { this.held = frac; this.heldAt = now; this.heldText = text; }
      else { frac = this.held; text = this.heldText; }
    }
    this.target = frac;
    this.val.textContent = text;
    if (!this.raf) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  frame(now) {
    this.raf = 0;
    this.cur += (this.target - this.cur) * (this.target > this.cur ? 0.55 : 0.12);
    if (this.target >= this.peak) { this.peak = this.target; this.peakAt = now; }
    else if (now - this.peakAt > 900) this.peak = Math.max(this.target, this.peak - 0.012);
    this.draw();
    const moving = Math.abs(this.cur - this.target) > 0.002 || this.peak > this.target + 0.002;
    if (moving && !document.hidden) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  draw() {
    // the bitmap must match the displayed size; the resize observer alone was not enough (a bar created while its column was still
    // narrow stayed blurry / empty), so check on every draw
    if (this.cv.clientWidth !== this.w || this.cv.clientHeight !== this.h) { this.size(); return; }
    if (!this.w) return;
    const c = this.cv.getContext("2d");
    const { w, h, dpr, segs } = this;
    const cs = getComputedStyle(this.cv), off = cs.getPropertyValue("--seg-off").trim() || "#1b2438", txt = cs.getPropertyValue("--seg-text").trim() || cs.getPropertyValue("--dim").trim();
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    // the small TX meters (power/SWR/ALC/COMP) drop their scale numbers on phones: bar only, the label row above has the readout
    const bare = !!this.root.closest(".txmhost") && (window.matchMedia("(max-width: 699px)").matches || qthLook());
    const fontPx = Math.max(10, Math.round(h * 0.28)), barH = bare ? h : Math.max(8, h - fontPx - 6), gap = 2, sw = (w - gap * (segs - 1)) / segs;
    for (let i = 0; i < segs; i++) {
      const f = (i + 0.5) / segs, lit = i / segs < this.cur;
      c.fillStyle = lit ? (this.alarm ? "#f43f5e" : this.colorAt(f)) : off;       // alarm: the whole lit bar turns red
      c.globalAlpha = lit ? 1 : 0.85;
      c.fillRect(i * (sw + gap), 0, sw, barH);
    }
    c.globalAlpha = 1;
    const pi = Math.min(segs - 1, Math.floor(this.peak * segs));
    if (this.peak > 0.02) { c.fillStyle = "#fff"; c.fillRect(pi * (sw + gap), 0, Math.max(2, sw * 0.5), barH); }
    c.fillStyle = txt; c.font = `${fontPx}px system-ui, sans-serif`; c.textBaseline = "top";
    for (const [pos, label] of bare ? [] : this.ticks) {
      const x = pos * w;
      c.textAlign = pos < 0.04 ? "left" : pos > 0.96 ? "right" : "center";
      c.fillRect(Math.min(w - 1, Math.max(0, x)), barH + 1, 1, 3);
      c.fillText(label, x, barH + 4);
    }
  }
}

const PCT_TICKS = [[0, "0"], [0.25, "25"], [0.5, "50"], [0.75, "75"], [1, "100%"]];

// Analog arc meter (phones and tablets, from Radio Remote's station screen): a needle that shows the signal while receiving and the
// power out while transmitting, and an inner ALC arc that lights while transmitting. Drawn on a transparent canvas, like a moving-coil face.
class ArcMeter {
  constructor(host) {
    this.cur = 0; this.target = 0; this.alc = 0; this.tx = false; this.raf = 0;
    this.root = el(`<div class="arcmeter"><canvas aria-hidden="true"></canvas><span class="arc-read" role="status"></span></div>`);
    host.append(this.root);
    this.cv = this.root.querySelector("canvas");
    this.read = this.root.querySelector(".arc-read");
    new ResizeObserver(() => this.draw()).observe(this.cv);
    // Chrome may drop a canvas's pixels while the tab is in the background (contextlost / contextrestored); with a steady signal
    // nothing would draw it again, leaving an empty meter. Redraw whenever the page comes back.
    const again = () => { if (this.root.isConnected) this.draw(); };
    this.cv.addEventListener("contextrestored", again);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) again(); });
    addEventListener("pageshow", again);
  }

  set(pos, { tx, alc, text }) {
    this.target = Number.isFinite(pos) ? Math.max(0, Math.min(1, pos)) : 0;                 // a missing reading reads as zero, never NaN
    if (!Number.isFinite(this.cur)) this.cur = 0;
    if (!Number.isFinite(alc)) alc = 0;
    if (tx !== this.tx || Math.abs(alc - this.alc) > 0.001) { this.tx = tx; this.alc = alc; this.draw(); }
    if (this.read.textContent !== text) this.read.textContent = text;
    if (!this.raf) this.raf = requestAnimationFrame(() => this.frame());
  }

  frame() {                                                  // the needle swings up quickly and falls back slowly
    this.raf = 0;
    this.cur += (this.target - this.cur) * (this.target > this.cur ? 0.45 : 0.1);
    this.draw();
    if (Math.abs(this.cur - this.target) > 0.002 && !document.hidden) this.raf = requestAnimationFrame(() => this.frame());
  }

  draw() {
    const dpr = window.devicePixelRatio || 1, W = this.cv.clientWidth, H = this.cv.clientHeight;
    if (!W || !H) return;
    if (this.cv.width !== Math.round(W * dpr) || this.cv.height !== Math.round(H * dpr)) { this.cv.width = Math.round(W * dpr); this.cv.height = Math.round(H * dpr); }
    const c = this.cv.getContext("2d"), k = W / 178;            // geometry designed on a 178 x 112 face, scaled to the real size
    c.setTransform(dpr * k, 0, 0, dpr * k, 0, 0);
    c.clearRect(0, 0, 178, 112);
    const cx = 84, cy = 152, R = 118, sp = 0.62, ang = (t) => -Math.PI / 2 - sp + 2 * sp * t, S9 = 0.6;
    const ink = "#e3eaf8", red = "#ff4d4d", dim = "rgba(140,160,200,.45)";
    c.lineCap = "round"; c.lineWidth = 2.5;
    c.strokeStyle = ink; c.beginPath(); c.arc(cx, cy, R, ang(0), ang(S9)); c.stroke();
    c.strokeStyle = red; c.beginPath(); c.arc(cx, cy, R, ang(S9), ang(1)); c.stroke();
    c.font = '700 10px "Segoe UI", system-ui, sans-serif'; c.textAlign = "center"; c.textBaseline = "middle";
    const tick = (t, len, lab, col, w) => {
      const a = ang(t), x = Math.cos(a), y = Math.sin(a);
      c.strokeStyle = col; c.lineWidth = w; c.beginPath(); c.moveTo(cx + x * R, cy + y * R); c.lineTo(cx + x * (R + len), cy + y * (R + len)); c.stroke();
      if (lab) { c.fillStyle = col; c.fillText(lab, cx + x * (R + 14), cy + y * (R + 14)); }
    };
    for (let v = 1; v <= 9; v++) tick((v / 9) * S9, v % 2 ? 6 : 4, v % 2 ? String(v) : "", ink, v % 2 ? 1.6 : 1.1);
    tick(0, 6, "S", ink, 1.6);
    [[20, "+20"], [40, "+40"], [60, "+60"]].forEach(([d, l]) => tick(S9 + (d / 60) * (1 - S9), 6, l, red, 1.6));
    [10, 30, 50].forEach((d) => tick(S9 + (d / 60) * (1 - S9), 4, "", red, 1.1));
    const Ra = R - 25, n = 16;                                                     // the ALC arc
    c.lineCap = "butt"; c.lineWidth = 6;
    for (let i = 0; i < n; i++) {
      const on = this.tx && (i + 0.5) / n <= this.alc;
      c.strokeStyle = on ? (i >= 11 ? "#ff4d4d" : i >= 8 ? "#ffb54a" : "#1fc4b4") : "rgba(120,140,190,.16)";
      c.beginPath(); c.arc(cx, cy, Ra, ang(i / n + 0.008), ang((i + 1) / n - 0.008)); c.stroke();
    }
    c.font = "700 7px system-ui, sans-serif"; c.fillStyle = this.tx ? "#1fc4b4" : dim; c.fillText("ALC", cx, cy - Ra + 12);
    const a = ang(this.cur);                                                       // the needle and its pivot
    c.strokeStyle = "#ff3b3b"; c.lineWidth = 1.6; c.lineCap = "round";
    const r0 = (cy - 113) / -Math.sin(a);                                          // the pivot sits below the face: the needle comes out from under the cover
    c.beginPath(); c.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0); c.lineTo(cx + Math.cos(a) * (R + 4), cy + Math.sin(a) * (R + 4)); c.stroke();
    c.fillStyle = "#2a3654"; c.beginPath(); c.ellipse(cx, 112, 34, 12, 0, Math.PI, 0); c.fill();
  }
}

// S-meter (receive). Lives inside the VFO-A panel. Tablets (data-remote=tablet, as Radio Remote's remote page) show the analog arc
// meter; phones and wide screens the segmented bar. A change between them rebuilds the page.
export function createSMeter(host, ctx) {
  if (qthLook()) {
    const cal = ctx.S.ui?.meter || { alc_full: 50 };
    const arc = new ArcMeter(host);
    return {
      update() {
        const st = ctx.S.state, tx = !!st.tx;
        const db = rawToDb(st.smeter || 0);
        const po = st.rf_power_out !== undefined ? st.rf_power_out / 100 : (st.po_raw || 0) / 255;
        const alc = pct(st.alc || 0, cal.alc_full) / 100;
        arc.set(tx ? po : dbToPos(db), { tx, alc, text: tx ? `ALC ${Math.round(alc * 100)} %` : sText(db) });
      },
    };
  }
  const bar = new SegBar(host, { label: "SIGNAL <small class=\"dim\">(approx. S scale)</small>", ticks: S_TICKS, colorAt: sColor, segs: 40, big: true });
  return {
    update() {
      const db = rawToDb(ctx.S.state.smeter || 0);
      bar.set(dbToPos(db), sText(db));
      bar.root.classList.toggle("dimmed", !!ctx.S.state.tx);
    },
  };
}

// Transmit meters: power, SWR, ALC, COMP. Dimmed while receiving.
export function createTxMeters(host, ctx) {
  const cal = ctx.S.ui?.meter || { alc_full: 50, comp_full: 255 };
  const root = el(`<div class="meters"></div>`);
  host.append(root);
  const tx = el(`<div class="txmeters"></div>`);
  root.append(tx);
  const po = new SegBar(tx, { label: "Power", small: true, segs: 24, colorAt: powerColor, ticks: [[0, "0"], [0.5, "50"], [1, "100 W"]] });
  const swr = new SegBar(tx, { label: "SWR", small: true, segs: 24, colorAt: swrColor, ticks: [[0, "1"], [0.25, "1.5"], [0.5, "2"], [1, "3+"]] });
  const alc = new SegBar(tx, { label: "ALC", small: true, segs: 24, colorAt: levelColor, ticks: PCT_TICKS, holdMs: 700 });
  const comp = new SegBar(tx, { label: "COMP", small: true, segs: 24, colorAt: levelColor, ticks: PCT_TICKS });
  po.root.dataset.m = "po"; swr.root.dataset.m = "swr"; alc.root.dataset.m = "alc"; comp.root.dataset.m = "comp";
  const f = ctx.S.caps.features;
  if (!f.swr_meter) swr.root.hidden = true;
  if (!f.alc_meter) alc.root.hidden = true;
  if (!f.comp_meter) comp.root.hidden = true;

  // SWR warning (Admin > Config > Meters): while transmitting at or above the limit the SWR bar turns red and a message names the
  // ratio. Radios that report a ratio are compared directly; for the others (FT-991A: raw 0..255) the ratio is ESTIMATED with a line
  // through 1:1 = 0 and 3:1 = swr_raw_at_3 (provisional calibration). The message stays 5 s after the transmission so it is not missed.
  const warnAt = Number(cal.swr_warn) || 0, rawAt3 = Number(cal.swr_raw_at_3) || 100;
  const warn = el(`<div class="swrwarn" role="alert" hidden></div>`);
  root.append(warn);
  let latchUntil = 0, worst = 0, wasTx = false, timer = 0;
  const swrNow = (st) => (st.swr !== undefined ? Number(st.swr) : st.swr_raw > 0 ? 1 + (2 * st.swr_raw) / rawAt3 : null);

  const update = () => {
    const st = ctx.S.state, now = performance.now();
    root.classList.toggle("is-tx", !!st.tx);
    if (st.tx && !wasTx) { worst = 0; latchUntil = 0; }                // a new transmission starts a new reading
    wasTx = !!st.tx;
    const ratio = swrNow(st);
    const over = warnAt > 0 && !!st.tx && ratio !== null && ratio >= warnAt;
    if (over) { worst = Math.max(worst, ratio); latchUntil = now + 5000; }
    const show = over || now < latchUntil;
    swr.setAlarm(show);
    warn.hidden = !show;
    if (show) warn.textContent = `High SWR: ${st.swr !== undefined ? "" : "about "}${worst.toFixed(1)}:1 - check the antenna and the cable`;
    clearTimeout(timer);
    if (show && !over) timer = setTimeout(update, latchUntil - now + 50);   // hide it again when the 5 s are over
    if (st.rf_power_out !== undefined) po.set(st.rf_power_out / 100, st.rf_power_out + " W");
    else po.set((st.po_raw || 0) / 255, "");
    if (st.swr !== undefined) swr.set((st.swr - 1) / 2, Number(st.swr).toFixed(2) + ":1");
    else swr.set(((st.swr_raw || 0) / 255) * 0.5, "");
    const a = pct(st.alc || 0, cal.alc_full), cp = pct(st.comp || 0, cal.comp_full);
    alc.set(a / 100, Math.round(a) + " %");
    // FTDX101 and FTDX10: with the speech processor off the radio's COMP value is not a compression reading (it sat at 244 from the start of a transmission, whatever the voice
    // did, on a real FTDX101D, and full scale on the FTDX10; the manual says the COMP meter shows the compression "during speech processor operation"), so the bar is shown as off.
    const compOff = !!f.processor && st.processor === false;
    comp.root.classList.toggle("meter-off", compOff);
    if (compOff) comp.set(0, "off");
    else comp.set(cp / 100, Math.round(cp) + " %");
  };

  return { update };
}
