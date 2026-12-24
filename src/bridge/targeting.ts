// ── Rover MCP v2 — bridge/targeting: Query → element resolution shared by click/type/select/hover/find (labels FR/EN, roles, adjacency).
// Split from playwright-bridge.ts (one scope) — see playwright-bridge.ts for the barrel.

import { type Page, type Locator, type Frame } from "playwright-core";
import { join } from "path";
import { hitMarksActive, nextRefId, orderedFrames, pendingDialogs, refMap, setHitMarksActive, withTimeout } from "./state.js";
import { getActivePage } from "./lifecycle.js";
// ── Target resolution (shared by click/type/select/hover/find) ──────

export type Kind = "click" | "type" | "select" | "any";

// ── Label normalisation (FR/EN forms) ───────────────────────────────
// Real-world labels carry decorations ("Prénom *", "Code Postal :", "Nom (required)",
// "1. Votre nom Réponse requise") and agents type them with or without accents.
// Every name comparison in the resolver goes through normLabel() / nameRegex().
export const LABEL_DECOR_RE = /(?:\(\s*(?:required|obligatoire|requis|optionnel|facultatif|optional)\s*\)|r[eé]ponse\s+requise|champ\s+(?:requis|obligatoire)|\b(?:obligatoire|required)\s*$)/gi;
export const LABEL_EDGE_RE = /^[\s*:：]+|[\s*:：]+$/g;

