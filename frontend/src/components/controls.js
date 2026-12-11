import { el } from "../util.js";

// Everything here is generated from the radio's capability snapshot: a control the radio profile does not
// mark as supported never exists in the DOM.

// TUNE: the radio transmits a carrier while the antenna tuner matches. Server-side it is guarded like PTT. Lives next to the tuning step.
export function createTuneButton(host, ctx) {
  if (!ctx.S.caps.features.tuner_tune) return { update() {} };
  const tune = el(`<button class="led tune" title="Start the antenna tuner. The radio transmits a carrier for a few seconds.">Tune</button>`);
  tune.onclick = () => {
    if (ctx.S.state.tuning) { ctx.send("tune_stop"); return; }
    if (ctx.ui.pttLock) return;                                    // PTT lock is on: TUNE also transmits, so it is blocked too
    if (confirm("TUNE makes the radio TRANSMIT a carrier for a few seconds.\n\nIs an antenna or dummy load connected?")) ctx.send("tune");
  };
  host.append(tune);
  return {
    update() {
      const s = ctx.S.state;
      const locked = !!ctx.ui.pttLock && !s.tuning;                  // a running tune can always be stopped
      tune.classList.toggle("tuning", !!s.tuning);
      tune.disabled = locked;
      tune.title = locked ? "Locked: switch off the PTT lock to use TUNE (it transmits a carrier)" : "Start the antenna tuner. The radio transmits a carrier for a few seconds.";
      tune.textContent = s.tuning ? "Stop tune" : "Tune";
    },
  };
}

