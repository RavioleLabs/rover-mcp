// ── Rover MCP v2 — bridge/forms: Form audit, fill_form, select (native + custom), upload, set_date.
// Split from playwright-bridge.ts (one scope) — see playwright-bridge.ts for the barrel.

import { type Page, type Locator, type ElementHandle } from "playwright-core";
import { existsSync } from "fs";
import { join } from "path";
import { MASK, READ_TIMEOUT_MS, cleanError, humanDefault, nextRefId, orderedFrames, osInputActive, rand, refMap, setHitMarksActive, sleep, withTimeout } from "./state.js";
import { afterAction, getActivePage } from "./lifecycle.js";
import { detectModal, resolveRef } from "./scan.js";
import { Candidate, Kind, clearHitMarks, collect, controlAfterLabel, describeCandidate, foldAccents, resolveTarget, resolveViaLabel, stripLabelDecor } from "./targeting.js";
import { commitPickerValue, doClick, firstVisibleBySelector, humanClick, humanType, osClick, osType, readBack, scrollToCenter } from "./input.js";
export interface AuditField {
  tag: string; type: string; role: string; label: string; labelSource: string; accName: string; nth: number;
  name: string; id: string; required: boolean; value: string; placeholder: string; checked: boolean | null;
  inViewport: boolean; validationMessage: string; disabled: boolean; optionCount: number; fileCount: number;
  accept?: string; multiple?: boolean; hiddenFile?: boolean; token?: string;
}

