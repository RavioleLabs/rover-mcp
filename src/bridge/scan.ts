// ── Rover MCP v2 — bridge/scan: ARIA/AI snapshots with stable numbered refs, ref resolution, iframe scan.
// Split from playwright-bridge.ts (one scope) — see playwright-bridge.ts for the barrel.

import { type Page, type Locator, type Frame } from "playwright-core";
import { join } from "path";
import { MASK, READ_TIMEOUT_MS, lastFullSnapshot, nextRefId, orderedFrames, pendingDialogs, refMap, shortUrl, stableIdFor, withTimeout } from "./state.js";
import { getActivePage, getEngineName } from "./lifecycle.js";
import { findCandidates } from "./targeting.js";
// ── Scan (ARIA Snapshot with numbered refs) ─────────────────────────

/**
 * Keys ("accessibleName|nth") of password-ish textboxes in a frame, where nth counts
 * visible textbox-role elements with the same accessible name in DOM order — the same
 * numbering the ARIA snapshot produces, so values can be masked even for unnamed fields.
 */
export const PASSWORD_KEYS_FN = (): string[] => {
  const clean = (s: string | null | undefined) => (s || "").replace(/\s+/g, " ").trim();
  const accName = (el: Element): string => {
    const lb = el.getAttribute("aria-labelledby");
    if (lb) {
      const t = clean(lb.split(/\s+/).map(id => document.getElementById(id)?.textContent || "").join(" "));
      if (t) return t;
    }
    const aria = clean(el.getAttribute("aria-label"));
    if (aria) return aria;
    const labels = (el as HTMLInputElement).labels;
    if (labels && labels.length) {
      const own = el.textContent || "";
      const t = clean(Array.from(labels).map(l => own ? (l.textContent || "").replace(own, " ") : (l.textContent || "")).join(" "));
      if (t) return t;
    }
    const ph = clean(el.getAttribute("placeholder"));
    if (ph) return ph;
    return clean(el.getAttribute("title"));
  };
  const isTextbox = (el: Element): boolean => {
    const role = el.getAttribute("role");
    if (role) return role.split(/\s+/)[0] === "textbox";
    const t = el.tagName.toLowerCase();
    if (t === "textarea") return true;
    if (t !== "input") return false;
    const inp = el as HTMLInputElement;
    if (inp.list) return false;
    return ["text", "password", "email", "tel", "url", "date", "datetime-local", "month", "week", "time"].includes((inp.getAttribute("type") || "text").toLowerCase());
  };
  const visible = (el: Element): boolean => {
    if (el.closest('[aria-hidden="true"]')) return false;
    const he = el as HTMLElement;
    if (typeof (he as any).checkVisibility === "function") return (he as any).checkVisibility({ visibilityProperty: true });
    const cs = getComputedStyle(he);
    return cs.display !== "none" && cs.visibility !== "hidden";
  };
  const seen = new Map<string, number>();
  const out: string[] = [];
  document.querySelectorAll('input, textarea, [role="textbox"]').forEach((el) => {
    if (!isTextbox(el) || !visible(el)) return;
    const name = accName(el);
    const nth = seen.get(name) ?? 0;
    seen.set(name, nth + 1);
    const inp = el as HTMLInputElement;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    if ((inp.getAttribute("type") || "").toLowerCase() === "password" || /password/.test(ac)) out.push(`${name}|${nth}`);
  });
  return out;
};

export async function passwordKeys(frame: Frame): Promise<Set<string>> {
  try {
    const keys = await withTimeout(frame.evaluate(PASSWORD_KEYS_FN), 1000, "password scan");
    return new Set(keys);
  } catch {
    return new Set();
  }
}

export interface ScanLine { text: string; role?: string; id?: number; header?: boolean; clickable?: boolean }

