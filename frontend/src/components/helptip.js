// Help text on the digital screens (Jorge, 10 Dec 2026: "removing the unnecessary help text, make it show on hovering"): an element
// marked .helptext is folded behind a small (i) key next to it. The key's tooltip is the text (mouse: hover); a tap opens and closes
// the text under it (touch screens have no hover). Text the screen fills in later is followed, and the key hides while there is none.
import { el } from "../util.js";

export function helpTips(root) {
  for (const t of root.querySelectorAll(".helptext:not([data-tipped])")) {
    t.dataset.tipped = "1";
    t.classList.add("tipbody");
    const b = el(`<button type="button" class="tipi" aria-label="Help" aria-expanded="false">i</button>`);
    const at = t.dataset.tipAt && root.querySelector(t.dataset.tipAt);      // the key beside another element (a status line), the text where it is
    if (at) at.after(b); else t.before(b);
    const sync = () => {
      const txt = t.textContent.replace(/\s+/g, " ").trim();
      b.title = txt;
      b.hidden = !txt || t.hidden;
    };
    b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); const open = t.classList.toggle("open"); b.setAttribute("aria-expanded", String(open)); };
    new MutationObserver(sync).observe(t, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
    sync();
  }
}