// Runs in the page. Label order: <label for>/wrapping label → aria-label/aria-labelledby → adjacent preceding text → placeholder → name attr.
// Hidden <input type=file> (drop zones, "Browse" buttons) are listed too — stamped with data-rover-ref so rover_upload id=… works.
export const FORM_AUDIT_FN = (tokenBase: string): { fields: AuditField[]; hidden: number } => {
  const clean = (s: string | null | undefined) => (s || "").replace(/\s+/g, " ").trim();
  const MASK = "••••";
  const visible = (el: Element): boolean => {
    if (el.closest('[aria-hidden="true"]')) return false;
    const he = el as HTMLElement;
    if (typeof (he as any).checkVisibility === "function") {
      if (!(he as any).checkVisibility({ visibilityProperty: true })) return false;
    } else {
      const cs = getComputedStyle(he);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const roleOf = (el: Element): string => {
    const r = el.getAttribute("role");
    if (r) return r.split(/\s+/)[0];
    const t = el.tagName.toLowerCase();
    if (t === "select") { const s = el as HTMLSelectElement; return s.multiple || s.size > 1 ? "listbox" : "combobox"; }
    if (t === "textarea") return "textbox";
    if (t === "input") {
      const ty = ((el as HTMLInputElement).getAttribute("type") || "text").toLowerCase();
      if (ty === "checkbox") return "checkbox";
      if (ty === "radio") return "radio";
      if (ty === "range") return "slider";
      if (ty === "number") return "spinbutton";
      if (ty === "search") return "searchbox";
      if (ty === "file") return "file";
      if ((el as HTMLInputElement).list) return "combobox";
      return "textbox";
    }
    if ((el as HTMLElement).isContentEditable) return "textbox";
    return t;
  };
  // <label> text without the control's own text (a wrapping label contains the select's options / textarea default)
  const labelText = (el: Element): string => {
    const labels = (el as HTMLInputElement).labels;
    if (!labels || !labels.length) return "";
    const own = el.textContent || "";
    return clean(Array.from(labels).map(l => own ? (l.textContent || "").replace(own, " ") : (l.textContent || "")).join(" "));
  };
  // Playwright-compatible accessible name (used for the ref id)
  const accName = (el: Element): string => {
    const lb = el.getAttribute("aria-labelledby");
    if (lb) { const t = clean(lb.split(/\s+/).map(id => document.getElementById(id)?.textContent || "").join(" ")); if (t) return t; }
    const aria = clean(el.getAttribute("aria-label"));
    if (aria) return aria;
    const lt = labelText(el);
    if (lt) return lt;
    const ph = clean(el.getAttribute("placeholder"));
    if (ph) return ph;
    return clean(el.getAttribute("title"));
  };
  const labelLike = (el: Element): string => {
    if (!visible(el)) return "";
    if (el.querySelector("input, textarea, select, button")) return "";
    const t = clean((el as HTMLElement).innerText || el.textContent);
    return t.length <= 160 ? t : "";
  };
  // Nearest preceding label-like text; a short heading/label beats a long help paragraph
  const adjacentText = (el: Element): string => {
    const found: string[] = [];
    let node: Element | null = el;
    for (let hop = 0; hop < 4 && node && found.length < 6; hop++) {
      let sib = node.previousElementSibling;
      let n = 0;
      while (sib && n < 4) {
        const t = labelLike(sib);
        if (t) found.push(t);
        sib = sib.previousElementSibling;
        n++;
      }
      const parent: Element | null = node.parentElement;
      if (!parent || parent === document.body) break;
      const own: string[] = [];
      for (const child of Array.from(parent.childNodes)) {
        if (child === node) break;
        if (child.nodeType === 3) { const t = clean(child.textContent); if (t) own.push(t); }
      }
      if (own.length) found.push(own.join(" "));
      const first = parent.firstElementChild;
      if (first && first !== node && /^(H[1-6]|LEGEND|LABEL)$/.test(first.tagName)) { const t = labelLike(first); if (t) found.push(t); }
      node = parent;
    }
    if (!found.length) return "";
    return found.find(t => t.length <= 60 && !/[.!?]$/.test(t)) || found.find(t => t.length <= 60) || found[0];
  };
  const labelOf = (el: Element): { label: string; source: string } => {
    const lt = labelText(el);
    if (lt) return { label: lt, source: "label" };
    const aria = clean(el.getAttribute("aria-label"));
    if (aria) return { label: aria, source: "aria-label" };
    const lb = el.getAttribute("aria-labelledby");
    if (lb) { const t = clean(lb.split(/\s+/).map(id => document.getElementById(id)?.textContent || "").join(" ")); if (t) return { label: t, source: "aria-labelledby" }; }
    const adj = adjacentText(el);
    if (adj) return { label: adj, source: "adjacent" };
    const ph = clean(el.getAttribute("placeholder"));
    if (ph) return { label: ph, source: "placeholder" };
    const name = el.getAttribute("name");
    if (name) return { label: name, source: "name" };
    return { label: "(no label)", source: "" };
  };

  const SEL = 'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="listbox"], [role="checkbox"], [role="radio"], [role="switch"], [role="spinbutton"], [role="searchbox"], [role="slider"]';
  const els = Array.from(document.querySelectorAll(SEL)).filter(el => {
    const t = el.tagName;
    if (t === "INPUT" || t === "TEXTAREA" || t === "SELECT") return true;
    // skip nodes nested inside a rich-text editor (the editor root itself is listed)
    return !el.parentElement?.closest('[contenteditable]:not([contenteditable="false"])');
  });
  const seen = new Map<string, number>();
  const fields: AuditField[] = [];
  let hidden = 0;
  const vh = window.innerHeight, vw = window.innerWidth;
  let fileTokens = 0;
  for (const el of els) {
    const isFileInput = el.tagName === "INPUT" && ((el as HTMLInputElement).getAttribute("type") || "").toLowerCase() === "file";
    if (!visible(el)) {
      if (!isFileInput) { hidden++; continue; }
      // hidden file input: still a real upload target (its block must be on the page, not in a closed modal)
      let blockHidden = false;
      let n: Element | null = el.parentElement;
      for (let i = 0; i < 8 && n && n !== document.body; i++, n = n.parentElement) {
        const cs = getComputedStyle(n);
        if (n.hasAttribute("hidden") || cs.display === "none" || cs.visibility === "hidden") { blockHidden = true; break; }
      }
      if (blockHidden) { hidden++; continue; }
      const inp = el as HTMLInputElement;
      const token = `${tokenBase}${fileTokens++}`;
      el.setAttribute("data-rover-ref", token);
      // label: aria-label / labels / nearest drop-zone text
      let label = clean(inp.getAttribute("aria-label")) || labelText(el);
      if (!label) {
        let p: Element | null = el.parentElement;
        for (let i = 0; i < 4 && p && p !== document.body && !label; i++, p = p.parentElement) {
          const t = clean((p as HTMLElement).innerText).split("\n")[0];
          if (t && t.length <= 80) label = t;
        }
      }
      const r = (el.parentElement || el).getBoundingClientRect();
      fields.push({
        tag: "input", type: "file", role: "file", label: (label || inp.name || "file input").slice(0, 80), labelSource: "dropzone", accName: label, nth: 0,
        name: inp.name || "", id: inp.id || "", required: inp.required === true, value: inp.files && inp.files.length ? Array.from(inp.files).map(f => f.name).join(", ") : "",
        placeholder: "", checked: null, inViewport: r.bottom > 0 && r.top < vh, validationMessage: "", disabled: inp.disabled === true,
        optionCount: 0, fileCount: inp.files ? inp.files.length : 0, accept: inp.getAttribute("accept") || "", multiple: inp.multiple, hiddenFile: true, token,
      });
      continue;
    }
    const tag = el.tagName.toLowerCase();
    const role = roleOf(el);
    const an = accName(el);
    const key = `${role}|${an}`;
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    const inp = el as HTMLInputElement;
    const explicitRole = el.getAttribute("role");
    // contenteditable roots (rich editors, TinyMCE bodies) are not "textbox" in the accessibility tree: stamp them so the id resolves exactly
    let ceToken: string | undefined;
    if (tag !== "input" && tag !== "textarea" && tag !== "select" && (el as HTMLElement).isContentEditable) {
      ceToken = `${tokenBase}ce${fileTokens++}`;
      el.setAttribute("data-rover-ref", ceToken);
    }
    const type = tag === "input" ? (explicitRole === "combobox" ? "combobox" : (inp.getAttribute("type") || "text").toLowerCase()) : tag === "select" ? "select" : tag === "textarea" ? "textarea" : ((el as HTMLElement).isContentEditable ? "contenteditable" : role);
    const isPassword = type === "password" || /password/i.test(el.getAttribute("autocomplete") || "");
    const { label, source } = labelOf(el);
    let value = "";
    let checked: boolean | null = null;
    let optionCount = 0;
    let fileCount = 0;
    if (tag === "select") {
      const s = el as HTMLSelectElement;
      optionCount = s.options.length;
      value = Array.from(s.selectedOptions).map(o => clean(o.label || o.textContent)).filter(v => v).join(", ");
      if (s.selectedIndex >= 0 && !s.selectedOptions[0]?.value && !s.multiple) value = ""; // placeholder option
    } else if (type === "checkbox" || type === "radio" || role === "checkbox" || role === "radio" || role === "switch") {
      checked = tag === "input" ? inp.checked : el.getAttribute("aria-checked") === "true";
      value = tag === "input" ? inp.value : "";
    } else if (type === "file") {
      fileCount = inp.files ? inp.files.length : 0;
      value = fileCount ? Array.from(inp.files!).map(f => f.name).join(", ") : "";
    } else if (tag === "input" || tag === "textarea") {
      value = inp.value || "";
    } else {
      value = clean((el as HTMLElement).innerText || el.textContent).slice(0, 80);
    }
    if (isPassword && value) value = MASK;
    const r = el.getBoundingClientRect();
    const required = inp.required === true || el.getAttribute("aria-required") === "true" || /\*/.test(label);
    fields.push({
      tag, type, role, label: label.replace(/\s*\*\s*$/, "").slice(0, 80), labelSource: source, accName: an, nth,
      name: el.getAttribute("name") || "", id: el.id || "", required,
      value: value.length > 60 ? value.slice(0, 57) + "…" : value,
      placeholder: clean(el.getAttribute("placeholder")), checked,
      inViewport: r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw,
      validationMessage: (inp.validationMessage && inp.checkValidity && !inp.checkValidity()) ? inp.validationMessage : "",
      disabled: inp.disabled === true || el.getAttribute("aria-disabled") === "true",
      optionCount, fileCount, token: ceToken,
    });
  }
  return { fields, hidden };
};

export interface CustomSelectInfo { label: string; value: string; placeholder: boolean; token: string; inViewport: boolean }

// Runs in the page: custom dropdown triggers that FORM_AUDIT_FN cannot see (react-select roots whose <input> is
// zero-sized, hand-rolled "Choose…" boxes wrapping a hidden input, aria-haspopup=listbox buttons). Each container is
// stamped data-rover-ref="<token>" so the returned ref resolves to the exact element.
export const CUSTOM_SELECTS_FN = (tokenBase: string): CustomSelectInfo[] => {
  const clean = (s: any) => String(s || "").replace(/\s+/g, " ").trim();
  const vis = (el: Element): boolean => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1 && !el.closest('[aria-hidden="true"]'); };
  const out: CustomSelectInfo[] = [];
  const seen = new Set<Element>();
  const containerOf = (el: Element): Element | null => {
    let n: Element | null = el;
    for (let i = 0; i < 6 && n && n !== document.body; i++) {
      if (vis(n)) {
        const t = clean((n as HTMLElement).innerText);
        if (t && t.length <= 80) return n;
      }
      n = n.parentElement;
    }
    return null;
  };
  const labelNear = (el: Element): string => {
    const lb = el.getAttribute("aria-labelledby") || el.querySelector("[aria-labelledby]")?.getAttribute("aria-labelledby");
    if (lb) { const t = clean(lb.split(/\s+/).map(id => document.getElementById(id)?.textContent || "").join(" ")); if (t) return t; }
    const al = el.getAttribute("aria-label") || el.querySelector("[aria-label]")?.getAttribute("aria-label");
    if (al && !/^hidden-control-element$/i.test(clean(al))) return clean(al);
    const found: string[] = [];
    let node: Element | null = el;
    for (let hop = 0; hop < 5 && node && found.length < 6; hop++) {
      let sib = node.previousElementSibling; let n = 0;
      while (sib && n < 4) {
        if (vis(sib) && !sib.querySelector("input, select, textarea, button")) {
          // a label block often holds "Title\nHelp sentence…" — the first line is the label
          const t = clean(String((sib as HTMLElement).innerText || "").split("\n").map(x => x.trim()).filter(Boolean)[0] || "");
          if (t && t.length <= 160) found.push(t);
        }
        sib = sib.previousElementSibling; n++;
      }
      const parent: Element | null = node.parentElement;
      if (!parent || parent === document.body) break;
      const first: Element | null = parent.firstElementChild;
      if (first && first !== node && /^(H[1-6]|LEGEND|LABEL|DT|TH)$/.test(first.tagName)) { const t = clean((first as HTMLElement).innerText); if (t) found.push(t); }
      node = parent;
    }
    return found.find(t => t.length <= 60 && !/[.!?]$/.test(t)) || found.find(t => t.length <= 60) || found[0] || "";
  };
  const add = (container: Element, hint: string) => {
    if (seen.has(container)) return;
    for (const s of seen) if (s.contains(container) || container.contains(s)) return;
    seen.add(container);
    const value = clean((container as HTMLElement).innerText).slice(0, 80);
    const placeholder = /^(select|choose|pick|s[ée]lectionn|choisi)/i.test(value) || /\.{3}|…$/.test(value);
    const token = `${tokenBase}${out.length}`;
    container.setAttribute("data-rover-ref", token);
    const r = container.getBoundingClientRect();
    out.push({ label: labelNear(container) || hint, value, placeholder, token, inViewport: r.bottom > 0 && r.top < window.innerHeight });
  };
  // 1. react-select / downshift style: an (often invisible) input with aria-autocomplete=list or role=combobox
  for (const inp of Array.from(document.querySelectorAll('input[aria-autocomplete="list"], input[role="combobox"]'))) {
    if (vis(inp) && (inp as HTMLElement).offsetWidth > 20) continue; // a real visible combobox input is already audited
    const c = containerOf(inp);
    if (c) add(c, "combobox");
  }
  // 2. hand-rolled selects: a "select/dropdown" container holding a hidden input and no visible native control
  //    (menubar buttons with aria-haspopup="menu"/"true" are menus, not selects — skipped)
  for (const el of Array.from(document.querySelectorAll('[class*="select" i], [class*="dropdown" i], [class*="combo" i], [aria-haspopup="listbox"]'))) {
    if (!vis(el) || el.matches("input, select, textarea, option, li, ul")) continue;
    if (el.getAttribute("role") === "combobox" && el.tagName === "BUTTON") continue; // audited by the main pass
    if (el.matches('[role="menuitem"], [role="menubar"] *, [aria-haspopup="menu"], [aria-haspopup="true"][role="button"], [role="menu"] *')) continue;
    // site navigation menus (Bootstrap .dropdown in a navbar/header/footer) are menus, not form controls
    if (el.closest('nav, header, footer, [role="navigation"], [role="banner"], [role="contentinfo"], .navbar, .nav')) continue;
    // a select-like widget owns an input (hidden value or combobox input) or declares a listbox popup; a bare "dropdown" div does not
    if (!/select|combo/i.test(String(el.className || "")) && el.getAttribute("aria-haspopup") !== "listbox" && !el.querySelector('input[type="hidden"], input[role="combobox"], input[aria-autocomplete]')) continue;
    if (el.querySelector("select, textarea, input:not([type='hidden']):not([aria-autocomplete]):not([role='combobox'])")) continue;
    const t = clean((el as HTMLElement).innerText);
    if (!t || t.length > 80 || el.querySelectorAll("*").length > 40) continue;
    add(el, "dropdown");
    if (out.length >= 25) break;
  }
  return out;
};

export async function playwrightFormAudit(): Promise<string> {
  const page = await getActivePage();
  const frames = orderedFrames(page);
  const lines: string[] = [];
  const all: (AuditField & { frameIndex: number; refId: number })[] = [];
  let hiddenTotal = 0;

  // Custom dropdowns (react-select & co.) — stamped so their [id] resolves exactly
  const customs: (CustomSelectInfo & { frameIndex: number; refId: number })[] = [];
  try {
    const tokenBase = `cs${Date.now().toString(36)}_`;
    const res = await withTimeout(page.evaluate(CUSTOM_SELECTS_FN, tokenBase), 2500, "custom selects");
    for (const c of res) {
      const refId = nextRefId();
      refMap.set(refId, { role: "combobox", name: c.label, frameIndex: 0, nth: 0, attrToken: c.token, page });
      customs.push({ ...c, frameIndex: 0, refId });
    }
  } catch {}

  for (let fi = 0; fi < frames.length; fi++) {
    let res: { fields: AuditField[]; hidden: number };
    try {
      res = await withTimeout(frames[fi].evaluate(FORM_AUDIT_FN, `fa${Date.now().toString(36)}_${fi}_`), fi === 0 ? READ_TIMEOUT_MS : 2500, "rover_form_audit");
    } catch (e: any) {
      if (fi === 0) throw e;
      continue;
    }
    hiddenTotal += res.hidden;
    for (const f of res.fields) {
      // Reuse the id from the last rover_scan when it points at the same (frame, role, name, nth); else register a new ref
      let refId = 0;
      if (f.token) {
        refId = nextRefId();
        refMap.set(refId, { role: f.hiddenFile ? "file" : "textbox", name: f.label, frameIndex: fi, nth: 0, attrToken: f.token, page });
      } else {
        for (const [id, r] of refMap) {
          if (!r.find && r.page === page && r.frameIndex === fi && r.role === f.role && r.name === f.accName && r.nth === f.nth) { refId = id; break; }
        }
        if (!refId && f.role !== "file") {
          refId = nextRefId();
          refMap.set(refId, { role: f.role, name: f.accName, frameIndex: fi, nth: f.nth, page });
        }
      }
      all.push({ ...f, frameIndex: fi, refId });
    }
  }

  if (all.length === 0 && customs.length === 0) return `No form fields found on this page${hiddenTotal ? ` (${hiddenTotal} hidden)` : ""}. If the form is inside a cross-origin iframe, try rover_iframe; if it loads late, rover_wait then retry.`;

  const modal = await detectModal(page);
  lines.push(`Form audit — ${all.length + customs.length} field(s)${frames.length > 1 ? ` across ${frames.length} frames` : ""}${modal ? ` — MODAL OPEN "${modal}": only its fields are listed/actionable` : ""} (pass the [id] to rover_type/rover_select/rover_click, or the label to rover_fill_form):`);
  for (const c of customs) {
    const filled = c.placeholder || !c.value ? `✗ not chosen${c.value ? ` (shows "${c.value.slice(0, 40)}")` : ""}` : `✓ "${c.value.slice(0, 50)}"`;
    lines.push(`[${c.refId}] [optional] ${c.label || "(no label)"} (custom-select) — ${filled}${c.inViewport ? "" : " [off-screen]"} → rover_select id=${c.refId} value=<option text>`);
  }
  let currentFrame = -1;
  all.forEach((f) => {
    if (f.frameIndex !== currentFrame) {
      currentFrame = f.frameIndex;
      if (currentFrame > 0) lines.push(`--- iframe ${currentFrame - 1} ---`);
    }
    const status = f.disabled ? "[disabled]" : f.required ? "[required]" : "[optional]";
    let filled: string;
    if (f.checked !== null) filled = f.checked ? "☑ checked" : "☐ unchecked";
    else if (f.type === "file") filled = f.fileCount ? `✓ ${f.fileCount} file(s): ${f.value}` : "✗ no file";
    else filled = f.value ? `✓ "${f.value}"` : "✗ empty";
    if (f.hiddenFile) {
      lines.push(`[${f.refId}] ${status} ${f.label} (file${f.accept ? `, accept=${f.accept}` : ""}${f.multiple ? ", multiple" : ""}, hidden drop-zone input) — ${filled} → rover_upload id=${f.refId} filePath=/abs/path`);
      return;
    }
    const attrs = [f.type, f.name ? `name=${f.name}` : (f.id ? `id=${f.id}` : "")].filter(Boolean).join(", ");
    const extra = f.type === "select" ? ` (${f.optionCount} options)` : "";
    const fold = f.inViewport ? "" : " [off-screen]";
    const error = f.validationMessage ? ` ⚠ ${f.validationMessage}` : "";
    const ph = f.placeholder && f.labelSource !== "placeholder" ? ` ph="${f.placeholder.slice(0, 30)}"` : "";
    lines.push(`${f.refId ? `[${f.refId}] ` : "    "}${status} ${f.label} (${attrs})${extra}${ph} — ${filled}${fold}${error}`);
  });

  const required = all.filter(f => f.required && !f.disabled);
  const missing = required.filter(f => (f.checked !== null ? !f.checked : f.type === "file" ? !f.fileCount : !f.value));
  if (missing.length > 0) {
    lines.push("");
    lines.push(`⚠ ${missing.length} required field(s) still empty: ${missing.map(f => f.label).join(", ")}`);
  }
  const offscreen = all.filter(f => !f.inViewport);
  if (offscreen.length > 0) lines.push(`ℹ ${offscreen.length} field(s) off-screen — rover_type/rover_fill_form scroll automatically; use rover_scroll only to look`);
  if (hiddenTotal) lines.push(`ℹ ${hiddenTotal} hidden field(s) not listed (display:none / zero size — possible honeypots, do not fill)`);

  // Detect reCAPTCHA / hCaptcha / Turnstile
  let hasCaptcha = false;
  try {
    hasCaptcha = await withTimeout(page.evaluate(() =>
      !!(document.querySelector('iframe[src*="recaptcha/api"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], [data-sitekey], .g-recaptcha, .h-captcha, .cf-turnstile'))
    ), 2000, "captcha check");
  } catch {}
  if (hasCaptcha) {
    lines.push("");
    lines.push("⚠ CAPTCHA widget detected (reCAPTCHA / hCaptcha / Turnstile) — submit may require solving it; see captcha_solve if CAPTCHA_API_KEY is configured.");
  }

  return lines.join("\n");
}


// ── Fill Form ───────────────────────────────────────────────────────

/** Semantic field table: key alias → attribute heuristics (regex sources, evaluated in the page). */
export interface SemanticRule { ac?: string; type?: string; name?: string; exclude?: string; pick?: number; tag?: string; tagFilter?: string }
export const SEMANTIC_ALIASES: Record<string, string> = {
  e_mail: "email", email_address: "email", mail: "email",
  confirm_email: "confirm_email", email_confirm: "confirm_email", repeat_email: "confirm_email", email2: "confirm_email",
  pass: "password", passwd: "password", pwd: "password", current_password: "password", new_password: "password",
  confirm_password: "confirm_password", password_confirm: "confirm_password", password_confirmation: "confirm_password", repeat_password: "confirm_password", password2: "confirm_password", verify_password: "confirm_password", retype_password: "confirm_password",
  user: "username", user_name: "username", login: "username", handle: "username",
  firstname: "first_name", given_name: "first_name", fname: "first_name", first: "first_name",
  lastname: "last_name", surname: "last_name", family_name: "last_name", lname: "last_name", last: "last_name",
  fullname: "full_name", name: "full_name", your_name: "full_name",
  tel: "phone", telephone: "phone", mobile: "phone", phone_number: "phone", cell: "phone",
  website: "url", site: "url", homepage: "url", link: "url",
  code: "otp", otp_code: "otp", "2fa": "otp", totp: "otp", verification_code: "otp", one_time_code: "otp", mfa: "otp", pin: "otp",
  organization: "company", organisation: "company", company_name: "company",
  street: "address", address1: "address", address_line_1: "address", street_address: "address",
  town: "city",
  postal: "zip", postcode: "zip", postal_code: "zip", zipcode: "zip", zip_code: "zip",
  province: "state", region: "state",
  dob: "birthday", date_of_birth: "birthday", birth_date: "birthday", birthdate: "birthday",
  q: "search", query: "search",
  comment: "message", comments: "message", body: "message", description: "message", msg: "message",
  title: "subject",
  // ── French (keys are accent-folded + decor-stripped by semanticKey: "Prénom *" → "prenom") ──
  prenom: "first_name", votre_prenom: "first_name",
  nom: "last_name", nom_de_famille: "last_name", votre_nom: "last_name",
  nom_complet: "full_name", nom_et_prenom: "full_name", nom_prenom: "full_name",
  mot_de_passe: "password", mdp: "password", votre_mot_de_passe: "password",
  confirmer_le_mot_de_passe: "confirm_password", confirmation_du_mot_de_passe: "confirm_password", confirmation: "confirm_password",
  confirmez_le_mot_de_passe: "confirm_password", votre_mot_de_passe_a_nouveau: "confirm_password", confirmer_mot_de_passe: "confirm_password",
  adresse_e_mail: "email", adresse_email: "email", adresse_mail: "email", courriel: "email", votre_email: "email", votre_adresse_email: "email",
  votre_adresse_e_mail: "email", e_mail_address: "email", entrez_votre_adresse_mail: "email", votre_e_mail: "email",
  e_mail_ou_nom_dutilisateur: "email_or_username", email_ou_nom_dutilisateur: "email_or_username", numero_de_mobile_ou_adresse_e_mail: "email_or_username",
  email_or_username: "email_or_username", username_or_email: "email_or_username", email_ou_identifiant: "email_or_username",
  portable: "phone", numero_de_telephone: "phone", telephone_mobile: "phone", votre_telephone: "phone", numero_de_mobile: "phone",
  adresse: "address", votre_adresse: "address", adresse_postale: "address", rue: "address",
  code_postal: "zip", cp: "zip",
  ville: "city", commune: "city",
  pays: "country", pays_de_residence: "country",
  date_de_naissance: "birthday", naissance: "birthday", ne_le: "birthday", nee_le: "birthday", anniversaire: "birthday",
  jour: "day", day: "day", jj: "day", dd: "day",
  mois: "month", month: "month", mm: "month",
  annee: "year", year: "year", aaaa: "year", yyyy: "year",
  civilite: "gender", vous_etes: "gender", genre: "gender", sexe: "gender", gender: "gender", sex: "gender", salutation: "gender",
  note: "message", commentaire: "message", commentaires: "message", votre_message: "message", votre_reponse_ici: "message",
  societe: "company", entreprise: "company",
  recherche: "search", rechercher: "search",
  sujet: "subject", objet: "subject",
  identifiant: "username", nom_dutilisateur: "username", pseudo: "username",
};
export const SEMANTIC_RULES: Record<string, SemanticRule> = {
  email: { ac: "^email$", type: "^email$", name: "e-?mail|courriel", exclude: "confirm|repeat|verify|again|re-?enter" },
  email_or_username: { ac: "^(email|username)$", type: "^email$", name: "e-?mail|courriel|user|login|identifiant|utilisateur", exclude: "confirm|repeat|verify|again|re-?enter|pass" },
  confirm_email: { name: "(confirm|repeat|verify|again|re-?enter).*e-?mail|e-?mail.*(confirm|repeat|verify|again|2)", type: "^email$", pick: 1 },
  password: { type: "^password$", exclude: "confirm|repeat|again|verify|re-?type|re-?enter|password2|pw2|nouveau|a nouveau", pick: 0 },
  confirm_password: { type: "^password$", name: "confirm|repeat|again|verify|re-?type|re-?enter|password2|pw2|confirmation|mdp2|nouveau", pick: 1 },
  username: { ac: "^username$", name: "user|login|handle|identifiant|pseudo|utilisateur" },
  first_name: { ac: "^given-name$", name: "first|fname|given|pr[eé]nom" },
  last_name: { ac: "^family-name$", name: "last|lname|surname|family|\\bnom\\b|^nom$|nom_de_famille|famille", exclude: "pr[eé]nom|first|complet|full|utilisateur|user|entreprise|company|soci[eé]t[eé]" },
  full_name: { ac: "^name$", name: "^(full_?name|name|your_?name|display_?name)$|full.?name|^name$|nom.?complet|nom.?et.?pr[eé]nom" },
  phone: { ac: "^tel", type: "^tel$", name: "phone|tel|mobile|cell|portable" },
  url: { ac: "^url$", type: "^url$", name: "url|website|homepage|site|link" },
  otp: { ac: "^one-time-code$", name: "otp|code|token|2fa|totp|verif|pin|mfa" },
  company: { ac: "^organization$", name: "company|org|soci[eé]t[eé]|entreprise" },
  address: { ac: "^(street-address|address-line1)$", name: "address|street|adresse|\\brue\\b", exclude: "e-?mail|courriel|\\bmail\\b|ip" },
  city: { ac: "^address-level2$", name: "city|town|locality|ville|commune" },
  zip: { ac: "^postal-code$", name: "zip|postal|postcode|^cp$|code.?postal" },
  state: { ac: "^address-level1$", name: "state|province|region|r[eé]gion|d[eé]partement" },
  country: { ac: "^country(-name)?$", name: "country|pays" },
  birthday: { ac: "^bday$", type: "^date$", name: "birth|dob|naissance|anniversaire" },
  day: { ac: "^bday-day$", tagFilter: "select", name: "^(jour|day|dd|jj)$|\\bjour\\b|\\bday\\b|_day$|day_|birth_?day$|bday.?day" },
  month: { ac: "^bday-month$", tagFilter: "select", name: "^(mois|month|mm)$|\\bmois\\b|\\bmonth\\b|_month$|month_|bday.?month" },
  year: { ac: "^bday-year$", tagFilter: "select", name: "^(ann[eé]e|an|year|yyyy|aaaa)$|\\bann[eé]e\\b|\\byear\\b|_year$|year_|bday.?year" },
  gender: { name: "gender|sexe|genre|civil|salutation|^title$|^civ$" },
  search: { type: "^search$", name: "search|^q$|query|recherch" },
  message: { tag: "textarea", name: "message|comment|body|description|msg|note|commentaire" },
  subject: { name: "subject|title|sujet|objet" },
};

export function semanticKey(key: string): string | null {
  const k = foldAccents(stripLabelDecor(key)).toLowerCase().replace(/['’‘`´]/g, "").replace(/[\s\-]+/g, "_").replace(/[^a-z0-9_]/g, "").replace(/^_+|_+$/g, "");
  if (!k) return null;
  if (SEMANTIC_RULES[k]) return k;
  return SEMANTIC_ALIASES[k] || null;
}

// Runs in the page: marks the editable element matching a semantic rule (data-rover-hit=token). Returns marked count.
export const SEMANTIC_FN = (args: { rule: SemanticRule; token: string }): number => {
  const { rule } = args;
  const re = (src?: string) => src ? new RegExp(src, "i") : null;
  const acRe = re(rule.ac), typeRe = re(rule.type), nameRe = re(rule.name), exRe = re(rule.exclude);
  const clean = (s: string | null | undefined) => (s || "").replace(/\s+/g, " ").trim();
  const vis = (el: Element): boolean => {
    if (el.closest('[aria-hidden="true"]')) return false;
    const he = el as HTMLElement;
    if (typeof (he as any).checkVisibility === "function" && !(he as any).checkVisibility({ visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const SEL = 'input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="image"]):not([type="range"]):not([type="color"]), textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]';
  const matches: Element[] = [];
  for (const el of Array.from(document.querySelectorAll(SEL))) {
    if (!vis(el) || (el as HTMLInputElement).disabled) continue;
    const tag = el.tagName.toLowerCase();
    const type = tag === "input" ? ((el as HTMLInputElement).getAttribute("type") || "text").toLowerCase() : tag;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    const own = el.textContent || "";
    const labels = (el as HTMLInputElement).labels ? Array.from((el as HTMLInputElement).labels!).map(l => clean(own ? (l.textContent || "").replace(own, " ") : l.textContent)).join(" ") : "";
    const hay = [el.getAttribute("name"), el.id, el.getAttribute("placeholder"), el.getAttribute("aria-label"), el.getAttribute("data-testid"), labels].map(clean).join(" | ");
    if (exRe && exRe.test(hay)) continue;
    const strong = (acRe && acRe.test(ac)) || (typeRe && typeRe.test(type));
    const weak = (nameRe && nameRe.test(hay)) || (rule.tag && tag === rule.tag);
    if (strong || weak) {
      // Password-typed rules never match non-password inputs and vice-versa
      if (typeRe && /password/.test(rule.type || "") && type !== "password") continue;
      matches.push(el);
    }
  }
  let pick: Element | undefined;
  if (rule.pick !== undefined) {
    // prefer the explicit name match; otherwise fall back to the nth element of that type
    const named = nameRe ? matches.filter(el => nameRe.test([el.getAttribute("name"), el.id, el.getAttribute("placeholder"), el.getAttribute("aria-label")].map(clean).join(" | "))) : [];
    pick = named[0] || (rule.pick === 1 ? matches[1] : matches[0]);
    if (rule.pick === 1 && !named.length && matches.length < 2) pick = undefined;
  } else if (matches.length === 1) {
    pick = matches[0];
  } else if (matches.length > 1) {
    // Prefer strong (autocomplete/type) matches when there are several
    const strongOnes = matches.filter(el => {
      const tag = el.tagName.toLowerCase();
      const type = tag === "input" ? ((el as HTMLInputElement).getAttribute("type") || "text").toLowerCase() : tag;
      const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
      return (acRe && acRe.test(ac)) || (typeRe && typeRe.test(type));
    });
    if (strongOnes.length === 1) pick = strongOnes[0];
    else { matches.forEach(el => el.setAttribute("data-rover-hit", args.token)); return matches.length; }
  }
  if (!pick) return 0;
  pick.setAttribute("data-rover-hit", args.token);
  return 1;
};

export async function semanticCandidate(page: Page, key: string): Promise<{ c: Candidate | null; ambiguous?: number }> {
  const sk = semanticKey(key);
  if (!sk) return { c: null };
  const rule = SEMANTIC_RULES[sk];
  const frames = orderedFrames(page);
  for (let fi = 0; fi < frames.length; fi++) {
    const token = `s${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
    let hits = 0;
    try { hits = await withTimeout(frames[fi].evaluate(SEMANTIC_FN, { rule, token }), 2500, "semantic match"); } catch { continue; }
    if (!hits) continue;
    setHitMarksActive(true);
    const cands = await collect(fi, frames[fi].locator(`[data-rover-hit="${token}"]`), `semantic:${sk}`);
    const vis = cands.filter(c => c.visible);
    if (vis.length === 1) return { c: vis[0] };
    if (vis.length > 1) return { c: null, ambiguous: vis.length };
  }
  return { c: null };
}

export interface FieldInfo {
  tag: string; type: string; role: string; ce: boolean; isPassword: boolean; nameAttr: string;
  multiple: boolean; hasPopup: boolean; inForm: boolean;
}

export async function describeField(loc: Locator): Promise<FieldInfo> {
  return withTimeout(loc.evaluate((el: any): FieldInfo => {
    const tag = el.tagName.toLowerCase();
    const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    return {
      tag, type,
      role: el.getAttribute("role") || "",
      ce: !!el.isContentEditable,
      isPassword: type === "password" || /password/.test(ac),
      nameAttr: el.getAttribute("name") || "",
      multiple: !!el.multiple,
      hasPopup: !!el.getAttribute("aria-haspopup") || el.getAttribute("role") === "combobox" || !!el.closest('[role="combobox"]'),
      inForm: !!(el.form || el.closest("form")),
    };
  }), 2000, "field check");
}

export function toIsoDate(value: string, type: string): string {
  const v = value.trim();
  if (type === "time") return /^\d{1,2}:\d{2}/.test(v) ? v.slice(0, 5).padStart(5, "0") : v;
  if (type === "month") { const m = v.match(/^(\d{4})-(\d{2})/); return m ? `${m[1]}-${m[2]}` : v; }
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return type === "datetime-local" ? `${v}T00:00` : v;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return type === "datetime-local" ? v.slice(0, 16) : v.slice(0, 10);
  const d = new Date(v);
  if (isNaN(d.getTime())) return v;
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return type === "datetime-local" ? `${date}T${pad(d.getHours())}:${pad(d.getMinutes())}` : date;
}

export const BOOL_TRUE = /^(true|yes|on|1|checked|check|y)$/i;
export const BOOL_FALSE = /^(false|no|off|0|unchecked|uncheck|n)$/i;

export async function setNativeValue(loc: Locator, value: string): Promise<void> {
  await loc.evaluate((el: any, val: string) => {
    const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, val); else el.value = val;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
}

export async function typeInto(page: Page, loc: Locator, value: string, human: boolean): Promise<void> {
  if (osInputActive()) { await osType(page, loc, value, true); return; }
  if (human) {
    await humanClick(page, loc);
    await sleep(rand(80, 200));
    await page.keyboard.press("ControlOrMeta+a");
    await sleep(rand(40, 120));
    await page.keyboard.press("Backspace");
    await sleep(rand(60, 160));
    await humanType(page, value);
    return;
  }
  await scrollToCenter(loc);
  try {
    await loc.fill(value, { timeout: 4000 });
  } catch {
    await loc.click({ timeout: 3000, noWaitAfter: true });
    await page.keyboard.press("ControlOrMeta+a");
    if (value.length > 200) await page.keyboard.insertText(value); else await page.keyboard.type(value);
  }
}

/** Radio/checkbox inside a group identified by key (group name attr, fieldset legend, or group label) whose option label matches value. */
export async function findGroupOption(page: Page, key: string, value: string): Promise<{ locator: Locator; role: string; frameIndex: number; optionName: string } | null> {
  const frames = orderedFrames(page);
  const esc = JSON.stringify(key);
  for (let fi = 0; fi < frames.length; fi++) {
    const f = frames[fi];
    // 1. by name attribute
    for (const role of ["radio", "checkbox"] as const) {
      const group = f.locator(`input[type="${role}"][name=${esc}]`);
      const count = await group.count().catch(() => 0);
      if (!count) continue;
      const infos: { i: number; label: string; value: string; visible: boolean }[] = await group.evaluateAll((els: Element[]) => els.map((el, i) => {
        const inp = el as HTMLInputElement;
        const clean = (s: string | null | undefined) => (s || "").replace(/\s+/g, " ").trim();
        const lbl = inp.labels && inp.labels.length ? clean(Array.from(inp.labels).map(l => l.textContent).join(" ")) : clean(inp.getAttribute("aria-label") || inp.getAttribute("value"));
        const r = inp.getBoundingClientRect();
        return { i, label: lbl, value: inp.value, visible: r.width > 0 || r.height > 0 || !!inp.labels?.length };
      })).catch(() => []);
      const v = value.trim().toLowerCase();
      const hit = infos.find(o => o.label.toLowerCase() === v || o.value.toLowerCase() === v)
        || infos.find(o => o.label.toLowerCase().includes(v));
      if (hit) {
        // click the label when the input itself is visually hidden (custom-styled radios)
        const input = group.nth(hit.i);
        let locator = input;
        if (!(await input.isVisible().catch(() => false))) {
          const id = await input.getAttribute("id").catch(() => null);
          const forLabel = id ? f.locator(`label[for=${JSON.stringify(id)}]`) : null;
          const wrap = input.locator("xpath=ancestor::label[1]");
          if (forLabel && await forLabel.first().isVisible().catch(() => false)) locator = forLabel.first();
          else if ((await wrap.count().catch(() => 0)) > 0) locator = wrap.first();
        }
        return { locator, role, frameIndex: fi, optionName: hit.label || hit.value };
      }
    }
    // 2. by group label (fieldset legend / role=group / radiogroup aria-label)
    for (const role of ["radiogroup", "group"] as const) {
      const groups = f.getByRole(role, { name: key, exact: false });
      const n = await groups.count().catch(() => 0);
      for (let g = 0; g < Math.min(n, 3); g++) {
        for (const optRole of ["radio", "checkbox"] as const) {
          const exact = groups.nth(g).getByRole(optRole, { name: value, exact: true });
          if ((await exact.count().catch(() => 0)) >= 1) return { locator: exact.first(), role: optRole, frameIndex: fi, optionName: value };
          const fuzzy = groups.nth(g).getByRole(optRole, { name: value, exact: false });
          if ((await fuzzy.count().catch(() => 0)) === 1) return { locator: fuzzy.first(), role: optRole, frameIndex: fi, optionName: value };
        }
      }
    }
  }
  return null;
}

/** A single checkbox/switch whose name or id attribute equals key (for {tos: true}-style keys). */
export async function findToggleByAttr(page: Page, key: string): Promise<{ locator: Locator; role: string; frameIndex: number; name: string } | null> {
  const frames = orderedFrames(page);
  const esc = JSON.stringify(key);
  for (let fi = 0; fi < frames.length; fi++) {
    const f = frames[fi];
    const loc = f.locator(`input[type="checkbox"][name=${esc}], input[type="checkbox"][id=${esc}], [role="switch"][id=${esc}], [role="checkbox"][id=${esc}]`);
    const count = await loc.count().catch(() => 0);
    if (count !== 1) continue;
    const input = loc.first();
    let locator = input;
    if (!(await input.isVisible().catch(() => false))) {
      const id = await input.getAttribute("id").catch(() => null);
      const forLabel = id ? f.locator(`label[for=${JSON.stringify(id)}]`) : null;
      const wrap = input.locator("xpath=ancestor::label[1]");
      if (forLabel && await forLabel.first().isVisible().catch(() => false)) locator = forLabel.first();
      else if ((await wrap.count().catch(() => 0)) > 0) locator = wrap.first();
      else continue;
    }
    const name = await input.evaluate((el: any) => {
      const clean = (s: string | null | undefined) => (s || "").replace(/\s+/g, " ").trim();
      return (el.labels && el.labels.length ? clean(Array.from(el.labels as ArrayLike<Element>).map(l => l.textContent).join(" ")) : clean(el.getAttribute("aria-label"))) || "";
    }).catch(() => "");
    return { locator, role: "checkbox", frameIndex: fi, name: name || key };
  }
  return null;
}

/** Checkbox / radio / switch whose own label matches key (value is boolean-like). */
export async function findToggle(page: Page, key: string): Promise<{ locator: Locator; role: string; frameIndex: number; name: string } | null> {
  const frames = orderedFrames(page);
  for (let fi = 0; fi < frames.length; fi++) {
    for (const exact of [true, false]) {
      for (const role of ["checkbox", "radio", "switch"] as const) {
        try {
          const loc = frames[fi].getByRole(role, { name: key, exact });
          const count = await loc.count();
          if (count === 1) return { locator: loc.first(), role, frameIndex: fi, name: key };
          if (count > 1) {
            for (let i = 0; i < Math.min(count, 10); i++) {
              if (await loc.nth(i).isVisible()) return { locator: loc.nth(i), role, frameIndex: fi, name: key };
            }
          }
        } catch {}
      }
    }
  }
  return null;
}

/** A masked input (phone, date, card) reformats what it receives: the same digits are the same value. */
function sameTyped(shown: string, target: string, type: string): boolean {
  if (shown === target) return true;
  const digits = (s: string) => s.replace(/\D/g, "");
  const t = digits(target), s = digits(shown);
  if (t.length < 6 || !s) return false;
  if (type !== "tel" && !/^[\d\s()+.\-]+$/.test(target)) return false;
  return s === t || s.replace(/^33/, "0") === t || s === t.replace(/^0/, "33");
}

export interface FillFormOptions { submit?: boolean; react?: boolean; human?: boolean; secretKeys?: Set<string> }

export async function playwrightFillForm(fields: Record<string, string>, opts: FillFormOptions = {}): Promise<string> {
  const page = await getActivePage();
  const beforeUrl = page.url();
  const beforePages = page.context().pages().length;
  const useHuman = opts.human ?? humanDefault(page);
  const lines: string[] = [];
  const filled: Locator[] = [];
  let failures = 0;
  const total = Object.keys(fields).length;
  const TRIED = "label, placeholder, name, adjacent text, semantic";

  const show = (v: string, secret: boolean) => secret ? MASK : `"${v.length > 40 ? v.slice(0, 37) + "…" : v}"`;

  try {
    for (const [key, raw] of Object.entries(fields)) {
      const value = raw === null || raw === undefined ? "" : typeof raw === "string" ? raw : String(raw);
      const secret = !!opts.secretKeys?.has(key);
      const boolLike = BOOL_TRUE.test(value) || BOOL_FALSE.test(value);

      // ── 1. Resolve the target ──
      let c: Candidate | null = null;
      let ambiguous = "";
      try { c = await resolveTarget(key, "type"); } catch (e: any) {
        if (/^Ambiguous/.test(String(e?.message))) ambiguous = cleanError(e);
      }
      if (!c && ambiguous && filled.length) {
        // the fields already filled show which form is meant
        try { c = await resolveTarget(key, "type", { near: filled }); ambiguous = ""; } catch {}
      }
      let note = "";
      if (!c) {
        const sem = await semanticCandidate(page, key);
        if (sem.c) { note = ambiguous ? ` (picked by ${sem.c.strategy} among several "${key}" matches)` : ""; c = sem.c; ambiguous = ""; }
        else if (sem.ambiguous && !ambiguous) ambiguous = `Ambiguous: ${sem.ambiguous} fields look like "${key}" — use rover_find "${key}" and pass the id`;
      }
      if (!c && !ambiguous) {
        try { c = await resolveTarget(key, "select"); } catch (e: any) {
          if (/^Ambiguous/.test(String(e?.message))) ambiguous = cleanError(e);
        }
      }
      if (!c && !ambiguous && !boolLike) {
        // custom dropdown trigger: a button/textbox named like the key that has a popup (or a "choose/select…" style name)
        try {
          const t = await resolveTarget(key, "click");
          const attrs = await t.locator.evaluate((el: any) => ({
            popup: !!el.getAttribute("aria-haspopup") || el.hasAttribute("aria-expanded") || el.getAttribute("role") === "combobox" || !!el.closest('[role="combobox"], [class*="select" i], [class*="dropdown" i]'),
            type: (el.getAttribute("type") || "").toLowerCase(),
          })).catch(() => ({ popup: false, type: "" }));
          if (attrs.type !== "submit" && (attrs.popup || /choose|select|pick|category|option|type|▾|▼|⌄|⌵/i.test(t.name))) {
            c = { ...t, strategy: "dropdown-trigger" };
          }
        } catch {}
      }
      if (!c && !ambiguous) {
        // toggles: boolean value → the toggle labelled `key`; otherwise → option `value` inside group `key`
        const toggle = boolLike ? await findToggle(page, key) : null;
        if (toggle) {
          c = { frameIndex: toggle.frameIndex, role: toggle.role, name: toggle.name, locator: toggle.locator, strategy: "toggle", visible: true };
        } else {
          const opt = await findGroupOption(page, key, value);
          if (opt) {
            c = { frameIndex: opt.frameIndex, role: opt.role, name: opt.optionName, locator: opt.locator, strategy: "group-option", visible: true };
          } else if (!boolLike) {
            const t = await findToggle(page, key);
            if (t) c = { frameIndex: t.frameIndex, role: t.role, name: t.name, locator: t.locator, strategy: "toggle", visible: true };
          } else {
            // boolean value + key is the name/id attribute of a single checkbox/switch (e.g. {tos: true})
            const t = await findToggleByAttr(page, key);
            if (t) c = { frameIndex: t.frameIndex, role: t.role, name: t.name, locator: t.locator, strategy: "toggle-attr", visible: true };
          }
        }
      }
      if (!c && !ambiguous) {
        // heading/label text followed by its control (custom selects, tag inputs, unlabeled inputs under a title)
        const via = await resolveViaLabel(key, "any");
        if (via) c = { frameIndex: 0, role: "control", name: via.label, locator: via.locator, strategy: "after-label", visible: true, editable: true, selectable: true };
      }
      if (!c) {
        failures++;
        lines.push(ambiguous ? `${key} ✗ ${ambiguous}` : `${key} ✗ NOT FOUND (tried: ${TRIED}) — rover_form_audit lists every field with its id`);
        continue;
      }

      // ── 2. Act by element kind, then read back ──
      const loc = c.locator;
      let info: FieldInfo;
      try { info = await describeField(loc); } catch (e: any) {
        failures++;
        lines.push(`${key} → ${describeCandidate(c)} ✗ ${cleanError(e)}`);
        continue;
      }
      const isSecret = secret || info.isPassword || !!c.isPassword;
      const where = `${c.role}${c.name ? ` "${c.name.length > 50 ? c.name.slice(0, 49) + "…" : c.name}"` : ""}${info.nameAttr ? ` (name=${info.nameAttr})` : ""}${c.frameIndex ? ` [frame ${c.frameIndex}]` : ""}${note}`;

      try {
        let verdict = "";
        if (info.tag === "select") {
          const r = await selectValue(page, loc, value, { human: useHuman });
          verdict = r.ok ? `✓ selected "${r.shown}"` : `✗ MISMATCH (shows "${r.shown}")`;
          if (!r.ok) failures++;
        } else if (info.type === "checkbox" || info.type === "radio" || info.role === "checkbox" || info.role === "radio" || info.role === "switch" || c.strategy === "toggle" || c.strategy === "group-option") {
          const want = !BOOL_FALSE.test(value);
          const checkedNow = async () => loc.evaluate((el: any) => {
            const inp = el.tagName === "LABEL" ? (el.control || el.querySelector("input")) : el;
            return inp ? (typeof inp.checked === "boolean" ? inp.checked : inp.getAttribute("aria-checked") === "true") : false;
          }).catch(() => false);
          const before = await checkedNow();
          if (before !== want) {
            try {
              if (useHuman) await humanClick(page, loc);
              else await loc.click({ timeout: 3000, noWaitAfter: true });
            } catch {
              await loc.evaluate((el: any) => (el.control || el).click());
            }
          }
          await sleep(100);
          const after = await checkedNow();
          verdict = after === want ? `✓ ${want ? "checked" : "unchecked"}` : `✗ MISMATCH (still ${after ? "checked" : "unchecked"})`;
          if (after !== want) failures++;
        } else if (info.type === "file") {
          if (!existsSync(value)) throw new Error(`file not found: ${value} (pass an absolute path)`);
          await loc.setInputFiles(value, { timeout: 5000 });
          const n = await loc.evaluate((el: any) => el.files ? el.files.length : 0).catch(() => 0);
          verdict = n ? `✓ ${n} file(s) attached` : "✗ MISMATCH (no file attached)";
          if (!n) failures++;
        } else if (info.role === "combobox" || info.role === "listbox" || (info.hasPopup && !info.ce) || c.strategy === "dropdown-trigger"
          || (c.strategy === "after-label" && !info.ce && info.tag !== "input" && info.tag !== "textarea")) {
          const r = await selectValue(page, loc, value, { human: useHuman });
          verdict = r.ok ? `✓ selected "${r.shown}"` : `✗ MISMATCH (shows "${r.shown}")`;
          if (!r.ok) failures++;
        } else {
          const isDate = ["date", "datetime-local", "month", "time", "week"].includes(info.type);
          const target = isDate ? toIsoDate(value, info.type) : value;
          if (info.ce) {
            if (useHuman) {
              await humanClick(page, loc);
              await page.keyboard.press("ControlOrMeta+a");
              await page.keyboard.press("Backspace");
              await humanType(page, target);
            } else {
              await loc.click({ timeout: 3000, noWaitAfter: true });
              await page.keyboard.press("ControlOrMeta+a");
              await page.keyboard.press("Backspace");
              await page.keyboard.type(target);
            }
          } else if (opts.react === true || info.type === "range" || info.type === "color") {
            // sliders and color pickers cannot be typed into: set the value natively and fire input/change
            await setNativeValue(loc, target);
          } else if (isDate && !useHuman) {
            await loc.fill(target, { timeout: 4000 });
          } else {
            await typeInto(page, loc, target, useHuman);
          }
          let rb = await readBack(loc, isSecret);
          let ok = info.ce ? rb.value.replace(/\s+/g, " ").trim() === target.replace(/\s+/g, " ").trim() : sameTyped(rb.value, target, info.type);
          if (ok && !info.ce && !isDate && !isSecret && info.tag === "input") {
            const c = await commitPickerValue(page, loc, target);
            if (c.picker && c.value !== target) { ok = false; rb = { value: c.value, shown: c.value.slice(0, 40) }; }
            else if (c.picker && c.retyped) verdict = "✓ (date picker: typed with key events + Enter)";
          }
          if (!ok && !info.ce && opts.react !== true) {
            // auto React/Vue fallback: native setter + input/change events, then verify again
            try { await setNativeValue(loc, target); } catch {}
            await sleep(120);
            rb = await readBack(loc, isSecret);
            ok = sameTyped(rb.value, target, info.type);
            if (ok) verdict = "✓ (via native setter)";
          }
          if (!ok) {
            failures++;
            verdict = rb.value === "" ? `✗ MISMATCH (field shows "" — input rejected; try human:true or rover_type with the id)` : `✗ MISMATCH (shows ${isSecret ? MASK : `"${rb.shown}"`})`;
          } else if (!verdict) {
            verdict = isDate && target !== value ? `✓ (as ${target})` : rb.value !== target && !isSecret ? `✓ (the site formats it as "${rb.shown}")` : "✓";
          }
        }
        filled.push(loc);
        lines.push(`${key} → ${where} ${verdict}`.trimEnd());
      } catch (e: any) {
        failures++;
        lines.push(`${key} → ${where} ✗ ${cleanError(e)}`);
      }
    }

    // ── 3. Submit ──
    let submitNote = "";
    if (opts.submit) {
      if (failures) {
        submitNote = "\nNot submitted: fix the failed field(s) first, then rover_click the submit button.";
      } else {
        submitNote = "\n" + await submitForm(page, filled, useHuman);
      }
    }

    const suffix = await afterAction(page, { beforeUrl, beforePages, settleMs: opts.submit ? 1500 : 200 });
    return `Filled ${total - failures}/${total} field(s):\n${lines.join("\n")}${submitNote}${suffix}`;
  } finally {
    await clearHitMarks(page);
  }
}

export const SUBMIT_TEXT = /submit|continue|next|sign in|log in|login|create|save|send|register|sign up|apply|confirm|done|finish|proceed|publish/i;

/** Click the submit button inside the same <form> as the filled fields; fallbacks: form.requestSubmit(), then any visible submit-like button. */
export async function submitForm(page: Page, filled: Locator[], human: boolean): Promise<string> {
  const token = `f${Date.now().toString(36)}`;
  let frameIdx = 0;
  let hasForm = false;
  for (const loc of filled) {
    try {
      hasForm = await withTimeout(loc.evaluate((el: any, t: string) => {
        const f = el.form || el.closest("form");
        if (!f) return false;
        f.setAttribute("data-rover-form", t);
        return true;
      }, token), 1500, "form lookup");
    } catch {}
    if (hasForm) break;
  }
  const frames = orderedFrames(page);
  const cleanup = async () => {
    for (const f of frames) { try { await f.evaluate(() => document.querySelectorAll("[data-rover-form]").forEach(e => e.removeAttribute("data-rover-form"))); } catch {} }
  };
  try {
    if (hasForm) {
      for (let fi = 0; fi < frames.length; fi++) {
        const form = frames[fi].locator(`form[data-rover-form="${token}"]`);
        if (!(await form.count().catch(() => 0))) continue;
        frameIdx = fi;
        const btn = form.locator('button[type="submit"], input[type="submit"], input[type="image"], button:not([type]), [role="button"][type="submit"]');
        const n = await btn.count().catch(() => 0);
        for (let i = 0; i < Math.min(n, 10); i++) {
          const b = btn.nth(i);
          if (!(await b.isVisible().catch(() => false))) continue;
          if (await b.isDisabled().catch(() => false)) continue;
          const text = (await b.evaluate((el: any) => (el.innerText || el.value || el.getAttribute("aria-label") || "").trim()).catch(() => "")).slice(0, 40);
          const dialog = await doClick(page, b, { human });
          return `Submitted: clicked ${text ? `"${text}"` : "the form's submit button"}${frameIdx ? ` [frame ${frameIdx}]` : ""}${dialog ? " (a dialog opened)" : ""}`;
        }
        // No visible submit button — submit the form natively (fires the submit event, unlike form.submit())
        const ok = await form.evaluate((f: any) => { if (typeof f.requestSubmit === "function") { f.requestSubmit(); return true; } f.submit(); return true; }).catch(() => false);
        if (ok) return "Submitted via form.requestSubmit() (no visible submit button inside the form)";
      }
    }
    // No <form>: first visible button whose text looks like a submit action
    for (let fi = 0; fi < frames.length; fi++) {
      const btn = frames[fi].getByRole("button", { name: SUBMIT_TEXT });
      const n = await btn.count().catch(() => 0);
      for (let i = 0; i < Math.min(n, 10); i++) {
        const b = btn.nth(i);
        if (!(await b.isVisible().catch(() => false)) || await b.isDisabled().catch(() => false)) continue;
        const text = (await b.evaluate((el: any) => (el.innerText || el.value || "").trim()).catch(() => "")).slice(0, 40);
        const dialog = await doClick(page, b, { human });
        return `Submitted: clicked button "${text}" (no <form> around the fields)${fi ? ` [frame ${fi}]` : ""}${dialog ? " (a dialog opened)" : ""}`;
      }
    }
    if (filled.length) {
      try {
        await filled[filled.length - 1].press("Enter", { timeout: 2000 });
        return "Submitted by pressing Enter in the last field (no submit button found) — verify with rover_read";
      } catch {}
    }
    return "Not submitted: no submit button found — rover_scan and rover_click the right button.";
  } finally {
    await cleanup();
  }
}


// ── Upload File ─────────────────────────────────────────────────────

export const FILE_INPUTS_FN = (args: { q: string; token: string }): number => {
  const q = args.q.toLowerCase();
  const clean = (s: string | null | undefined) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();
  let hits = 0;
  // a file input is hidden by design, but one whose whole block is hidden (closed modal, other wizard step) is not a candidate
  const blockHidden = (inp: Element): boolean => {
    let n: Element | null = inp.parentElement;
    for (let i = 0; i < 8 && n && n !== document.body; i++, n = n.parentElement) {
      if (n.hasAttribute("hidden") || n.getAttribute("aria-hidden") === "true") return true;
      const cs = getComputedStyle(n);
      if (cs.display === "none" || cs.visibility === "hidden") return true;
    }
    return false;
  };
  document.querySelectorAll('input[type="file"]').forEach((el) => {
    const inp = el as HTMLInputElement;
    if (blockHidden(inp)) return;
    const texts: string[] = [clean(inp.getAttribute("aria-label")), clean(inp.name), clean(inp.id), clean(inp.getAttribute("data-testid"))];
    if (inp.labels) for (const l of Array.from(inp.labels)) texts.push(clean(l.textContent));
    const lb = inp.getAttribute("aria-labelledby");
    if (lb) texts.push(clean(lb.split(/\s+/).map(id => document.getElementById(id)?.textContent || "").join(" ")));
    let node: Element | null = inp;
    for (let hop = 0; hop < 3 && node; hop++) {
      const sib = node.previousElementSibling;
      if (sib && !sib.querySelector("input")) texts.push(clean(sib.textContent).slice(0, 160));
      const parent: Element | null = node.parentElement;
      if (!parent || parent === document.body) break;
      const ownText = clean(Array.from(parent.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent).join(" "));
      if (ownText) texts.push(ownText);
      node = parent;
    }
    if (texts.some(t => t && t.includes(q))) { inp.setAttribute("data-rover-hit", args.token); hits++; }
  });
  return hits;
};

export const FILE_INPUT_LABEL_FN = (el: any): string => {
  const clean = (s: any) => String(s || "").replace(/\s+/g, " ").trim();
  const lbl = el.labels && el.labels.length ? clean(el.labels[0].textContent) : clean(el.getAttribute("aria-label"));
  const parts = [lbl ? `"${lbl}"` : "", el.name ? `name=${el.name}` : "", el.id ? `id=${el.id}` : "", el.accept ? `accept=${el.accept}` : "", el.multiple ? "multiple" : ""].filter(Boolean);
  return parts.join(", ") || "(unlabelled)";
};

/** Resolve a file input from a generic element: itself, a descendant, its label's control, or a sibling hidden input. */
export async function fileInputFrom(loc: Locator): Promise<Locator | null> {
  const kind: string = await loc.evaluate((el: any) => {
    if (el.tagName === "INPUT" && el.type === "file") return "self";
    if (el.tagName === "LABEL" && el.control && el.control.type === "file") return "control";
    if (el.querySelector && el.querySelector('input[type="file"]')) return "inside";
    const p = el.parentElement;
    if (p && p.querySelector('input[type="file"]')) return "sibling";
    return "";
  }).catch(() => "");
  if (kind === "self") return loc;
  if (kind === "inside") return loc.locator('input[type="file"]').first();
  if (kind === "sibling") return loc.locator('xpath=..').locator('input[type="file"]').first();
  if (kind === "control") {
    const id = await loc.evaluate((el: any) => el.control?.id || "").catch(() => "");
    if (id) return loc.page().locator(`#${CSS_escape(id)}`).first();
  }
  return null;
}

export function CSS_escape(s: string): string {
  return s.replace(/([^\w-])/g, "\\$1");
}

export async function playwrightUpload(filePath: string, options?: { selector?: string; query?: string; id?: number }): Promise<string> {
  const page = await getActivePage();
  const beforeUrl = page.url();
  const beforePages = page.context().pages().length;
  const paths = existsSync(filePath) ? [filePath] : filePath.split(/\s*[,;]\s*|\n/).map(p => p.trim()).filter(Boolean);
  for (const p of paths) if (!existsSync(p)) throw new Error(`File not found: ${p} — pass an absolute path to an existing file.`);

  let input: Locator | null = null;
  let label = "";
  let viaChooser: Locator | null = null;
  try {
    if (options?.id !== undefined) {
      const r = await resolveRef(options.id);
      input = await fileInputFrom(r.locator);
      label = r.label;
      if (!input) viaChooser = r.locator;
    } else if (options?.query) {
      const token = `u${Date.now().toString(36)}`;
      const frames = orderedFrames(page);
      for (let fi = 0; fi < frames.length; fi++) {
        let hits = 0;
        try { hits = await withTimeout(frames[fi].evaluate(FILE_INPUTS_FN, { q: options.query, token }), 2000, "upload lookup"); } catch {}
        if (hits) {
          setHitMarksActive(true);
          const loc = frames[fi].locator(`[data-rover-hit="${token}"]`);
          if (hits > 1) {
            const descs: string[] = [];
            for (let i = 0; i < Math.min(hits, 8); i++) descs.push(await loc.nth(i).evaluate(FILE_INPUT_LABEL_FN).catch(() => "?"));
            throw new Error(`Ambiguous: ${hits} file inputs match "${options.query}": ${descs.map((d, i) => `${i + 1}. ${d}`).join("; ")} — refine the query or pass selector (e.g. input[name=...])`);
          }
          input = loc.first();
          label = `file input matching "${options.query}"${fi ? ` [frame ${fi}]` : ""}`;
          break;
        }
      }
      if (!input) {
        // Maybe a custom dropzone/button that opens a file chooser
        try {
          const c = await resolveTarget(options.query, "click");
          input = await fileInputFrom(c.locator);
          label = describeCandidate(c);
          if (!input) viaChooser = c.locator;
        } catch {
          throw new Error(`No file input matches "${options.query}". Omit query to use the page's only file input, pass selector, or rover_form_audit to list inputs.`);
        }
      }
    } else if (options?.selector) {
      const hit = await firstVisibleBySelector(page, options.selector);
      let loc: Locator | null = hit?.locator ?? null;
      if (!loc) {
        // file inputs are often hidden — accept an attached (invisible) match
        for (const frame of orderedFrames(page)) {
          const l = frame.locator(options.selector);
          if ((await l.count().catch(() => 0)) > 0) { loc = l.first(); break; }
        }
      }
      if (!loc) throw new Error(`No element matches selector "${options.selector}". Try rover_form_audit to list file inputs.`);
      input = await fileInputFrom(loc);
      label = `selector ${options.selector}`;
      if (!input) viaChooser = loc;
    } else {
      const found: { loc: Locator; desc: string }[] = [];
      const frames = orderedFrames(page);
      for (let fi = 0; fi < frames.length; fi++) {
        const all = frames[fi].locator('input[type="file"]');
        const n = await all.count().catch(() => 0);
        for (let i = 0; i < Math.min(n, 10); i++) {
          found.push({ loc: all.nth(i), desc: `${await all.nth(i).evaluate(FILE_INPUT_LABEL_FN).catch(() => "?")}${fi ? ` [frame ${fi}]` : ""}` });
        }
      }
      if (found.length === 0) throw new Error("No <input type=file> on this page. If the uploader is a custom dropzone, pass query with its text (e.g. 'Upload logo') — rover_upload will click it and answer the file chooser.");
      if (found.length > 1) throw new Error(`${found.length} file inputs on the page: ${found.map((f, i) => `${i + 1}. ${f.desc}`).join("; ")} — pass query (label text) or selector to choose one.`);
      input = found[0].loc;
      label = `the page's file input (${found[0].desc})`;
    }

    let names: string[] = [];
    if (input) {
      await input.setInputFiles(paths, { timeout: 5000 });
      try {
        names = await withTimeout(input.evaluate((el: any) => Array.from(el.files || []).map((f: any) => f.name)), 1500, "upload readback");
      } catch {}
    } else if (viaChooser) {
      // Click the dropzone/button and answer the native file chooser
      const chooserP = page.waitForEvent("filechooser", { timeout: 4000 });
      await viaChooser.click({ timeout: 3000, noWaitAfter: true });
      let chooser;
      try { chooser = await chooserP; } catch {
        throw new Error(`Clicked ${label} but no file chooser opened within 4 s. Pass selector pointing at the hidden <input type=file> instead.`);
      }
      await chooser.setFiles(paths);
      label += " (via file chooser)";
      try {
        names = await withTimeout(chooser.element().evaluate((el: any) => Array.from(el.files || []).map((f: any) => f.name)), 1500, "upload readback");
      } catch {}
    }

    let verified = names.length
      ? `✓ ${names.length} file(s) attached: ${names.join(", ")}`
      : "✗ could not confirm files on the input (0 files read back) — check with rover_form_audit";
    if (!names.length) {
      // React-style uploaders read the file then reset the input: success shows as the file name appearing on the page
      await sleep(400);
      const base = paths.map(p => p.split("/").pop() || p);
      const onPage: string[] = await withTimeout(page.evaluate((ns: string[]) => {
        const txt = (document.body.innerText || "").toLowerCase();
        return ns.filter(n => txt.includes(n.toLowerCase()));
      }, base), 1500, "upload check").catch(() => []);
      if (onPage.length) {
        verified = `✓ ${onPage.length} file(s) taken by the page (the input reset itself; "${onPage.join('", "')}" now shown on the page)`;
        return `Uploaded ${paths.length > 1 ? `${paths.length} files` : paths[0]} to ${label} ${verified}${await afterAction(page, { beforeUrl, beforePages, settleMs: 300 })}`;
      }
      return `Upload attempted to ${label} ${verified}${await afterAction(page, { beforeUrl, beforePages, settleMs: 300 })}`;
    }
    return `Uploaded ${paths.length > 1 ? `${paths.length} files` : paths[0]} to ${label} ${verified}${await afterAction(page, { beforeUrl, beforePages, settleMs: 300 })}`;
  } finally {
    await clearHitMarks(page);
  }
}


// ── Set Date ────────────────────────────────────────────────────────

export const DATE_INPUT_SEL = 'input[type="date"], input[type="datetime-local"], input[type="month"], input[type="time"], input[type="week"]';

export async function playwrightSetDate(value: string, options: { id?: number; query?: string; selector?: string; freezeClock?: boolean } = {}): Promise<string> {
  const page = await getActivePage();
  const beforeUrl = page.url();
  const beforePages = page.context().pages().length;
  const notes: string[] = [];

  if (options.freezeClock) {
    const parsed = new Date(value);
    if (isNaN(parsed.getTime())) throw new Error(`"${value}" is not a parseable date — use ISO like 2024-03-15 or 2024-03-15T14:30:00`);
    await withTimeout(page.evaluate((d) => {
      const fakeDate = new Date(d);
      const OrigDate = Date;
      (window as any).Date = class extends OrigDate {
        constructor(...args: any[]) {
          if (args.length === 0) super(fakeDate.getTime());
          else super(...(args as [number, number, number?, number?, number?, number?, number?]));
        }
        static now() { return fakeDate.getTime(); }
      };
    }, value), READ_TIMEOUT_MS, "rover_set_date");
    notes.push(`window.Date frozen at ${parsed.toISOString()} for this page until reload`);
  }

  const wantsTarget = options.id !== undefined || !!options.query || !!options.selector;
  try {
    let loc: Locator | null = null;
    let label = "";
    if (options.id !== undefined) {
      const r = await resolveRef(options.id);
      loc = r.locator; label = r.label;
    } else if (options.query) {
      const c = await resolveTarget(options.query, "type");
      loc = c.locator; label = describeCandidate(c);
    } else if (options.selector) {
      const hit = await firstVisibleBySelector(page, options.selector);
      if (!hit) throw new Error(`No visible element matches selector "${options.selector}". Pass query with the field's label, or rover_form_audit to list date fields.`);
      loc = hit.locator; label = `selector ${options.selector}`;
    } else {
      // No target: use the only visible date-like input on the page
      const found: { loc: Locator; label: string }[] = [];
      const frames = orderedFrames(page);
      for (let fi = 0; fi < frames.length; fi++) {
        const all = frames[fi].locator(DATE_INPUT_SEL);
        const n = await all.count().catch(() => 0);
        for (let i = 0; i < Math.min(n, 20); i++) {
          const l = all.nth(i);
          if (!(await l.isVisible().catch(() => false))) continue;
          const desc = await l.evaluate((el: any) => {
            const lbl = el.labels && el.labels.length ? el.labels[0].textContent.trim() : (el.getAttribute("aria-label") || el.name || el.id || "");
            return `${el.type} "${lbl}"${el.name ? ` (name=${el.name})` : ""}`;
          }).catch(() => "date input");
          found.push({ loc: l, label: `${desc}${fi ? ` [frame ${fi}]` : ""}` });
        }
      }
      if (found.length === 1) { loc = found[0].loc; label = found[0].label; }
      else if (found.length > 1) throw new Error(`${found.length} date inputs on the page: ${found.map((f, i) => `${i + 1}. ${f.label}`).join("; ")} — pass query (label) or id to choose one.`);
      else if (!options.freezeClock) throw new Error("No <input type=date|datetime-local|month|time> found. Pass query/id for a custom date field (rover_type works for text-based pickers), or freezeClock:true to override window.Date instead.");
    }

    if (loc) {
      const type = await loc.evaluate((el: any) => (el.getAttribute("type") || (el.tagName === "INPUT" ? "text" : el.tagName.toLowerCase())).toLowerCase()).catch(() => "text");
      const iso = toIsoDate(value, ["date", "datetime-local", "month", "time", "week"].includes(type) ? type : "date");
      const target = ["date", "datetime-local", "month", "time", "week"].includes(type) ? iso : value;
      try {
        await loc.fill(target, { timeout: 4000 });
      } catch {
        await loc.click({ timeout: 3000, noWaitAfter: true });
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.type(target);
      }
      const rb = await readBack(loc, false);
      const ok = rb.value === target;
      if (!ok && ["date", "datetime-local", "month", "time", "week"].includes(type)) {
        try { await setNativeValue(loc, target); } catch {}
      }
      const rb2 = ok ? rb : await readBack(loc, false);
      const verdict = rb2.value === target ? `✓ value "${rb2.value}"` : `✗ MISMATCH (field shows "${rb2.shown}" — expected "${target}"; for custom pickers use rover_click on the calendar day)`;
      notes.unshift(`Set ${label} (${type}) ${verdict}`);
    } else if (wantsTarget) {
      notes.unshift("No date input resolved");
    }

    return `${notes.join(" | ")}${await afterAction(page, { beforeUrl, beforePages, settleMs: 200 })}`;
  } finally {
    await clearHitMarks(page);
  }
}


// ── Select Dropdown ─────────────────────────────────────────────────

export interface SelectResult { ok: boolean; shown: string; note: string }

export const OPTION_ROLES = ["option", "menuitemradio", "menuitem", "treeitem", "menuitemcheckbox"] as const;
export const OPTION_SELECTORS = '[cmdk-item], [role="option"], li[role="option"], [role="listbox"] li, [class*="select__option"], [class*="-option"], [class*="MenuItem"], [class*="menu-item"], [class*="dropdown-item"]';

/** Detect the target's own popup, not an unrelated menu elsewhere on the page. */
export async function dropdownIsOpen(loc: Locator): Promise<boolean> {
  return loc.evaluate(el => {
    const visible = (n: Element) => {
      const r = n.getBoundingClientRect(), s = getComputedStyle(n);
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
    };
    const control = el.closest('[class*="__control"], [role="combobox"], [aria-haspopup]') || el;
    const owners = [control, ...Array.from(control.querySelectorAll('[aria-expanded], [aria-controls], [aria-owns]'))];
    for (const owner of owners) {
      if (owner.getAttribute("aria-expanded") === "true") return true;
      const ids = `${owner.getAttribute("aria-controls") || ""} ${owner.getAttribute("aria-owns") || ""}`.trim().split(/\s+/);
      if (ids.some(id => { const popup = document.getElementById(id); return popup && visible(popup); })) return true;
    }
    // react-select attaches its menu alongside __control, including readonly dummy inputs.
    if (String(control.className).includes("__control")) {
      return Array.from(control.parentElement?.querySelectorAll('[class*="__menu"]') || []).some(visible);
    }
    return false;
  }).catch(() => false);
}

export async function firstVisible(loc: Locator, max = 15): Promise<Locator | null> {
  const n = await loc.count().catch(() => 0);
  for (let i = 0; i < Math.min(n, max); i++) {
    if (await loc.nth(i).isVisible().catch(() => false)) return loc.nth(i);
  }
  return null;
}

/** Find a visible option matching `value` in any frame: role-based exact → substring, then common option selectors. */
export async function findOption(page: Page, value: string): Promise<Locator | null> {
  const frames = orderedFrames(page);
  for (const exact of [true, false]) {
    for (const frame of frames) {
      for (const role of OPTION_ROLES) {
        const loc = frame.getByRole(role, { name: value, exact });
        const hit = await firstVisible(loc);
        if (hit) return hit;
      }
      const bySel = frame.locator(OPTION_SELECTORS).filter({ hasText: exact ? new RegExp(`^\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i") : value });
      const hit = await firstVisible(bySel);
      if (hit) return hit;
    }
  }
  // Last resort: exact visible text inside an open listbox/menu
  for (const frame of frames) {
    const txt = frame.locator('[role="listbox"], [role="menu"], [cmdk-list], [class*="menu"], [class*="dropdown"], [class*="popover"]').getByText(value, { exact: true });
    const hit = await firstVisible(txt);
    if (hit) return hit;
  }
  return null;
}

/** What the trigger currently displays: its value, its text, or the nearest container text that mentions `value`. */
export async function displayedValue(loc: Locator | ElementHandle, value: string): Promise<string> {
  try {
    const run = (loc as Locator).evaluate.bind(loc) as (fn: (el: any, v: string) => string, arg: string) => Promise<string>;
    return await withTimeout(run((el: any, v: string) => {
      const clean = (s: any) => String(s || "").replace(/\s+/g, " ").trim();
      if (el.tagName === "SELECT") return clean(el.options[el.selectedIndex]?.label || el.value);
      const own = clean(typeof el.value === "string" && el.value ? el.value : (el.innerText || el.textContent));
      if (own && own.toLowerCase().includes(v.toLowerCase())) return own.slice(0, 80);
      // cmdk/Radix comboboxes often show the picked value as the input's placeholder
      const ph = clean(el.getAttribute && el.getAttribute("placeholder"));
      if (ph && ph.toLowerCase().includes(v.toLowerCase())) return ph.slice(0, 80);
      const inner = el.querySelector && el.querySelector("input, [class*='value' i], [class*='selected' i]");
      const innerShown = inner ? clean(inner.value || inner.getAttribute("placeholder") || inner.innerText) : "";
      if (innerShown && innerShown.toLowerCase().includes(v.toLowerCase())) return innerShown.slice(0, 80);
      let node: Element | null = el;
      for (let hop = 0; hop < 4 && node; hop++) {
        node = node.parentElement;
        if (!node) break;
        const t = clean((node as HTMLElement).innerText);
        if (t.toLowerCase().includes(v.toLowerCase()) && t.length < 400) {
          const line = t.split("\n").find(l => l.toLowerCase().includes(v.toLowerCase())) || t;
          return line.slice(0, 80);
        }
      }
      return own.slice(0, 80);
    }, value), 2000, "select readback");
  } catch {
    return "";
  }
}

// Runs in the page: stamp every currently-visible element so "what appeared after the click" can be computed.
export const MARK_VISIBLE_FN = (token: string): number => {
  let n = 0;
  const all = document.querySelectorAll("body *");
  for (const el of Array.from(all)) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) { el.setAttribute("data-rover-seen", token); n++; }
    if (n > 6000) break;
  }
  return n;
};
// Runs in the page: among elements that were NOT visible before (no data-rover-seen), mark the leaf-most ones whose text matches.
export const APPEARED_OPTION_FN = (args: { value: string; token: string; exact: boolean }): number => {
  const clean = (s: any) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
  const want = clean(args.value);
  const hits: Element[] = [];
  for (const el of Array.from(document.querySelectorAll("body *:not([data-rover-seen])"))) {
    if (el.closest("script, style, [aria-hidden='true']")) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const txt = clean((el as HTMLElement).innerText);
    if (!txt || txt.length > 120) continue;
    const ok = args.exact ? txt === want : txt.includes(want);
    if (!ok) continue;
    // leaf-most: skip if a descendant also matches
    const inner = Array.from(el.querySelectorAll("*")).some(d => { const t = clean((d as HTMLElement).innerText); return t && (args.exact ? t === want : t.includes(want)) && d.getBoundingClientRect().height > 0; });
    if (inner) continue;
    hits.push(el);
  }
  // Prefer option-like nodes, then the first in DOM order
  hits.sort((a, b) => Number(/option|item|menu|choice/i.test(b.className + " " + (b.getAttribute("role") || "")) && !/select|combo/i.test(b.className)) - Number(/option|item|menu|choice/i.test(a.className + " " + (a.getAttribute("role") || "")) && !/select|combo/i.test(a.className)));
  const pick = hits[0];
  if (!pick) return 0;
  pick.setAttribute("data-rover-hit", args.token);
  return 1;
};
export const UNMARK_FN = () => { document.querySelectorAll("[data-rover-seen]").forEach(e => e.removeAttribute("data-rover-seen")); };

/** The container that keeps showing a custom dropdown's value (react-select root, combobox wrapper, …). */
export async function selectRootHandle(loc: Locator): Promise<ElementHandle | null> {
  try {
    const h = await withTimeout(loc.evaluateHandle((el: any) => {
      let n: any = el;
      for (let i = 0; i < 6 && n && n !== document.body; i++) {
        const role = n.getAttribute("role") || "";
        if (role === "combobox" || role === "listbox" || n.hasAttribute("aria-haspopup") || n.hasAttribute("aria-expanded")) return n;
        if (n !== el && n.querySelector("input, select")) return n;
        if (/select|dropdown|combo|picker/i.test(String(n.className || ""))) return n;
        n = n.parentElement;
      }
      return el.parentElement || el;
    }), 1500, "select root");
    return h.asElement();
  } catch {
    return null;
  }
}

/** Text of an aria-live / status region announcing the selection (react-select: "option X, selected."). */
export async function liveRegionSays(page: Page, value: string): Promise<boolean> {
  try {
    return await withTimeout(page.evaluate((v: string) => {
      const want = v.replace(/\s+/g, " ").trim().toLowerCase();
      for (const el of Array.from(document.querySelectorAll('[aria-live], [role="status"], [role="log"]'))) {
        const t = (el.textContent || "").replace(/\s+/g, " ").toLowerCase();
        if (t.includes(want) && /select|chosen|ajout|s[ée]lectionn/.test(t)) return true;
      }
      return false;
    }, value), 1000, "live region");
  } catch {
    return false;
  }
}

export async function selectValue(page: Page, loc: Locator, value: string, opts: { human?: boolean } = {}): Promise<SelectResult> {
  const human = opts.human ?? humanDefault(page);
  // Pin the element: name-based locators stop matching once the trigger shows the selected value
  const pinned: Locator | ElementHandle = (await loc.elementHandle({ timeout: 2000 }).catch(() => null)) || loc;
  const info = await withTimeout(loc.evaluate((el: any) => ({
    tag: el.tagName.toLowerCase(),
    typeable: !el.readOnly && !el.disabled && ((el.tagName === "INPUT" && !["button", "submit", "checkbox", "radio", "hidden"].includes((el.type || "text").toLowerCase())) || el.tagName === "TEXTAREA" || !!el.isContentEditable),
    hasInnerInput: !!el.querySelector?.('input:not([type="hidden"]):not([readonly]):not([disabled])'),
  })), 1500, "select check").catch(() => ({ tag: "", typeable: false, hasInnerInput: false }));

  if (info.tag === "select") {
    const options: { value: string; label: string }[] = await loc.evaluate((el: any) => Array.from(el.options).map((o: any) => ({ value: o.value, label: (o.label || o.textContent || "").trim() }))).catch(() => []);
    const v = value.trim().toLowerCase();
    const match = options.find(o => o.label.toLowerCase() === v) || options.find(o => o.value.toLowerCase() === v)
      || options.find(o => o.label.toLowerCase().includes(v) && v.length >= 2);
    if (!match) throw new Error(`No option "${value}" in this <select>. Available: ${options.map(o => o.label).filter(Boolean).slice(0, 20).join(" | ")}`);
    if (human) { await loc.focus({ timeout: 1500 }).catch(() => {}); await sleep(rand(150, 400)); } // no click: a real <select> click opens the OS popup
    try {
      await loc.selectOption({ value: match.value }, { timeout: 3000 });
    } catch {
      await loc.evaluate((el: any, val: string) => {
        el.value = val;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }, match.value);
    }
    const shown = await displayedValue(pinned, match.label);
    const ok = shown.toLowerCase() === match.label.toLowerCase() || shown === match.value;
    return { ok, shown, note: "native select" };
  }

  // Custom dropdown (Radix / cmdk / react-select / MUI / headless-ui / hand-rolled): open → (type to filter) → click option → verify.
  // The value container is resolved BEFORE opening (react-select re-creates the trigger node once a value is chosen),
  // and options are found by role/class heuristics first, then as "elements that appeared after the click".
  const root = await selectRootHandle(loc);
  const mainFrame = page.mainFrame();
  let marked = false;
  try { marked = (await withTimeout(mainFrame.evaluate(MARK_VISIBLE_FN, "s"), 2000, "mark visible")) > 0; } catch {}

  try {
    const alreadyOpen = await dropdownIsOpen(loc);
    if (alreadyOpen) { /* Do not toggle an already-open menu closed. */ }
    else if (osInputActive()) await osClick(page, loc);
    else if (human) await humanClick(page, loc);
    else {
      await scrollToCenter(loc);
      try { await loc.click({ timeout: 3000, noWaitAfter: true }); }
      catch { await loc.focus({ timeout: 1000 }).catch(() => {}); await page.keyboard.press("Enter").catch(() => {}); }
    }
    if (!alreadyOpen) await sleep(human ? rand(300, 600) : 350);

    const appeared = async (exact: boolean): Promise<Locator | null> => {
      if (!marked) return null;
      const token = `o${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
      let hits = 0;
      try { hits = await withTimeout(mainFrame.evaluate(APPEARED_OPTION_FN, { value, token, exact }), 2500, "option lookup"); } catch { return null; }
      if (!hits) return null;
      setHitMarksActive(true);
      return mainFrame.locator(`[data-rover-hit="${token}"]`).first();
    };

    let option = await findOption(page, value);
    if (!option) option = await appeared(true);
    let typed = false;
    if (!option) {
      // Typeahead: the trigger is an input, contains one, or focus moved into a search box
      const focusTypeable = await page.evaluate(() => {
        const a = document.activeElement as any;
        return !!a && !a.readOnly && !a.disabled && ((a.tagName === "INPUT" && !["button", "submit", "checkbox", "radio", "hidden"].includes((a.type || "text").toLowerCase())) || a.tagName === "TEXTAREA" || a.isContentEditable);
      }).catch(() => false);
      if (info.typeable || info.hasInnerInput || focusTypeable) {
        if (info.hasInnerInput && !focusTypeable) await loc.locator('input:not([type="hidden"]):not([readonly]):not([disabled])').first().click({ timeout: 1500, noWaitAfter: true }).catch(() => {});
        if (human) await humanType(page, value); else await page.keyboard.type(value, { delay: 20 });
        typed = true;
        await sleep(human ? rand(400, 800) : 500);
        option = await findOption(page, value);
        if (!option) option = await appeared(true);
      }
    }
    if (!option) option = await appeared(false);

    if (option) {
      if (osInputActive()) await osClick(page, option);
      else if (human) await humanClick(page, option);
      else await option.click({ timeout: 3000, noWaitAfter: true });
      await sleep(human ? rand(250, 450) : 250);
    } else if (typed) {
      // Keep typed text only if the control accepts free text and shows it
      const shown = await displayedValue(pinned, value);
      if (shown.toLowerCase() === value.toLowerCase()) return { ok: true, shown, note: "typed (no option list appeared — free-text combobox)" };
      await page.keyboard.press("Escape").catch(() => {});
      throw new Error(`Dropdown opened and "${value}" was typed, but no matching option appeared. Run rover_scan to see the options, then rover_click the one you want.`);
    } else {
      await page.keyboard.press("Escape").catch(() => {});
      throw new Error(`Dropdown opened but no option "${value}" appeared. Run rover_scan (mode: changes) to see the options, then rover_click the one you want.`);
    }

    // Readback: the live container text, the aria-live announcement, then the pinned trigger
    const v = value.toLowerCase();
    let shown = "";
    if (root) {
      try {
        shown = await withTimeout(root.evaluate((el: any) => String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120)), 1500, "select readback");
      } catch {}
    }
    let ok = !!shown && shown.toLowerCase().includes(v);
    let note = "custom dropdown";
    if (!ok && await liveRegionSays(page, value)) { ok = true; note = "custom dropdown (confirmed by the page's live region)"; if (!shown) shown = value; }
    if (!ok) {
      const pinnedShown = await displayedValue(pinned, value);
      if (pinnedShown.toLowerCase().includes(v)) { ok = true; shown = pinnedShown; }
      else if (!shown) shown = pinnedShown;
    }
    if (ok && shown.length > 60) {
      const line = shown.split(/(?<=[a-z0-9])\s(?=[A-Z])/).find(l => l.toLowerCase().includes(v)) || shown;
      shown = line.slice(0, 60);
    }
    return { ok, shown, note: ok ? note : "custom dropdown — could not confirm the displayed value; check with rover_scan" };
  } finally {
    if (marked) { try { await withTimeout(mainFrame.evaluate(UNMARK_FN), 1500, "unmark"); } catch {} }
    if (root) await root.dispose().catch(() => {});
  }
}


export async function playwrightSelect(value: string, options: { id?: number; query?: string; selector?: string; human?: boolean }): Promise<string> {
  const page = await getActivePage();
  const beforeUrl = page.url();
  const beforePages = page.context().pages().length;
  try {
    let loc: Locator;
    let label: string;
    if (options.id !== undefined) {
      const r = await resolveRef(options.id);
      loc = r.locator; label = r.label;
    } else if (options.query) {
      let c: Candidate;
      try { c = await resolveTarget(options.query, "select"); } catch (e: any) {
        if (/^Ambiguous/.test(String(e?.message))) throw e;
        // Custom dropdown triggers are often buttons/textboxes/divs
        c = await resolveTarget(options.query, "any");
      }
      loc = c.locator; label = describeCandidate(c);
      // The query matched a label/heading: act on the control that follows it
      if (!c.interactive || /^(heading|paragraph|label|generic|text|h[1-6]|p|span|div|legend|dt|th)$/.test(c.role) && !c.selectable) {
        const ctrl = await controlAfterLabel(c.locator, "select");
        if (ctrl) { loc = ctrl; label = `${describeCandidate(c)} → its control`; }
      }
    } else if (options.selector) {
      const hit = await firstVisibleBySelector(page, options.selector);
      if (!hit) throw new Error(`No visible element matches selector "${options.selector}". Try query with the dropdown's label, or rover_find.`);
      loc = hit.locator; label = `selector ${options.selector}`;
    } else {
      throw new Error("Provide id (from rover_scan/rover_find), query (label), or selector (CSS)");
    }
    const r = await selectValue(page, loc, value, { human: options.human });
    const verdict = r.ok ? `→ "${r.shown}" ✓ (${r.note})` : `→ now shows "${r.shown}" — ✗ could not verify "${value}" (${r.note})`;
    return `Selected in ${label} ${verdict}${await afterAction(page, { beforeUrl, beforePages, settleMs: 300 })}`;
  } finally {
    await clearHitMarks(page);
  }
}
