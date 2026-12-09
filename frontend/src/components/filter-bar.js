import { el } from "../util.js";
import { createFilters } from "./controls.js";

// Tablets (phones and tablets page, <html data-remote=tablet>): the strip of filter buttons under the VFO-A display, from Radio Remote's
// remote page (its components/filter-scale.js, createFilterBar). The filter scale itself (the audio spectrum drawn inside the passband)
// is not carried over: it needs the waterfall data. The FT-991A has one set of filters, so there is no MAIN / SUB here.
const PER_RX = [];
const onSub = () => false;
const view = (ctx) => ctx.S.state;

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
