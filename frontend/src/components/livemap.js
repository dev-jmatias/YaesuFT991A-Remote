// Live map and DX Cluster, copied from Radio Remote's two-radio screen for the wide-computer layout (Jorge, 10 Dec 2026: "bring from
// the other app the same map when on radio mode, with band activity with all the lines on all directions, also make a tab for dx cluster").
//   Map (right-hand column of the Radio screen): who hears whom right now (PSK Reporter's live reception reports, as great-circle lines coloured
//   by band), the DX cluster's spots (a dot on the DX's country, a dashed line from the spotter), the greyline and this station.
//   DX Cluster (bottom nav): the cluster's spot list.
// A click on a spot (on the map or in the list) tunes the radio to it.
// Data: GET /api/livemap and GET /api/dxcluster. Map drawing: Leaflet (/vendor/leaflet, BSD-2, loaded only when the map is first shown),
// tiles from CARTO (OpenStreetMap data). Built for this project; no code or look taken from other ham maps.
import { api } from "../api.js";
import { flagOf } from "./flags.js";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Leaflet is big: loaded the first time the map is shown (wide computers only), never on phones and tablets
let leafletP = null;
export function ensureLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  leafletP ??= new Promise((ok, fail) => {
    const css = Object.assign(document.createElement("link"), { rel: "stylesheet", href: "/vendor/leaflet/leaflet.css" });
    const js = Object.assign(document.createElement("script"), { src: "/vendor/leaflet/leaflet.js" });
    js.addEventListener("load", () => { ok(window.L); });
    js.addEventListener("error", () => { leafletP = null; fail(new Error("the map library did not load")); });
    document.head.append(css, js);
  });
  return leafletP;
}

export const BANDS = [["160m", 1.8, 2], ["80m", 3.5, 4], ["60m", 5.06, 5.45], ["40m", 7, 7.3], ["30m", 10.1, 10.15], ["20m", 14, 14.35], ["17m", 18.068, 18.168],
  ["15m", 21, 21.45], ["12m", 24.89, 24.99], ["10m", 28, 29.7], ["6m", 50, 54], ["2m", 144, 148]];
const HF = BANDS.slice(0, 10).map(([b]) => b);
export const bandOfMhz = (x) => (BANDS.find(([, lo, hi]) => x >= lo && x <= hi) || [""])[0];
// one colour per band, used for the lines, the dots and the band chips in the list
const COLOR = { "160m": "#b07cff", "80m": "#5b8cff", "60m": "#37b6ff", "40m": "#2fd3c6", "30m": "#3ccf6e", "20m": "#c9e04a", "17m": "#ffd23f",
  "15m": "#ffa53a", "12m": "#ff7a45", "10m": "#ff4f6d", "6m": "#ff5cc8", "2m": "#e8e8e8" };
const colorOf = (b) => COLOR[b] || "#9aa4b2";
const PREF = "rr.livemap";
const loadPref = () => { try { return JSON.parse(localStorage.getItem(PREF) || "{}"); } catch { return {}; } };
const savePref = (p) => { try { localStorage.setItem(PREF, JSON.stringify(p)); } catch { /* not remembered */ } };