// C4FM RX/TX DG-ID cannot be set over CAT (bench-verified: no EX menu item changes when it is changed on the radio),
// so only a hint is shown, in C4FM mode. The backend "dgid" control (menu 153, WIRES DG-ID) stays but is not offered here.
export function createDgHint(host, ctx) {
  if (!ctx.S.caps.controls.some((c) => c.name === "dgid")) return { update() {} };
  const dg = el(`<span class="dghint" hidden title="Not available over CAT">DG-ID: set on the radio (hold GM)</span>`);
  host.append(dg);
  return { update() { dg.hidden = ctx.S.state.mode !== "C4FM"; } };
}
// VFO-A's tone mode (CTCSS / DCS) under the mode row, in the FM modes, and in any mode while it is not OFF. A tone squelch left on (from a memory channel, or set on the radio) makes the radio
// stay silent for every signal without that tone: a signal shows on the meter but nothing is heard (issue #2). The row turns red while a decoding mode is on, with an Off button.
export function createToneMode(host, ctx) {
  const spec = ctx.S.caps.controls.find((c) => c.name === "tone_mode");
  if (!spec) return { update() {} };
  const fmModes = ["FM", "FM-N", "DATA-FM"];
  const w = el(`<div class="arow tonerow" hidden><span class="alabel" title="CTCSS / DCS tone of the VFO. ENC/DEC also keeps the radio silent for signals without the tone.">Tone</span>
    <select aria-label="Tone mode">${spec.choices.map((v) => `<option value="${v}">${v}</option>`).join("")}</select>
    <button class="led sm" data-off>Off</button></div>`);
  const sel = w.querySelector("select"), off = w.querySelector("[data-off]");
  sel.onchange = () => ctx.send("set_control", { name: "tone_mode", value: sel.value });
  off.onclick = () => ctx.send("set_control", { name: "tone_mode", value: "OFF" });
  host.append(w);
  return {
    update() {
      const s = ctx.S.state, v = s.tone_mode;
      w.hidden = v === undefined || !(fmModes.includes(s.mode) || v !== "OFF");
      if (v === undefined) return;
      if (document.activeElement !== sel) sel.value = v;
      w.classList.toggle("tone-dec", v.endsWith("ENC/DEC"));
      off.hidden = v === "OFF";
      sel.disabled = off.disabled = ctx.S.user.role === "viewer";
    },
  };
}
// Reverse (every layout, after Squelch and Tone; Jorge, 10 Dec 2026): on an FM repeater, listen on the repeater's input to check whether the
// other station can be worked direct. Lit while reversed; pressing it again comes back. The radio does the arithmetic (see the driver's reverse).
export function createReverse(host, ctx) {
  if (!ctx.S.caps.controls.some((c) => c.name === "tone_mode") || !ctx.S.caps.features?.menu) return { update() {} };
  const fmModes = ["FM", "FM-N", "DATA-FM", "C4FM"];
  const w = el(`<div class="arow revrow" hidden><span class="alabel" title="Listen on the repeater's input frequency, to check whether the other station can be worked direct">Reverse</span>
    <button class="led" type="button" aria-pressed="false">REV</button><span class="aval" data-v></span></div>`);
  const b = w.querySelector("button"), v = w.querySelector("[data-v]");
  b.onclick = () => { ctx.send("reverse", {}); };
  host.append(w);
  return {
    update() {
      const s = ctx.S.state, fm = fmModes.includes(s.mode), on = !!s.reverse_hz && s.reverse_hz === s.frequency;
      b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on));
      w.hidden = !fm && !on;                                                       // (wide computers show it always, see remote.css)
      b.disabled = !fm || ctx.S.user.role === "viewer";
      v.textContent = on ? "on: repeater input" : fm ? "" : "FM only";
    },
  };
}
// A squelch slider on the Radio tab, shown where a squelch is used: FM, AM and C4FM modes and the AIR band (it is also in the Levels tab, always).
export function createSquelch(host, ctx) {
  // one row per receiver the radio has: MAIN (state mode/band) and, on a dual-receiver radio, SUB (mode_b/band_b)
  const defs = [["squelch", "mode", "band"], ["squelch_sub", "mode_b", "band_b"]].filter(([k]) => ctx.S.caps.levels?.[k]);
  if (!defs.length) return { update() {} };
  const squelchModes = ["FM", "FM-N", "AM", "AM-N", "C4FM", "DATA-FM"];
  const rows = defs.map(([k, modeKey, bandKey]) => {
    const r = ctx.S.caps.levels[k];
    const w = el(`<div class="arow sqlrow" hidden><span class="alabel">${r.label}</span><input type="range" min="${r.min}" max="${r.max}" aria-label="${r.label}"><span class="aval" data-v></span></div>`);
    const inp = w.querySelector("input"), v = w.querySelector("[data-v]");
    inp.oninput = () => (v.textContent = inp.value === "0" ? "open" : inp.value);
    inp.onchange = () => ctx.send("set_level", { name: k, value: +inp.value });
    host.append(w);
    return { k, modeKey, bandKey, w, inp, v };
  });
  return {
    update() {
      const s = ctx.S.state;
      for (const { k, modeKey, bandKey, w, inp, v } of rows) {
        w.hidden = !(squelchModes.includes(s[modeKey]) || s[bandKey] === "AIR");
        if (s[k] !== undefined && document.activeElement !== inp) { inp.value = s[k]; v.textContent = s[k] === 0 ? "open" : String(s[k]); }
      }
    },
  };
}
// The radio's TX power on its own, for the digital screens (FT8/FT4, SSTV), which hide the Levels pane: same slider, same command.
export function createTxPower(host, ctx) {
  const r = ctx.S.caps.levels?.rf_power;
  if (!r) return { update() {} };
  const w = el(`<span class="txpwr" title="The radio's transmit power. The radio keeps it for each band."><span class="alabel">${r.label}</span><input type="range" min="${r.min}" max="${r.max}" aria-label="${r.label}"><b data-v></b></span>`);
  const inp = w.querySelector("input"), v = w.querySelector("[data-v]");
  inp.oninput = () => (v.textContent = inp.value + " W");
  inp.onchange = () => { ctx.send("set_level", { name: "rf_power", value: +inp.value }); };
  host.append(w);
  return {
    update() {
      const val = ctx.S.state.rf_power;
      inp.disabled = ctx.S.user.role === "viewer";
      if (val !== undefined && document.activeElement !== inp) { inp.value = val; v.textContent = val + " W"; }
    },
  };
}
// Main level sliders (RF / MIC / TX power ...): one row each, label | slider | value, aligned in a column.
export function createLevels(host, ctx) {
  // AF gain is the radio's own speaker volume: irrelevant when listening through the browser, so it is not offered here,
  // except on dual-receiver radios (FTDX101) where the MAIN and SUB volumes are two separate knobs the operator may want to set.
  const dual = !!ctx.S.caps.features.dual_receiver;
  const levels = Object.entries(ctx.S.caps.levels).filter(([k]) => dual || k !== "af_gain");
  const root = el(`<div class="levels"></div>`);
  host.append(root);
  // the radio counts 0..255 for gains: shown as 0..100 % (the radio value is converted both ways); 0..100 scales are shown as they are
  const rows = levels.map(([k, r]) => {
    const pct = r.max === 255, hi = pct ? 100 : r.max, lo = pct ? 0 : r.min;
    const show = (raw) => (pct ? `${Math.round((raw * 100) / 255)}%` : `${raw}`);
    const w = el(`<div class="arow"><span class="alabel">${r.label}</span><input type="range" min="${lo}" max="${hi}" aria-label="${r.label}"><span class="aval" data-v></span></div>`);
    const inp = w.querySelector("input"), v = w.querySelector("[data-v]");
    inp.oninput = () => (v.textContent = pct ? `${inp.value}%` : inp.value);
    inp.onchange = () => ctx.send("set_level", { name: k, value: pct ? Math.round((+inp.value * 255) / 100) : +inp.value });
    root.append(w);
    return { k, inp, v, pct, show };
  });
  return {
    update() {
      for (const { k, inp, v, pct, show } of rows) {
        const val = ctx.S.state[k];
        if (val !== undefined && document.activeElement !== inp) { inp.value = pct ? Math.round((val * 100) / 255) : val; v.textContent = show(val); }
      }
    },
  };
}
// Full filter / DSP panel, grouped in tabs. Every control is one row with the same three columns: [button or label | bar or select | value].
export function createFilters(host, ctx) {
  const controls = ctx.S.caps.controls.filter((x) => !x.quick && x.name !== "scan");      // quick ones (DG-ID) live next to the mode row; Scan is only on the front panel (the Scan button)
  if (!controls.length) { host.append(el(`<div class="dim">This radio exposes no adjustable filter controls.</div>`)); return { update() {} }; }
  const root = el(`<div class="filters tabbed"></div>`);
  host.append(root);
  // FTDX101: every control that exists once per receiver acts on the receiver chosen here (MAIN or SUB); the others (RIT, audio levels, ...) always act on the radio
  const dual = !!ctx.S.caps.features.dual_receiver;
  let rx = "main";
  if (dual) {
    const bar = el(`<div class="rxswitch" role="group" aria-label="Receiver these controls act on"><span class="alabel">Receiver</span><button class="led sm on" data-rxs="main" aria-pressed="true">MAIN</button><button class="led sm" data-rxs="sub" aria-pressed="false">SUB</button></div>`);
    bar.querySelectorAll("button").forEach((b) => (b.onclick = () => {
      rx = b.dataset.rxs;
      bar.querySelectorAll("button").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-pressed", String(x === b)); });
      root.dataset.rx = rx;
      paint();
    }));
    root.append(bar);
  }
  const PER_RX = new Set(["width", "narrow", "if_shift", "contour", "contour_freq", "notch", "notch_freq", "auto_notch", "nr", "nr_level", "nb", "ipo", "att_level", "agc"]);
  const keyOf = (n) => (dual && rx === "sub" && PER_RX.has(n) ? n + "_sub" : n);          // the state key of the chosen receiver
  const send = (name, value) => ctx.send("set_control", dual && rx === "sub" && PER_RX.has(name) ? { name, value, receiver: "sub" } : { name, value });
  const groups = [...new Set(controls.map((x) => x.group))];
  const tabs = el(`<div class="subtabs" role="tablist" aria-label="Filter and DSP groups"></div>`);
  root.append(tabs);
  // an on/off button sits on the same row as its adjustment bar
  const FM_LOCKED = new Set(["contour", "contour_freq", "notch", "notch_freq"]);
  const PAIR = { nr: "nr_level", nb: "nb_level", notch: "notch_freq", contour: "contour_freq", processor: "processor_level", monitor: "monitor_level" };
  const fmt = (s, v) => (s.unit && s.name !== "clarifier_hz" ? `${v} ${s.unit}` : s.name === "clarifier_hz" ? `${v > 0 ? "+" : ""}${v} Hz` : `${v}`);

  function toggle(s) {
    const b = el(`<button class="tog led" data-c="${s.name}">${s.label}</button>`);
    b.onclick = () => send(s.name, !ctx.S.state[keyOf(s.name)]);
    return b;
  }
  // Phones and tablets: every row starts with a boxed label, like the on/off buttons beside it (from Radio Remote v185: Width, IF Shift,
  // AGC, IPO/AMP...). A row with nothing to switch gets the same box, which does nothing when pressed. Wide screens keep the plain text
  // label: both are in the page and the CSS shows one of them (@media max-width 1099px).
  const labels = (s) => `<span class="alabel">${s.label}</span><button type="button" class="tog led lbl" tabindex="-1" aria-hidden="true">${s.label}</button>`;
  // the slider is "display: contents": its input and value take the 2nd and 3rd column of the row; the label only shows when it stands alone
  function slider(s, withLabel) {
    const w = el(`<div class="slider" data-c="${s.name}">${withLabel ? labels(s) : ""}<input type="range" min="${s.min}" max="${s.max}" step="${s.step}" aria-label="${s.label}"><span class="aval" data-v></span></div>`);
    const inp = w.querySelector("input"), v = w.querySelector("[data-v]");
    if (s.default !== undefined) { inp.value = s.default; v.textContent = fmt(s, s.default); }       // shown until the radio reports its own value
    inp.oninput = () => (v.textContent = fmt(s, +inp.value));
    inp.onchange = () => send(s.name, +inp.value);
    if (s.name === "clarifier_hz") { inp.title = "Double-click to clear the offset"; inp.ondblclick = () => { inp.value = 0; v.textContent = fmt(s, 0); send(s.name, 0); }; }
    return w;
  }
  function select(s) {
    const w = el(`<div class="sel" data-c="${s.name}">${labels(s)}<select aria-label="${s.label}"></select></div>`);
    const sel = w.querySelector("select");
    if (s.kind === "enum") sel.innerHTML = s.choices.map((x) => `<option>${x}</option>`).join("");
    sel.onchange = () => send(s.name, s.kind === "width" ? +sel.value : sel.value);
    return w;
  }

  const sections = {};
  for (const group of groups) {
    const sec = el(`<div class="ctlgroup" role="tabpanel"><h3>${group}</h3><div class="ctls"></div></div>`);
    sections[group] = sec;
    const box = sec.querySelector(".ctls");
    const inGroup = controls.filter((x) => x.group === group), used = new Set(), by = (n) => inGroup.find((x) => x.name === n);
    const row = (...kids) => { const r = el(`<div class="crow"></div>`); r.append(...kids); box.append(r); return r; };
    for (const s of inGroup) {
      if (used.has(s.name)) continue;
      used.add(s.name);
      if (s.name === "rit" && by("clarifier_hz")) {              // RIT and XIT share the one clarifier offset: both buttons, one bar
        const two = el(`<div class="twobtn"></div>`);
        two.append(toggle(s));
        if (by("xit")) { used.add("xit"); two.append(toggle(by("xit"))); }
        used.add("clarifier_hz");
        row(two, slider(by("clarifier_hz"), false));
      } else if (PAIR[s.name] && by(PAIR[s.name])) {
        used.add(PAIR[s.name]);
        row(toggle(s), slider(by(PAIR[s.name]), false));
      } else if (s.kind === "bool") row(toggle(s));
      else if (s.kind === "int") row(slider(s, true));
      else row(select(s));
    }
    root.append(sec);
  }
  // One group at a time, as tabs. The last tab used is remembered (per browser).
  const KEY = "rr.filterTab";
  let active = "";
  try { active = localStorage.getItem(KEY) || ""; } catch { /* storage unavailable */ }
  if (!groups.includes(active)) active = groups[0];
  const show = (g) => {
    active = g;
    try { localStorage.setItem(KEY, g); } catch { /* storage unavailable */ }
    for (const name of groups) sections[name].hidden = name !== g;
    tabs.querySelectorAll("button").forEach((b) => { const on = b.dataset.g === g; b.classList.toggle("active", on); b.setAttribute("aria-selected", String(on)); });
  };
  for (const g of groups) {
    const b = el(`<button role="tab" data-g="${g}">${g}</button>`);
    b.onclick = () => show(g);
    tabs.append(b);
  }
  show(active);
  function paint() {
    const st = ctx.S.state;
    for (const w of root.querySelectorAll("[data-c]")) {
      const n = w.dataset.c, val = st[keyOf(n)], spec = controls.find((x) => x.name === n);
      w.dataset.sig = "";                                              // force the width list to be rebuilt for the other receiver
      void val; void spec;
    }
    api.update();
  }
  const api = {
    update() {
      const st = ctx.S.state;
      // r38: in FM the FT-991A reports CONTOUR and NOTCH as on and refuses to switch them off (bench-tested), so here they are
      // greyed out and unlit, as on the filter bar
      const fmLock = /^(FM|C4FM|DATA-FM)/.test(String(st.mode || "").toUpperCase());
      for (const w of root.querySelectorAll("[data-c]")) {
        const n = w.dataset.c, val = st[keyOf(n)], spec = controls.find((x) => x.name === n);
        const locked = fmLock && FM_LOCKED.has(n);
        const ctl = w.tagName === "BUTTON" ? w : w.querySelector("input");
        if (ctl && FM_LOCKED.has(n)) { ctl.disabled = locked; ctl.title = locked ? `The radio does not allow ${spec.label} to be changed in ${st.mode}` : ""; }
        if (w.tagName === "BUTTON") w.classList.toggle("on", !!val && !locked);
        else if (spec.kind === "int") {
          const inp = w.querySelector("input");
          if (document.activeElement !== inp && val !== undefined) { inp.value = val; w.querySelector("[data-v]").textContent = fmt(spec, val); }
        } else {
          const sel = w.querySelector("select");
          if (spec.kind === "width") {
            const opts = st[dual && rx === "sub" ? "width_options_sub" : "width_options"] || [];
            (w.closest(".crow") || w).hidden = !opts.length;
            // Rebuilding the options on every meter update closes an open dropdown (it flickered and could not be used on phones):
            // only touch the list when it really changed, and never while the user has it open.
            const sig = JSON.stringify([opts, val]);
            if (document.activeElement !== sel && w.dataset.sig !== sig) {
              w.dataset.sig = sig;
              sel.innerHTML = opts.map((o) => `<option value="${o.hz}">${o.hz} Hz</option>`).join("");
              if (val) { if (![...sel.options].some((o) => +o.value === val)) sel.insertAdjacentHTML("afterbegin", `<option value="${val}">${val} Hz</option>`); sel.value = val; }
            }
          } else if (val !== undefined && document.activeElement !== sel) sel.value = val;
        }
      }
    },
  };
  return api;
}
