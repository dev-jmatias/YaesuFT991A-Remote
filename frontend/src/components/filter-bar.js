import { el } from "../util.js";
import { createFilters } from "./controls.js";

// Tablets (phones and tablets page, <html data-remote=tablet>): the strip of filter buttons under the VFO-A display, from Radio Remote's
// remote page (its components/filter-scale.js, createFilterBar). The filter scale itself (the audio spectrum drawn inside the passband)
// is not carried over: it needs the waterfall data. The FT-991A has one set of filters, so there is no MAIN / SUB here.
const PER_RX = [];
const onSub = () => false;
function view(ctx) {                                                // a slider being moved: the scale follows it at once
  const st = ctx.S.state, pv = ctx.fsPreview;
  return pv && performance.now() < pv.until ? { ...st, [pv.name]: pv.value } : st;
}

// FM in all its forms: the FT-991A keeps CONTOUR and NOTCH stuck "on" there (see naWhy), so they are shown N/A and not drawn
const isFm = (m) => /^(FM|C4FM|DATA-FM)/.test(m);

// The strip under the VFO area: one button for each filter function the radio has (width, IF shift, contour, APF, notch, auto notch,
// DNR, NB), lit while it is on, its setting under its name. A tap opens a small window above it with that function's switch and
// setting; a function that is only a switch (auto notch) just switches. "More" opens all of the radio's Filters & DSP controls.
// They act on the receiver in use (the one the scale shows).
const FUNCS = [
  // [key, button label, on/off control, value control]
  ["width", "WIDTH", null, "width"],
  ["shift", "SHIFT", null, "if_shift"],
  ["contour", "CONT", "contour", "contour_freq"],
  ["apf", "APF", "apf", "apf_freq"],
  ["notch", "NOTCH", "notch", "notch_freq"],
  ["dnf", "DNF", "auto_notch", null],
  ["nr", "DNR", "nr", "nr_level"],
  ["nb", "NB", "nb", "nb_level"],
];
export function createFilterBar(host, ctx) {
  const specs = Object.fromEntries(ctx.S.caps.controls.map((c) => [c.name, c]));
  const funcs = FUNCS.filter(([, , t, v]) => (t ? specs[t] : true) && (v ? specs[v] : true));
  const bar = el(`<div class="fbar" role="toolbar" aria-label="Receive filters"></div>`);
  host.append(bar);
  const send = (name, value) => ctx.send("set_control", onSub(ctx) && PER_RX.includes(name) ? { name, value, receiver: "sub" } : { name, value });
  const sgn = (v) => `${v > 0 ? "+" : ""}${v}`;
  const valText = (k) => {
    const st = view(ctx);
    switch (k) {
      case "width": return st.width ? `${st.width}` : "-";
      case "shift": return sgn(+st.if_shift || 0);
      case "contour": return st.contour ? `${st.contour_freq}` : "OFF";
      case "apf": return st.apf ? sgn(+st.apf_freq || 0) : "OFF";
      case "notch": return st.notch ? `${st.notch_freq}` : "OFF";
      case "dnf": return st.auto_notch ? "ON" : "OFF";
      case "nr": return st.nr ? `${st.nr_level}` : "OFF";
      case "nb": return st.nb ? `${st.nb_level}` : "OFF";
    }
    return "";
  };
  // r25: what the radio does not take in the mode it is in (the FT-991A answers '?;' to IF shift, DNF and DNR in FM and AM, APF is for CW
  // only, and a mode with no filter widths has no WIDTH): those buttons are dimmed and say N/A, and a tap says why instead of doing nothing
  const naWhy = (k) => {
    const st = view(ctx), m = String(st.mode || "").toUpperCase(), fmam = /^(FM|AM|C4FM|DATA-FM)/.test(m) || m === "FM-N" || m === "AM-N";
    if (k === "width" && !(st.width_options || []).length) return `the radio reports no filter widths in ${m || "this mode"}`;
    if (k === "apf" && !m.startsWith("CW")) return "APF (the audio peak filter) works in CW only";
    if (fmam && (k === "shift" || k === "dnf" || k === "nr")) return `the radio does not allow ${k === "shift" ? "IF SHIFT" : k === "dnf" ? "DNF" : "DNR"} in ${m}`;
    // r38 (bench, Jorge's FT-991A): in FM the radio reports CONTOUR and NOTCH as on (CO00 -> 1, BP00 -> 1) and will not switch
    // them off (CO000000; is ignored, BP00000; answers '?;'); back in SSB they read off again. So in FM they are N/A as well.
    if (isFm(m) && (k === "contour" || k === "notch")) return `the radio does not allow ${k === "contour" ? "CONTOUR" : "NOTCH"} to be changed in ${m}`;
    return "";
  };
  const isOn = (k) => { const st = view(ctx); return k === "width" ? !!st.narrow : k === "shift" ? !!+st.if_shift : !!st[FUNCS.find((f) => f[0] === k)[2]]; };
  const btns = funcs.map(([k, label, tog, val]) => {
    const b = el(`<button class="led fb" type="button" data-f="${k}"><span class="fbl">${label}</span><span class="fbv"></span></button>`);
    b.onclick = () => {
      const why = naWhy(k);
      if (why) { closeMenu(); ctx.toast?.(`${label}: ${why}`); return; }
      if (!val) { send(tog, !view(ctx)[tog]); return; }
      const opening = popKey !== k;
      if (opening && tog && !view(ctx)[tog]) send(tog, true);                 // one tap: the function goes on and its window opens
      toggleMenu(k, b);
    };
    if (val) b.setAttribute("aria-haspopup", "dialog");
    bar.append(b);
    return [k, b];
  });
  const more = el(`<button class="led fb fmore" type="button" aria-haspopup="dialog" title="All of the radio's Filters &amp; DSP controls"><span class="fbl">MORE</span><span class="fbv">&middot;&middot;&middot;</span></button>`);
  bar.append(more);

  // the small window of one function: its switch (if it has one) and its setting (a slider, or the list of filter widths)
  let pop = null, popKey = "", popUpd = null;
  function closeMenu() { pop?.remove(); pop = null; popKey = ""; popUpd = null; btns.forEach(([, b]) => b.classList.remove("open")); }
  function toggleMenu(k, b) {
    if (popKey === k) { closeMenu(); return; }
    closeMenu();
    const [, label, tog, val] = FUNCS.find((f) => f[0] === k), sv = specs[val];
    popKey = k; b.classList.add("open");
    pop = el(`<div class="fpop" role="dialog" aria-label="${sv.label}"><div class="fpop-h"><b>${tog ? specs[tog].label : sv.label}</b></div></div>`);
    const head = pop.querySelector(".fpop-h");
    let tb = null;
    if (tog) { tb = el(`<button class="led sm" type="button"></button>`); tb.onclick = () => send(tog, !view(ctx)[tog]); head.append(tb); }
    if (k === "width") {
      const list = el(`<div class="fpop-w" role="listbox" aria-label="Filter width"></div>`);
      const nar = specs.narrow ? el(`<button class="led sm" type="button">NAR</button>`) : null;
      if (nar) { nar.title = "Narrow filter"; nar.onclick = () => send("narrow", !view(ctx).narrow); head.append(nar); }
      pop.append(list);
      let sig = "";
      popUpd = () => {
        const st = view(ctx), opts = st.width_options || [], ns = JSON.stringify([opts, st.width]);
        if (nar) nar.classList.toggle("on", !!st.narrow);
        if (ns === sig) return; sig = ns;
        list.replaceChildren(...(opts.length ? opts.map((o) => {
          const x = el(`<button type="button" role="option" class="${o.hz === st.width ? "sel" : ""}" aria-selected="${o.hz === st.width}">${o.hz}</button>`);
          x.onclick = () => send("width", o.hz);
          return x;
        }) : [el(`<span class="dim">No widths reported in this mode</span>`)]));
      };
    } else {
      const row = el(`<div class="fpop-s"><input type="range" min="${sv.min}" max="${sv.max}" step="${sv.step}" aria-label="${sv.label}"><span class="fpop-v"></span></div>`);
      const inp = row.querySelector("input"), v = row.querySelector(".fpop-v");
      const fmt = (x) => (k === "shift" || k === "apf" ? `${sgn(x)} Hz` : sv.unit ? `${x} ${sv.unit}` : `${x}`);
      // while the slider moves: the scale's marker follows at once, and the radio gets the value a few times a second
      let lastSend = 0, pending = 0;
      const preview = (x) => { ctx.fsPreview = { name: val, value: x, until: performance.now() + 1500 }; ctx.fsRedraw?.(); };
      inp.oninput = () => {
        const x = +inp.value; v.textContent = fmt(x); preview(x);
        const now = performance.now(); clearTimeout(pending);
        if (now - lastSend > 150) { lastSend = now; send(val, x); } else pending = setTimeout(() => { lastSend = performance.now(); send(val, +inp.value); }, 150);
      };
      inp.onchange = () => { clearTimeout(pending); preview(+inp.value); send(val, +inp.value); };
      pop.append(row);
      if (k === "shift" || k === "apf") {
        const z = el(`<button class="led sm" type="button">0</button>`);
        z.title = "Back to the centre"; z.onclick = () => { inp.value = 0; v.textContent = fmt(0); send(val, 0); };
        head.append(z);
      }
      popUpd = () => {
        const x = view(ctx)[val] ?? sv.default;
        if (x !== undefined && document.activeElement !== inp) { inp.value = x; v.textContent = fmt(+x); }
      };
    }
    const tUpd = popUpd;
    popUpd = () => { if (tb) { const on = !!view(ctx)[tog]; tb.classList.toggle("on", on); tb.textContent = on ? "ON" : "OFF"; } tUpd(); };
    popUpd();
    host.append(pop);
    // above its button, kept inside the strip's width
    const hb = host.getBoundingClientRect(), bb = b.getBoundingClientRect(), pw = pop.offsetWidth;
    pop.style.left = `${Math.max(0, Math.min(hb.width - pw, bb.left - hb.left + bb.width / 2 - pw / 2))}px`;
  }
  addEventListener("pointerdown", (e) => { if (pop && !pop.contains(e.target) && !e.target.closest(".fb")) closeMenu(); }, { signal: ctx.signal });

  // all of the radio's filter controls, in a window over this radio's box
  let dlg = null, panel = null;
  function close() { dlg?.remove(); dlg = null; panel = null; }
  function open() {
    closeMenu();
    if (dlg) return;
    dlg = el(`<div class="fmodal" role="dialog" aria-modal="true" aria-label="Filters and DSP"><div class="fmodal-c">
      <header><h2>Filters &amp; DSP</h2><button class="fclose" type="button" aria-label="Close">&times;</button></header><div class="fmodal-b"></div></div></div>`);
    document.body.append(dlg);
    panel = createFilters(dlg.querySelector(".fmodal-b"), ctx, { follow: () => (onSub(ctx) ? "sub" : "main") });
    panel.update();
    dlg.querySelector(".fclose").onclick = close;
    dlg.onclick = (e) => { if (e.target === dlg) close(); };
    dlg.querySelector(".fclose").focus();
  }
  more.onclick = open;
  addEventListener("keydown", (e) => { if (e.key === "Escape") { closeMenu(); close(); } }, { signal: ctx.signal });
  ctx.signal?.addEventListener("abort", () => { close(); closeMenu(); });
  return {
    open,
    update() {
      for (const [k, b] of btns) {
        const na = !!naWhy(k), t = na ? "N/A" : valText(k), v = b.querySelector(".fbv");
        if (v.textContent !== t) v.textContent = t;
        b.classList.toggle("on", !na && isOn(k));
        b.classList.toggle("na", na);
        b.setAttribute("aria-disabled", String(na));
        if (na && popKey === k) closeMenu();
      }
      popUpd?.();
      panel?.update();
    },
  };
}

