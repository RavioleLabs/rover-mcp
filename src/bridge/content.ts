// ── Rover MCP v2 — bridge/content: Read/extract/eval, screenshot, pdf, console/network/websocket capture, download, highlight, metrics.
// Split from playwright-bridge.ts (one scope) — see playwright-bridge.ts for the barrel.

import { type Page, type BrowserContext, type Download } from "playwright-core";
import { mkdirSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join, dirname } from "path";
import { READ_TIMEOUT_MS, ROVER_DIR, cleanError, consoleBuffer, downloadBuffer, net, networkBuffer, shortUrl, sleep, withTimeout, wsBuffer } from "./state.js";
import { ensureBrowser, getActivePage, getContext, getEngineName } from "./lifecycle.js";
import { resolveRef } from "./scan.js";
import { boundedText } from "../output-budget.js";
// ── Read Page Content ───────────────────────────────────────────────

// Runs in the page: the page's text without header / navigation / footer boilerplate (asides stay — inbox lists, filters) (Fiverr pages carry ~1 KB
// of nav and footer links on every read). Falls back to the whole body when the boilerplate cannot be separated.
export const MAIN_TEXT_FN = (): { text: string; trimmed: boolean } => {
  const clean = (s: string) => s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const main = document.querySelector('main, [role="main"]') as HTMLElement | null;
  const bodyText = clean(document.body.innerText || "");
  if (main) {
    const t = clean(main.innerText || "");
    if (t.length >= Math.min(200, bodyText.length * 0.3)) return { text: t, trimmed: t.length < bodyText.length };
  }
  const BOILER = 'header, nav, footer, [role="banner"], [role="navigation"], [role="contentinfo"], [class*="cookie" i], [id*="cookie" i]';
  const hidden: { el: HTMLElement; prev: string }[] = [];
  for (const el of Array.from(document.querySelectorAll(BOILER))) {
    const he = el as HTMLElement;
    if (he.closest("main, [role='main'], article")) continue;
    hidden.push({ el: he, prev: he.style.display });
    he.style.display = "none";
  }
  const t = clean(document.body.innerText || "");
  for (const h of hidden) h.el.style.display = h.prev;
  if (t.length >= Math.min(200, bodyText.length * 0.3)) return { text: t, trimmed: t.length < bodyText.length };
  return { text: bodyText, trimmed: false };
};

export async function playwrightRead(maxLength?: number, selector?: string, scope: "main" | "all" = "main"): Promise<{ url: string; title: string; text: string; trimmed?: boolean }> {
  const page = await getActivePage();
  const url = page.url();
  const title = await withTimeout(page.title(), READ_TIMEOUT_MS, "rover_read");

  let text: string;
  let trimmed = false;
  if (!selector && scope === "main") {
    try {
      const r = await withTimeout(page.evaluate(MAIN_TEXT_FN), READ_TIMEOUT_MS, "rover_read");
      text = r.text;
      trimmed = r.trimmed;
    } catch {
      text = await withTimeout(page.locator("body").innerText({ timeout: READ_TIMEOUT_MS }), READ_TIMEOUT_MS + 500, "rover_read");
    }
    if (maxLength && text.length > maxLength) {
      text = text.substring(0, maxLength) + `\n\n[Truncated at ${maxLength} chars — ${text.length} total]`;
    }
    return { url, title, text, trimmed };
  }
  if (selector) {
    let loc = page.locator(selector).first();
    let count = 0;
    try { count = await withTimeout(page.locator(selector).count(), 2000, "rover_read"); } catch (e: any) {
      if (/not a valid selector|Unexpected token|Malformed/i.test(String(e?.message))) throw new Error(`"${selector}" is not a valid CSS selector — pass e.g. 'main', '#id' or '.class', or omit it to read the whole page.`);
      throw e;
    }
    if (!count) {
      // Text query fallback: read the container of the element matching the text
      const alt = page.getByText(selector, { exact: false }).first();
      if ((await alt.count().catch(() => 0)) > 0) loc = alt.locator("xpath=..");
      else throw new Error(`No element matches selector "${selector}" on this page — rover_extract headings/list or rover_scan to find the right container, or omit selector.`);
    }
    text = await withTimeout(loc.innerText({ timeout: READ_TIMEOUT_MS }), READ_TIMEOUT_MS + 500, "rover_read");
  } else {
    text = await withTimeout(page.locator("body").innerText({ timeout: READ_TIMEOUT_MS }), READ_TIMEOUT_MS + 500, "rover_read");
  }

  if (maxLength && text.length > maxLength) {
    text = text.substring(0, maxLength) + `\n\n[Truncated at ${maxLength} chars — ${text.length} total]`;
  }

  return { url, title, text };
}