export function foldAccents(s: string): string {
  return (s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/** Strip "*", ":", "(required)", "Réponse requise"… from both ends and collapse whitespace (keeps case and accents). */
export function stripLabelDecor(s: string): string {
  const src = (s || "").replace(/[’‘`´]/g, "'").replace(/\s+/g, " ").trim();
  let out = src;
  for (let i = 0; i < 3; i++) {
    const before = out;
    out = out.replace(LABEL_DECOR_RE, " ").replace(LABEL_EDGE_RE, "").replace(/\s+/g, " ").trim();
    if (out === before) break;
  }
  return out || src;
}

/** Canonical form for equality checks: decor stripped, accents folded, lower-cased, whitespace collapsed. */
export function normLabel(s: string): string {
  return foldAccents(stripLabelDecor(s)).toLowerCase();
}

export const ACCENT_CLASS: Record<string, string> = { a: "aàáâãäå", c: "cç", e: "eèéêë", i: "iìíîï", n: "nñ", o: "oòóôõöø", u: "uùúûü", y: "yýÿ" };
export const NAME_DECOR_TAIL = String.raw`(?:\s*(?:[*:：]|\(\s*(?:required|obligatoire|requis|optionnel|facultatif|optional)\s*\)|r[eé]ponse\s+requise|champ\s+(?:requis|obligatoire)|obligatoire|required))*`;

/**
 * Accent/case-insensitive matcher for Playwright's getByRole/getByLabel/getByText.
 * exact=true matches the whole accessible name, tolerating a "1. " numbering prefix and trailing decorations;
 * exact=false is a substring match. "S'INSCRIRE" also matches the typographic apostrophe.
 */
export function nameRegex(query: string, exact: boolean): RegExp {
  const q = normLabel(query);
  let body = "";
  for (const ch of q) {
    if (/\s/.test(ch)) { if (!body.endsWith("\\s+")) body += "\\s+"; continue; }
    if (ch === "'") { body += "['’‘`´]"; continue; }
    const cls = ACCENT_CLASS[ch];
    body += cls ? `[${cls}]` : ch.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&");
  }
  if (!body) body = "(?!)";
  return exact
    ? new RegExp(`^\\s*(?:\\d{1,2}\\s*[.)]\\s*)?${body}${NAME_DECOR_TAIL}\\s*$`, "i")
    : new RegExp(body, "i");
}

export interface Candidate {
  frameIndex: number;
  role: string;
  name: string;
  tag?: string;
  locator: Locator;
  strategy: string;
  visible: boolean;
  inViewport?: boolean;
  refId?: number;
  // extras (not part of the shared contract, safe to ignore)
  nameAttr?: string;
  type?: string;
  editable?: boolean;
  selectable?: boolean;
  isPassword?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  interactive?: boolean;
  box?: string;
}

export const CLICK_ROLES = ["button", "link", "option", "menuitem", "tab", "checkbox", "radio", "switch", "treeitem", "menuitemcheckbox", "menuitemradio"];
export const TYPE_ROLES = ["textbox", "combobox", "searchbox", "spinbutton"];
export const SELECT_ROLES = ["combobox", "listbox"];

export const EDITABLE_SEL = 'input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="image"]), textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="searchbox"], [role="spinbutton"], [role="slider"]';
export const SELECT_SEL = 'select, [role="combobox"], [role="listbox"]';

export interface ElInfo {
  i: number; tag: string; type: string; role: string; name: string; nameAttr: string;
  visible: boolean; inViewport: boolean; editable: boolean; selectable: boolean;
  isPassword: boolean; disabled: boolean; readOnly: boolean; interactive: boolean; box: string;
}

// Runs in the page. Must be self-contained (serialized by Playwright).
export const DESCRIBE_FN = (els: Element[], limit: number): ElInfo[] => {
  const out: ElInfo[] = [];
  const INTERACTIVE_SEL = 'a[href], button, input, select, textarea, summary, label, [role="button"], [role="link"], [role="option"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="treeitem"], [role="combobox"], [role="textbox"], [onclick], [tabindex]:not([tabindex="-1"]), [contenteditable]:not([contenteditable="false"])';
  const EDIT = 'input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="image"]), textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="searchbox"], [role="spinbutton"], [role="slider"]';
  const SEL = 'select, [role="combobox"], [role="listbox"]';
  const roleOf = (el: Element): string => {
    const r = el.getAttribute("role");
    if (r) return r.split(/\s+/)[0];
    const t = el.tagName.toLowerCase();
    if (t === "a") return el.hasAttribute("href") ? "link" : "generic";
    if (t === "button" || t === "summary") return "button";
    if (t === "select") { const s = el as HTMLSelectElement; return s.multiple || s.size > 1 ? "listbox" : "combobox"; }
    if (t === "textarea") return "textbox";
    if (t === "option") return "option";
    if (t === "input") {
      const ty = ((el as HTMLInputElement).type || "text").toLowerCase();
      if (ty === "button" || ty === "submit" || ty === "reset" || ty === "image") return "button";
      if (ty === "checkbox") return "checkbox";
      if (ty === "radio") return "radio";
      if (ty === "range") return "slider";
      if (ty === "number") return "spinbutton";
      if (ty === "search") return "searchbox";
      if (ty === "file") return "file";
      if (ty === "hidden") return "hidden";
      if ((el as HTMLInputElement).list) return "combobox";
      return "textbox";
    }
    if (/^h[1-6]$/.test(t)) return "heading";
    if (t === "label") return "label";
    if (t === "p") return "paragraph";
    if ((el as HTMLElement).isContentEditable) return "textbox";
    return t;
  };
  const clean = (s: string | null | undefined) => (s || "").replace(/\s+/g, " ").trim();
  const nameOf = (el: Element): string => {
    const aria = clean(el.getAttribute("aria-label"));
    if (aria) return aria;
    const lb = el.getAttribute("aria-labelledby");
    if (lb) {
      const txt = clean(lb.split(/\s+/).map(id => document.getElementById(id)?.textContent || "").join(" "));
      if (txt) return txt;
    }
    const labels = (el as HTMLInputElement).labels;
    if (labels && labels.length) {
      // a wrapping <label> also contains the control's own text (select options, textarea default) — drop it
      const own = el.textContent || "";
      const txt = clean(Array.from(labels).map(l => own ? (l.textContent || "").replace(own, " ") : (l.textContent || "")).join(" "));
      if (txt) return txt.slice(0, 80);
    }
    const t = el.tagName.toLowerCase();
    if (t === "input") {
      const inp = el as HTMLInputElement;
      if (["button", "submit", "reset"].includes(inp.type)) return inp.value || inp.type;
    }
    const ph = clean(el.getAttribute("placeholder"));
    if (ph) return ph;
    const txt = clean((el as HTMLElement).innerText || el.textContent);
    if (txt && t !== "select" && t !== "textarea") return txt.slice(0, 80);
    const title = clean(el.getAttribute("title"));
    if (title) return title;
    // icon-only controls: <img alt>, <svg><title>, or an aria-label on the inner icon
    const alt = el.querySelector("img[alt]")?.getAttribute("alt");
    if (alt) return clean(alt);
    const svgTitle = clean(el.querySelector("svg title")?.textContent);
    if (svgTitle) return svgTitle;
    const innerAria = el.querySelector("[aria-label]")?.getAttribute("aria-label");
    if (innerAria) return clean(innerAria);
    return el.getAttribute("name") || el.id || "";
  };
  const isVisible = (el: Element): boolean => {
    const he = el as HTMLElement;
    if (typeof (he as any).checkVisibility === "function") {
      if (!(he as any).checkVisibility({ visibilityProperty: true })) return false;
    } else {
      const cs = getComputedStyle(he);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
    }
    if (el.tagName.toLowerCase() === "option") return true;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const vw = window.innerWidth, vh = window.innerHeight;
  const max = Math.min(els.length, limit);
  for (let i = 0; i < max; i++) {
    const el = els[i];
    const r = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const ty = tag === "input" ? ((el as HTMLInputElement).type || "text").toLowerCase() : "";
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    out.push({
      i,
      tag,
      type: ty,
      role: roleOf(el),
      name: nameOf(el),
      nameAttr: el.getAttribute("name") || "",
      visible: isVisible(el),
      inViewport: r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw,
      editable: el.matches(EDIT) || (el as HTMLElement).isContentEditable,
      selectable: el.matches(SEL),
      isPassword: ty === "password" || /password/.test(ac),
      disabled: (el as HTMLInputElement).disabled === true || el.getAttribute("aria-disabled") === "true",
      readOnly: (el as HTMLInputElement).readOnly === true || el.getAttribute("aria-readonly") === "true",
      // clickable = semantic control OR anything the site styles as clickable (cursor:pointer li tabs, div triggers)
      interactive: !!el.closest(INTERACTIVE_SEL) || getComputedStyle(el).cursor === "pointer",
      box: `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)}`,
    });
  }
  return out;
};

// Runs in the page: marks editable/select elements whose nearest preceding text contains q.
// q must already be normalised with normLabel(); exact=true requires the adjacent text to equal q after the same normalisation.
export const ADJACENT_FN = (args: { q: string; sel: string; token: string; exact?: boolean }): number => {
  const q = args.q;
  const clean = (s: string | null | undefined) => (s || "").replace(/\s+/g, " ").trim();
  const DECOR = /(?:\(\s*(?:required|obligatoire|requis|optionnel|facultatif|optional)\s*\)|r[eé]ponse\s+requise|champ\s+(?:requis|obligatoire)|\b(?:obligatoire|required)\s*$)/gi;
  const norm = (s: string): string => {
    let out = clean(s).replace(/[’‘`´]/g, "'");
    for (let i = 0; i < 3; i++) {
      const before = out;
      out = out.replace(DECOR, " ").replace(/^[\s*:：]+|[\s*:：]+$/g, "").replace(/\s+/g, " ").trim();
      if (out === before) break;
    }
    return out.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  };
  const matches = (t: string): boolean => {
    const n = norm(t);
    if (!n) return false;
    if (!args.exact) return n.includes(q);
    return n === q || n.replace(/^\d{1,2}\s*[.)]\s*/, "") === q;
  };
  const vis = (el: Element): boolean => {
    const he = el as HTMLElement;
    if (typeof (he as any).checkVisibility === "function" && !(he as any).checkVisibility({ visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const CONTROL = "input, textarea, select, button, [role=\"combobox\"], [role=\"listbox\"], [role=\"textbox\"]";
  const labelLike = (el: Element): string | null => {
    if (!vis(el)) return "";
    // a sibling control (e.g. the previous <select> of a day/month/year trio) is not a label: keep scanning
    if (el.matches(CONTROL)) return null;
    if (el.querySelector(CONTROL)) return "";
    const t = clean((el as HTMLElement).innerText || el.textContent);
    return t.length <= 160 ? t : "";
  };
  let hits = 0;
  const els = Array.from(document.querySelectorAll(args.sel));
  for (const el of els) {
    if (!vis(el)) continue;
    const texts: string[] = [];
    const labels = (el as HTMLInputElement).labels;
    if (labels) for (const l of Array.from(labels)) texts.push(clean(l.textContent));
    const lb = el.getAttribute("aria-labelledby");
    if (lb) texts.push(clean(lb.split(/\s+/).map(id => document.getElementById(id)?.textContent || "").join(" ")));
    let node: Element | null = el;
    for (let hop = 0; hop < 4 && node && texts.length < 10; hop++) {
      let sib = node.previousElementSibling;
      let n = 0;
      // every label-like preceding sibling counts (a heading above a help paragraph is still the field's label)
      while (sib && n < 6 && texts.length < 10) {
        const t = labelLike(sib);
        if (t) texts.push(t);
        sib = sib.previousElementSibling;
        if (t !== null) n++; // skipped controls don't count against the budget
      }
      const parent: Element | null = node.parentElement;
      if (!parent || parent === document.body) break;
      for (const child of Array.from(parent.childNodes)) {
        if (child === node) break;
        if (child.nodeType === 3) { const t = clean(child.textContent); if (t) texts.push(t); }
      }
      // a heading/legend/label element heading the block (first child of the parent)
      const first = parent.firstElementChild;
      if (first && first !== node && /^(H[1-6]|LEGEND|LABEL)$/.test(first.tagName)) { const t = labelLike(first); if (t) texts.push(t); }
      node = parent;
    }
    if (texts.some(matches)) {
      el.setAttribute("data-rover-hit", args.token);
      hits++;
    }
  }
  return hits;
};

export async function clearHitMarks(page: Page): Promise<void> {
  if (!hitMarksActive()) return;
  setHitMarksActive(false);
  if (pendingDialogs.has(page)) return;
  for (const frame of orderedFrames(page)) {
    try {
      await withTimeout(frame.evaluate(() => {
        document.querySelectorAll("[data-rover-hit]").forEach(e => e.removeAttribute("data-rover-hit"));
      }), 800, "cleanup");
    } catch {}
  }
}

export function attrSelector(q: string): string {
  // name/id stay case-sensitive (exact attribute identity); the accent-folded variant covers name="prenom" for "Prénom".
  const variants = [...new Set([q, stripLabelDecor(q), foldAccents(stripLabelDecor(q))].filter(Boolean))];
  const parts: string[] = [];
  for (const v of variants) {
    const quoted = JSON.stringify(v);
    // aria-label must match EXACTLY here: a substring match would rank "Star alice_dev" above the row text "alice_dev"
    // (substring accessible-name matches are still found later by the role-contains strategy)
    parts.push(`[name=${quoted}]`, `[id=${quoted}]`, `[aria-label=${quoted} i]`, `[data-testid*=${quoted} i]`, `[data-test*=${quoted} i]`, `[data-qa*=${quoted} i]`);
    if (/^[A-Za-z_][\w-]*$/.test(v)) parts.push(`#${v}`);
  }
  return parts.join(", ");
}

export async function collect(frameIndex: number, loc: Locator, strategy: string, roleHint?: string): Promise<Candidate[]> {
  let infos: ElInfo[] = [];
  try {
    infos = await withTimeout(loc.evaluateAll(DESCRIBE_FN, 40), 2500, strategy);
  } catch {
    return [];
  }
  return infos.map(info => ({
    frameIndex,
    role: roleHint || info.role,
    name: info.name,
    tag: info.tag,
    locator: loc.nth(info.i),
    strategy,
    visible: info.visible,
    inViewport: info.inViewport,
    nameAttr: info.nameAttr,
    type: info.type,
    editable: info.editable,
    selectable: info.selectable,
    isPassword: info.isPassword,
    disabled: info.disabled,
    readOnly: info.readOnly,
    interactive: info.interactive,
    box: info.box,
  }));
}

export function kindOk(c: Candidate, kind: Kind): boolean {
  if (kind === "type") return !!c.editable;
  if (kind === "select") return !!c.selectable;
  return true;
}

/** Set by findCandidates when a click query matched only non-interactive text (help paragraphs, hidden-option mentions). */
export let lastNonInteractiveHit: { query: string; roles: string[] } | null = null;

export async function findCandidates(query: string, kind: Kind, opts?: { limit?: number; exact?: boolean; role?: string; all?: boolean }): Promise<Candidate[]> {
  const page = await getActivePage();
  const limit = opts?.limit ?? 10;
  const q = (query || "").trim();
  if (!q) return [];
  await clearHitMarks(page);
  lastNonInteractiveHit = null;
  const frames = orderedFrames(page);
  // Accent/case-insensitive matchers; the exact one tolerates "*", ":", "(required)", "Réponse requise" on the page side.
  const reExact = nameRegex(q, true);
  const reContains = nameRegex(q, false);
  const qNorm = normLabel(q);

  let roles: string[];
  if (opts?.role) roles = [opts.role];
  else if (kind === "click") roles = CLICK_ROLES;
  else if (kind === "type") roles = TYPE_ROLES;
  else if (kind === "select") roles = SELECT_ROLES;
  else roles = [...new Set([...CLICK_ROLES, ...TYPE_ROLES, ...SELECT_ROLES])];

  type Strategy = { name: string; run: (f: Frame, fi: number) => Promise<Candidate[]> };
  const roleStrategy = (name: string, exact: boolean): Strategy => ({
    name,
    run: async (f, fi) => {
      const per = await Promise.all(roles.map(r => collect(fi, f.getByRole(r as any, { name: exact ? reExact : reContains }), name, r)));
      return per.flat();
    },
  });
  const textStrategy = (name: string, exact: boolean): Strategy => ({
    name,
    run: async (f, fi) => {
      const cands = await collect(fi, f.getByText(exact ? reExact : reContains), name);
      const inter = cands.filter(c => c.interactive);
      if (exact || kind === "click") {
        // a click must land on something clickable — never on a paragraph that merely mentions the text
        if (!inter.length && cands.some(c => c.visible)) lastNonInteractiveHit = { query: q, roles: [...new Set(cands.filter(c => c.visible).map(c => c.role))] };
        return inter;
      }
      return inter.length ? inter : cands;
    },
  });
  const adjacentStrategy = (name: string, exact: boolean): Strategy => ({
    name,
    run: async (f, fi) => {
      const sel = kind === "select" ? SELECT_SEL : kind === "type" ? EDITABLE_SEL : `${EDITABLE_SEL}, ${SELECT_SEL}`;
      const token = `r${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
      let hits = 0;
      try { hits = await withTimeout(f.evaluate(ADJACENT_FN, { q: qNorm, sel, token, exact }), 2500, name); } catch { return []; }
      if (!hits) return [];
      setHitMarksActive(true);
      return collect(fi, f.locator(`[data-rover-hit="${token}"]`), name);
    },
  });

  // Exact tier first (whole name / attribute identity / adjacent label equals query), then substring tier.
  const strategies: Strategy[] = opts?.role
    ? [roleStrategy("role-exact", true), roleStrategy("role-contains", false)]
    : [
      roleStrategy("role-exact", true),
      ...(kind === "click" || kind === "select" ? [{ name: "custom-select-exact", run: async (f: Frame, fi: number) => {
        const controls = f.locator('[class*="__control"]').filter({ has: f.locator('input[aria-autocomplete="list"]'), hasText: reExact });
        return (await collect(fi, controls, "custom-select-exact", "combobox"))
          .map(c => ({ ...c, interactive: true, selectable: true }));
      } }] : []),
      { name: "label-exact", run: (f, fi) => collect(fi, f.getByLabel(reExact), "label-exact") },
      { name: "attribute", run: (f, fi) => collect(fi, f.locator(attrSelector(q)), "attribute") },
      ...(kind !== "click" ? [adjacentStrategy("adjacent-label-exact", true)] : []),
      textStrategy("text-exact", true),
      { name: "label", run: (f, fi) => collect(fi, f.getByLabel(reContains), "label") },
      { name: "placeholder", run: (f, fi) => collect(fi, f.getByPlaceholder(reContains), "placeholder") },
      ...(kind !== "click" ? [adjacentStrategy("adjacent-label", false)] : []),
      roleStrategy("role-contains", false),
      ...(kind === "click" || kind === "any" ? [textStrategy("text", false)] : []),
    ];

  if (opts?.exact) {
    // exact mode: only exact strategies
    const keep = new Set(["role-exact", "label-exact", "attribute", "adjacent-label-exact", "text-exact"]);
    for (let i = strategies.length - 1; i >= 0; i--) if (!keep.has(strategies[i].name)) strategies.splice(i, 1);
  }

  // all: keep going through every strategy (rover_find lists everything that plausibly matches, deduped)
  const acc: Candidate[] = [];
  const seen = new Set<string>();
  for (const s of strategies) {
    const perFrame = await Promise.all(frames.map((f, fi) => s.run(f, fi).catch(() => [] as Candidate[])));
    const found = perFrame.flat().filter(c => c.visible && kindOk(c, kind));
    if (!found.length) continue;
    if (!opts?.all) return found.slice(0, limit);
    for (const c of found) {
      // identity = frame + role + name + attrs + on-screen box: three "Save" buttons in three columns stay distinct
      const key = `${c.frameIndex}|${c.role}|${c.name}|${c.nameAttr || ""}|${c.tag || ""}|${c.box || ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      acc.push(c);
      if (acc.length >= limit) return acc;
    }
  }
  return acc;
}

export function describeCandidate(c: Candidate): string {
  const name = c.name ? ` "${c.name.length > 60 ? c.name.slice(0, 59) + "…" : c.name}"` : "";
  const attr = c.nameAttr ? ` (name=${c.nameAttr})` : "";
  const frame = c.frameIndex ? ` [frame ${c.frameIndex}]` : "";
  return `${c.role}${name}${attr}${frame}`;
}

export function notFoundError(query: string, kind: Kind, frameCount: number): Error {
  const what = kind === "type" ? "editable field" : kind === "select" ? "dropdown" : "element";
  const tried = kind === "click" ? "role/label/placeholder/attribute/text" : "role/label/placeholder/attribute/adjacent text";
  let extra = "";
  if (lastNonInteractiveHit && lastNonInteractiveHit.query === query) {
    extra = ` The text only appears in non-interactive content (${lastNonInteractiveHit.roles.join(", ")}) — if it is an option of a closed dropdown, use rover_select with the dropdown's label, or open the dropdown first.`;
  }
  return new Error(`No visible ${what} matches "${query}" (tried ${tried} in ${frameCount} frame(s)).${extra} Try rover_find "${query}" to list candidates, or rover_scan and pass the id.`);
}

/** Keep the candidates that sit in the same <form> as `near` (fields already filled in this call). */
async function inSameForm(pool: Candidate[], near: Locator[]): Promise<Candidate[]> {
  const mark = `rover-near-${Date.now()}`;
  let marked = false;
  for (const n of near) {
    marked = await n.evaluate((el: any, m: string) => { const f = el.closest('form'); if (f) f.setAttribute('data-rover-near', m); return !!f; }, mark).catch(() => false);
    if (marked) break;
  }
  if (!marked) return [];
  const keep: Candidate[] = [];
  for (const c of pool) {
    if (await c.locator.evaluate((el: any, m: string) => !!el.closest(`form[data-rover-near="${m}"]`), mark).catch(() => false)) keep.push(c);
  }
  for (const n of near) await n.evaluate((el: any) => el.closest('form')?.removeAttribute('data-rover-near')).catch(() => {});
  return keep;
}

export async function resolveTarget(query: string, kind: Kind, opts?: { role?: string; near?: Locator[] }): Promise<Candidate> {
  const page = await getActivePage();
  const cands = await findCandidates(query, kind, { limit: 12, role: opts?.role });
  if (!cands.length) throw notFoundError(query, kind, orderedFrames(page).length);
  if (cands.length === 1) return cands[0];

  let pool = cands;
  // Scroll position is a weak signal for form fields (two "Note" textareas must stay ambiguous); keep it for buttons/links.
  if (kind === "click" || kind === "any") {
    const inVp = pool.filter(c => c.inViewport);
    if (inVp.length) pool = inVp;
  }
  const notLabel = pool.filter(c => c.tag !== "label" && c.tag !== "p");
  if (notLabel.length) pool = notLabel;
  if (pool.length === 1) return pool[0];
  // a read-only / disabled twin (demo-account boxes, disabled duplicates) never wins over a usable field
  if (kind === "type" || kind === "select" || kind === "any") {
    const usable = pool.filter(c => !c.readOnly && !c.disabled);
    if (usable.length && usable.length < pool.length) pool = usable;
    if (pool.length === 1) return pool[0];
  }

  // Several matches, but the fields already filled in this call sit in one <form>: the twin in another form
  // (a newsletter box, a footer form) is not the one meant.
  if (opts?.near?.length) {
    const same = await inSameForm(pool, opts.near);
    if (same.length === 1) return same[0];
    if (same.length) pool = same;
  }

  const qn = normLabel(query);
  const exact = pool.filter(c => normLabel(c.name) === qn);
  if (exact.length === 1) return exact[0];
  const enabled = pool.filter(c => !c.disabled);
  if (enabled.length === 1) return enabled[0];

  const list = pool.slice(0, 6).map(c => `${c.role} "${c.name.slice(0, 40)}"${c.nameAttr ? ` (name=${c.nameAttr})` : ""}${c.frameIndex ? ` [frame ${c.frameIndex}]` : ""}`).join(", ");
  throw new Error(`Ambiguous: ${pool.length} elements match "${query}": [${list}] — use rover_find "${query}" / rover_scan and pass the id, or use the name= attribute as the key`);
}

/**
 * Query matched no control but a label/heading/paragraph carries that text: act on the control that follows it.
 * Covers "Positive keywords" (heading → tag input) and "Select the website type you support" (h6 → custom select).
 */
export async function resolveViaLabel(query: string, kind: Kind): Promise<{ locator: Locator; label: string } | null> {
  let texts: Candidate[] = [];
  try { texts = await findCandidates(query, "any", { limit: 6 }); } catch { return null; }
  const labelsFirst = [...texts.filter(c => !c.editable && !c.selectable), ...texts.filter(c => c.editable || c.selectable)];
  for (const c of labelsFirst.slice(0, 4)) {
    const ctrl = await controlAfterLabel(c.locator, kind);
    if (ctrl) return { locator: ctrl, label: `${describeCandidate(c)} → its ${kind === "select" ? "dropdown" : "field"}` };
  }
  return null;
}

/** rover_find: list candidates and register them in the ref map so rover_click(id) works directly. */
export async function findElements(query: string, opts?: { role?: string; limit?: number }): Promise<string> {
  const limit = opts?.limit ?? 5;
  const cands = await findCandidates(query, "any", { limit, role: opts?.role, all: true });
  const page = await getActivePage();
  await clearHitMarks(page);
  if (!cands.length) {
    return `No visible element matches "${query}"${opts?.role ? ` with role ${opts.role}` : ""} in ${orderedFrames(page).length} frame(s). Try a shorter query, a different role, or rover_scan.`;
  }
  // Drop stale find-refs for the same query so ids stay unique
  const lines: string[] = [];
  const perStrategyIdx = new Map<string, number>();
  for (const c of cands) {
    const idx = perStrategyIdx.get(c.strategy) ?? 0;
    perStrategyIdx.set(c.strategy, idx + 1);
    const id = nextRefId();
    refMap.set(id, { role: c.role, name: c.name, frameIndex: c.frameIndex, nth: 0, page, find: { query, kind: "any", strategy: c.strategy, idx } });
    c.refId = id;
    const flags = [`frame ${c.frameIndex}`, c.visible ? "visible" : "hidden", c.inViewport ? "in-viewport" : "off-screen", c.strategy];
    if (c.disabled) flags.push("disabled");
    lines.push(`[${id}] ${c.role} "${c.name.slice(0, 60)}"${c.nameAttr ? ` (name=${c.nameAttr})` : ""} (${flags.join(", ")})`);
  }
  return `${cands.length} candidate(s) for "${query}" — pass the id to rover_click / rover_type / rover_select:\n${lines.join("\n")}`;
}

/**
 * When a query resolved to a label/heading (not a control), return the first control that follows it in the same
 * block: the custom-select trigger next to "Select the website type you support", the input under "Positive keywords".
 */
export async function controlAfterLabel(loc: Locator, kind: Kind): Promise<Locator | null> {
  const token = `c${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  let found = false;
  try {
    found = await withTimeout(loc.evaluate((el: any, args: { token: string; kind: string }) => {
      // STRONG = real controls; WEAK = "select/dropdown"-looking wrappers (innermost one with a pointer cursor wins)
      const STRONG = args.kind === "select"
        ? 'select, [role="combobox"], [role="listbox"], [aria-haspopup], [aria-expanded], button'
        : args.kind === "type"
          ? 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]), textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]'
          : 'input:not([type="hidden"]), textarea, select, button, [role="button"], [role="combobox"], [role="textbox"], [contenteditable]:not([contenteditable="false"]), [aria-haspopup], [tabindex]:not([tabindex="-1"])';
      const WEAK = args.kind === "type" ? "" : '[class*="select" i], [class*="dropdown" i], [class*="combo" i], [class*="picker" i]';
      const CTRL = WEAK ? `${STRONG}, ${WEAK}` : STRONG;
      const vis = (e: Element) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const pointer = (e: Element) => getComputedStyle(e).cursor === "pointer";
      const pick = (scope: Element): Element | null => {
        const strong = Array.from(scope.querySelectorAll(STRONG)).filter(c => !el.contains(c) && vis(c) && !c.matches('input[type="hidden"]'));
        if (strong.length) return strong[0];
        if (!WEAK) return null;
        const weak = Array.from(scope.querySelectorAll(WEAK)).filter(c => !el.contains(c) && vis(c));
        const innermost = weak.filter(c => !weak.some(o => o !== c && c.contains(o)));
        return innermost.find(pointer) || innermost[0] || null;
      };
      // 1. following siblings (and their subtrees), 2. climb up to 4 levels and look at what follows the label's ancestor
      let node: Element | null = el;
      for (let hop = 0; hop < 4 && node && node !== document.body; hop++) {
        let sib = node.nextElementSibling;
        let n = 0;
        while (sib && n < 8) {
          if (vis(sib)) {
            if (sib.matches(STRONG)) { sib.setAttribute("data-rover-hit", args.token); return true; }
            const inner = pick(sib);
            if (inner) { inner.setAttribute("data-rover-hit", args.token); return true; }
            if (WEAK && sib.matches(WEAK)) { sib.setAttribute("data-rover-hit", args.token); return true; }
          }
          sib = sib.nextElementSibling; n++;
        }
        node = node.parentElement;
      }
      return false;
    }, { token, kind }), 2000, "label lookup");
  } catch { return null; }
  if (!found) return null;
  setHitMarksActive(true);
  return loc.page().locator(`[data-rover-hit="${token}"]`).first();
}
