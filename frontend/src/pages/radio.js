import { RadioSocket, api } from "../api.js";
import { createAudioPanel } from "../audio.js";
import { createVfoPanels } from "../components/vfo-panels.js";
import { createVfoB } from "../components/vfo-b.js";
import { createTuningStrip } from "../components/tuning-strip.js";
import { createDgHint, createFilters, createLevels, createReverse, createSquelch, createToneMode, createTuneButton } from "../components/controls.js";
import { createScanButton } from "../components/scan.js";
import { createEqButtons, createEqualizer } from "../components/equalizer.js";
import { createRecBar } from "../components/recordings.js";
import { createPtt } from "../components/ptt.js";
import { createFreeDV } from "../components/freedv.js";
import { createFtx } from "../components/ftx.js";
import { createSstv } from "../components/sstv.js";
import { createCw } from "../components/cw.js";
import { createRtty } from "../components/rtty.js";
import { createMenu } from "../components/menu.js";
import { createJs8 } from "../components/js8.js";
import { helpTips } from "../components/helptip.js";
import { bandOfMhz, createClusterView, createLiveMap, createSpots, ensureLeaflet } from "../components/livemap.js";
import { createMemoryButtons } from "../components/memories.js";
import { createTuner } from "../tuner.js";
import { el, fmtStep, pref } from "../util.js";
import { placePop, popCloser } from "../components/ddselect.js";
import { openSheet } from "./admin.js";

// top-bar icons (phones show these instead of the words)
const svg = (d) => `<svg class="ti" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const TI = {
  wake: svg(`<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>`),
  full: svg(`<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>`),
  help: svg(`<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7M12 17h.01"/>`),
  power: svg(`<path d="M12 3v9"/><path d="M6.3 6.3a8 8 0 1 0 11.4 0"/>`),
  admin: svg(`<path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z"/>`),
  user: svg(`<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6"/>`),
  out: svg(`<path d="M9 4H5v16h4M16 8l4 4-4 4M20 12H9"/>`),
};

// Four tabs on phones and tablets: Levels and Audio share one, and FreeDV, FT8/FT4 and SSTV share the Digital tab (a switch at its top chooses the screen).
const TABS = [["radio", "Radio"], ["filters", "Filters"], ["audio", "Audio & Levels"]];
const DIGITAL = { freedv: ["FreeDV", "freedvActive"], ftx: ["FT8/FT4", "ftxActive"], sstv: ["SSTV", "sstvActive"], cw: ["CW", "cwActive"], rtty: ["RTTY", "rttyActive"], js8: ["JS8", "js8Active"] };      // screen -> label, and the hook of its component that retunes the radio on entering / leaving

// Phones and tablets (narrower than 1100 px): the page of Radio Remote's remote.html (its look and layout, carried over Dec 2026). main.js sets
// <html data-remote="phone"> (narrower than 700 px, or short) or "tablet"; a change between the two rebuilds the page, a change across
// 1100 px reloads it. Tabs: Radio, Digital (kept on every screen, Jorge 9 Dec 2026: all of the digital screens, with their switch at the
// top; on tablets each digital screen is a bar button of its own, Jorge 10 Dec 2026) and Settings, which holds Filters, Audio & Levels and the top bar's buttons (Awake, Full, Help, Admin, Account, Sign out).
// The radio's menu is on the wide page.

const isDesk = () => document.documentElement.hasAttribute("data-desk");