export const SCAN_FILTERS: Record<string, string[]> = {
  buttons: ["button"],
  inputs: ["textbox", "searchbox", "spinbutton", "combobox", "checkbox", "radio", "switch", "slider"],
  links: ["link"],
  selects: ["combobox", "listbox"],
  clickable: ["button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "checkbox", "radio", "switch", "option", "treeitem"],
};

export interface ScanOptions { filter?: string; maxChars?: number; mode?: "full" | "changes"; scope?: "all" | "main" }
// "complementary" (aside) is NOT boilerplate: Fiverr's inbox conversation list, filters and side panels live there.
export const BOILERPLATE_ROLES = new Set(["banner", "navigation", "contentinfo"]);

// ── AI snapshot: stable [ref=eN] refs, iframes inlined, cursor/active flags. Two engines:
//    • Playwright ≤1.58: private page._snapshotForAI({ track }) → { full, incremental } (diff computed by Playwright)
//    • Playwright ≥1.63 (and patchright/rebrowser builds of it): public page.ariaSnapshot({ mode: "ai" }) → full YAML;
//      the "changes" diff is computed here (diffSnapshot) so rover_scan mode:"changes" works on every engine.
//    The legacy per-frame ariaSnapshot path below is the last-resort fallback. ──

export const SNAPSHOT_TRACK = "rover";
export let aiSnapshotSupported: boolean | null = null;
/** Which engine produced the last successful AI snapshot ("tracked" = private API, "aria" = public mode:"ai"). */
export let aiSnapshotEngine: "tracked" | "aria" | null = null;

/**
 * Lines of `next` that are new or changed versus `prev` (exact-line set difference). A line whose ref already existed
 * is marked `<changed>` — the same convention as Playwright's tracked snapshots — so renderAiSnapshot's incremental
 * mode renders it as "(changed)". Text-only lines that merely moved are reported as new (cheap and good enough).
 */
export function diffSnapshot(prev: string, next: string): string {
  const seen = new Set(prev.split("\n"));
  const prevRefs = new Set<string>();
  for (const m of prev.matchAll(/\[ref=([a-z0-9]+)\]/g)) prevRefs.add(m[1]);
  const out: string[] = [];
  for (const line of next.split("\n")) {
    if (!line.trim() || seen.has(line)) continue;
    const ref = line.match(/\[ref=([a-z0-9]+)\]/)?.[1];
    out.push(ref && prevRefs.has(ref) ? line.replace(/^(\s*)- /, "$1- <changed> ") : line);
  }
  return out.join("\n");
}

export async function aiSnapshot(page: Page, opts?: { timeout?: number }): Promise<{ full: string; incremental?: string } | null> {
  const timeout = opts?.timeout ?? READ_TIMEOUT_MS;
  const tracked = (page as any)._snapshotForAI;
  const aria = (page as any).ariaSnapshot;

  // Engine 1 — private tracked snapshot (playwright-core ≤ 1.58)
  if (typeof tracked === "function" && aiSnapshotEngine !== "aria") {
    try {
      const res = await withTimeout(tracked.call(page, { track: SNAPSHOT_TRACK, timeout }) as Promise<{ full: string; incremental?: string }>, timeout + 1500, "rover_scan");
      if (res && typeof res.full === "string") {
        aiSnapshotSupported = true;
        aiSnapshotEngine = "tracked";
        lastFullSnapshot.set(page, res.full);
        return res;
      }
    } catch (e: any) {
      if (/did not respond/.test(String(e?.message))) throw e;
      // Unknown option / signature changed: try the public engine below (once), else the legacy scan
    }
  }

  // Engine 2 — public page.ariaSnapshot({ mode: "ai" }) (playwright-core ≥ 1.63, patchright, rebrowser)
  if (typeof aria === "function") {
    try {
      const full = await withTimeout(aria.call(page, { mode: "ai", timeout }) as Promise<string>, timeout + 1500, "rover_scan");
      if (typeof full === "string" && full.trim()) {
        aiSnapshotSupported = true;
        aiSnapshotEngine = "aria";
        const prev = lastFullSnapshot.get(page);
        lastFullSnapshot.set(page, full);
        return { full, incremental: prev === undefined ? undefined : diffSnapshot(prev, full) };
      }
    } catch (e: any) {
      if (/did not respond/.test(String(e?.message))) throw e;
      // "mode" unknown (older engine without the AI mode) → legacy scan for this process
    }
  }

  aiSnapshotSupported = false;
  return null;
}

export interface AiLine { indent: number; role: string; name: string; flags: string[]; ref: string; value: string; hasChildren: boolean; raw: string; unchanged?: boolean; changed?: boolean }

/** Parse one line of the AI snapshot. Returns null for lines that carry no node (blank). */
export function parseAiLine(line: string): AiLine | null {
  const m = line.match(/^(\s*)- (.*)$/);
  if (!m) return null;
  const indent = Math.floor(m[1].length / 2);
  let body = m[2];
  let changed = false;
  if (body.startsWith("<changed> ")) { changed = true; body = body.slice(10); }
  // "- ref=e12 [unchanged]"
  const un = body.match(/^ref=([a-z0-9]+) \[unchanged\]$/);
  if (un) return { indent, role: "", name: "", flags: [], ref: un[1], value: "", hasChildren: false, raw: body, unchanged: true };
  // YAML-quoted head: 'button "a: b" [ref=e1]': value
  let head = body;
  let rest = "";
  if (body.startsWith("'")) {
    let i = 1, out = "";
    while (i < body.length) {
      if (body[i] === "'") { if (body[i + 1] === "'") { out += "'"; i += 2; continue; } i++; break; }
      out += body[i++];
    }
    head = out;
    rest = body.slice(i);
  } else {
    const idx = body.search(/:(\s|$)/);
    if (idx >= 0) { head = body.slice(0, idx); rest = body.slice(idx); }
  }
  // head = role ["name"] [flags]*
  const hm = head.match(/^([a-z][a-z0-9-]*|\/[a-z]+)(?:\s+"((?:[^"\\]|\\.)*)")?(.*)$/);
  if (!hm) return { indent, role: "", name: "", flags: [], ref: "", value: body, hasChildren: false, raw: body, changed };
  const role = hm[1];
  let name = "";
  if (hm[2] !== undefined) { try { name = JSON.parse(`"${hm[2]}"`); } catch { name = hm[2]; } }
  const flags: string[] = [];
  let ref = "";
  for (const f of hm[3].matchAll(/\[([^\]]+)\]/g)) {
    if (f[1].startsWith("ref=")) ref = f[1].slice(4);
    else flags.push(f[1]);
  }
  const hasChildren = rest === ":" || rest === "";
  const value = rest.startsWith(":") ? rest.slice(1).trim() : "";
  return { indent, role, name, flags, ref, value, hasChildren, raw: body, changed };
}

