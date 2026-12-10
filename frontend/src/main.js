import { api, setCsrf, RadioSocket } from "./api.js";
import { applySkin } from "./skin.js";
import { renderLogin } from "./pages/login.js";
import { renderRadio } from "./pages/radio.js";
import { ddSelect } from "./components/ddselect.js";

const root = document.getElementById("app");

// Screens narrower than 1100 px (phones and tablets) get the page of Radio Remote's remote.html: <html data-remote="phone"> (narrower than
// 700 px, or shorter than 500 px) or data-remote="tablet", with the tab bar. remote.css styles it; radio.js builds its layout.
// Wider screens keep this app's own page: the tabs (Radio / Filters / Audio & Levels / Digital / Menu) at 700 px and up, or the old
// all-in-one page with "?device=desktop" (remembered; "?device=auto" resets it). Crossing 1100 px reloads the page; a phone turned
// on its side or a tablet-size change rebuilds it (radio.js listens for "rr-remote-layout").
const REMOTE_MAX = 1100, TABLET_PX = 700, TABLET_MIN_H = 500;
const DESK_MIN = 900;
const DESK2_MIN = 1400;              // a computer at least this wide: the radio on the left and the digital screen on the right, both at once (Jorge, 10 Dec 2026)                // a computer (mouse) at least this wide: digital screens on the Radio tab, the page centred (Jorge uses ~1030 px windows)
const html = document.documentElement;
const isRemote = () => true;      // Jorge, 9 Dec 2026: the tablet layout on wide screens too (this app is the one radio, as Radio Remote's remote page); REMOTE_MAX is no longer used
const startedRemote = isRemote();
function setDevice() {
  if (isRemote() !== startedRemote) { location.reload(); return; }
  if (startedRemote) {
    const wideLayout = window.innerWidth >= TABLET_PX;
    const profile = wideLayout && window.innerHeight >= TABLET_MIN_H ? "tablet" : "phone";
    const changed = profile !== html.dataset.remote || wideLayout !== html.hasAttribute("data-tablet");
    html.toggleAttribute("data-tablet", wideLayout);
    html.toggleAttribute("data-tabbed", true);
    html.dataset.remote = profile;
    // computers (Jorge, 9 Dec 2026): the tablet page as a centred block of tablet size, with the digital screens on the Radio tab
    const desk = profile === "tablet" && window.innerWidth >= DESK_MIN && matchMedia("(hover: hover) and (pointer: fine)").matches;     // a mouse: a tablet on its side keeps its Digital tab
    const desk2 = desk && window.innerWidth >= DESK2_MIN;
    const deskChanged = desk !== html.hasAttribute("data-desk") || desk2 !== html.hasAttribute("data-desk2");
    html.toggleAttribute("data-desk", desk);
    html.toggleAttribute("data-desk2", desk2);
    if (changed && root.firstChild) dispatchEvent(new CustomEvent("rr-remote-layout"));
    else if (deskChanged && root.firstChild) dispatchEvent(new CustomEvent("rr-desk"));
    return;
  }
  let forced = "";
  try {
    const q = new URLSearchParams(location.search).get("device");
    if (q === "tablet" || q === "desktop") localStorage.setItem("rr.device", q);
    else if (q === "auto") localStorage.removeItem("rr.device");
    forced = localStorage.getItem("rr.device") || "";
  } catch { /* storage unavailable */ }
  const tablet = forced ? forced === "tablet" : true;
  html.toggleAttribute("data-tablet", tablet && window.innerWidth >= 700);
  html.toggleAttribute("data-tabbed", window.innerWidth < 700 || tablet);      // tabs, or the all-in-one desktop page (?device=desktop)
}
setDevice();
applySkin();
let resizeT = 0;
addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(() => { setDevice(); fitScreens(); }, 150); });