export function renderRadio(root, { onLogout, onAuthLost }) {
  const remote = !!document.documentElement.dataset.remote;
  const remoteWide = () => remote && document.documentElement.dataset.remote === "tablet";
  const S = { state: {}, caps: null, user: null, safety: {}, ui: { steps: [100, 1000, 10000] }, audio: null, conn: "",
              lease: { holder: null, pending: null } };
  // pttLock: "lock PTT" switch (this device only, remembered): blocks the PTT button and TUNE so a stray touch cannot transmit
  let savedLock = false;
  try { savedLock = localStorage.getItem("rr.pttLock") === "1"; } catch { /* storage blocked: unlocked */ }
  const ui = { step: 1000, tab: "radio", dig: "", coarse: false, pttLock: savedLock };
  // wide computers: the live map (Radio screen, right-hand column) and the DX Cluster list; built once, kept across rebuilds of the page
  const live = { spots: null, mapEl: null, map: null, mapP: null, dxEl: null, dx: null };
  let parts = [], audio = null, abort = null, wake = null;
  const view = el(`<div class="app" data-tab="radio">
      <header class="topbar">
        <strong class="brand">Radio Remote</strong>
        <span class="row">
          <button class="icon wide" id="wake" title="Keep the screen on" aria-label="Keep the screen on" aria-pressed="false">${TI.wake}<span class="tl">Awake</span></button>
          <button class="icon wide" id="full" title="Full screen" aria-label="Full screen">${TI.full}<span class="tl">Full</span></button>
          <button class="icon wide" id="help" title="The manual (works offline, from this Pi)" aria-label="Help">${TI.help}<span class="tl">Help</span></button>
          <button id="pwr" hidden title="Switch the radio off (standby)" aria-label="Power off">${TI.power}<span class="tl">Power off</span></button>
          <button id="adm" hidden title="Administration" aria-label="Admin">${TI.admin}<span class="tl">Admin</span></button>
          <button id="acct" title="Your account" aria-label="Account">${TI.user}<span class="tl">Account</span></button>
          <button id="logout" title="Sign out" aria-label="Sign out">${TI.out}<span class="tl">Sign out</span></button>
        </span>
      </header>
      <div class="radiobar"><span class="rtab"><i class="dot" id="dot" role="img" aria-label="connecting"></i><span id="model"></span></span><span class="digbar" id="digbar" role="group" aria-label="Digital screen" hidden></span><button id="ftxgo" class="ftxgo" hidden title="The FT8 / FT4 screen">FT8/FT4</button><button id="sstvgo" class="ftxgo" hidden title="The SSTV screen">SSTV</button><button id="cwgo" class="ftxgo" hidden title="The CW screen">CW</button><button id="rttygo" class="ftxgo" hidden title="The RTTY screen">RTTY</button><button id="js8go" class="ftxgo" hidden title="The JS8 screen">JS8</button><button id="menugo" class="ftxgo" hidden title="The radio's menu">Menu</button><div id="ctlbar" class="ctlbar"></div></div>
      <div id="mock" class="mockbanner" hidden>SIMULATED RADIO - nothing is connected or transmitting.</div>
      <div id="exp" class="mockbanner" hidden></div>
      <div id="offline" class="offline" hidden><span>Radio offline - waiting for it to come back. Controls are paused.</span><button class="active" id="poweron" hidden title="Wake the radio from standby (PS1). It needs a few seconds to start.">Power on radio</button></div>
      <div id="updbar" class="updbar" role="status" hidden><span>A new version was installed on the radio server.</span><button class="active" id="reload">Reload now</button></div>
      <div id="newver" class="updbar" role="status" hidden></div>
      <div id="lreq" class="dialog" role="alertdialog" aria-live="assertive" hidden></div>
      <main class="layout" id="layout"></main>
      <nav class="tabs" aria-label="Sections"></nav>
      <div class="toast" id="toast" role="status"></div>
    </div>`);
  root.innerHTML = "";
  root.append(view);
  const $ = (id) => view.querySelector("#" + id);
  const topbar = view.querySelector("header.topbar");                  // kept: the phones and tablets page moves it into its Settings tab

  const toast = (m) => { const t = $("toast"); t.textContent = m; t.classList.add("show"); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove("show"), 3500); };
  const send = (t, a) => sock.send(t, a).catch((e) => { toast(e.message); });

  // --- shared context handed to every component
  const tuner = createTuner({
    send, getFreq: () => S.state.frequency, getRanges: () => S.caps.frequency_ranges, onChange: () => repaint(),
  });
  const ctx = {
    S, ui, send, toast, tuner, sock: null,
    freq: () => tuner.target ?? S.state.frequency ?? 0,
    tune: (d) => tuner.nudge(d),
    setStep: (hz) => { ui.step = hz; repaint(); },
    setPttLock: (on) => {
      ui.pttLock = !!on;
      if (on && S.state.tuning) send("tune_stop");                  // locking the screen must not leave a tune running (its button is locked too)
      try { localStorage.setItem("rr.pttLock", on ? "1" : "0"); } catch { /* not remembered */ }
      repaint();
    },
    audio: () => audio,
    // After a screen put the radio back (mode / frequency), wait until the radio reports it, so the next screen remembers the right "before" (the state reaches the page a moment after the reply)
    settle: async (t) => {
      const end = performance.now() + 1500;
      while (performance.now() < end) {
        if ((!t.mode || S.state.mode === t.mode) && (!t.hz || S.state.frequency === t.hz)) return;
        await new Promise((r) => setTimeout(r, 40));
      }
    },
  };

  let lastBand = null, stepBeforeAir = null;
  function repaint() { for (const p of parts) p.update?.(); paintChrome(); applyScreenLock(); }

  // The lock switch beside the PTT button locks the WHOLE screen, not only PTT and TUNE: everything except the PTT area (which holds the lock switch itself) becomes inert, so a stray
  // touch, click, wheel turn or key press changes nothing. Scrolling still works. (An "inert" subtree takes no input at all.)
  function applyScreenLock() {
    const lock = !!ui.pttLock;
    for (const n of [view.querySelector("header.topbar"), view.querySelector(".radiobar"), view.querySelector("nav.tabs"), ...view.querySelectorAll("[data-pane]:not([data-pane=ptt])")]) n?.toggleAttribute("inert", lock);
    document.querySelectorAll(".sheet").forEach((n) => n.toggleAttribute("inert", lock));
    view.classList.toggle("screen-locked", lock);
  }

  function paintChrome() {
    const s = S.state;
    // the dot alone shows the link: green = radio online, red = radio offline, yellow = (re)connecting to the server
    const d = $("dot"), up = s.connected === true;
    d.className = "dot " + (up ? "ok" : s.connected === false ? "bad" : "warn");
    d.title = d.ariaLabel = up ? "Radio online" : s.connected === false ? "Radio offline" : "Connecting…";
    $("offline").hidden = s.connected !== false;
    $("poweron").hidden = !(S.caps?.features.power_on_cat && S.user?.role === "admin");
    const pw = view.querySelector(".radiobar [data-aud=power]");
    if (pw) {
      const f = S.caps?.features || {}, admin = S.user?.role === "admin";
      const can = admin && (up ? f.power_off_cat : f.power_on_cat);
      pw.classList.toggle("on", up); pw.setAttribute("aria-pressed", String(up)); pw.disabled = !can || !!s.tx;
      pw.title = !admin ? "Power: administrators only" : up ? (f.power_off_cat ? "Radio on. Tap to switch it off (standby)." : "Radio on (this radio cannot be switched off from here)")
        : s.connected === false ? (f.power_on_cat ? "Radio off or not answering. Tap to switch it on." : "Radio off (this radio cannot be switched on from here)") : "Connecting…";
      pw.setAttribute("aria-label", up ? "Power: on" : "Power: off");
    }
    view.classList.toggle("is-tx", !!s.tx);
    view.classList.toggle("is-offline", s.connected === false);
    for (const b of view.querySelectorAll("[data-m]")) b.classList.toggle("active", b.dataset.m === s.mode);
    for (const b of view.querySelectorAll("[data-b]")) b.classList.toggle("active", b.dataset.b === s.band);
    const st = view.querySelector("#stepsel");
    if (s.band !== lastBand) {
      // The AIR band is channelled every 25 kHz: the tuning step follows it when the band is entered (from the page or from the radio's own AIR key, which also puts the radio
      // in AM by itself) and goes back to the previous step when the band is left.
      const prev = lastBand;
      lastBand = s.band;
      const has25 = st && [...st.options].some((o) => +o.value === 25000);
      if (s.band === "AIR" && prev !== "AIR" && has25) { stepBeforeAir = ui.step; ui.step = 25000; }
      else if (prev === "AIR" && s.band !== "AIR" && stepBeforeAir) { ui.step = stepBeforeAir; stepBeforeAir = null; }
    }
    if (st && +st.value !== ui.step) st.value = ui.step;
    paintLease();
  }

  // ---- new release notice (administrators only; the server asks GitHub once a day, see Admin > Config > Updates). Shown once per
  // version: "Dismiss" remembers it in this browser. Nothing is installed from here.
  let verChecked = false;
  async function checkNewVersion() {
    if (verChecked || S.user?.role !== "admin") return;
    verChecked = true;
    try {
      const u = await api("/api/admin/update");
      let seen = "";
      try { seen = localStorage.getItem("rr.updateSeen") || ""; } catch { /* no storage: shown every time */ }
      if (!u.enabled || !u.newer || seen === u.latest) return;
      const bar = $("newver");
      const msg = el(`<span></span>`);
      msg.append(`Radio Remote `, Object.assign(document.createElement("b"), { textContent: u.latest }),
        ` is available (this one is ${u.current}). `);
      if (u.url) msg.append(Object.assign(document.createElement("a"), { href: u.url, target: "_blank", rel: "noopener", textContent: "What's new" }));
      const how = el(`<button class="active">How to update</button>`), skip = el(`<button>Dismiss</button>`);
      how.onclick = () => openSheet(root, { user: S.user, tab: "config", sock });
      skip.onclick = () => { bar.hidden = true; try { localStorage.setItem("rr.updateSeen", u.latest); } catch { /* not remembered */ } };
      bar.replaceChildren(msg, how, skip);
      bar.hidden = false;
    } catch { /* no answer is fine: the notice is a convenience */ }
  }

  // ---- control lease: many can watch, one controls

  // Control is always on (Jorge, 10 Dec 2026: "remove take control, control always permanent on all screens"): no Take / Request /
  // Release control buttons. The server hands control to whichever operator page acts (never while another page is transmitting);
  // only a listen-only account sees a line saying so.
  function paintLease() {
    const role = S.user.role, bar = $("ctlbar");
    view.classList.toggle("no-control", role === "viewer");
    const html = role === "viewer" ? `<span>Listen-only account: you can watch but not control.</span>` : "";
    bar.hidden = !html;
    if (bar.dataset.sig !== html) { bar.dataset.sig = html; bar.className = "ctlbar watch"; bar.innerHTML = html; }
  }

  // A labelled group of controls inside a pane (small grey caps label, like a hardware panel section)
  function block(host, title, cls = "") {
    const b = el(`<section class="block ${cls}"><h3 class="blabel">${title}</h3><div class="bbody"></div></section>`);
    host.append(b);
    return b.querySelector(".bbody");
  }

  function pane(name, title, cls = "") {
    const p = el(`<section class="card pane ${cls}" data-pane="${name}">${title ? `<h2>${title}</h2>` : ""}</section>`);
    $("layout").append(p);
    return p;
  }

  // Radio Remote's VFO tools (phones and tablets): one frequency box with Set A / Set B
  // (FTDX101: Main / Sub), the FT-991A's A/B swap key, and no separate Set frequency form.
  function qthVfoTools(c) {
    // One frequency box in the VFO tools row with Set A / Set B (FTDX101: Set Main / Set Sub) beside it, instead of separate forms
    const ctl = view.querySelector(".vfob-ctl");
    if (ctl) {
      const dualRx = !!c.features.dual_receiver, hasB = !!c.features.vfo_b;
      const [la, lb] = dualRx ? ["Main", "Sub"] : ["A", "B"];
      // FTDX101 (MAIN / SUB): short "Main" / "Sub" buttons and a wider frequency box
      const set = (l) => (dualRx ? l : `Set ${l}`);
      const f = el(`<form class="row setab${dualRx ? " dualrx" : ""}"><input inputmode="decimal" placeholder="MHz" aria-label="Frequency in MHz (14.195) or Hz (14195000)">
        <button type="submit" class="led" data-v="A" title="Set ${dualRx ? "the MAIN receiver" : "VFO A"} to this frequency">${set(la)}</button>${hasB ? `<button type="submit" class="led" data-v="B" title="Set ${dualRx ? "the SUB receiver" : "VFO B"} to this frequency">${set(lb)}</button>` : ""}</form>`);
      f.onsubmit = (e) => {
        e.preventDefault();
        const inp = f.querySelector("input"), v = parseFloat(inp.value.replace(",", "."));
        const hz = v >= 100000 ? Math.round(v) : Math.round(v * 1e6);       // 14195000 = Hz, 14.195 = MHz
        if (v > 0) { if (e.submitter?.dataset.v === "B") send("set_frequency", { hz, vfo: "B" }); else tuner.set(hz); }
        inp.value = "";
      };
      ctl.querySelector("[data-form]")?.remove();                         // the old "B MHz / Set B" box
      // FT-991A: one A/B button like the radio's A/B key: each press swaps VFO A and VFO B (frequency and mode), CAT "SV;".
      // It replaces A→B, B→A and A↔B (that one did the same swap).
      const a2b = ctl.querySelector("[data-op=a_to_b]"), b2a = ctl.querySelector("[data-op=b_to_a]"), swap = ctl.querySelector("[data-op=swap]");
      if (!dualRx && a2b && b2a) {
        const ab = el(`<button class="led txab" type="button" title="A/B: swap VFO A and VFO B (frequency and mode), like the radio's A/B key">A/B</button>`);
        ab.onclick = () => { send("vfo", { op: "swap" }); ab.classList.add("on"); setTimeout(() => ab.classList.remove("on"), 450); };
        a2b.before(ab); a2b.hidden = true; b2a.hidden = true;
        if (swap) swap.hidden = true;
      }
      ctl.append(f);
      view.querySelector("#ff")?.remove(); view.querySelector("#fsub")?.remove();
    }
  }

  // The remote page on a phone: Band and Mode as two drop-down lists on one line with the frequency box and Set, in place of the rows of
  // band and mode buttons. Squelch, Tone and the DG-ID hint (shown in some modes) stay, under that line.
  function compactBandMode(vfo, bands, bandBox, modeBox, modeRow) {
    const c = S.caps;
    // r6: Band and Mode as two buttons of the same size, each with its title on top; tapping one opens its list right under it, as wide as the button
    const host = block(vfo, "", "remote-bmf");
    const dd = (key, title, items, cmd, arg) => {
      const w = el(`<div class="remote-dd remote-dd-${key}"><span class="blabel">${title}</span><button type="button" class="led remote-ddbtn" aria-haspopup="listbox" aria-expanded="false" aria-label="${title}">-</button>
        <div class="remote-pop" role="listbox" aria-label="${title}" hidden>${items.map((x) => `<button type="button" role="option" data-v="${x}">${x}</button>`).join("")}</div></div>`);
      const btn = w.querySelector(".remote-ddbtn"), pop = w.querySelector(".remote-pop");
      const open = (on) => { pop.hidden = !on; btn.setAttribute("aria-expanded", String(on)); w.classList.toggle("open", on); if (on) placePop(btn, pop); };
      popCloser(btn, pop, () => open(false), ctx.signal);
      btn.onclick = (e) => { e.stopPropagation(); const on = pop.hidden; host.querySelectorAll(".remote-dd.open").forEach((o) => o !== w && o.querySelector(".remote-ddbtn").click()); open(on); };
      pop.onclick = (e) => { const b = e.target.closest("[data-v]"); if (!b) return; e.stopPropagation(); open(false); send(cmd, { [arg]: b.dataset.v }); };
      document.addEventListener("click", (e) => { if (!w.contains(e.target)) open(false); }, { signal: ctx.signal });
      document.addEventListener("keydown", (e) => { if (e.key === "Escape") open(false); }, { signal: ctx.signal });
      return { w, set(v) { btn.textContent = v || "-"; pop.querySelectorAll("[data-v]").forEach((b) => b.classList.toggle("on", b.dataset.v === v)); } };
    };
    const band = dd("band", "Band", bands, "set_band", "band");
    const mode = dd("mode", "Mode", c.modes, "set_mode", "mode");
    const line = el(`<div class="row remote-bmf-row"></div>`);
    line.append(band.w, mode.w);
    host.append(line);
    bandBox.closest(".block").before(host.closest(".block"));             // where the band block was
    // Squelch, Tone and REV on one line of fixed height under it (REV inline: Jorge, 10 Dec 2026) (reserved even when empty, so FM does not push the page down), the DG-ID hint after
    const sqLine = el(`<div class="sqltone remote-sq"></div>`);
    host.append(sqLine);
    for (const x of [...modeBox.children].filter((x) => x !== modeRow)) (x.matches(".sqlrow, .tonerow, .revrow") ? sqLine : host).append(x);
    bandBox.closest(".block").hidden = true;
    modeBox.closest(".block").hidden = true;
    parts.push({ update() {
      band.set(bands.includes(S.state.band) ? S.state.band : "");
      if (S.state.mode) mode.set(S.state.mode);
    } });
  }

  function build() {
    abort?.abort(); abort = new AbortController();
    ctx.signal = abort.signal;
    parts = [];
    const c = S.caps;
    // the audio engine survives UI rebuilds (a reconnect rebuilds everything): Listen is only ever switched off by the user
    if (!audio) audio = createAudioPanel({ conn: () => S.conn, info: S.audio, model: c.model.name });
    else audio.setInfo(S.audio, c.model.name);
    $("layout").replaceChildren();
    $("model").textContent = c.model.name;
    $("mock").hidden = !c.mock;
    $("exp").hidden = !c.experimental;
    $("exp").textContent = `EXPERIMENTAL PROFILE: the ${c.model.name} driver was written from its CAT manual and has not been tested on a real radio. Check each function before relying on it.`;

    // VFO area: VFO A (+ signal and TX meters, VFO B as an attached tab), sliding tuning strip (all screens), then labelled blocks:
    // [VFO tools | Tuning step], Band select, Mode
    const vfo = pane("vfo", "", "vfo");
    parts.push(createVfoPanels(vfo, ctx));
    parts.push(createTuningStrip(vfo, ctx));
    const toolRow = el(`<div class="toolrow"></div>`);
    vfo.append(toolRow);
    if (c.features.vfo_b) parts.push(createVfoB(block(toolRow, "VFO tools"), ctx));
    if (remote) {                                                      // speaker, microphone and power in the radio's top line
      view.querySelector(".radiobar > .audbtns")?.remove();                 // from the previous build (a reconnect rebuilds the page)
      const ab = vfo.querySelector(".audbtns");
      if (ab) {
        // power switch beside the speaker and mic: on (teal) = radio on; tap to switch it off (asks first) or to wake it from standby
        const pw = el(`<button class="aud pwr" data-aud="power" aria-pressed="false">${TI.power}</button>`);
        pw.onclick = () => {
          const name = S.caps?.model?.name || "radio";
          if (S.state.connected === true) {
            if (confirm(`Switch the ${name} OFF (standby)?`)) send("power_off", { confirm: true });
          } else {
            sock.send("power_on").then(() => toast(`Power-on sent. The ${name} needs a few seconds to start.`)).catch((e) => toast(e.message));
          }
        };
        ab.append(pw);
        $("ctlbar").before(ab);
      }
    }

    const stepBox = block(toolRow, "Tuning step", "tuning");
    const stepRow = el(`<div class="row steprow"><button class="led" id="dn" aria-label="Step down">&minus;</button><select id="stepsel" aria-label="Tuning step"></select><button class="led" id="up" aria-label="Step up">+</button></div>`);
    stepBox.append(stepRow);
    const baseSteps = S.ui.steps?.length ? S.ui.steps : [100, 1000, 10000];
    const steps = [...new Set([...baseSteps, ...(c.bands.includes("AIR") ? [25000] : [])])].sort((a, b) => a - b);          // 25 kHz: the airband channel step
    if (!steps.includes(ui.step)) ui.step = steps.includes(1000) ? 1000 : steps[0];
    const sel = stepRow.querySelector("#stepsel");
    sel.innerHTML = steps.map((s) => `<option value="${s}">${fmtStep(s)}</option>`).join("");
    sel.value = ui.step;
    sel.onchange = () => ctx.setStep(+sel.value);
    stepRow.querySelector("#up").onclick = () => ctx.tune(ui.step);
    stepRow.querySelector("#dn").onclick = () => ctx.tune(-ui.step);
    parts.push(createTuneButton(stepRow, ctx));                       // TUNE (antenna tuner) right next to the tuning step
    parts.push(createScanButton(stepRow, ctx));                       // SCAN / Stop scan beside TUNE
    parts.push(createMemoryButtons(stepRow, ctx));                    // Memories / Back to VFO beside TUNE
    parts.push(createEqButtons(stepRow, ctx));                        // RX EQ / TX EQ on-off after Memories (settings: Audio tab)
    if (remote) toolRow.prepend(stepBox.closest(".block"));            // phones and tablets: the tuning step first, under the dial strip, then the VFO tools

    const bandBox = block(vfo, "Band select");
    const bands = c.bands.filter((b) => (b !== "2m" || c.features.vhf) && (b !== "70cm" || c.features.uhf));
    const bandRow = el(`<div class="row bandrow"></div>`);
    for (const b of bands) { const x = el(`<button class="led" data-b="${b}">${b}</button>`); x.onclick = () => send("set_band", { band: b }); bandRow.append(x); }
    const setf = el(`<form class="setfreq" id="ff"><label class="blabel" for="fin">Set frequency</label><div class="row"><input id="fin" inputmode="decimal" placeholder="e.g. 14.195 or 14195000" aria-label="Enter a frequency in MHz or Hz"><button>Set</button></div></form>`);
    setf.onsubmit = (e) => {
      e.preventDefault();
      const inp = setf.querySelector("#fin"), v = parseFloat(inp.value.replace(",", "."));
      if (v > 0) tuner.set(v >= 100000 ? Math.round(v) : Math.round(v * 1e6));       // 14195000 = Hz, 14.195 = MHz
      inp.value = "";
    };
    const bandWrap = el(`<div class="bandwrap"></div>`);
    bandWrap.append(bandRow, setf);
    if (c.features.dual_receiver && c.features.vfo_b) {                       // FTDX101: the SUB receiver's frequency box sits right beside the MAIN one
      setf.querySelector("label").textContent = "Set MAIN frequency";
      const subf = el(`<form class="setfreq setsub" id="fsub"><label class="blabel" for="fsubin">Set SUB frequency</label><div class="row"><input id="fsubin" inputmode="decimal" placeholder="e.g. 7.074 or 7074000" aria-label="Enter the SUB receiver frequency in MHz or Hz"><button>Set</button></div></form>`);
      subf.onsubmit = (e) => {
        e.preventDefault();
        const inp = subf.querySelector("#fsubin"), v = parseFloat(inp.value.replace(",", "."));
        if (v > 0) send("set_frequency", { hz: v >= 100000 ? Math.round(v) : Math.round(v * 1e6), vfo: "B" });
        inp.value = "";
      };
      setf.after(subf);
    }
    bandBox.append(bandWrap);

    const modeBox = block(vfo, "Mode");
    const modeRow = el(`<div class="row moderow"></div>`);
    for (const m of c.modes) { const x = el(`<button class="led" data-m="${m}">${m}</button>`); x.onclick = () => send("set_mode", { mode: m }); modeRow.append(x); }
    modeBox.append(modeRow);
    parts.push(createDgHint(modeBox, ctx));
    parts.push(createSquelch(modeBox, ctx));
    parts.push(createToneMode(modeBox, ctx));
    parts.push(createReverse(modeBox, ctx));

    // Recorder (under Mode): REC / Play / Send (voice keyer) / the last five recordings
    if (S.audio?.available && S.state.rec) parts.push(createRecBar(block(vfo, "Recorder"), ctx));
    if (remote) {                                                      // phones and tablets: Band and Mode as two lists, VFO tools as on Radio Remote
      compactBandMode(vfo, bands, bandBox, modeBox, modeRow);
      qthVfoTools(c);
      const mem = view.querySelector("[data-mem]");
      if (mem) mem.textContent = "Mem";
    }
    if (remoteWide()) {                                                // tablets: the display and dial strip in one group, the controls in another
      const main = el(`<div class="rt-main"></div>`), side = el(`<div class="rt-side"></div>`);      // (remote.css: one column in portrait, side by side in landscape)
      const kids = [...vfo.children];
      main.append(...kids.filter((k) => k.matches(".vfopanels, .wf-space, .strip")));
      side.append(...kids.filter((k) => !k.matches(".vfopanels, .wf-space, .strip")));
      vfo.append(main, side);
      for (const b of side.querySelectorAll(".toolrow > .block:not(.tuning)")) b.classList.add("remote-vfot");
      for (const b of side.querySelectorAll(":scope > .block")) if (b.querySelector(":scope > .blabel")?.textContent.trim() === "Recorder") b.classList.add("remote-rec");
    }


    // PTT
    const pp = pane("ptt", "", "pttpane");
    parts.push(createPtt(pp, ctx));

    // Levels
    const lp = pane("levels", "Levels");
    parts.push(createLevels(lp, ctx));

    // Filters / DSP
    const fp = pane("filters", "Filters & DSP");
    parts.push(createFilters(fp, ctx));

    // Audio
    const ap = pane("audio", "");
    audio.mount(ap);
    parts.push({ update: () => audio.update(S.state) });
    parts.push(createEqualizer(ap, ctx));                              // the 8-band equalizers, under the audio controls

    // The digital screens: FreeDV (when the RADE library is installed, or can be installed from its button; docs/freedv.md), FT8/FT4 (docs/ft8.md) and SSTV (docs/sstv.md). On phones and
    // tablets they share the Digital tab; on a wide desktop layout FreeDV is a card of the radio page and FT8/FT4 and SSTV have a button in the bar above.
    const fdOk = !!(S.audio?.freedv?.show ?? S.audio?.freedv?.available);
    const fxOk = !!S.audio?.ftx?.available;
    const svOk = !!S.audio?.sstv?.available;
    const cwOk = !!S.audio?.cw?.available;
    const rtOk = !!S.audio?.rtty?.available;
    const j8Ok = !!S.audio?.js8?.available;
    const screens = [fdOk && "freedv", fxOk && "ftx", svOk && "sstv", cwOk && "cw", rtOk && "rtty", j8Ok && "js8"].filter(Boolean);
    const tabs = remote ? TABS.filter(([k]) => k === "radio") : [...TABS];     // phones and tablets: Radio, Digital and Settings (Filters, Audio & Levels inside it)
    const menuOk = !!S.caps?.features?.menu;                           // the radio's menu: a tab on the old wide page, an entry in Settings on the remote layout
    $("layout").classList.toggle("has-fd", fdOk);
    if (fdOk) parts.push(createFreeDV(pane("freedv", ""), ctx));
    if (fxOk) parts.push(createFtx(pane("ftx", ""), ctx));
    if (svOk) parts.push(createSstv(pane("sstv", ""), ctx));
    if (cwOk) parts.push(createCw(pane("cw", ""), ctx));
    if (rtOk) parts.push(createRtty(pane("rtty", ""), ctx));
    if (j8Ok) parts.push(createJs8(pane("js8", ""), ctx));
    helpTips(view);                                                   // the digital screens' help text behind (i) keys
    if (menuOk) parts.push(createMenu(pane("menu", ""), ctx));
    const sw = screens.length ? pane("digsw", "", "digsw") : null;
    if (screens.length) tabs.push(["digital", "Digital"]);            // the Digital tab (phones; hidden on tablets and computers, see go)
    // tablets (Jorge, 10 Dec 2026: "on tablets move the digital tabs for the botton nav bar, removing single digital tab"): each digital
    // screen is a button of its own in the bottom bar, between Radio and Settings; go() shows them only on a tablet that is not the desktop
    if (remote) for (const k of screens) tabs.push(["dig:" + k, DIGITAL[k][0]]);
    // wide computers (Jorge, 10 Dec 2026: "also make a tab for dx cluster"): the DX cluster's spots in the right-hand column
    // (Jorge, 10 Dec 2026: "move dxcluster tab to between radio and freedv")
    if (remote) tabs.splice(tabs.findIndex(([k]) => k === "radio") + 1, 0, ["dig:dx", "DX Cluster"]);
    if (remote) {                                                       // phones and tablets: the top bar's buttons live in a Settings tab
      const sp = pane("settings", "", "remote-settings");
      const SUBS = [["general", "General"], ["filters", "Filters"], ["audio", "Audio & Levels"]];
      const sw = el(`<div class="row remote-subs" role="group" aria-label="Settings section"></div>`);
      const pick = (k) => {
        ui.sub = k; view.dataset.sub = k;
        sw.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.s === k));
      };
      for (const [k, label] of SUBS) { const b = el(`<button type="button" data-s="${k}">${label}</button>`); b.onclick = () => { pick(k); if (ui.tab !== "settings") go("settings"); }; sw.append(b); }
      if (menuOk) {                                                     // the radio's menu (EX settings): opened from Settings, Back returns here
        const b = el(`<button type="button" data-s="menu" title="The radio's menu">Radio menu</button>`);
        sw.append(b);
        // the menu page keeps the Settings section switch on top (Radio menu lit; remote.css shows the Settings pane there with only the
        // switch) and has a "Radio menu" title like "Filters & DSP": as Radio Remote's Settings sections (Jorge, 10 Dec 2026), in place of
        // a "Back to Settings" button
        b.onclick = () => { ui.sub = "menu"; view.dataset.sub = "menu"; sw.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b)); go("menu"); };
        view.querySelector('[data-pane=menu]')?.prepend(el(`<h2>Radio menu</h2>`));
      }
      // wide computers: Settings is a pop-up window; Close (or Esc, or a click beside it) goes back
      const closeSet = () => { const [t, d] = ui.back || ["radio", ""]; ui.go?.(t, d); };
      const xb = el(`<button type="button" class="led setclose" title="Close Settings (Esc)">Close</button>`);
      xb.onclick = () => { closeSet(); };
      sw.append(xb);
      if (!view.querySelector(".setback")) view.append(el(`<div class="setback" aria-hidden="true"></div>`));
      view.querySelector(".setback").onclick = () => { closeSet(); };
      document.addEventListener("keydown", (e) => { if (e.key === "Escape" && view.dataset.modal && !document.querySelector("dialog[open], .sheet:not([hidden])")) closeSet(); }, { signal: ctx.signal });
      sp.append(sw, topbar);
      $("layout").prepend(sp);                                           // the Settings sections come first in the page, so Filters / Audio & Levels sit under the switch
      pick(ui.tab === "menu" ? "menu" : ui.sub && ui.sub !== "menu" ? ui.sub : "general");
      tabs.push(["settings", "Settings"]);
    }
    if (menuOk) tabs.push(["menu", "Menu"]);                         // on the remote layout its tab button is hidden (see .tabs below); Settings opens it
    if (!screens.includes(ui.dig)) ui.dig = screens.includes(pref.get("digital", "")) ? pref.get("digital", "") : screens[0] || "";
    if (!tabs.some(([k]) => k === ui.tab || (ui.tab === "digital" && k.startsWith("dig:")))) ui.tab = "radio";

    // Tab bar. A screen is a tab, or (Digital) one of the digital screens; entering and leaving a digital screen retunes the radio: the old screen puts things back before the new one takes over.
    const nav = view.querySelector(".tabs");
    const screenOf = (tab, dig) => (tab === "digital" ? dig : tab);
    const radioBands = () => { const b = bandOfMhz((S.state.frequency || 0) / 1e6); return b ? [b] : []; };
    // a click on a spot (map or list): the radio to its frequency, and to its mode when the spot names one this radio has
    const onSpot = (sp) => {
      if (S.user.role === "viewer") { toast("Viewers cannot tune the radio"); return; }
      const m = sp.mode === "CW" ? "CW-U" : sp.mode === "SSB" ? (sp.mhz < 10 ? "LSB" : "USB") : ["FT8", "FT4", "RTTY", "PSK", "JS8"].includes(sp.mode) ? "DATA-U" : "";
      send("set_frequency", { hz: Math.round(sp.mhz * 1e6) });
      if (m && (S.caps.modes || []).includes(m) && S.state.mode !== m) send("set_mode", { mode: m });
      toast(`${sp.dx}: ${sp.mhz} MHz${m ? " " + m : ""}`);
    };
    const liveShow = (mapOn, dxOn) => {
      live.spots ??= createSpots();
      const idle = view.querySelector("[data-pane=digidle]"), dxp = view.querySelector("[data-pane=dxc]");
      if (mapOn && idle) {
        if (!live.mapEl) {
          live.mapEl = el(`<div class="lmwrap"><div class="lm-bar"></div><div class="lm-box"></div></div>`);
          live.mapP = ensureLeaflet().then(() => {
            live.map = createLiveMap(live.mapEl.querySelector(".lm-bar"), live.mapEl.querySelector(".lm-box"), { spots: live.spots, radioBands, onSpot });
          }).catch((e) => { live.mapEl.querySelector(".lm-box").textContent = e.message; });
        }
        if (live.mapEl.parentElement !== idle) idle.replaceChildren(live.mapEl);
        live.mapP.then(() => { if (view.dataset.tab === "radio" && !view.dataset.side) { live.map?.show(); live.map?.invalidate(); } });
      } else live.map?.hide();
      if (dxOn && dxp) {
        if (!live.dxEl) {
          live.dxEl = el(`<div class="dxwrap"></div>`); live.dx = createClusterView(live.dxEl, { spots: live.spots, radioBands, onSpot });
          // own / custom cluster (Jorge, 10 Dec 2026): admins open its settings from here (Admin > Config > DX cluster)
          if (S.user.role === "admin") {
            const gear = el(`<button type="button" class="led dx-settings" title="Cluster server, login callsign and commands">Cluster settings</button>`);
            gear.onclick = () => { openSheet(root, { user: S.user, tab: "config", sock }); setTimeout(() => document.getElementById("cfg-dx")?.scrollIntoView({ block: "center" }), 600); };
            (live.dxEl.querySelector(".dx-bar") || live.dxEl).append(gear);
          }
        }
        if (live.dxEl.parentElement !== dxp) dxp.replaceChildren(live.dxEl);
        live.dx.show();
      } else live.dx?.hide();
    };
    const go = (tab, dig = ui.dig) => {
      // wide computers: Settings is a pop-up over the screen it was opened from, so opening it leaves that screen as it is (no retune,
      // the digital mode keeps its state) and closing it counts as leaving that screen, not Settings
      const wideNow = isDesk() && document.documentElement.hasAttribute("data-desk2"), pop = (t) => t === "settings" || t === "menu";
      const under = wideNow && pop(ui.tab) && ui.back ? ui.back : [ui.tab, ui.dig];
      const from = screenOf(under[0], under[1]), to = wideNow && pop(tab) ? from : screenOf(tab, dig);
      // Leaving a digital screen for another digital one switches the old mode off (they share the radio and the audio). Leaving it for the Radio tab or the Menu does not: a running mode
      // keeps running and the operator switches it off on its own screen.
      if (from !== to) ui.hooks = (ui.hooks || Promise.resolve()).then(async () => {
        const kept = await ctx[DIGITAL[from]?.[1]]?.(false, !DIGITAL[to]);
        // a mode left running from the Radio tab (say FT8, then Radio, then JS8) is switched off too: two modes on at once share the
        // radio's audio and the first one decodes nothing (seen on the Pi, 10 Dec 2026). For a mode that is not running this does nothing.
        if (DIGITAL[to]) for (const k of Object.keys(DIGITAL)) if (k !== from && k !== to) await ctx[DIGITAL[k][1]]?.(false);
        await ctx[DIGITAL[to]?.[1]]?.(true);
        if (kept && !DIGITAL[to]) toast(`${DIGITAL[from][0]} is still running. Switch it off on its own screen when you are done.`);
      });
      ui.tab = tab; ui.dig = dig;
      if (dig && DIGITAL[dig]) pref.set("digital", dig);
      // computers: no Digital tab. The digital switch sits at the top of the Radio tab; picking a screen shows it in the radio's place
      // (the same as entering the Digital tab, with the same retune) and "Radio" in the switch, or the Radio tab, comes back.
      const desk = isDesk();
      const two = desk && document.documentElement.hasAttribute("data-desk2");      // wide computers: radio left, digital screen right
      // wide computers (data-desk2, Jorge 10 Dec 2026: "the screen for the 991a ... and a screen for the digital modes at the right"):
      // the radio stays on the left whatever the screen; a digital screen opens in the right-hand column (data-side), not in the radio's place
      view.dataset.tab = two && tab === "digital" ? "radio" : tab; view.dataset.dig = dig;
      view.dataset.side = two && tab === "digital" ? dig : "";
      if (remote && tab === "settings" && ui.sub === "menu") view.querySelector('.remote-subs [data-s="general"]')?.click();   // left the Radio menu by the Settings tab
      // tablets, and wide computers (Jorge, 10 Dec 2026: "digital tabbs to the bottom nav bar"): one bar button per digital screen
      const tabNav = document.documentElement.dataset.remote === "tablet" && (!desk || two);
      view.classList.toggle("tabnav", tabNav);
      nav.querySelectorAll("button").forEach((x) => {
        if (x.dataset.t === "digital") x.hidden = desk || tabNav;
        if (x.dataset.t.startsWith("dig:")) x.hidden = !tabNav;
        if (x.dataset.t === "dig:dx") x.hidden = !two;                    // the DX Cluster key: wide computers only
        x.classList.toggle("active", x.dataset.t === tab || (tab === "digital" && x.dataset.t === `dig:${dig}`) || (remote && tab === "menu" && x.dataset.t === "settings") || (desk && !two && tab === "digital" && x.dataset.t === "radio"));
      });
      // wide computers: Settings (and the radio's menu) open as a pop-up window over the page (Jorge, 10 Dec 2026: "on settings, make it
      // like a pop up modal, because it is too large on desktop mode"); closing it goes back to the screen it was opened from
      if (tab !== "settings" && tab !== "menu") ui.back = [tab, dig];
      view.dataset.modal = two && (tab === "settings" || tab === "menu") ? "settings" : "";
      liveShow(two && view.dataset.tab === "radio" && !view.dataset.side, two && view.dataset.side === "dx");
      view.querySelectorAll(".digsw button, .digbar button").forEach((x) => x.classList.toggle("active", x.dataset.d === (tab === "digital" ? dig : desk ? "" : dig)));
      for (const [id, key] of [["ftxgo", "ftx"], ["sstvgo", "sstv"], ["cwgo", "cw"], ["rttygo", "rtty"], ["js8go", "js8"]]) {                 // the desktop layout's buttons
        const b = $(id), on = tab === "digital" && dig === key;
        b.textContent = on ? "Back to radio" : DIGITAL[key][0]; b.classList.toggle("active", on);
      }
    };
    nav.replaceChildren(...tabs.map(([k, label]) => {
      const b = el(`<button data-t="${k}">${label}</button>`);
      if (remote && k === "menu") b.hidden = true;
      // wide computers: the lit digital key closes the right-hand column again
      b.onclick = () => (k.startsWith("dig:") ? (view.dataset.side === k.slice(4) ? go("radio") : go("digital", k.slice(4))) : go(k));
      return b;
    }));
    // the same switch twice: a thin row at the top of the Digital tab on phones, and in the radio bar (beside the radio's name) on tablets and computers; the stylesheet shows the right one
    const swButtons = () => screens.map((k) => {
      const b = el(`<button type="button" class="led" data-d="${k}">${DIGITAL[k][0]}</button>`);
      // wide computers: the open screen's key closes the right-hand column again
      b.onclick = () => (view.dataset.side === k ? go("radio") : go("digital", k));
      return b;
    });
    sw?.append(...swButtons());
    if (sw) {                                                           // computers: leave the digital screen, keep the radio
      const off = el(`<button type="button" class="led deskonly" data-d="" title="Back to the radio">Radio</button>`);
      off.onclick = () => go("radio");
      sw.prepend(off);
    }
    if (sw) {                                                           // wide computers: the right-hand column when no digital screen is open
      const idle = pane("digidle", "", "digidle");
      idle.innerHTML = `<h3 class="blabel">Digital modes</h3><p>Pick a mode in the bar at the bottom: its screen opens here, with the radio still on the left.</p><p class="dim">Click the lit mode again to close it.</p>`;
    }
    if (remote) pane("dxc", "", "dxc");                                  // wide computers: the DX Cluster list (see liveShow)
    $("digbar").replaceChildren(...swButtons());
    $("digbar").hidden = !screens.length;
    for (const [id, key, ok] of [["ftxgo", "ftx", fxOk], ["sstvgo", "sstv", svOk], ["cwgo", "cw", cwOk], ["rttygo", "rtty", rtOk], ["js8go", "js8", j8Ok]]) {
      $(id).hidden = !ok;
      $(id).onclick = () => { if (ui.tab === "digital" && ui.dig === key) go("radio"); else go("digital", key); };
    }
    $("menugo").hidden = !menuOk || remote;
    $("menugo").onclick = () => { go(ui.tab === "menu" ? "radio" : "menu"); $("menugo").textContent = ui.tab === "menu" ? "Back to radio" : "Menu"; };
    ui.go = go;
    go(ui.tab, ui.dig);

    $("adm").hidden = S.user.role !== "admin";
    $("adm").onclick = () => openSheet(root, { user: S.user, tab: "users", sock });
    $("acct").onclick = () => openSheet(root, { user: S.user, tab: "account", sock });

    // Power off (admin, only when the radio profile supports it)
    const pb = $("pwr");
    pb.hidden = !(c.features.power_off_cat && S.user.role === "admin") || remote;     // phones and tablets: the power switch is in the radio's top line
    if (remote) {                                                       // phones and tablets: this radio's name over the Settings buttons; as Radio Remote,
      $("adm").hidden = true;                                           // no separate Admin button: Account opens the same window with the admin tabs
      topbar.querySelector(".brand").textContent = `${c.model.name} · remote`;
    }
    pb.onclick = () => { if (confirm("Switch the radio OFF? It cannot be switched on again from here.")) send("power_off", { confirm: true }); };

    // Keyboard: arrows tune (when no form control has focus), PageUp/PageDown = x10
    window.addEventListener("keydown", (e) => {
      if (ui.pttLock) return;                                      // the screen is locked
      if (/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName) || document.activeElement?.closest?.(".dial")) return;
      const k = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 10, PageDown: -10 }[e.key];
      if (k) { e.preventDefault(); ctx.tune(k * ui.step); }
    }, { signal: abort.signal });

    repaint();
  }
  // phones and tablets: turning a phone or resizing past the tablet width rebuilds the page for the new size
  if (remote) addEventListener("rr-remote-layout", () => { if (S.caps && view.isConnected) build(); });
  if (remote) addEventListener("rr-desk", () => { if (S.caps && view.isConnected && ui.go) ui.go(ui.tab, ui.dig); });     // across 1100 px: the same screens, only where the digital one is shown

  // --- chrome buttons
  $("logout").onclick = onLogout;
  $("reload").onclick = () => location.reload();
  $("help").onclick = () => window.open("/docs/", "_blank", "noopener");
  $("poweron").onclick = () => { sock.send("power_on").then(() => toast("Power-on sent. The radio needs a few seconds to start.")).catch((e) => toast(e.message)); };
  $("full").onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.().catch(() => {}));
  $("wake").onclick = async () => {
    const b = $("wake");
    try {
      if (wake) { await wake.release(); wake = null; b.setAttribute("aria-pressed", "false"); b.classList.remove("on"); }
      else { wake = await navigator.wakeLock.request("screen"); b.setAttribute("aria-pressed", "true"); b.classList.add("on"); wake.addEventListener("release", () => { wake = null; b.classList.remove("on"); }); }
    } catch { toast("Keep-awake is not available in this browser"); }
  };
  if (!("wakeLock" in navigator)) $("wake").hidden = true;
  if (!document.documentElement.requestFullscreen) $("full").hidden = true;

  const sock = new RadioSocket({
    onStatus: (up) => { if (!up) { const d = $("dot"); d.className = "dot warn"; d.title = d.ariaLabel = "Reconnecting…"; } },
    onAuthLost,
    onKicked: (why) => { const d = $("dot"); d.className = "dot bad"; d.title = d.ariaLabel = why || "Disconnected by administrator"; toast(d.title); view.classList.add("is-offline"); },
    onMessage: (m) => {
      if (m.t === "scope") { ctx.fsEvent?.(m); return; }               // receive audio rows for the filter scale (tablets), ten a second
      if (m.t === "hello") {
        if (m.build && window.__loadedBuild && m.build !== window.__loadedBuild) $("updbar").hidden = false;   // an update was installed under this open page
        Object.assign(S, { caps: m.caps, user: m.user, safety: m.safety, state: m.state, ui: m.ui, audio: m.audio, conn: m.conn, lease: m.lease });
        build();
        audio.resume();                                   // reconnected: bring the audio back if Listen is on
        checkNewVersion();
      } else if (m.t === "lease") {
        S.lease = m.d;
        paintLease();
      } else if (m.t === "lease_request" || m.t === "lease_taken" || m.t === "lease_denied") {
        /* control is always on: nothing to ask or tell */
      } else if (m.t === "safety") {
        S.safety = { ...S.safety, ...m.d };                  // the administrator switched transmitting on or off
        build();
      } else if (m.t === "js8") {
        ctx.js8Event?.(m);
      } else if (m.t === "menu") {
        if (m.k === "preset") toast(`Radio menu set for the app: ${m.changed.join(", ")}`);
        ctx.menuEvent?.(m);
      } else if (m.t === "rtty") {
        ctx.rttyEvent?.(m);
      } else if (m.t === "ftx") {
        ctx.ftxEvent?.(m);
        if (m.k === "logged" || m.k === "uploaded") for (const f of ctx.qsoListeners || []) f(m);        // the CW and RTTY screens show the same log
      } else if (m.t === "cw") {
        ctx.cwEvent?.(m);
      } else if (m.t === "sstv") {
        ctx.sstvEvent?.(m);
      } else if (m.t === "patch" || m.t === "meters") {
        Object.assign(S.state, m.d);
        repaint();
      }
    },
  });
  ctx.sock = sock;
  const closeSock = sock.close.bind(sock);
  sock.close = () => { audio?.stop(); closeSock(); };     // signing out / losing the session ends the audio too
  return sock;
}