// ── Evaluate JavaScript ─────────────────────────────────────────────

export async function playwrightEval(code: string, debug?: boolean, maxChars = 4000): Promise<string> {
  const page = await getActivePage();
  // rover_eval must see the page's own JS (window globals, React state): playwright-core evaluates in the main world;
  // patchright defaults to an isolated world and takes a 4th positional `isolatedContext=false` to reach the main world.
  const evalMain = (expr: string): Promise<any> => getEngineName() === "patchright" ? (page.evaluate as any)(expr, undefined, undefined, false) : page.evaluate(expr);
  if (debug) {
    // Wrap in try/catch to surface JS errors instead of returning undefined silently.
    // Expressions ("document.title", "JSON.stringify(x)") are evaluated as such; statements need "return …".
    const wrap = (body: string) => `
      (() => {
        try {
          const __result = ${body};
          return { ok: true, value: __result };
        } catch (e) {
          return { ok: false, error: e?.message || String(e), stack: e?.stack?.split('\\n').slice(0,3).join(' | ') };
        }
      })()
    `;
    let result: any;
    try {
      result = await withTimeout(evalMain(wrap(`(${code}\n)`)), READ_TIMEOUT_MS, "rover_eval");
    } catch (e: any) {
      if (!/SyntaxError|Unexpected token|Unexpected end|Unexpected identifier|missing \)/i.test(String(e?.message))) throw e;
      result = await withTimeout(evalMain(wrap(`(() => { ${code} })()`)), READ_TIMEOUT_MS, "rover_eval");
    }
    if (!result.ok) {
      return boundedText(`JS Error: ${result.error}${result.stack ? `\nStack: ${result.stack}` : ""}`, maxChars);
    }
    const val = result.value;
    return boundedText(typeof val === "string" ? val : val === undefined ? "(undefined)" : JSON.stringify(val), maxChars);
  }
  const result = await withTimeout(evalMain(code), READ_TIMEOUT_MS, "rover_eval");
  return boundedText(typeof result === "string" ? result : result === undefined ? "(undefined)" : JSON.stringify(result), maxChars);
}


// ── Extract Structured Data ─────────────────────────────────────────

export type ExtractMode = "table" | "list" | "links" | "headings" | "prices" | "text";

