// A drop-down list shown as a button with its title on top (the remote page on a phone, remote.html): tapping the button opens the list
// right under it, as wide as the button, instead of the phone's full-screen picker. The original <select> stays (hidden) inside and
// keeps doing the work: picking an entry sets its value and fires its "change" event. Call sync() after the code changes the select.
// r28: an open list is laid over the page (fixed to the screen), not inside its box, so no box can clip it or hide it behind the next one.
// It opens under the button when the whole list fits there, otherwise on the side with more room, never runs off the screen, scrolls inside itself (a finger or the
// wheel), shows the chosen entry, and closes when the page itself scrolls or the screen turns.
export function placePop(btn, pop, keep = false) {
  const vv = window.visualViewport, vh = vv ? vv.height : innerHeight, vw = vv ? vv.width : innerWidth, m = 6;
  const r = btn.getBoundingClientRect(), below = vh - r.bottom - m - 3, above = r.top - m - 3;
  const st = pop.style;
  st.maxHeight = "none";
  const need = pop.scrollHeight;                                      // the whole list: open downward when it fits there
  const up = need > below && above > below;
  st.position = "fixed"; st.right = "auto"; st.margin = "0"; st.zIndex = "1000";
  st.minWidth = r.width + "px"; st.maxWidth = (vw - 2 * m) + "px";
  st.maxHeight = Math.max(90, Math.min(up ? above : below, vh * 0.6)) + "px";
  st.left = r.left + "px";
  if (up) { st.top = "auto"; st.bottom = (innerHeight - r.top + 3) + "px"; } else { st.bottom = "auto"; st.top = (r.bottom + 3) + "px"; }
  pop.classList.toggle("up", up);
  const w = pop.getBoundingClientRect().width;
  if (r.left + w > vw - m) st.left = Math.max(m, vw - m - w) + "px";
  const on = pop.querySelector(".on");
  if (on && !keep) pop.scrollTop = Math.max(0, on.offsetTop - (pop.clientHeight - on.offsetHeight) / 2);
}
export function popCloser(btn, pop, close, signal) {
  // the page scrolling under an open list (a fling still running when it was tapped, the page moving to show the button): the list
  // follows its button, and closes only once the button has gone off the screen
  addEventListener("scroll", (e) => {
    if (pop.hidden || (e.target instanceof Node && pop.contains(e.target))) return;
    const r = btn.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight) close(); else placePop(btn, pop, true);
  }, { capture: true, passive: true, signal });
  addEventListener("resize", () => { if (!pop.hidden) close(); }, { signal });
  addEventListener("orientationchange", () => { if (!pop.hidden) close(); }, { signal });
}

export function ddSelect(sel, title = "", signal) {
  const w = document.createElement("div");
  w.className = "remote-dd";
  w.innerHTML = `<span class="blabel"></span><button type="button" class="led remote-ddbtn" aria-haspopup="listbox" aria-expanded="false"></button>
    <div class="remote-pop" role="listbox" hidden></div>`;
  const name = title || sel.getAttribute("aria-label") || sel.closest("label")?.textContent.trim() || sel.title || "Choose";
  const lab = w.querySelector(".blabel");
  if (title) lab.textContent = title; else lab.remove();       // r19: no title of its own when the box already has one (its label)
  const btn = w.querySelector(".remote-ddbtn"), pop = w.querySelector(".remote-pop");
  btn.setAttribute("aria-label", name); pop.setAttribute("aria-label", name);
  if (sel.title) btn.title = sel.title;
  sel.replaceWith(w);
  sel.hidden = true;
  w.append(sel);
  let keys = "";
  const open = (on) => { if (on) sync(); pop.hidden = !on; btn.setAttribute("aria-expanded", String(on)); w.classList.toggle("open", on); if (on) placePop(btn, pop); };
  popCloser(btn, pop, () => open(false), signal);
  function sync() {
    const opts = [...sel.options], k = opts.map((o) => o.value + "\u0001" + o.text).join("\u0002");
    if (k !== keys) {
      keys = k;
      pop.replaceChildren(...opts.map((o) => { const b = document.createElement("button"); b.type = "button"; b.setAttribute("role", "option"); b.dataset.v = o.value; b.textContent = o.text; return b; }));
    }
    const cur = sel.selectedOptions[0];
    btn.textContent = cur ? (cur.dataset.short || cur.text) : "-";
    btn.disabled = sel.disabled;
    pop.querySelectorAll("[data-v]").forEach((b) => b.classList.toggle("on", b.dataset.v === sel.value));
  }
  btn.onclick = (e) => { e.stopPropagation(); const on = pop.hidden; document.querySelectorAll(".remote-dd.open").forEach((o) => o !== w && o.querySelector(".remote-ddbtn").click()); open(on); };
  pop.onclick = (e) => {
    const b = e.target.closest("[data-v]"); if (!b) return;
    e.stopPropagation(); open(false);
    // r40: the change bubbles, as a real pick does, so a form listening (Settings > Account > Look on phones) hears it
    if (sel.value !== b.dataset.v) { sel.value = b.dataset.v; sel.dispatchEvent(new Event("change", { bubbles: true })); }
    sync();
  };
  document.addEventListener("click", (e) => { if (!w.contains(e.target)) open(false); }, { signal });
  // r19: keep the button in step when the app itself changes the box: its value or index set in code, its options rebuilt,
  // an option marked selected or the box disabled
  const proto = HTMLSelectElement.prototype;
  for (const k of ["value", "selectedIndex"]) {
    const d = Object.getOwnPropertyDescriptor(proto, k);
    Object.defineProperty(sel, k, { configurable: true, get() { return d.get.call(this); }, set(v) { d.set.call(this, v); sync(); } });
  }
  sel.addEventListener("change", () => sync());
  new MutationObserver(() => sync()).observe(sel, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["disabled", "selected", "label"] });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") open(false); }, { signal });
  sync();
  return { el: w, sync };
}