export const SCAN_CLICK_FLAG = "cursor=pointer";

/**
 * An open modal (role=dialog aria-modal / <dialog open>) sits at the END of the tree and is easy to miss or truncate.
 * Move its subtree to the front and return its name so the header can announce it.
 */
export function hoistDialog(snapshot: string): { text: string; modal: string | null } {
  const lines = snapshot.split("\n");
  let start = -1, indent = 0, name = "";
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)- (?:'dialog "((?:[^"\\]|\\.)*)"|dialog(?:\s+"((?:[^"\\]|\\.)*)")?)(?:\s+\[[^\]]*\])*.*?(?:\[ref=|:|$)/);
    if (!m) continue;
    // only a dialog that has children (an open one) — skip empty/hidden ones
    if (!lines[i + 1] || lines[i + 1].search(/\S/) <= m[1].length) continue;
    start = i; indent = m[1].length; name = m[2] || m[3] || "";
    break;
  }
  if (start < 0) return { text: snapshot, modal: null };
  let end = start + 1;
  while (end < lines.length && (lines[end].trim() === "" || lines[end].search(/\S/) > indent)) end++;
  const block = lines.slice(start, end).map(l => l.slice(Math.max(0, indent - 2)));
  // Playwright ≥1.63 omits a container's name when it comes from a rendered child (aria-labelledby → heading):
  // recover it from the first heading inside the dialog so "MODAL OPEN: dialog "…"" stays meaningful.
  if (!name) {
    for (const l of block.slice(1)) {
      const h = l.match(/^\s*- heading "((?:[^"\\]|\\.)*)"/);
      if (h) { try { name = JSON.parse(`"${h[1]}"`); } catch { name = h[1]; } break; }
    }
  }
  const rest = [...lines.slice(0, start), ...lines.slice(end)];
  return { text: [...block, ...rest].join("\n"), modal: name || "dialog" };
}

/** Name of the open modal on the page, if any (cheap DOM check for rover_page / rover_form_audit). */
export async function detectModal(page: Page): Promise<string | null> {
  if (pendingDialogs.has(page)) return null;
  try {
    return await withTimeout(page.evaluate(() => {
      const vis = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      let cand = Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"], [role="alertdialog"], dialog[open], [role="dialog"]')).filter(el => vis(el) && !el.closest('[aria-hidden="true"]'));
      if (!cand.length) {
        // role-less modals (div.modal + overlay): a visible fixed/absolute box with a "modal" class that covers a good part of the viewport
        const vw = window.innerWidth, vh = window.innerHeight;
        cand = Array.from(document.querySelectorAll('[class*="modal" i], [class*="lightbox" i], [class*="popup" i], [class*="overlay" i]')).filter(el => {
          if (!vis(el) || el.closest('[aria-hidden="true"]')) return false;
          const cs = getComputedStyle(el);
          if (cs.position !== "fixed" && cs.position !== "absolute") return false;
          const r = el.getBoundingClientRect();
          return r.width * r.height > vw * vh * 0.08 && (el.textContent || "").trim().length > 0;
        });
      }
      const el = cand[cand.length - 1];
      if (!el) return null;
      const lb = el.getAttribute("aria-labelledby");
      const name = (lb && document.getElementById(lb)?.textContent) || el.getAttribute("aria-label") || el.querySelector("h1,h2,h3,h4")?.textContent || "dialog";
      return String(name).replace(/\s+/g, " ").trim().slice(0, 60);
    }), 800, "modal check");
  } catch {
    return null;
  }
}