// ---- the filter scale (from Radio Remote's components/filter-scale.js, createFilterScale): Jorge, 10 Dec 2026, "on tablets screen the
// audio filters graphic bar is missing". A filter shape like the radio's own audio scope, under the VFO-B line: the passband (width, moved
// by the IF shift), the manual notch (a red cut), the contour (an amber dip), with the live receive audio drawn inside it. The audio rows
// come from the Pi ("scope" command, backend audio/scope.py). A tap opens the filter controls.
const FLOOR_GAP = 3;                                                 // the noise floor sits this far under the bottom of the trace
const nominal = (m) => (m.startsWith("CW") ? null : m.startsWith("RTTY") ? 2210 : 1500);
// the passband as audio frequencies: the edges, and the centre where the receiver is tuned (Radio Remote's components/scope.js)
export function passband(st) {
  const m = String(st.mode || "").toUpperCase(), sh = Number(st.if_shift) || 0;
  let c, w = Number(st.width) || 0;
  if (m.startsWith("CW")) { c = Number(st.cw_pitch) || 700; w = w || 500; }
  else if (m.startsWith("RTTY")) { c = 2210; w = w || 500; }
  else if (m.startsWith("DATA") || m.startsWith("PSK")) { c = 1500; w = w || 3000; }
  else if (m === "USB" || m === "LSB") { c = 1500; w = w || 2400; }
  else return null;
  c += m.startsWith("CW") ? 0 : sh;
  return [Math.max(0, c - w / 2), Math.min(4000, c + w / 2), c];       // the edges, and the centre where the receiver is tuned
}

