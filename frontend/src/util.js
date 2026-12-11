export const el = (html) => {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
};
export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const fmtStep = (s) => (s >= 1000 ? `${s / 1000} kHz` : `${s} Hz`);
export const buzz = (ms = 4) => { try { navigator.vibrate?.(ms); } catch { /* unsupported */ } };

// Frequency -> "14.200.000" parts (9 digits: 100 MHz .. 1 Hz)
export function digitsOf(hz) {
  return String(Math.max(0, Math.round(hz))).padStart(9, "0").split("").map(Number);
}

// QRZ.com lookup of a callsign. A portable or mobile suffix (K1ABC/P, /QRP, /M...) is dropped, and for a prefix form (EA8/DL1ABC) the longer part, the real callsign, is looked up.
const NOT_A_CALL = new Set(["P", "M", "MM", "AM", "QRP", "LH", "A", "B", "T", "R", "J", "AA", "AG", "AE", "KT"]);
export function baseCall(call) {
  const parts = String(call || "").trim().toUpperCase().replace(/[<>]/g, "").split("/").filter((p) => p && !NOT_A_CALL.has(p) && !/^\d$/.test(p));
  return parts.sort((a, b) => b.length - a.length)[0] || "";
}
export const qrzUrl = (call) => { const c = baseCall(call); return /^[A-Z0-9]{3,10}$/.test(c) && /\d/.test(c) && /[A-Z]/.test(c) ? "https://www.qrz.com/db/" + c : ""; };       // a callsign has a digit and a letter

// remembered in this browser only (keys are prefixed "rr.")
export const pref = {
  get: (k, d) => { try { const v = localStorage.getItem("rr." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem("rr." + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};

// Phones and tablets (narrower than 1100 px) take the station look carried over from Radio Remote: the analog arc S-meter, the ALC
// hold, boxed labels in Filters & DSP, the FT-991A A/B key and no x10 switch on the dial strip. Wide screens keep the classic look.
// CSS does the same split with @media (max-width: 1099px); JS asks compactScreen() when it draws or reads a value.
export const COMPACT_MQ = "(max-width: 1099px)";
const compactMq = typeof matchMedia === "function" ? matchMedia(COMPACT_MQ) : null;
export const compactScreen = () => !!compactMq?.matches;
export const onCompactChange = (fn) => compactMq?.addEventListener?.("change", fn);
// The phones-and-tablets page (from Radio Remote's remote page): main.js sets <html data-remote="phone"> or "tablet" below 1100 px.
// Tablets get the station look of Radio Remote: the analog arc S-meter and the strip of filter buttons under the display.
export const qthLook = () => document.documentElement.dataset.remote === "tablet";

// Tablets (not computers, data-desk): a few parts of a digital screen go to another row (Jorge, 10 Dec 2026: TX Power into the top row,
// the "Received" keys into the row above the text...). moves = [[node, put(node)]]; elsewhere each node goes back where it was.
// Placed again when the layout changes (rotation, window size).
export function tabletMoves(moves, signal) {
  const homes = moves.map(([n]) => [n.parentNode, n.nextSibling]);
  const apply = () => {
    const h = document.documentElement, tab = h.dataset.remote === "tablet" && (!h.hasAttribute("data-desk") || h.hasAttribute("data-desk2"));
    moves.forEach(([n, put], i) => {
      if (tab) { put(n); return; }
      const [p, nx] = homes[i];
      p.insertBefore(n, nx && nx.parentNode === p ? nx : null);
    });
  };
  addEventListener("rr-remote-layout", apply, { signal });
  addEventListener("rr-desk", apply, { signal });
  apply();
}