/**
 * Roles that get a numbered [id] in rover_scan: every interactive role (even when Playwright gave it no ref — opacity-0
 * react-select inputs, visually hidden custom checkboxes — those resolve by role/name/nth) plus any ref'd element with a
 * pointer cursor (custom div/li controls).
 */
export function scanNumbered(l: AiLine): boolean {
  if (isInteractive(l.role)) return true;
  return !!l.ref && l.flags.includes(SCAN_CLICK_FLAG) && l.role !== "text";
}

/**
 * Render the AI snapshot for the agent: numbered interactive lines (stable ids), text-bearing context lines,
 * container-only lines dropped, refs hidden, password values masked.
 */
export function renderAiSnapshot(page: Page, snapshot: string, pwKeys: Set<string>, opts?: ScanOptions, incremental = false): { lines: ScanLine[]; interactive: number; skipped: number } {
  const out: ScanLine[] = [];
  const seen = new Map<string, number>();
  const pwNames = new Set([...pwKeys].map(k => k.replace(/\|\d+$/, "")));
  let interactive = 0;
  // iframe nesting: lines indented deeper than an "iframe" line belong to that frame (refless entries there resolve across all frames)
  const frameStack: number[] = [];
  // scope=main: skip header / navigation / footer subtrees
  let skipIndent = -1;
  let skipped = 0;
  const parsed = snapshot.split("\n").map(parseAiLine);
  /**
   * A free-standing <nav> outside the header/footer is often CONTENT, not site chrome: Fiverr's inbox conversation
   * list is a nav of buttons, tab strips and sidebars too. Keep a navigation subtree when its controls are not mostly links.
   */
  const navIsContent = (idx: number, indent: number): boolean => {
    let links = 0, others = 0;
    for (let j = idx + 1; j < parsed.length; j++) {
      const c = parsed[j];
      if (!c) continue;
      if (c.indent <= indent) break;
      if (!scanNumbered(c)) continue;
      if (c.role === "link") links++; else others++;
    }
    return others >= 3 && others * 100 / (links + others) >= 30;
  };
  /** Text of an unnamed container's subtree (rows/cards): the only way to tell "[171] listitem" from its neighbours. */
  const subtreeLabel = (idx: number, indent: number): string => {
    const parts: string[] = [];
    for (let j = idx + 1; j < parsed.length && parts.join(" ").length < 90; j++) {
      const c = parsed[j];
      if (!c) continue;
      if (c.indent <= indent) break;
      if (c.value) parts.push(c.value);
      else if (c.name && !isInteractive(c.role)) parts.push(c.name);
    }
    return parts.join(" ").replace(/\s+/g, " ").trim().slice(0, 80);
  };
  for (let idx = 0; idx < parsed.length; idx++) {
    const l = parsed[idx];
    if (!l) continue;
    if (l.unchanged) continue;
    while (frameStack.length && l.indent <= frameStack[frameStack.length - 1]) frameStack.pop();
    if (skipIndent >= 0) {
      if (l.indent > skipIndent) { if (l.ref) skipped++; continue; }
      skipIndent = -1;
    }
    if (opts?.scope === "main" && BOILERPLATE_ROLES.has(l.role) && l.hasChildren && !(l.role === "navigation" && navIsContent(idx, l.indent))) { skipIndent = l.indent; continue; }
    const inIframe = frameStack.length > 0;
    const pad = "  ".repeat(Math.min(l.indent, 12));
    if (l.role === "iframe") { frameStack.push(l.indent); out.push({ text: `${pad}iframe${l.name ? ` "${l.name}"` : ""}:`, role: "iframe" }); continue; }
    if (l.role.startsWith("/")) {
      // /url, /placeholder … keep short
      if (l.role === "/url" && l.value) out.push({ text: `${pad}  ${l.role.slice(1)}: ${l.value.slice(0, 80)}`, role: "meta" });
      else if (l.value) out.push({ text: `${pad}  ${l.role.slice(1)}: ${l.value.slice(0, 60)}`, role: "meta" });
      continue;
    }
    if (scanNumbered(l)) {
      const frameKey = l.ref.startsWith("f") ? l.ref.replace(/e\d+$/, "") : (inIframe ? "f?" : "");
      const key = `${frameKey}|${l.role}|${l.name}`;
      const nth = seen.get(key) ?? 0;
      seen.set(key, nth + 1);
      const id = stableIdFor(page, l.ref || `x:${key}|${nth}`);
      if (!incremental) refMap.set(id, { role: l.role, name: l.name, frameIndex: frameKey ? -1 : 0, nth, ariaRef: l.ref || undefined, page });
      interactive++;
      let value = l.value;
      if (value && (l.role === "textbox" || l.role === "searchbox") && (pwKeys.has(`${l.name}|${nth}`) || (incremental && pwNames.has(l.name)))) value = MASK;
      // an unnamed clickable container (list row, card) is described by the text inside it
      if (!l.name && !value && l.hasChildren && !isInteractive(l.role)) value = subtreeLabel(idx, l.indent);
      const flags = l.flags.filter(f => f !== SCAN_CLICK_FLAG || !isInteractive(l.role)).map(f => f === SCAN_CLICK_FLAG ? "clickable" : f);
      const text = `${pad}[${id}] ${l.role}${l.name ? ` ${JSON.stringify(l.name)}` : ""}${flags.length ? ` [${flags.join("] [")}]` : ""}${value ? `: ${value}` : ""}${l.changed ? " (changed)" : ""}`;
      out.push({ text, role: l.role, id, clickable: l.flags.includes(SCAN_CLICK_FLAG) });
      continue;
    }
    // Context lines: keep headings, text, and anything carrying text/value; drop empty containers
    if (l.role === "generic" && !l.value) continue;
    if (!l.role && !l.value) continue;
    const label = l.role === "text" ? "" : `${l.role}${l.name ? ` ${JSON.stringify(l.name)}` : ""}`;
    const lvl = l.flags.find(f => f.startsWith("level="));
    const text = `${pad}${label}${lvl ? ` [${lvl}]` : ""}${l.value ? `${label ? ": " : ""}${l.value}` : ""}${l.changed ? " (changed)" : ""}`;
    if (text.trim()) out.push({ text, role: l.role || "text" });
  }
  return { lines: out, interactive, skipped };
}