export function createFilterScale(host, ctx) {
  const box = el(`<button class="fscale" type="button" title="Receive filter and audio scope: passband (width and IF shift), notch and contour. Tap for all the filter controls.">
    <canvas aria-hidden="true"></canvas><span class="fs-read"></span></button>`);
  host.append(box);
  const cv = box.querySelector("canvas"), read = box.querySelector(".fs-read");
  let avg = null, hzSpan = 4000, floor = 0, lastRow = 0, raf = 0;
  // a spectrum row of the receive audio (base64 bytes over 0..hz); the SDR's RF rows are not audio and are left out
  ctx.fsEvent = (m) => {
    if (m.err || m.rf || m.tx || !m.r) return;
    let bin; try { bin = atob(m.r); } catch { return; }
    const n = bin.length; if (!n) return;
    if (!avg || avg.length !== n) avg = new Float32Array(n);
    for (let i = 0; i < n; i++) { const v = bin.charCodeAt(i); avg[i] += (v - avg[i]) * 0.5; }
    hzSpan = m.hz || 4000; lastRow = performance.now();
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; draw(true); });
  };
  ctx.signal?.addEventListener("abort", () => { if (ctx.fsEvent) ctx.fsEvent = null; });
  // r23: the remote page on a tablet has no waterfall to ask the Pi for the audio rows, so the filter scale asks for them itself
  // (the scope only reads the receive audio: no control needed); off while the page is hidden and when the view goes away.
  // r36: the same in a radio column without a waterfall (?nowf: remote.html on a computer screen)
  const html = document.documentElement;
  if ((html.dataset.remote === "tablet" || html.hasAttribute("data-nowf")) && ctx.S.audio?.available) {
    const want = (on) => ctx.sock?.send("scope", { on }).catch(() => {});
    const vis = () => want(!document.hidden);
    document.addEventListener("visibilitychange", vis);
    want(true);
    ctx.signal?.addEventListener("abort", () => { document.removeEventListener("visibilitychange", vis); want(false); });
  }
  let sig = "";
  function draw(force) {
    const st = view(ctx), m = String(st.mode || "").toUpperCase(), pb = passband(st);
    const live = avg && performance.now() - lastRow < 2000;
    const key = JSON.stringify([ctx.fsPreview?.value, onSub(ctx), m, st.width, st.if_shift, st.cw_pitch, st.notch, st.notch_freq, st.contour, st.contour_freq, cv.clientWidth, cv.clientHeight, live]);
    if (key === sig && !force) return;
    sig = key;
    const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
    if (!W || !H) { sig = ""; return; }
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    // the view: centred on where the receiver is tuned without a shift, wide enough for the filter and its shift
    const c0 = pb ? (nominal(m) ?? pb[2]) : 2000, w = pb ? pb[1] - pb[0] : 4000, sh = Math.abs(+st.if_shift || 0);
    const half = pb ? Math.max(m.startsWith("CW") ? 500 : 1200, Math.min(2000, w * 0.65 + sh)) : 2000;
    const LO = c0 - half, HI = c0 + half;
    const base = H - 13, top = 5, x = (hz) => ((hz - LO) / (HI - LO)) * W;
    // the scale: a tick every 500 Hz (every 100 Hz in CW), labelled in kHz of audio
    const step = half <= 700 ? 100 : 500;
    g.strokeStyle = "rgba(160,175,205,.45)"; g.lineWidth = 1;
    g.beginPath(); g.moveTo(0, base + .5); g.lineTo(W, base + .5); g.stroke();
    g.fillStyle = "rgba(160,175,205,.75)"; g.font = "600 8.5px system-ui, sans-serif"; g.textAlign = "center"; g.textBaseline = "top";
    for (let hz = Math.ceil(LO / step) * step; hz <= HI; hz += step) {
      if (hz < 0) continue;
      const px = Math.round(x(hz)) + .5, big = hz % (step * 2) === 0;
      g.beginPath(); g.moveTo(px, base); g.lineTo(px, base + (big ? 4 : 2)); g.stroke();
      if (big && px > 8 && px < W - 8) g.fillText(hz ? `${+(hz / 1000).toFixed(1)}k` : "0", px, base + 3);
    }
    // the filter's shape: a trapezoid with soft skirts (AM / FM: the whole audio, no adjustable passband)
    const [lo, hi] = pb || [150, 3850];
    const sk = Math.max(3, Math.min(10, (x(hi) - x(lo)) * .1));
    const shape = () => { g.beginPath(); g.moveTo(x(lo) - sk / 2, base); g.lineTo(x(lo) + sk / 2, top + 3); g.lineTo(x(hi) - sk / 2, top + 3); g.lineTo(x(hi) + sk / 2, base); };
    shape(); g.closePath();
    g.fillStyle = pb ? "rgba(70,150,255,.14)" : "rgba(120,140,170,.1)"; g.fill();
    // the live audio, inside the shape: a filled trace scaled from the noise floor up
    if (live) {
      g.save(); shape(); g.closePath(); g.clip();
      const n = avg.length, i0 = Math.max(0, Math.floor(LO / hzSpan * n)), i1 = Math.min(n - 1, Math.ceil(HI / hzSpan * n));
      // r37 (Jorge): the noise floor is the middle level of the audio inside the passband (not of the whole span, where the
      // filtered-out sides sit far lower), and the trace starts just above it: the noise stays low, only signals rise
      const p0 = Math.max(0, Math.floor(lo / hzSpan * n)), p1 = Math.max(p0 + 1, Math.min(n, Math.ceil(hi / hzSpan * n)));
      const seg = Array.from(avg.subarray(p0, p1)).sort((a, b) => a - b), mid = seg[Math.floor(seg.length * 0.5)];
      floor = floor ? floor + (mid - floor) * 0.15 : mid;
      const rng = 50, y = (v) => base - Math.max(0, Math.min(1, (v - floor - FLOOR_GAP) / rng)) * (base - top - 4);
      const X = (i) => x((i + .5) / n * hzSpan);
      g.beginPath(); g.moveTo(X(i0), base);
      for (let i = i0; i <= i1; i++) g.lineTo(X(i), y(avg[i]));
      g.lineTo(X(i1), base); g.closePath();
      const gr = g.createLinearGradient(0, top, 0, base);
      gr.addColorStop(0, "rgba(255,214,90,.85)"); gr.addColorStop(.45, "rgba(90,190,255,.7)"); gr.addColorStop(1, "rgba(40,110,220,.35)");
      g.fillStyle = gr; g.fill();
      g.beginPath();
      for (let i = i0; i <= i1; i++) (i > i0 ? g.lineTo(X(i), y(avg[i])) : g.moveTo(X(i), y(avg[i])));
      g.strokeStyle = "rgba(225,236,255,.9)"; g.lineWidth = 1; g.stroke();
      g.restore();
    }
    g.strokeStyle = pb ? "#5aa8ff" : "rgba(160,175,205,.6)"; g.lineWidth = 1.5;
    shape(); g.stroke();
    // contour: an amber dip in the top of the passband
    const fm = isFm(m);
    if (st.contour && !fm) {
      const cx = x(+st.contour_freq || 1500), w2 = 8;
      g.fillStyle = "rgba(10,14,24,.85)";
      g.beginPath(); g.moveTo(cx - w2, top + 2); g.quadraticCurveTo(cx, top + 20, cx + w2, top + 2); g.closePath(); g.fill();
      g.strokeStyle = "#f2a93b"; g.lineWidth = 1.6;
      g.beginPath(); g.moveTo(cx - w2, top + 3); g.quadraticCurveTo(cx, top + 20, cx + w2, top + 3); g.stroke();
    }
    // manual notch: a narrow red cut down to the base line
    if (st.notch && !fm) {
      const nx = Math.round(x(+st.notch_freq || 1500)) + .5;
      g.fillStyle = "rgba(10,14,24,.9)"; g.fillRect(nx - 2.5, top, 5, base - top);
      g.strokeStyle = "#ff4d5e"; g.lineWidth = 1.6;
      g.beginPath(); g.moveTo(nx - 3, top + 1); g.lineTo(nx, base - 1); g.lineTo(nx + 3, top + 1); g.stroke();
    }
    // the centre: where the receiver is tuned (no shift), a solid red line as on the radio
    const cx = Math.round(x(c0));
    g.fillStyle = "#ff2a2a"; g.fillRect(cx - 1, 0, 2, base);
    const s2 = +st.if_shift || 0;
    read.textContent = `${pb ? `Passband ${Math.round(pb[0])} to ${Math.round(pb[1])} Hz` : "No adjustable passband in this mode"}, IF shift ${s2 > 0 ? "+" : ""}${s2} Hz, notch ${st.notch && !fm ? `${st.notch_freq} Hz` : "off"}, contour ${st.contour && !fm ? `${st.contour_freq} Hz` : "off"}`;
    box.setAttribute("aria-label", `Receive filter. ${read.textContent}. Opens the filter controls.`);
  }
  new ResizeObserver(() => { sig = ""; draw(); }).observe(cv);
  ctx.fsRedraw = () => draw();
  return { el: box, update: () => draw() };
}