// Runs in the page. `selector` is passed as an argument — never interpolated.
export const EXTRACT_FN = (args: { mode: ExtractMode; selector: string | null }): string => {
  const clean = (s: any) => String(s ?? "").replace(/\s+/g, " ").trim();
  let root: Element | Document = document;
  if (args.selector) {
    let el: Element | null = null;
    try { el = document.querySelector(args.selector); } catch { return `__ERR__Invalid CSS selector: ${args.selector}`; }
    if (!el) return `__ERR__No element matches selector "${args.selector}"`;
    root = el;
  }
  const q = <T extends Element = Element>(sel: string) => Array.from(root.querySelectorAll(sel)) as T[];
  const rootEl = root === document ? document.body : (root as Element);
  const vis = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };

  switch (args.mode) {
    case "table": {
      const tables = q<HTMLTableElement>("table").filter(vis).slice(0, 5);
      // ARIA grids / role=table as well
      const grids = q('[role="table"], [role="grid"]').filter(vis).slice(0, 3);
      if (!tables.length && !grids.length) return "No <table> or role=table found" + (args.selector ? ` under "${args.selector}"` : "") + ". Try mode 'list' or 'text'.";
      const out: string[] = [];
      tables.forEach((t, ti) => {
        const rows = Array.from(t.rows).slice(0, 50);
        const caption = clean(t.caption?.textContent);
        out.push(`# table ${ti + 1}${caption ? ` — ${caption}` : ""} (${t.rows.length} rows${t.rows.length > 50 ? ", first 50 shown" : ""})`);
        for (const r of rows) out.push(Array.from(r.cells).map(c => clean(c.innerText).replace(/\t/g, " ")).join("\t"));
      });
      grids.forEach((g, gi) => {
        const rows = Array.from(g.querySelectorAll('[role="row"]')).slice(0, 50);
        out.push(`# grid ${gi + 1} (${rows.length} rows)`);
        for (const r of rows) out.push(Array.from(r.querySelectorAll('[role="cell"], [role="gridcell"], [role="columnheader"], [role="rowheader"]')).map(c => clean((c as HTMLElement).innerText)).join("\t"));
      });
      return out.join("\n");
    }
    case "list": {
      // role=list containers may nest their items (virtualized lists render rows inside a spacer)
      const itemsOf = (l: Element): Element[] => {
        const direct = Array.from(l.children).filter(c => c.tagName === "LI" || c.getAttribute("role") === "listitem");
        if (direct.length > 1) return direct;
        const nested = Array.from(l.querySelectorAll('[role="listitem"], :scope > * > li')).filter(it => !it.parentElement?.closest('[role="listitem"], li') || it.parentElement === l);
        return nested.length > direct.length ? nested : direct;
      };
      const lists = q<HTMLElement>("ul, ol, [role=\"list\"]").filter(l => vis(l) && !l.closest("nav") && itemsOf(l).length > 1 && !l.parentElement?.closest('[role="list"], ul, ol')).slice(0, 10);
      if (!lists.length) return "No <ul>/<ol> lists found" + (args.selector ? ` under "${args.selector}"` : "") + ". Try mode 'text'.";
      const out: string[] = [];
      lists.forEach((l, li) => {
        const all = itemsOf(l).filter(vis);
        const items = all.slice(0, 50);
        const name = clean(l.getAttribute("aria-label"));
        out.push(`# list ${li + 1}${name ? ` "${name}"` : ""} (${all.length} visible item${all.length > 1 ? "s" : ""}${l.scrollHeight > l.clientHeight + 4 ? ", scrollable — rover_hover it then rover_scroll to load more" : ""})`);
        items.forEach((it, i) => out.push(`${i + 1}. ${clean((it as HTMLElement).innerText).slice(0, 200)}`));
      });
      return out.join("\n");
    }
    case "links": {
      const links = q<HTMLAnchorElement>("a[href]").filter(a => !a.href.startsWith("javascript:")).slice(0, 100);
      if (!links.length) return "No links found" + (args.selector ? ` under "${args.selector}"` : "");
      const seen = new Set<string>();
      const out: string[] = [];
      for (const a of links) {
        const text = clean(a.innerText || a.getAttribute("aria-label") || a.title).slice(0, 80) || "(no text)";
        const key = `${text}|${a.href}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const raw = a.getAttribute("href") || "";
        const jsOnly = raw === "#" || raw === "" || /^javascript:/i.test(raw) || a.href.endsWith("#");
        out.push(`${text} → ${jsOnly ? "(JS action, no URL — clicking it runs page code, may change data)" : a.href}`);
      }
      return `${out.length} link(s):\n${out.join("\n")}`;
    }
    case "headings": {
      const hs = q<HTMLElement>("h1, h2, h3, h4, h5, h6, [role=\"heading\"]").filter(vis).slice(0, 100);
      if (!hs.length) return "No headings found" + (args.selector ? ` under "${args.selector}"` : "");
      return hs.map(h => {
        const lvl = /^H\d$/.test(h.tagName) ? parseInt(h.tagName[1]) : parseInt(h.getAttribute("aria-level") || "2");
        return `${"#".repeat(Math.min(lvl, 6))} ${clean(h.innerText).slice(0, 120)}`;
      }).join("\n");
    }
    case "prices": {
      // Tabs and newlines are kept: a cell or line break never separates the thousands of one amount
      const text = ((rootEl as HTMLElement).innerText || "").replace(/[^\S\n\t\u00a0\u202f]+/g, " ");
      const nodes: string[] = [];
      const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) { const t = walker.currentNode.nodeValue || ""; if (/\d \d/.test(t.replace(/[^\S\u00a0\u202f]+/g, " "))) nodes.push(t.replace(/[^\S\u00a0\u202f]+/g, " ")); }
      // 1,00,000 (lakh) | 350 000 / 1.234 / 1,234 | plain digits, then decimals. A plain space only counts before a trailing currency.
      const amount = (sep: string) => `(?:\\d{1,2}(?:,\\d{2})+,\\d{3}|\\d{1,3}(?:[${sep}\\u00a0\\u202f.,]\\d{3})+|\\d+)(?:[.,]\\d+)?(?!\\d)`;
      const re = new RegExp(`[$€£¥₹]\\s?${amount("")}|(?<!\\d)(?<!\\d[.,])${amount(" ")}\\s?(?:USD|EUR|GBP|INR|CAD|AUD|JPY|€|£|\\$)`, "g");
      const hits: string[] = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) && hits.length < 100) {
        let price = m[0], at = m.index, other = "";
        // "2" and "350 €" in two elements are not 2 350 €: the spaced digits must sit in one text node
        for (let digits; (digits = price.match(/^\d[\d.,\u00a0\u202f]*(?: \d{3})+/)) && !nodes.some(n => n.includes(digits![0])); ) {
          other ||= price;
          const cut = price.indexOf(" ") + 1;
          price = price.slice(cut); at += cut;
        }
        // "iPhone 15 999 €": only a reader can tell, so both readings are given
        if (!other && /^\d{1,3} [1-9]/.test(price) && /[\p{L}\d] $/u.test(text.slice(0, at))) other = price.slice(price.indexOf(" ") + 1);
        const ctx = text.slice(Math.max(0, at - 40), at).trim().split(/\s+/).slice(-6).join(" ");
        hits.push(`${clean(price)}${other ? ` (or ${clean(other)})` : ""}${ctx ? `  ← …${ctx}` : ""}`);
      }
      if (!hits.length) return "No prices (currency amounts) found" + (args.selector ? ` under "${args.selector}"` : "");
      return `${hits.length} price(s):\n${hits.join("\n")}`;
    }
    default: {
      const data = {
        title: document.title,
        url: location.href,
        headings: q<HTMLElement>("h1, h2, h3, h4").filter(vis).slice(0, 40).map(h => ({ level: h.tagName, text: clean(h.innerText).slice(0, 120) })),
        links: q<HTMLAnchorElement>("a[href]").slice(0, 30).map(a => ({ text: clean(a.innerText).slice(0, 60), href: a.href })),
        text: clean((rootEl as HTMLElement).innerText).slice(0, 5000),
      };
      return JSON.stringify(data, null, 2);
    }
  }
};

export async function playwrightExtract(query?: string, selector?: string): Promise<string> {
  const page = await getActivePage();
  const q = (query || "").trim().toLowerCase();
  const mode: ExtractMode = /^tables?$/.test(q) ? "table" : /^lists?$/.test(q) ? "list" : /^links?$/.test(q) ? "links" : /^headings?$/.test(q) ? "headings" : /^prices?$/.test(q) ? "prices" : "text";
  const result = await withTimeout(page.evaluate(EXTRACT_FN, { mode, selector: selector || null }), READ_TIMEOUT_MS, "rover_extract");
  if (typeof result === "string" && result.startsWith("__ERR__")) throw new Error(result.slice(7) + " — check the selector with rover_eval, or omit it to extract from the whole page.");
  const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
  const MAX = 20000;
  const note = q && mode === "text" && !/^(text|all|page)?$/.test(q) ? `(query "${query}" is not a known mode — returned structured text; modes: table, list, links, headings, prices)\n` : "";
  return note + (text.length > MAX ? `${text.slice(0, MAX)}\n… truncated (${text.length} chars) — pass a selector to narrow` : text);
}


// ── Screenshot ──────────────────────────────────────────────────────

export async function playwrightScreenshot(options?: { fullPage?: boolean; selector?: string }): Promise<{ base64: string; url: string }> {
  const page = await getActivePage();

  let buffer: Buffer;
  if (options?.selector) {
    buffer = await page.locator(options.selector).first().screenshot({ type: "jpeg", quality: 70, timeout: 5000 });
  } else {
    buffer = await page.screenshot({ type: "jpeg", quality: 70, fullPage: options?.fullPage || false });
  }

  return { base64: buffer.toString("base64"), url: page.url() };
}


// ── Download ────────────────────────────────────────────────────────

export async function playwrightDownload(action: string, savePath?: string, timeout = 30000): Promise<any> {
  switch (action) {
    case "list":
      return downloadBuffer.map(d => ({
        url: d.url,
        filename: d.suggestedFilename,
        path: d.path,
        timestamp: d.timestamp,
      }));

    case "wait": {
      const page = await getActivePage();
      const deadline = Date.now() + timeout;
      // Every download is recorded when it starts, so one that began before this call is not lost. Newest first, each
      // one handed out once; another open tab's downloads are left alone (a closed tab = a target=_blank download).
      const next = () => [...downloadBuffer].reverse().find(d => !d.saved && (d.page === page || d.page.isClosed()) && (!d.finishedAt || Date.now() - d.finishedAt < 60_000));
      let entry = next();
      while (!entry && Date.now() < deadline) { await sleep(100); entry = next(); }
      if (!entry) throw new Error(`No download started within ${timeout} ms.`);
      entry.saved = true;
      const dest = savePath || join(homedir(), "Downloads", entry.suggestedFilename);
      try {
        await withTimeout(entry.download.saveAs(dest), Math.max(1000, deadline - Date.now()), "download");
      } catch (e) {
        if (/did not respond within/.test(cleanError(e))) { entry.saved = false; throw new Error(`"${entry.suggestedFilename}" is still downloading after ${timeout} ms — call rover_download wait again.`); }
        throw new Error(`Download of "${entry.suggestedFilename}" failed: ${cleanError(e)}`);
      }
      return { url: entry.url, path: dest, filename: entry.suggestedFilename };
    }

    case "clear":
      downloadBuffer.length = 0;
      return { cleared: true };

    default:
      throw new Error(`Unknown download action: ${action}`);
  }
}


// ── Console ─────────────────────────────────────────────────────────

export async function playwrightConsole(action: string, level?: string, limit = 50): Promise<any> {
  switch (action) {
    case "get": {
      const filtered = level
        ? consoleBuffer.filter(c => c.level === level || (level === "warn" && c.level === "warning"))
        : consoleBuffer;
      return filtered.slice(-Math.max(1, Math.min(limit, 500)));
    }

    case "clear":
      consoleBuffer.length = 0;
      return { cleared: true };

    default:
      throw new Error(`Unknown console action: ${action}`);
  }
}

/** Last N console errors (for rover_page). */
export function recentConsoleErrors(n = 3): string[] {
  return consoleBuffer.filter(c => c.level === "error").slice(-n).map(c => c.text.slice(0, 120));
}


// ── Network ─────────────────────────────────────────────────────────
// Capture is context-wide (see setupEventListeners): every tab, new pages and
// pages seen after a reconnect are covered. 'start' resets the buffer and records
// startTs; 'get' returns only entries captured after that point.

export async function playwrightNetwork(action: string, filter?: string, limit = 50): Promise<any> {
  switch (action) {
    case "get":
    case "list": {
      if (!net.capturing && networkBuffer.length === 0) {
        return { capturing: false, hint: "Network capture is off — call rover_network start, perform the action, then get.", entries: [] };
      }
      let filtered = networkBuffer.filter(r => r.timestamp >= net.startTs);
      if (filter) {
        const f = filter.toLowerCase();
        filtered = filtered.filter(r => r.url.toLowerCase().includes(f) || (r.type || "").toLowerCase() === f || r.method.toLowerCase() === f);
      }
      const cap = Math.max(1, Math.min(limit || 50, 500));
      const total = filtered.length;
      const entries = filtered.slice(-cap).map(r => ({
        tab: r.tab, method: r.method, status: r.status ?? (net.capturing ? "pending" : "?"), type: r.type,
        url: r.url.length > 200 ? r.url.slice(0, 199) + "…" : r.url, ms: r.ms,
      }));
      return { capturing: net.capturing, since: new Date(net.startTs).toISOString(), total, shown: entries.length, entries };
    }

    case "clear":
      networkBuffer.length = 0;
      return { cleared: true };

    case "start": {
      await ensureBrowser();
      networkBuffer.length = 0;
      net.startTs = Date.now();
      net.capturing = true;
      return { started: true, since: new Date(net.startTs).toISOString(), tabs: getContext()?.pages().length ?? 0 };
    }

    case "stop":
      net.capturing = false;
      return { stopped: true, captured: networkBuffer.filter(r => r.timestamp >= net.startTs).length };

    default:
      throw new Error(`Unknown network action: ${action} (use start, get, stop, clear, ws_get, ws_clear)`);
  }
}


// ── WebSocket Capture ───────────────────────────────────────────────

export async function playwrightWsCapture(action: string, filter?: string, direction?: string, limit?: number): Promise<any> {
  switch (action) {
    case "get": {
      if (!net.capturing && wsBuffer.length === 0) {
        return { capturing: false, hint: "WebSocket capture is off — call rover_network start first.", entries: [] };
      }
      let filtered = wsBuffer.filter(w => w.timestamp >= net.startTs);
      if (filter) filtered = filtered.filter(w => w.url.includes(filter) || w.data.includes(filter));
      if (direction) filtered = filtered.filter(w => w.direction === direction);
      return filtered.slice(-(limit || 50));
    }

    case "clear":
      wsBuffer.length = 0;
      return { cleared: true };

    default:
      throw new Error(`Unknown ws action: ${action}`);
  }
}


// ── PDF Export (OpenClaw has this, browser-use doesn't) ──────────────

export async function playwrightPdf(path?: string): Promise<string> {
  const page = await getActivePage();
  const outputPath = path || join(ROVER_DIR, `page-${Date.now()}.pdf`);
  if (/^(about|chrome|brave|devtools|chrome-extension):/i.test(page.url())) {
    throw new Error(`Cannot print ${shortUrl(page.url(), 60)} — navigate to a web page first (rover_navigate).`);
  }
  // CDP Page.printToPDF works in headful Chrome/Brave ≥ 113 (page.pdf() is headless-only)
  let cdp: Awaited<ReturnType<BrowserContext["newCDPSession"]>> | null = null;
  try {
    cdp = await page.context().newCDPSession(page);
    const { data } = await withTimeout(cdp.send("Page.printToPDF", {
      printBackground: true,
      preferCSSPageSize: true,
    }), 30_000, "Page.printToPDF");
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, Buffer.from(data, "base64"));
    const kb = Math.round(Buffer.byteLength(data, "base64") / 1024);
    return `PDF saved: ${outputPath} (${kb} KB) — ${shortUrl(page.url(), 80)}`;
  } catch (e: any) {
    const msg = cleanError(e);
    if (/PrintToPDF is not implemented|not supported|headless/i.test(msg)) {
      throw new Error(`PDF export is not available in this browser build (${msg}). Options: rover_screenshot fullPage:true for an image, or print from the browser UI (Cmd+P → Save as PDF).`);
    }
    if (/ENOENT|EACCES|EPERM/.test(msg)) {
      throw new Error(`PDF rendered but could not be written to ${outputPath}: ${msg}. Pass a writable path (e.g. inside ~/.rover-mcp).`);
    }
    throw new Error(`PDF export failed: ${msg}. Try again after the page finishes loading (rover_smart_wait loadState:load), or use rover_screenshot fullPage:true.`);
  } finally {
    if (cdp) await cdp.detach().catch(() => {});
  }
}


// ── Element Highlight (OpenClaw's highlight feature) ────────────────
// Visually highlight an element — useful for debugging

export async function playwrightHighlight(id?: number, selector?: string): Promise<string> {
  const page = await getActivePage();

  if (id !== undefined) {
    const { locator, label } = await resolveRef(id);
    await locator.evaluate((el: HTMLElement) => {
      el.style.outline = "3px solid red";
      el.style.outlineOffset = "2px";
      setTimeout(() => { el.style.outline = ""; el.style.outlineOffset = ""; }, 3000);
    });
    return `Highlighted ${label} for 3 seconds`;
  }

  if (selector) {
    await page.locator(selector).first().evaluate((el: HTMLElement) => {
      el.style.outline = "3px solid red";
      el.style.outlineOffset = "2px";
      setTimeout(() => { el.style.outline = ""; el.style.outlineOffset = ""; }, 3000);
    });
    return `Highlighted "${selector}" for 3 seconds`;
  }

  throw new Error("Provide id or selector to highlight");
}


// ── Page Metrics (neither OpenClaw nor browser-use have this) ───────

export const NAV_TIMING_FN = () => {
  const nav = performance.getEntriesByType("navigation")[0] as any;
  const paint = performance.getEntriesByType("paint") as any[];
  const fcp = paint.find(p => p.name === "first-contentful-paint")?.startTime;
  const mem = (performance as any).memory;
  if (nav) {
    return {
      domNodes: document.getElementsByTagName("*").length,
      ttfbMs: Math.round(nav.responseStart - nav.startTime),
      domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd - nav.startTime),
      loadMs: nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd - nav.startTime) : null,
      firstContentfulPaintMs: fcp !== undefined ? Math.round(fcp) : null,
      transferKB: nav.transferSize ? Math.round(nav.transferSize / 1024) : null,
      resources: performance.getEntriesByType("resource").length,
      jsHeapUsedMB: mem ? Math.round(mem.usedJSHeapSize / 1024 / 1024) : null,
      readyState: document.readyState,
    };
  }
  const t = performance.timing;
  return {
    domNodes: document.getElementsByTagName("*").length,
    ttfbMs: t.responseStart - t.navigationStart,
    domContentLoadedMs: t.domContentLoadedEventEnd - t.navigationStart,
    loadMs: t.loadEventEnd > 0 ? t.loadEventEnd - t.navigationStart : null,
    firstContentfulPaintMs: fcp !== undefined ? Math.round(fcp) : null,
    resources: performance.getEntriesByType("resource").length,
    jsHeapUsedMB: mem ? Math.round(mem.usedJSHeapSize / 1024 / 1024) : null,
    readyState: document.readyState,
  };
};

/**
 * Page performance snapshot. Primary source: CDP Performance domain (enabled on a
 * fresh session before reading); always merged with in-page Navigation Timing so a
 * page never reports all-zero silently.
 */
export async function playwrightMetrics(): Promise<any> {
  const page = await getActivePage();
  const out: Record<string, any> = { url: shortUrl(page.url(), 120) };

  const m: Record<string, number> = {};
  let cdpNote = "";
  let cdp: Awaited<ReturnType<BrowserContext["newCDPSession"]>> | null = null;
  try {
    cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable", { timeDomain: "timeTicks" } as any);
    await sleep(50); // let the domain collect its first sample
    const { metrics } = await withTimeout(cdp.send("Performance.getMetrics"), 3000, "Performance.getMetrics");
    for (const { name, value } of metrics) m[name] = value;
    await cdp.send("Performance.disable").catch(() => {});
  } catch (e: any) {
    cdpNote = `CDP Performance domain unavailable (${cleanError(e)}); values below come from the page's Navigation Timing API.`;
  } finally {
    if (cdp) await cdp.detach().catch(() => {});
  }

  const hasCdp = Object.keys(m).length > 0 && (m["Nodes"] > 0 || m["JSHeapUsedSize"] > 0);
  if (hasCdp) {
    out.domNodes = m["Nodes"];
    out.jsHeapUsed = Math.round((m["JSHeapUsedSize"] || 0) / 1024 / 1024) + " MB";
    out.jsHeapTotal = Math.round((m["JSHeapTotalSize"] || 0) / 1024 / 1024) + " MB";
    out.layoutCount = m["LayoutCount"];
    out.recalcStyleCount = m["RecalcStyleCount"];
    out.scriptDuration = Math.round((m["ScriptDuration"] || 0) * 1000) + " ms";
    out.taskDuration = Math.round((m["TaskDuration"] || 0) * 1000) + " ms";
    out.documents = m["Documents"];
    out.frames = m["Frames"];
    out.jsEventListeners = m["JSEventListeners"];
  }

  try {
    const nav = await withTimeout(page.evaluate(NAV_TIMING_FN), 3000, "navigation timing");
    out.navigation = nav;
    if (!hasCdp) {
      out.domNodes = nav.domNodes;
      if (nav.jsHeapUsedMB !== null) out.jsHeapUsed = `${nav.jsHeapUsedMB} MB`;
    }
  } catch (e: any) {
    out.navigationError = cleanError(e);
  }

  if (!hasCdp && !out.navigation) {
    throw new Error(`No metrics available: ${cdpNote || "CDP returned no samples"}; page.evaluate also failed (${out.navigationError || "?"}). Is a dialog open (rover_alert check) or the page still loading?`);
  }
  if (cdpNote) out.note = cdpNote;
  return out;
}