// ---- geometry
const rad = Math.PI / 180;
// points along the great circle from a to b ([lat, lon]), cut where it crosses the date line (so Leaflet does not draw across the map)
function greatCircle(a, b, n = 48) {
  const [la1, lo1, la2, lo2] = [a[0] * rad, a[1] * rad, b[0] * rad, b[1] * rad];
  const d = 2 * Math.asin(Math.sqrt(Math.sin((la2 - la1) / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin((lo2 - lo1) / 2) ** 2));
  if (!(d > 1e-6)) return [[a, b]];
  const segs = [[]];
  let prev = null;
  for (let i = 0; i <= n; i++) {
    const f = i / n, A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
    const x = A * Math.cos(la1) * Math.cos(lo1) + B * Math.cos(la2) * Math.cos(lo2);
    const y = A * Math.cos(la1) * Math.sin(lo1) + B * Math.cos(la2) * Math.sin(lo2);
    const z = A * Math.sin(la1) + B * Math.sin(la2);
    const p = [Math.atan2(z, Math.hypot(x, y)) / rad, Math.atan2(y, x) / rad];
    if (prev && Math.abs(p[1] - prev[1]) > 180) segs.push([]);
    segs[segs.length - 1].push(p);
    prev = p;
  }
  return segs;
}
// Maidenhead locator (4 or 6 characters) -> [lat, lon] of the square's centre (as the Pi's grid_to_latlon)
export function gridToLL(loc) {
  const g = String(loc || "").trim().toUpperCase();
  if (!/^[A-R]{2}[0-9]{2}([A-X]{2})?/.test(g)) return null;
  let lon = (g.charCodeAt(0) - 65) * 20 - 180 + Number(g[2]) * 2, lat = (g.charCodeAt(1) - 65) * 10 - 90 + Number(g[3]);
  if (/^[A-X]{2}$/.test(g.slice(4, 6))) { lon += (g.charCodeAt(4) - 65) * (2 / 24) + 1 / 24; lat += (g.charCodeAt(5) - 65) / 24 + 1 / 48; } else { lon += 1; lat += 0.5; }
  return [lat, lon];
}
// short path from a to b: distance (km) and the bearing to turn to (degrees from north)
export function pathInfo(a, b) {
  const [la1, lo1, la2, lo2] = [a[0] * rad, a[1] * rad, b[0] * rad, b[1] * rad];
  const km = 2 * 6371 * Math.asin(Math.sqrt(Math.sin((la2 - la1) / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin((lo2 - lo1) / 2) ** 2));
  const brg = (Math.atan2(Math.sin(lo2 - lo1) * Math.cos(la2), Math.cos(la1) * Math.sin(la2) - Math.sin(la1) * Math.cos(la2) * Math.cos(lo2 - lo1)) / rad + 360) % 360;
  return { km, brg, lp: (brg + 180) % 360, lpKm: 40030 - km };
}
// the great circle from a to b as one unbroken line (longitudes run on past ±180), to draw it and fit the map to it
export const unwrapped = (a, b, n) => {
  const out = [];
  for (const p of greatCircle(a, b, n).flat()) {
    let lon = p[1];
    const ref = out.length ? out[out.length - 1][1] : a[1];
    while (lon - ref > 180) lon -= 360;
    while (lon - ref < -180) lon += 360;
    out.push([p[0], lon]);
  }
  return out;
};
// A path to draw with a moving dot: ONE unbroken line (its longitudes run on past ±180 rather than jumping across the map, which left
// gaps and cut lines at the map's edge), with more points on longer paths so the curve stays smooth, and kept off the poles (the map
// stops at 85°: a line over the pole would shoot off the top).
export const flowLine = (a, b) => {
  const km = pathInfo(a, b).km;
  return [unwrapped(a, b, Math.max(12, Math.min(160, Math.ceil(km / 150)))).map(([la, lo]) => [Math.max(-84, Math.min(84, la)), lo])];
};
// mark the tiles on either side of the 180° meridian (see .rr-seam-l / .rr-seam-r in dual.css): no dark line where the world repeats
export const seamTiles = (layer) => layer.on("tileload", (e) => {
  const n = 2 ** e.coords.z, x = ((e.coords.x % n) + n) % n;
  e.tile.classList.toggle("rr-seam-l", x === 0);
  e.tile.classList.toggle("rr-seam-r", x === n - 1);
});
// The moving-path canvas covers the whole map. On a big screen at retina sharpness it was 15 million pixels or more, and the browser
// then keeps it in square tiles: in the centred view one tile (Korea and Japan) was not wiped between frames, so every moving dot left
// a trail of beads there until the map was dragged. Now the canvas stays under about 6 million pixels and is wiped by resetting it,
// which makes the browser redraw all of it.
export const sizeCanvas = (cv, size) => {
  const s = Math.min(window.devicePixelRatio || 1, Math.sqrt(6e6 / Math.max(1, size.x * size.y)));
  const w = Math.round(size.x * s), h = Math.round(size.y * s);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  cv.style.width = size.x + "px"; cv.style.height = size.y + "px";
  cv._scale = w / Math.max(1, size.x);
};
export const wipeCanvas = (cv, cx) => {
  cv.width = cv.width;                                                  // a reset, not clearRect: the whole canvas is new each frame
  const s = cv._scale || 1;
  cx.setTransform(s, 0, 0, s, 0, 0);
};
// draw paths ({segs: [{pts}], color, op}) as one stroke per colour and opacity step (op rounded to 0.1)
export const strokeGroups = (cx, paths, alpha, width) => {
  const groups = new Map();
  for (const f of paths) {
    if (f.w) continue;
    const k = f.color + "|" + Math.round(f.op * 10);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  for (const [k, list] of groups) {
    cx.beginPath();
    for (const f of list) for (const g of f.segs) g.pts.forEach((p, i) => (i ? cx.lineTo(p.x, p.y) : cx.moveTo(p.x, p.y)));
    cx.strokeStyle = list[0].color; cx.globalAlpha = (Number(k.split("|")[1]) / 10) * alpha; cx.lineWidth = width; cx.stroke();
  }
};
// the world copies of a line (shifts of 360°) that fall in the view from longitude w to e
export const copiesIn = (seg, w, e) => {
  let lo = Infinity, hi = -Infinity;
  for (const p of seg) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); }
  const out = [];
  for (let k = Math.ceil((w - hi) / 360) * 360; k + lo <= e; k += 360) out.push(k);
  return out;
};
// the night side of the Earth now (the greyline is its edge), as a polygon
function nightPolygon(now = new Date()) {
  const day = (Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - Date.UTC(now.getUTCFullYear(), 0, 0)) / 864e5;
  const decl = -23.44 * Math.cos((360 / 365) * (day + 10) * rad);
  const hours = now.getUTCHours() + now.getUTCMinutes() / 60 + now.getUTCSeconds() / 3600;
  const sunLon = -15 * (hours - 12);
  const t = Math.tan((Math.abs(decl) < 0.1 ? 0.1 : decl) * rad);
  const pts = [];
  for (let lon = -180; lon <= 180; lon += 2) pts.push([Math.atan(-Math.cos((lon - sunLon) * rad) / t) / rad, lon]);
  const pole = decl > 0 ? -90 : 90;                                 // the night side holds the pole the sun is away from
  return [[pole, -180], ...pts, [pole, 180]];
}
// a spot dot sits on the DX's country; spread spots of one country a little so they do not hide each other
const jitter = (ll, key) => {
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return [ll[0] + ((h & 255) / 255 - 0.5) * 2.4, ll[1] + (((h >> 8) & 255) / 255 - 0.5) * 3.2];
};
// this app's Content-Security-Policy has no 'unsafe-inline' for styles: colours go on through the CSSOM (allowed), not in style="" attributes
const paintColours = (root) => { for (const e of root.querySelectorAll("[data-c]")) e.style.setProperty("--c", e.dataset.c); };
const fmtMhz = (m) => Number(m).toFixed(m >= 100 ? 3 : 4).replace(/0$/, "");

// the world copies drawn (worldCopyJump keeps the view on the middle one)
const COPIES = [-360, 0, 360];
const shift = (ll, k) => [ll[0], ll[1] + k];

const CONT = { EU: "Europe", NA: "North America", SA: "South America", AF: "Africa", AS: "Asia", OC: "Oceania", AN: "Antarctica" };

// ---------------------------------------------------------------- shared spot store (map and list read the same data)
function createSpots() {
  let spots = [], status = { status: "off", message: "" }, timer = 0, users = 0;
  const subs = new Set();
  const poll = async () => {
    try {
      const r = await api("/api/dxcluster");
      spots = r.spots || [];
      status = { status: r.status, message: [r.message, r.continent && `spotted from ${CONT[r.continent] || r.continent}`].filter(Boolean).join(" · ") };
    } catch (e) { status = { status: "offline", message: e.message }; }
    for (const f of subs) f(spots, status);
  };
  return {
    subscribe(f) { subs.add(f); f(spots, status); },
    start() { if (users++ === 0) { poll(); timer = setInterval(poll, 15000); } },
    stop() { if (--users <= 0) { users = 0; clearInterval(timer); } },
    refresh: poll,
  };
}

// ---------------------------------------------------------------- the map (Radios view)
export function createLiveMap(bar, box, { spots, radioBands, onSpot }) {
  const L = window.L;
  const pref = { bands: "hf", paths: true, spots: true, mine: false, base: "sat", ...loadPref() };
  bar.innerHTML = `
    <span class="lm-title">Live map</span>
    <select class="lm-bands" aria-label="Bands shown" title="Bands shown">
      <option value="radios">Band of the radio</option><option value="hf">All HF</option>${BANDS.map(([b]) => `<option value="${b}">${b}</option>`).join("")}</select>
    <select class="lm-base" aria-label="Map style" title="Map style"><option value="sat">Satellite</option><option value="black">Black</option></select>
    <label class="lm-chk" title="Live reception reports from PSK Reporter (digital modes): who hears whom"><input type="checkbox" data-k="paths"> Paths</label>
    <label class="lm-chk" title="DX cluster spots"><input type="checkbox" data-k="spots"> Spots</label>
    <label class="lm-chk" title="Only the stations that heard my own signal (my FT8 callsign, any band)"><input type="checkbox" data-k="mine"> Heard me</label>
    <span class="lm-sp"></span><span class="lm-status" role="status"></span><span class="lm-ver" title="Version of the map code running in this page">map v20</span>`;
  const sel = bar.querySelector(".lm-bands");
  sel.value = pref.bands;
  for (const c of bar.querySelectorAll("[data-k]")) c.checked = !!pref[c.dataset.k];
  if (!L) { box.innerHTML = `<p class="dim lm-nomap">The map library did not load.</p>`; return { show() {}, hide() {}, invalidate() {} }; }

  box.classList.add("lm-map");
  // base map: Esri World Imagery (satellite) with Esri's borders and place names on top
  const map = L.map(box, { minZoom: 1, maxZoom: 9, zoomSnap: 0.25, attributionControl: true, preferCanvas: true, worldCopyJump: true, maxBounds: [[-85, -1e5], [85, 1e5]], maxBoundsViscosity: 1 })
    .setView([25, 0], 1.5);
  map.attributionControl.setPrefix(false);
  // two base maps: Esri satellite with borders and place names, or the original black one: our own country outlines on black
  // (Natural Earth, public domain, world.json; loaded the first time it is chosen), nothing else
  const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/";
  const sat = L.layerGroup([
    seamTiles(L.tileLayer(ESRI + "World_Imagery/MapServer/tile/{z}/{y}/{x}", {
      maxZoom: 19, attribution: "Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community · Paths: PSK Reporter · Spots: DX cluster",
    })),
    L.tileLayer(ESRI + "Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19, opacity: 0.7 }),
  ]);
  const black = L.layerGroup([], { attribution: "Map: Natural Earth · Paths: PSK Reporter · Spots: DX cluster" });
  let outlines = null;
  const setBase = (b) => {
    const on = b === "black";
    box.classList.toggle("lm-black", on);
    if (on) {
      map.removeLayer(sat); black.addTo(map);
      if (!outlines) {
        outlines = fetch("/vendor/world.json").then((r) => r.json()).then((geo) => {
          for (const k of COPIES) black.addLayer(L.geoJSON(geo, { interactive: false, coordsToLatLng: (c) => L.latLng(c[1], c[0] + k), style: { color: "#4a5a6c", weight: 0.7, fillColor: "#10161d", fillOpacity: 1 } }));
        }).catch(() => { outlines = null; /* no outline this time: the paths still show */ });
      }
    } else { map.removeLayer(black); sat.addTo(map); }
  };
  const baseSel = bar.querySelector(".lm-base");
  baseSel.value = pref.base === "black" ? "black" : "sat";
  setBase(baseSel.value);
  baseSel.onchange = () => { pref.base = baseSel.value; savePref(pref); setBase(pref.base); };
  // centre button under + / -: back to the whole world
  const home0 = L.control({ position: "topleft" });
  home0.onAdd = () => {
    const div = L.DomUtil.create("div", "leaflet-bar lm-centre");
    div.innerHTML = `<a href="#" role="button" title="Centre the map (whole world)" aria-label="Centre the map">&#8982;</a>`;
    L.DomEvent.disableClickPropagation(div);
    div.querySelector("a").onclick = (e) => { e.preventDefault(); map.setView([25, 0], worldZoom); };
    return div;
  };
  home0.addTo(map);
  // The world repeats left and right (pan round and round); up and down it stops at the poles. worldZoom = the world fills the map's
  // width (the opening view); zooming out goes on until the world just fills the map's height, with the copies beside it.
  let worldZoom = 1.5;
  const fit = () => {
    const minZ = Math.max(0.25, Math.ceil(Math.log2(box.clientHeight / 250) * 4) / 4);        // the world's height just fills the map
    map.setMinZoom(minZ);
    worldZoom = Math.max(minZ, Math.ceil(Math.log2(box.clientWidth / 256) * 4) / 4);       // the world's width fills the map
  };
  new ResizeObserver(() => { if (box.clientWidth) { map.invalidateSize(); fit(); } }).observe(box);
  const nightAll = (poly) => COPIES.map((k) => poly.map((p) => shift(p, k)));
  const night = L.polygon(nightAll(nightPolygon()), { stroke: false, fillColor: "#000", fillOpacity: 0.35, interactive: false }).addTo(map);
  const greyline = L.polyline(nightAll(nightPolygon().slice(1, -1)), { color: "#d9a441", weight: 1, opacity: 0.5, dashArray: "2 4", interactive: false }).addTo(map);
  const pathLayer = L.layerGroup().addTo(map), spotLayer = L.layerGroup().addTo(map), homeLayer = L.layerGroup().addTo(map);
  const legend = L.control({ position: "bottomleft" });
  legend.onAdd = () => Object.assign(L.DomUtil.create("div", "lm-legend"), { innerHTML: "" });
  legend.addTo(map);

  let reports = [], home = null, timer = 0, visible = false, lastSpots = [], spotCount = 0, pskState = "", cluster = { status: "off", message: "" }, quick = 0;
  const wanted = () => (sel.value === "radios" ? radioBands() : sel.value === "hf" ? HF : [sel.value]);
  const inBands = (b) => { const w = wanted(); return !w.length || w.includes(b); };
  const setStatus = (t) => { bar.querySelector(".lm-status").textContent = t; };
  // one line that says what is on the map and why something is missing
  const paintStatus = () => {
    const w = wanted(), on = w.length ? w.join(", ") : "all HF";
    const p = !pref.paths ? "" : pskState === "live" ? `${Math.min(reports.length, 300)} paths${pref.mine ? " (heard me)" : ""}` : pskState === "offline" ? "PSK Reporter: no connection" : "PSK Reporter: connecting…";
    const c = !pref.spots ? "" : cluster.status === "live" ? `${spotCount} spots` : `Cluster: ${cluster.message || cluster.status}`;
    setStatus([p, c].filter(Boolean).join(" · ") + ` · ${on}`);
  };

  // Paths: drawn on our own canvas over the map, redrawn about 30 times a second: a thin line in the band's colour and a glowing dot
  // that travels along it from the transmitting station to the one that heard it.
  // The newest 300 paths; older ones fade.
  map.createPane("lmtop").style.zIndex = 500;                         // station dots and spots: above the moving paths
  const top = L.canvas({ pane: "lmtop" });
  map.createPane("lmflow").style.zIndex = 450;                        // the moving paths: over the map and greyline, under the dots and labels
  const flowCanvas = L.DomUtil.create("canvas", "lm-flowcanvas", map.getPane("lmflow"));
  const fctx = flowCanvas.getContext("2d");
  let flowPaths = [], spotFlows = [], projected = [], raf = 0, lastFrame = 0;
  const project = () => {
    sizeCanvas(flowCanvas, map.getSize());
    L.DomUtil.setPosition(flowCanvas, map.containerPointToLayerPoint([0, 0]));     // the pane moves with the map: keep the canvas on the view
    const b = map.getBounds(), w = b.getWest(), e = b.getEast();
    projected = [...spotFlows, ...flowPaths].map((f, n) => ({ ...f, segs: f.segs.flatMap((seg) => copiesIn(seg, w, e).map((k) => {   // only the copies in view
      const pts = seg.map((ll) => map.latLngToContainerPoint(shift(ll, k)));
      const cum = [0];                                                  // length along the line at each point: to place the moving dot
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
      return { pts, cum, len: cum[cum.length - 1], off: ((n * 0.618034) % 1) };      // each path starts its dot at a different place
    })) }));
  };
  const at = (g, d) => {                                                // the point d px along a projected line
    let i = 1;
    while (i < g.cum.length - 1 && g.cum[i] < d) i++;
    const a = g.pts[i - 1], b = g.pts[i], span = g.cum[i] - g.cum[i - 1] || 1, r = (d - g.cum[i - 1]) / span;
    return [a.x + (b.x - a.x) * r, a.y + (b.y - a.y) * r];
  };
  const frame = (t) => {
    raf = visible && (pref.paths || pref.spots) ? requestAnimationFrame(frame) : 0;
    if (t - lastFrame < 30) return;                                     // about 30 frames a second is plenty
    lastFrame = t;
    const sec = t / 1000;
    wipeCanvas(flowCanvas, fctx);
    fctx.lineJoin = "round"; fctx.lineCap = "round"; fctx.setLineDash([]);
    // the path itself: a thin line in the band's colour. All the lines of one colour (and age step) are ONE stroke: where many lines
    // run close together into one station they no longer pile up their transparency, which drew dotted, beaded strands (moire)
    strokeGroups(fctx, projected, 0.55, 1.1);
    for (const f of projected) {
      if (!f.w) continue;
      fctx.beginPath();
      for (const g of f.segs) g.pts.forEach((p, i) => (i ? fctx.lineTo(p.x, p.y) : fctx.moveTo(p.x, p.y)));
      fctx.strokeStyle = f.color; fctx.globalAlpha = 0.25; fctx.lineWidth = f.w * 4; fctx.stroke();      // the QSO path: a wide soft glow under it
      fctx.globalAlpha = f.op; fctx.lineWidth = f.w; fctx.stroke();
    }
    // a glowing dot travelling from the station that transmitted to the one that heard it (about 90 px a second, 1.2 to 4 s a crossing)
    for (const f of projected.slice(0, 80)) {                          // a moving dot on the newest 80 paths only: more crowd into beads
      for (const g of f.segs) {
        if (g.len < 2) continue;
        const dur = f.w ? Math.min(6, Math.max(2, g.len / 160)) : Math.min(4, Math.max(1.2, g.len / 90)), d = (((sec / dur) + g.off) % 1) * g.len;
        const [x, y] = at(g, d), gr = f.w ? 12 : 5;
        const glow = fctx.createRadialGradient(x, y, 0, x, y, gr);
        glow.addColorStop(0, f.color); glow.addColorStop(1, "rgba(0,0,0,0)");
        fctx.globalAlpha = f.op * 0.7; fctx.fillStyle = glow;
        fctx.beginPath(); fctx.arc(x, y, gr, 0, Math.PI * 2); fctx.fill();
        fctx.globalAlpha = f.op; fctx.fillStyle = "#ffffff";
        fctx.beginPath(); fctx.arc(x, y, f.w ? 2.8 : 1.4, 0, Math.PI * 2); fctx.fill();
      }
    }
    fctx.globalAlpha = 1;
  };
  const startFlow = () => { if (!raf && visible && (pref.paths || pref.spots)) raf = requestAnimationFrame(frame); };
  map.on("move zoom viewreset resize", () => { project(); });
  map.on("zoomstart", () => { flowCanvas.style.visibility = "hidden"; });
  map.on("zoomend", () => { project(); flowCanvas.style.visibility = ""; });
  const drawPaths = () => {
    pathLayer.clearLayers();
    flowPaths = [];
    if (pref.paths) {
      const now = Date.now() / 1000, seen = new Set();
      for (const r of reports.slice(0, 300)) {
        // one line per pair of places and band: a station reported again and again by the same receiver (or by its neighbours in the
        // same square) used to stack many copies of one line, each with its own moving dot: thick, beaded bundles
        const key = [r.s[0], r.s[1], r.r[0], r.r[1]].map((v) => Math.round(v * 2)).join() + r.b;
        if (seen.has(key)) continue;
        seen.add(key);
        const age = Math.max(0, now - r.t);
        flowPaths.push({ segs: flowLine(r.s, r.r), color: colorOf(r.b), op: Math.max(0.45, 1 - age / 900) });
        for (const k of COPIES) {
        L.circleMarker(shift(r.s, k), { renderer: top, radius: 3, color: "#000", weight: 1, fillColor: colorOf(r.b), fillOpacity: 1, interactive: false }).addTo(pathLayer);
        L.circleMarker(shift(r.r, k), { renderer: top, radius: 4, color: "#fff", weight: 1.5, fillColor: colorOf(r.b), fillOpacity: 1, interactive: false }).addTo(pathLayer);
        }
      }
    }
    project();
    if (!pref.paths && !pref.spots) wipeCanvas(flowCanvas, fctx);
    startFlow();
  };
  const drawSpots = () => {
    spotLayer.clearLayers();
    spotCount = 0;
    spotFlows = [];
    if (!pref.spots) { project(); return; }
    const seen = new Set();
    for (const s of lastSpots) {
      if (!s.ll || !inBands(s.band) || seen.has(s.dx + s.band)) continue;      // newest spot of each station and band only
      seen.add(s.dx + s.band);
      spotCount++;
      const at = jitter(s.ll, s.dx);
      // DX -> spotter: the same travelling dot as the paths (the DX transmitted, the spotter heard it)
      if (s.spotter_ll) spotFlows.push({ segs: flowLine(at, s.spotter_ll), color: colorOf(s.band), op: 0.95 });
      for (const k of COPIES) {
      const m = L.circleMarker(shift(at, k), { renderer: top, radius: 6, color: "#0b0d10", weight: 1.5, fillColor: colorOf(s.band), fillOpacity: 0.95 }).addTo(spotLayer);
      m.bindTooltip(`<b>${esc(s.dx)}</b> ${esc(fmtMhz(s.mhz))} ${esc(s.mode)}<br>${flagOf(s.country)} ${esc(s.country)}<br><span class="dim">de ${esc(s.spotter)} ${esc(s.time)}z${s.comment ? " · " + esc(s.comment) : ""}</span><br><i>Click: log and tune</i>`, { direction: "top", className: "lm-tip" });
      m.on("click", () => { onSpot(s); });
      // the callsign beside the dot (clicking it does the same as the dot)
      L.marker(shift(at, k), { icon: L.divIcon({ className: "lm-label", html: (() => { const e = document.createElement("span"); e.textContent = s.dx; e.style.setProperty("--c", colorOf(s.band)); return e; })(), iconSize: null, iconAnchor: [-9, 9] }), keyboard: false })
        .on("click", () => { onSpot(s); }).addTo(spotLayer);
      }
    }
    project();
    startFlow();
  };
  const drawHome = () => {
    homeLayer.clearLayers();
    if (home?.ll) for (const k of COPIES) L.circleMarker(shift(home.ll, k), { renderer: top, radius: 7, color: "#fff", weight: 2, fillColor: "#e33", fillOpacity: 1 }).bindTooltip(`${esc(home.call || "My station")} ${esc(home.grid || "")}`).addTo(homeLayer);
  };
  const drawLegend = () => {
    const bands = sel.value === "radios" || sel.value === "hf" ? [...new Set(wanted())] : [sel.value];
    const lg = box.querySelector(".lm-legend");
    lg.innerHTML = bands.map((b) => `<span><i data-c="${colorOf(b)}"></i>${esc(b)}</span>`).join("");
    paintColours(lg);
  };
  const poll = async () => {
    if (!visible) return;
    const nightNow = nightPolygon();
    night.setLatLngs(nightAll(nightNow)); greyline.setLatLngs(nightAll(nightNow.slice(1, -1)));
    const w = wanted();
    if (!pref.paths) { reports = []; drawPaths(); }
    else {
      try {
        const r = await api(`/api/livemap?bands=${encodeURIComponent((w.length ? w : HF).join(","))}${pref.mine ? "&mine=1" : ""}&minutes=10`);
        reports = r.reports || [];
        if (!home && r.home?.ll) { home = r.home; drawHome(); }
        drawPaths();
        pskState = r.status;
        clearTimeout(quick);
        if (r.status !== "live" || !reports.length) quick = setTimeout(poll, 5000);   // just started: look again soon
      } catch (e) { pskState = "offline"; }
    }
    drawLegend();
    paintStatus();
  };
  spots.subscribe((list, st) => { lastSpots = list; cluster = st; if (visible) { drawSpots(); paintStatus(); } });
  sel.onchange = () => { pref.bands = sel.value; savePref(pref); drawSpots(); poll(); };
  for (const c of bar.querySelectorAll("[data-k]")) c.onchange = () => { pref[c.dataset.k] = c.checked; savePref(pref); drawSpots(); poll(); };
  return {
    show() {
      if (visible) return;
      visible = true;
      setTimeout(() => { map.invalidateSize(); fit(); if (!this.fitted) { this.fitted = true; map.setView([25, 0], worldZoom); } }, 0);
      spots.start(); poll(); drawSpots(); startFlow();
      timer = setInterval(poll, 20000);
    },
    hide() { if (!visible) return; visible = false; clearInterval(timer); spots.stop(); },
    invalidate() { map.invalidateSize(); fit(); },
    bandsChanged() { if (visible && sel.value === "radios") { drawSpots(); drawLegend(); } },
  };
}

// ---------------------------------------------------------------- the DX Cluster list (its own view)
export function createClusterView(box, { spots, radioBands, onSpot }) {
  const pref = { band: "all", mode: "all", ...loadPref().cluster };
  box.innerHTML = `
    <div class="lv-bar dx-bar">
      <select class="dx-band" aria-label="Band">${[["all", "All bands"], ["radios", "Band of the radio"], ...BANDS.map(([b]) => [b, b])].map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join("")}</select>
      <select class="dx-mode" aria-label="Mode">${[["all", "All modes"], ["CW", "CW"], ["SSB", "SSB"], ["FT8", "FT8"], ["FT4", "FT4"], ["RTTY", "RTTY"], ["digi", "Other digital"]].map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join("")}</select>
      <input class="lv-filter dx-filter" placeholder="Filter: callsign, country, spotter…" aria-label="Filter the spots">
      <span class="lv-count dx-count"></span><span class="lv-sp"></span><span class="dx-status" role="status"></span>
    </div>
    <div class="lv-wrap"><table class="lv-table dx-table"><thead><tr><th>UTC</th><th>MHz</th><th class="dx-n">Band</th><th>DX</th><th>Country</th><th class="dx-n">Mode</th><th class="dx-n">Spotter</th><th class="dx-c">Comment</th></tr></thead><tbody></tbody></table>
      <p class="dim dx-empty" hidden></p></div>`;
  const band = box.querySelector(".dx-band"), mode = box.querySelector(".dx-mode"), filt = box.querySelector(".dx-filter");
  band.value = pref.band; mode.value = pref.mode;
  let list = [], st = { status: "off", message: "" };
  const keep = (s) => {
    const b = band.value === "all" ? true : band.value === "radios" ? radioBands().includes(s.band) : s.band === band.value;
    const m = mode.value === "all" ? true : mode.value === "digi" ? ["PSK", "JS8", "SSTV", "C4FM"].includes(s.mode) : s.mode === mode.value;
    const t = filt.value.trim().toUpperCase();
    return b && m && (!t || `${s.dx} ${s.country} ${s.spotter} ${s.comment}`.toUpperCase().includes(t));
  };
  const paint = () => {
    const rows = list.map((s, i) => [s, i]).filter(([s]) => keep(s));
    box.querySelector("tbody").innerHTML = rows.map(([s, i]) => `<tr class="dx-row" data-i="${i}" tabindex="0" title="Click: fill the log entry and tune the selected radio">
      <td>${esc(s.time.slice(0, 2))}:${esc(s.time.slice(2))}</td><td class="dx-f">${esc(fmtMhz(s.mhz))}</td>
      <td class="dx-n"><span class="dx-band-chip" data-c="${colorOf(s.band)}">${esc(s.band || "?")}</span></td><td><b class="lv-call">${esc(s.dx)}</b></td>
      <td>${flagOf(s.country)} ${esc(s.country)}</td><td class="dx-n">${esc(s.mode)}</td><td class="dx-n">${esc(s.spotter)}</td><td class="dx-c">${esc(s.comment)}</td></tr>`).join("");
    paintColours(box.querySelector("tbody"));
    box.querySelector(".dx-count").textContent = `${rows.length} of ${list.length} spots`;
    const empty = box.querySelector(".dx-empty");
    empty.hidden = rows.length > 0;
    empty.textContent = list.length ? "No spots match the filters." : st.status === "live" ? "Connected; waiting for spots…" : "No spots yet.";
    box.querySelector(".dx-status").textContent = st.status === "live" ? `Cluster: ${st.message}` : st.message ? `Cluster ${st.status}: ${st.message}` : "";
    box.querySelector(".dx-status").className = "dx-status dx-" + st.status;
  };
  const pick = (el) => { const s = list[Number(el.dataset.i)]; if (s) onSpot(s); };
  box.querySelector("tbody").addEventListener("click", (e) => { const tr = e.target.closest(".dx-row"); if (tr) pick(tr); });
  box.querySelector("tbody").addEventListener("keydown", (e) => { const tr = e.target.closest(".dx-row"); if (tr && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); pick(tr); } });
  const save = () => { const p = loadPref(); p.cluster = { band: band.value, mode: mode.value }; savePref(p); paint(); };
  band.onchange = save; mode.onchange = save; filt.oninput = () => { paint(); };
  spots.subscribe((l, s) => { list = l; st = s; paint(); });
  let on = false;
  return {
    show() { if (!on) { on = true; spots.start(); } paint(); },
    hide() { if (on) { on = false; spots.stop(); } },
  };
}

export { createSpots, colorOf, greatCircle, nightPolygon, COPIES, shift };