// Phones and tablets (from Radio Remote's remote.js): the tab bar sits at the very bottom and the PTT right above it (remote.css:
// --tabs-h is the tab bar's height, --ptt-h the PTT's, 0 on a tab without it). Measured after every tap, tab change and resize.
function fitScreens() {
  if (!startedRemote) return;
  const ptt = document.querySelector("[data-pane=ptt]"), tabs = document.querySelector(".tabs");
  html.style.setProperty("--tabs-h", `${tabs?.offsetHeight || 0}px`);
  const lay = document.getElementById("layout");
  if (lay) html.style.setProperty("--layout-top", `${Math.round(lay.getBoundingClientRect().top + window.scrollY)}px`);
  html.style.setProperty("--ptt-h", `${ptt && getComputedStyle(ptt).display !== "none" ? ptt.offsetHeight : 0}px`);
  const dsw = document.querySelector("[data-pane=digsw]");                 // computers: the digital switch above the radio
  html.style.setProperty("--digsw-h", `${dsw && getComputedStyle(dsw).display !== "none" ? dsw.offsetHeight + 8 : 0}px`);
}
// Every drop-down works like Radio Remote's (ddselect.js): a button, the list opening right under it as wide as the button, the chosen
// entry outlined. A box is changed over the first time it is on screen; the <select> stays inside, hidden, and keeps doing the work.
let ddQueued = false;
function autoSelects() {
  ddQueued = false;
  for (const sel of document.querySelectorAll("select:not([data-dd])")) {
    if (sel.closest(".remote-dd") || !sel.offsetParent || sel.multiple || sel.size > 1) continue;
    sel.dataset.dd = "1";
    const cs = getComputedStyle(sel), par = sel.parentElement, pcs = getComputedStyle(par);
    const w = sel.offsetWidth, h = sel.offsetHeight;
    const fills = Math.abs(w - (par.clientWidth - parseFloat(pcs.paddingLeft) - parseFloat(pcs.paddingRight))) < 3;
    const keep = ["flex", "grid-column", "grid-row", "order", "align-self", "justify-self"].map((k) => [k, cs.getPropertyValue(k)]);
    const { el } = ddSelect(sel, "");
    el.classList.add("remote-dd-auto");
    if (w < 70) el.classList.add("remote-dd-narrow");
    if (sel.id) el.dataset.for = sel.id;
    for (const [k, v] of keep) el.style.setProperty(k, v);
    if (fills || pcs.display.includes("grid") || pcs.flexDirection === "column") el.style.setProperty("width", "100%");
    else el.style.setProperty("width", `${w}px`);
    el.style.setProperty("--dd-h", `${Math.max(h, 26)}px`);
  }
}
if (startedRemote) {
  addEventListener("click", () => requestAnimationFrame(fitScreens), true);
  const queueSelects = () => { if (!ddQueued) { ddQueued = true; requestAnimationFrame(autoSelects); } };
  new MutationObserver(queueSelects).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-tab", "data-dig", "data-side", "data-sub", "hidden", "class"] });
  addEventListener("click", queueSelects, true);
  new MutationObserver(() => requestAnimationFrame(fitScreens)).observe(root, { subtree: true, attributes: true, attributeFilter: ["data-tab", "data-dig", "data-side", "data-sub", "hidden"] });
  new ResizeObserver(() => requestAnimationFrame(fitScreens)).observe(document.body);
}
let socket = null;

async function boot() {
  socket?.close(); socket = null;
  const st = await api("/api/status");
  window.__loadedBuild ??= st.build;            // remember which release this page was loaded from
  if (st.setup_required) return renderLogin(root, true, boot);
  try {
    const me = await api("/api/me");
    setCsrf(me.csrf);
    socket = renderRadio(root, { onLogout: async () => { await api("/api/logout", "POST"); boot(); }, onAuthLost: boot });
  } catch {
    renderLogin(root, false, boot);
  }
}
boot();

// Installable PWA: app-shell cache only (never API/WebSocket). Needs HTTPS or localhost; ignored otherwise.
if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("/sw.js").catch(() => { /* optional */ });
}