/** Parse one ARIA-snapshot line: `- role "name" [flags]: value`. Name may be absent or contain escaped quotes. */
export function parseAriaLine(trimmed: string): { role: string; name: string; rest: string } | null {
  const m = trimmed.match(/^-\s+([a-z]+)(?:\s+("(?:[^"\\]|\\.)*"))?/);
  if (!m) return null;
  let name = "";
  if (m[2]) {
    try { name = JSON.parse(m[2]); } catch { name = m[2].slice(1, -1).replace(/\\"/g, '"'); }
  }
  return { role: m[1], name, rest: trimmed.slice(m[0].length) };
}

/**
 * Number every interactive node (named or not) and register refs with a true per-(frame, role, name) nth
 * so resolveRef can use getByRole(role, { name, exact: true }).nth(n). Password values are masked.
 */
export function numberAriaLines(page: Page, snapshot: string, frameIndex: number, pwKeys?: Set<string>): ScanLine[] {
  const out: ScanLine[] = [];
  const seen = new Map<string, number>();

  for (const line of snapshot.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = parseAriaLine(trimmed);
    if (parsed && isInteractive(parsed.role)) {
      const { role, name } = parsed;
      const key = `${role}|${name}`;
      const nth = seen.get(key) ?? 0;
      seen.set(key, nth + 1);
      const id = nextRefId();
      refMap.set(id, { role, name, frameIndex, nth, page });
      let text = trimmed;
      if (role === "textbox" && pwKeys?.has(`${name}|${nth}`) && /^\s*:\s*\S/.test(parsed.rest)) {
        text = trimmed.slice(0, trimmed.length - parsed.rest.length) + parsed.rest.replace(/^(\s*:\s*).*$/, `$1${MASK}`);
      }
      out.push({ text: `[${id}] ${text}`, role, id });
      continue;
    }
    out.push({ text: `    ${trimmed}`, role: parsed?.role });
  }
  return out;
}

export function isInteractive(role: string): boolean {
  return [
    "link", "button", "textbox", "checkbox", "radio", "combobox",
    "menuitem", "tab", "switch", "slider", "spinbutton", "searchbox",
    "option", "menuitemcheckbox", "menuitemradio", "treeitem", "listbox",
  ].includes(role);
}

export function formatCDPTree(page: Page, nodes: any[]): ScanLine[] {
  const out: ScanLine[] = [];
  const seen = new Map<string, number>();
  for (const node of nodes.slice(0, 300)) {
    const role = node.role?.value || "";
    const name = node.name?.value || "";
    const value = node.value?.value || "";
    if (!role || role === "none" || role === "generic") continue;

    let line = name ? `- ${role} ${JSON.stringify(name)}` : `- ${role}`;
    if (value) line += `: ${value}`;

    if (isInteractive(role)) {
      const key = `${role}|${name}`;
      const nth = seen.get(key) ?? 0;
      seen.set(key, nth + 1);
      const id = nextRefId();
      refMap.set(id, { role, name, frameIndex: 0, nth, page });
      out.push({ text: `[${id}] ${line}`, role, id });
    } else {
      out.push({ text: `    ${line}`, role });
    }
  }
  return out;
}

/** Apply filter + size cap to numbered lines and return the final text body. */
export function renderScanLines(lines: ScanLine[], opts?: ScanOptions): string {
  const filter = opts?.filter && opts.filter !== "all" ? SCAN_FILTERS[opts.filter] : null;
  let kept = lines;
  if (filter) {
    const clickableFilter = opts?.filter === "clickable";
    kept = lines.filter(l => l.header || (l.id !== undefined && l.role && (filter.includes(l.role) || (clickableFilter && l.clickable))));
    // Drop iframe headers whose section ended up empty
    kept = kept.filter((l, i) => !l.header || (kept[i + 1] && !kept[i + 1].header));
  }
  const maxChars = Math.max(500, opts?.maxChars ?? 12000);
  const outLines: string[] = [];
  let size = 0;
  let truncated = 0;
  for (const l of kept) {
    if (size + l.text.length + 1 > maxChars) { truncated++; continue; }
    outLines.push(l.text);
    size += l.text.length + 1;
  }
  if (truncated) outLines.push(`… +${truncated} lines truncated (use filter or maxChars)`);
  return outLines.join("\n");
}

export async function ariaSnapshot(opts?: ScanOptions): Promise<string> {
  const page = await getActivePage();
  const url = page.url();
  let title = "";
  try { title = await withTimeout(page.title(), 2000, "title"); } catch {}
  const pagesAll = page.context().pages();
  const tabIdx = pagesAll.indexOf(page);
  const tabInfo = `tab [${tabIdx >= 0 ? tabIdx : "?"}] of ${pagesAll.length}`;
  const filterInfo = opts?.filter && opts.filter !== "all" ? ` | filter=${opts.filter}` : "";

  // ── Preferred: Playwright AI snapshot with stable refs ──
  if (aiSnapshotSupported !== false) {
    const snap = await aiSnapshot(page);
    if (snap) {
      // Replace this page's previous scan refs (ids stay stable thanks to ariaRefIds)
      for (const [id, r] of refMap) if (r.page === page && r.ariaRef) refMap.delete(id);
      const pw = new Set<string>();
      for (const f of orderedFrames(page)) for (const k of await passwordKeys(f)) pw.add(k);
      const changes = opts?.mode === "changes";
      const hoisted = hoistDialog(snap.full);
      const modalNote = hoisted.modal ? `\nMODAL OPEN: dialog "${hoisted.modal}" — its controls are listed FIRST; the page behind it is inert until it closes (Cancel / Escape / rover_alert is NOT for this).` : "";
      const { lines, interactive: aiInteractive, skipped } = renderAiSnapshot(page, hoisted.text, pw, opts);
      let interactive = aiInteractive;
      // <frameset>/<frame> documents (old-school sites) are not inlined by the AI snapshot: append them per frame
      const inlined = (hoisted.text.match(/^\s*- iframe\b/gm) || []).length;
      const allFrames = orderedFrames(page);
      if (allFrames.length - 1 > inlined) {
        for (let fi = 1; fi < allFrames.length; fi++) {
          const f = allFrames[fi];
          let tag = "";
          try { const fe = await withTimeout(f.frameElement(), 800, "frame element"); tag = await withTimeout(fe.evaluate((el: Element) => el.tagName), 800, "frame tag"); } catch {}
          if (tag !== "FRAME") continue;
          try {
            const snapshot = await withTimeout(f.locator("body").ariaSnapshot({ timeout: 2000 }), 2500, "frame scan");
            if (!snapshot.trim()) continue;
            lines.push({ text: `\n--- frame ${fi - 1} (${shortUrl(f.url(), 60)}) ---`, header: true });
            const numbered = numberAriaLines(page, snapshot, fi, await passwordKeys(f));
            interactive += numbered.filter(l => l.id !== undefined).length;
            lines.push(...numbered);
          } catch {}
        }
      }
      const scopeInfo = opts?.scope === "main" ? ` | scope=main (${skipped} header/nav/footer element(s) hidden — scope:"all" to see them)` : "";
      let body: string;
      let header: string;
      if (changes && snap.incremental !== undefined) {
        const diff = renderAiSnapshot(page, hoistDialog(snap.incremental).text, pw, opts, true);
        body = renderScanLines(diff.lines, opts);
        header = `${shortUrl(url, 100)} | "${title.slice(0, 60)}" | changes since last scan: ${diff.lines.length} line(s), ${diff.interactive} interactive (ids stable) | ${tabInfo}${filterInfo}${scopeInfo}${modalNote}`;
        if (!diff.lines.length) body = "(no change since the last rover_scan)";
      } else {
        body = renderScanLines(lines, opts);
        header = `${shortUrl(url, 100)} | "${title.slice(0, 60)}" | ${interactive} interactive | ${tabInfo}${filterInfo}${scopeInfo}${changes ? " | (first scan of this page — full)" : ""}${modalNote}`;
      }
      return `${header}\n${body || (interactive ? "(no elements match the filter)" : "No accessible content found")}`;
    }
  }

  // ── Fallback: per-frame ariaSnapshot numbered by (role, name, nth) ──
  refMap.clear();
  const lines: ScanLine[] = [];
  const frames = orderedFrames(page);

  // Main page ARIA snapshot (an open modal is hoisted to the top here too)
  let legacyModal: string | null = null;
  try {
    const raw = await withTimeout(page.locator("body").ariaSnapshot({ timeout: READ_TIMEOUT_MS }), READ_TIMEOUT_MS + 500, "rover_scan");
    const hoisted = hoistDialog(raw);
    legacyModal = hoisted.modal;
    lines.push(...numberAriaLines(page, hoisted.text, 0, await passwordKeys(page.mainFrame())));
  } catch (e: any) {
    if (/did not respond/.test(String(e?.message))) throw e;
    // Fallback: CDP accessibility tree
    try {
      const cdp = await page.context().newCDPSession(page);
      const { nodes } = await withTimeout(cdp.send("Accessibility.getFullAXTree"), READ_TIMEOUT_MS, "rover_scan");
      await cdp.detach();
      lines.push(...formatCDPTree(page, nodes));
    } catch {}
  }

  // Iframes: "iframe k" is the k-th iframe (0-based, matches rover_iframe); refs keep the frame index (k+1)
  for (let fi = 1; fi < frames.length; fi++) {
    const frame = frames[fi];
    try {
      const frameSnapshot = await frame.locator("body").ariaSnapshot({ timeout: 3000 });
      if (frameSnapshot.trim()) {
        lines.push({ text: `\n--- iframe ${fi - 1} (${shortUrl(frame.url(), 60)}) ---`, header: true });
        lines.push(...numberAriaLines(page, frameSnapshot, fi, await passwordKeys(frame)));
      }
    } catch {}
  }

  const interactive = lines.filter(l => l.id !== undefined).length;
  const header = `${shortUrl(url, 100)} | "${title.slice(0, 60)}" | ${interactive} interactive | ${tabInfo}${filterInfo} | engine=${getEngineName()} (no stable ids/diff)${legacyModal ? `\nMODAL OPEN: dialog "${legacyModal}" — its controls are listed FIRST; the page behind it is inert until it closes.` : ""}`;
  const body = renderScanLines(lines, opts);
  return `${header}\n${body || (interactive ? "(no elements match the filter)" : "No accessible content found")}`;
}

// ── Ref Resolution (id → Playwright locator) ────────────────────────

export async function resolveRef(id: number): Promise<{ frame: Page | Frame; locator: Locator; label: string }> {
  const ref = refMap.get(id);
  if (!ref) throw new Error(`Element ref #${id} not found. Run rover_scan (or rover_find) first and use an id from its output.`);

  const page = await getActivePage();
  const label = `#${id} (${ref.role}${ref.name ? ` "${ref.name}"` : ""})`;

  if (ref.page !== page) throw new Error(`${label} was read on another tab (or before a reconnect). Switch back with rover_tabs, or run rover_scan here.`);

  // Refs from rover_find: re-run the same query and pick the same candidate
  if (ref.find) {
    const cands = await findCandidates(ref.find.query, ref.find.kind, { limit: 20, all: true });
    const same = cands.filter(c => c.strategy === ref.find!.strategy);
    const pick = same[ref.find.idx] && same[ref.find.idx].role === ref.role && same[ref.find.idx].name === ref.name
      ? same[ref.find.idx]
      : same.find(c => c.role === ref.role && c.name === ref.name) || (same.length === 1 ? same[0] : undefined);
    if (pick) return { frame: page, locator: pick.locator, label };
    throw new Error(`Cannot locate ${label} any more — page changed. Run rover_find "${ref.find.query}" or rover_scan again.`);
  }

  const frames = orderedFrames(page);

  // Refs from rover_scan: exact element through Playwright's aria-ref engine (frames included)
  if (ref.ariaRef) {
    try {
      const loc = page.locator(`aria-ref=${ref.ariaRef}`);
      if ((await withTimeout(loc.count(), 2000, "ref lookup")) > 0) return { frame: page, locator: loc.first(), label };
    } catch {}
  }
  // Refs from rover_form_audit on custom controls: stamped attribute
  if (ref.attrToken) {
    for (const f of frames) {
      try {
        const loc = f.locator(`[data-rover-ref="${ref.attrToken}"]`);
        if ((await loc.count()) > 0) return { frame: f, locator: loc.first(), label };
      } catch {}
    }
  }

  const candidatesFrames: (Page | Frame)[] = ref.frameIndex === 0 ? [page] : ref.frameIndex > 0 ? [frames[ref.frameIndex] || page] : frames;
  for (const frame of candidatesFrames) {
    if (!ref.role) break;
    // Exact accessible name + nth among duplicates (most reliable)
    try {
      const loc = frame.getByRole(ref.role as any, { name: ref.name, exact: true });
      const count = await loc.count();
      if (count > ref.nth && await loc.nth(ref.nth).isVisible()) return { frame, locator: loc.nth(ref.nth), label };
      if (count === 1 && await loc.first().isVisible()) return { frame, locator: loc.first(), label };
    } catch {}
    // Substring name fallback (name may have been truncated in the snapshot)
    if (ref.name) {
      try {
        const loc = frame.getByRole(ref.role as any, { name: ref.name, exact: false });
        const count = await loc.count();
        if (count === 1 && await loc.first().isVisible()) return { frame, locator: loc.first(), label };
      } catch {}
    }
  }

  throw new Error(`Cannot locate element ${label}. Page may have changed — run rover_scan again, or use rover_find "${ref.name || ref.role}".`);
}


// ── Iframe Scan ─────────────────────────────────────────────────────

/** iframe index 0 = the FIRST iframe (same numbering as rover_scan's "iframe N" headers). Refs are registered. */
export async function playwrightIframeScan(iframeIndex?: number): Promise<string> {
  const page = await getActivePage();
  const iframes = orderedFrames(page).slice(1);
  if (!iframes.length) return "No iframes on this page (rover_scan covers the main document).";

  const render = async (frame: Frame, k: number, timeout: number): Promise<string> => {
    const snapshot = await withTimeout(frame.locator("body").ariaSnapshot({ timeout }), timeout + 500, "rover_iframe");
    const lines = numberAriaLines(page, snapshot, k + 1, await passwordKeys(frame));
    const body = renderScanLines(lines, { maxChars: 12000 });
    return `iframe ${k} (${shortUrl(frame.url(), 80)}) — ${lines.filter(l => l.id !== undefined).length} interactive:\n${body || "(empty)"}`;
  };

  if (iframeIndex !== undefined) {
    const frame = iframes[iframeIndex];
    if (!frame) throw new Error(`iframe ${iframeIndex} not found — this page has ${iframes.length} iframe(s), indexed 0..${iframes.length - 1} (0 = first iframe, as in rover_scan's headers).`);
    return render(frame, iframeIndex, READ_TIMEOUT_MS);
  }

  const results: string[] = [];
  for (let k = 0; k < iframes.length; k++) {
    try {
      const text = await render(iframes[k], k, 3000);
      if (!/\(empty\)$/.test(text)) results.push(text);
    } catch {}
  }
  return results.join("\n\n") || `${iframes.length} iframe(s) present but none exposed accessible content (cross-origin or still loading — try rover_wait then rover_iframe again).`;
}
