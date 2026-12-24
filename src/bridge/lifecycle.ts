// ── Rover MCP v2 — bridge/lifecycle: Browser launch/connect, engine loader, active page, tabs, popups, dialogs, challenge detection, afterAction, reconnect.
// Split from playwright-bridge.ts (one scope) — see playwright-bridge.ts for the barrel.

import { chromium, type Browser, type Page, type BrowserContext, type Download, type Dialog, type ConsoleMessage } from "playwright-core";
import { spawn } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { CDP_PORT, CUSTOM_PROFILE, DEFAULT_CDP_PORT, type DownloadEntry, OWN_TAB, PORT_FILE, ROVER_DIR, USER_DATA_DIR, cleanError, consoleBuffer, downloadBuffer, forgetPageRefs, listenedContexts, listenedPages, listenedSockets, net, networkBuffer, normalizeUrl, ownedPages, pendingDialogs, requestIds, shortUrl, sleep, withTimeout, wsBuffer } from "./state.js";
import { settleContent } from "./navigation.js";
// ── Browser Lifecycle ───────────────────────────────────────────────

export let resolvedCdpPort = CDP_PORT || DEFAULT_CDP_PORT;
export let browser: Browser | null = null;
export let context: BrowserContext | null = null;
export let launchedPid: number | null = null;
export let activePage: Page | null = null;

/** The live BrowserContext (null before the first connection). */
export function getContext(): BrowserContext | null { return context; }

export function findBrowserPath(): string | null {
  const wanted = process.env.ROVER_BROWSER_PATH;
  if (wanted) {
    if (!existsSync(wanted)) throw new Error(`ROVER_BROWSER_PATH does not exist: ${wanted}`);
    return wanted;
  }
  const candidates = [
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    // Linux
    "/usr/bin/brave-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium-browser",
  ];
  for (const p of candidates) {
    try {
      if (existsSync(p)) return p;
    } catch {}
  }
  return null;
}

export function readSavedPort(): number | null {
  try {
    if (existsSync(PORT_FILE)) {
      const port = parseInt(readFileSync(PORT_FILE, "utf8").trim());
      if (port > 0) return port;
    }
  } catch {}
  return null;
}

export function savePort(port: number): void {
  try {
    mkdirSync(ROVER_DIR, { recursive: true });
    writeFileSync(PORT_FILE, String(port));
  } catch {}
}

/**
 * Port of the browser already running on ROVER_USER_DATA_DIR, if any. Chrome writes it in the profile when launched with
 * port 0; the browser id next to it proves that the port was not taken over by another browser since.
 */
async function customProfilePort(): Promise<number | null> {
  try {
    const [port, path] = readFileSync(join(USER_DATA_DIR, "DevToolsActivePort"), "utf8").trim().split("\n");
    const info: any = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) })).json();
    return path && String(info.webSocketDebuggerUrl).endsWith(path) ? Number(port) : null;
  } catch { return null; }
}

// ── Engine: playwright-core by default; ROVER_ENGINE=patchright swaps in the stealth fork (npm i patchright) which
//    avoids the Runtime.enable CDP signal that PerimeterX/Cloudflare probe. Same API, loaded lazily, silent fallback.
export let engineChromium: typeof chromium | null = null;
export let engineName = "playwright-core";
export async function getChromium(): Promise<typeof chromium> {
  if (engineChromium) return engineChromium;
  const wanted = (process.env.ROVER_ENGINE || "").toLowerCase();
  if (wanted === "patchright" || wanted === "rebrowser") {
    const modName = wanted === "patchright" ? "patchright" : "rebrowser-playwright-core";
    try {
      const mod: any = await import(modName);
      if (mod?.chromium?.connectOverCDP) { engineChromium = mod.chromium; engineName = modName; console.error(`[rover-mcp] engine: ${modName}`); return engineChromium!; }
      console.error(`[rover-mcp] ${modName} has no chromium.connectOverCDP — using playwright-core`);
    } catch (e: any) {
      console.error(`[rover-mcp] ROVER_ENGINE=${wanted} but "${modName}" is not installed (npm i ${modName}) — using playwright-core`);
    }
  }
  engineChromium = chromium;
  return chromium;
}
export function getEngineName(): string { return engineName; }

export async function tryConnect(port: number, timeoutMs = 3000): Promise<boolean> {
  try {
    const chromiumImpl = await getChromium();
    browser = await chromiumImpl.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: timeoutMs });
    const contexts = browser.contexts();
    context = contexts[0] || null;
    resolvedCdpPort = port;
    if (context) setupEventListeners();
    return true;
  } catch {
    return false;
  }
}

/** Index of a page in its context (for tagging console/network entries); -1 if gone. */
export function tabIndexOf(page: Page): number {
  try { return page.context().pages().indexOf(page); } catch { return -1; }
}

export function setupEventListeners(): void {
  if (!context) return;

  // Context-level listeners: attached once per BrowserContext (WeakSet guard) so
  // every page — existing, new tabs, popups, pages seen after a reconnect — is covered.
  if (!listenedContexts.has(context)) {
    listenedContexts.add(context);
    context.on("page", (page) => {
      setupPageListeners(page);
    });
    context.on("request", (req) => {
      if (!net.capturing) return;
      const id = ++net.seq;
      requestIds.set(req, id);
      let tab = -1;
      try { const f = req.frame(); tab = tabIndexOf(f.page()); } catch {}
      networkBuffer.push({ id, method: req.method(), url: req.url(), type: req.resourceType(), timestamp: Date.now(), tab });
      if (networkBuffer.length > 1000) networkBuffer.shift();
    });
    context.on("response", (res) => {
      if (!net.capturing) return;
      const id = requestIds.get(res.request());
      if (id === undefined) return;
      const entry = networkBuffer.find(r => r.id === id);
      if (entry) { entry.status = res.status(); entry.ms = Date.now() - entry.timestamp; }
    });
    context.on("requestfailed", (req) => {
      if (!net.capturing) return;
      const id = requestIds.get(req);
      const entry = id !== undefined ? networkBuffer.find(r => r.id === id) : undefined;
      if (entry && entry.status === undefined) entry.status = 0;
    });
  }

  // Setup listeners on existing pages
  for (const page of context.pages()) {
    setupPageListeners(page);
  }
}

export function setupPageListeners(page: Page): void {
  if (listenedPages.has(page)) return;
  listenedPages.add(page);

  // Console (tagged with the tab index so multi-tab sessions stay readable)
  page.on("console", (msg: ConsoleMessage) => {
    consoleBuffer.push({ level: msg.type(), text: msg.text().slice(0, 2000), timestamp: Date.now(), tab: tabIndexOf(page) });
    if (consoleBuffer.length > 500) consoleBuffer.shift();
  });
  page.on("pageerror", (err: Error) => {
    consoleBuffer.push({ level: "error", text: `Uncaught ${String(err?.message || err).slice(0, 2000)}`, timestamp: Date.now(), tab: tabIndexOf(page) });
    if (consoleBuffer.length > 500) consoleBuffer.shift();
  });

  // WebSocket frames (Playwright-level; no CDP session needed, survives reconnects)
  page.on("websocket", (ws) => {
    if (listenedSockets.has(ws)) return;
    listenedSockets.add(ws);
    const push = (direction: "sent" | "received") => (frame: { payload: string | Buffer }) => {
      if (!net.capturing) return;
      const data = typeof frame.payload === "string" ? frame.payload : `<binary ${frame.payload.length} bytes>`;
      wsBuffer.push({ url: ws.url(), data: data.slice(0, 4000), direction, timestamp: Date.now(), tab: tabIndexOf(page) });
      if (wsBuffer.length > 200) wsBuffer.shift();
    };
    ws.on("framesent", push("sent"));
    ws.on("framereceived", push("received"));
  });

  // Dialog (alert/confirm/prompt/beforeunload) — kept pending until rover_alert handles it
  page.on("dialog", (dialog: Dialog) => {
    pendingDialogs.set(page, dialog);
  });

  page.on("close", () => {
    pendingDialogs.delete(page);
    forgetPageRefs(page, true);
    if (activePage === page) activePage = null;
  });

  // A main-frame navigation invalidates every aria-ref of the old document
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) forgetPageRefs(page);
  });

  // Downloads
  page.on("download", async (download: Download) => {
    const entry: DownloadEntry = { url: download.url(), path: null, suggestedFilename: download.suggestedFilename(), timestamp: Date.now(), page, download };
    downloadBuffer.push(entry);
    if (downloadBuffer.length > 100) downloadBuffer.shift();
    entry.path = await download.path().catch(() => null);
    entry.finishedAt = Date.now();
  });
}

let connecting: Promise<void> | null = null;
export async function ensureBrowser(): Promise<void> {
  // Already connected?
  if (browser && browser.isConnected()) return;
  // Parallel first calls share one connection
  connecting ??= connectBrowser().finally(() => { connecting = null; });
  return connecting;
}

async function connectBrowser(): Promise<void> {
  browser = null;
  context = null;
  downloadBuffer.length = 0; // the temporary files went away with the previous connection

  // If explicit port set via env, use only that: never fall back to another profile's browser
  if (CDP_PORT > 0) {
    if (await tryConnect(CDP_PORT)) return;
  } else if (CUSTOM_PROFILE) {
    // A custom profile only ever uses its own browser, whatever listens on the default port
    const port = await customProfilePort();
    if (port && await tryConnect(port)) return;
  } else {
    // Try saved port from last session (so we reconnect to the same browser)
    const savedPort = readSavedPort();
    if (savedPort && await tryConnect(savedPort, 2000)) return;

    // Try default port
    if (await tryConnect(DEFAULT_CDP_PORT, 1500)) { savePort(DEFAULT_CDP_PORT); return; }
  }

  // No existing browser — launch our own on the default port
  const browserPath = findBrowserPath();
  if (!browserPath) {
    throw new Error(
      "No browser found.\n\n" +
      "Install Brave Browser or Google Chrome.\n" +
      "Or set ROVER_CDP_PORT to connect to an existing browser."
    );
  }

  mkdirSync(USER_DATA_DIR, { recursive: true });
  const anyPort = !CDP_PORT && CUSTOM_PROFILE;
  resolvedCdpPort = CDP_PORT || DEFAULT_CDP_PORT;

  // Launch browser with CDP on a fixed port (a custom profile without ROVER_CDP_PORT lets Chrome pick a free one)
  const child = spawn(
    browserPath,
    [
      `--remote-debugging-port=${anyPort ? 0 : resolvedCdpPort}`,
      `--user-data-dir=${USER_DATA_DIR}`,
      "--no-first-run",
      "--no-default-browser-check",
    ],
    { detached: true, stdio: "ignore" }
  );
  let exitedAt = 0;
  child.on("exit", () => { exitedAt = Date.now(); });
  child.on("error", () => { exitedAt = Date.now(); });
  child.unref();
  launchedPid = child.pid || null;

  // Wait for CDP to be ready
  for (let i = 0; i < 15; i++) {
    await new Promise(r => setTimeout(r, 1000));
    const port = anyPort ? await customProfilePort() : resolvedCdpPort;
    if (port && await tryConnect(port, 2000)) {
      // The shared port file is only for Rovers without a port or profile of their own
      if (!CDP_PORT && !CUSTOM_PROFILE) savePort(port);
      return;
    }
    // Chrome hands a launch over to the browser already using that profile, then exits. Leave a busy one a few seconds to answer
    if (exitedAt && Date.now() - exitedAt > 5000) {
      launchedPid = null;
      throw new Error(
        `The browser exited before CDP was ready: its profile (${USER_DATA_DIR}) is probably already open in another browser.\n\n` +
        "Close that browser, or give this Rover its own profile with ROVER_USER_DATA_DIR."
      );
    }
  }

  throw new Error(
    `Browser launched but CDP not ready${anyPort ? "" : ` on port ${resolvedCdpPort}`}.\n\n` +
    "Try restarting or set ROVER_CDP_PORT manually."
  );
}

// ── Active Page ─────────────────────────────────────────────────────

export function dialogPendingError(d: Dialog): Error {
  return new Error(`Dialog pending (${d.type()} "${d.message().slice(0, 80)}"). Call rover_alert accept or dismiss first.`);
}

let openingPage: Promise<Page> | null = null;

/** In own-tab mode the replacement for a lost tab must be one of ours; null = getActivePage opens a new one. */
function fallbackPage(preferred: Page | null): Page | null {
  if (!OWN_TAB || (preferred && ownedPages.has(preferred))) return preferred;
  return [...ownedPages].reverse().find(p => !p.isClosed() && !!context?.pages().includes(p)) || null;
}

/**
 * Returns the page every tool acts on. Explicitly set by rover_tabs switch/new,
 * rover_popup, and popups opened from the active page; otherwise the most
 * recently created open page. Throws if that page has an unhandled dialog
 * (unless allowDialog — used by rover_alert).
 */
export async function getActivePage(opts?: { allowDialog?: boolean }): Promise<Page> {
  await ensureBrowser();
  if (!context) throw new Error("No browser context");

  let page = activePage;
  if (!page || page.isClosed() || !context.pages().includes(page)) {
    const pages = context.pages();
    for (const p of ownedPages) if (p.isClosed() || !pages.includes(p)) ownedPages.delete(p);
    const owned = [...ownedPages].filter(p => pages.includes(p));
    if (owned.length) {
      page = owned[owned.length - 1];
    } else if (pages.length === 0 || OWN_TAB) {
      openingPage ??= context.newPage().finally(() => { openingPage = null; });
      page = await openingPage;
      setupPageListeners(page);
      ownedPages.add(page);
    } else {
      page = pages[pages.length - 1];
    }
    activePage = page;
  }

  if (!opts?.allowDialog) {
    const d = pendingDialogs.get(page);
    if (d) throw dialogPendingError(d);
  }
  return page;
}

export function setActivePage(page: Page): void {
  activePage = page;
  ownedPages.add(page);
}

export function getPendingDialog(page?: Page): Dialog | undefined {
  const p = page || activePage;
  return p ? pendingDialogs.get(p) : undefined;
}

// ── Challenge detection (anti-bot walls) ────────────────────────────

export const CHALLENGE_FN = () => {
  const vis = (el: Element | null): boolean => {
    if (!el) return false;
    const he = el as HTMLElement;
    if (typeof (he as any).checkVisibility === "function" && !(he as any).checkVisibility()) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const t = (document.title || "").toLowerCase();
  const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
  // Cloudflare interstitial in any language: "Just a moment…", "Un instant…", "Einen Moment…", "Un momento…", "Attendere…"
  if (/just a moment|attention required|verify you are human|un instant|einen moment|un momento|attendere|even geduld|um momento/.test(t)
    || vis(document.querySelector('#challenge-form, #cf-challenge-running, #challenge-stage, #challenge-running, .cf-turnstile, iframe[src*="challenges.cloudflare.com"]'))
    || (bodyText.length < 900 && /(v[ée]rification de s[ée]curit[ée]|checking (if the site connection is secure|your browser)|verifying you are human|performance & security by cloudflare|ray id:|n.[êe]tes pas un bot|nicht um einen bot|you are not a bot|verificando que no)/i.test(bodyText))) return "cloudflare";
  if (vis(document.querySelector('#px-captcha, [id^="px-captcha"], #px-captcha-wrapper, iframe[src*="px-cdn"], iframe[src*="captcha.px-cloud"]'))) return "perimeterx";
  if (vis(document.querySelector('iframe[src*="captcha-delivery.com"], iframe[src*="geo.captcha-delivery"], #datadome-captcha'))) return "datadome";
  if (vis(document.querySelector('iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/enterprise/bframe"]'))) return "recaptcha";
  if (vis(document.querySelector('iframe[src*="hcaptcha.com"][src*="frame=challenge"]'))) return "hcaptcha";
  // generic walls: short pages whose whole text is an access-denied / bot-check message
  if (bodyText.length < 1500 && /access denied|you don.t have permission to access|request blocked|reference #\s*[0-9a-f.]{6,}|pardon our interruption|unusual traffic|are you a (robot|human)|enable javascript and cookies|please wait while we verify|bot detection|acc[èe]s refus[ée]|zugriff verweigert/i.test(bodyText + " " + t)) return "blocked";
  return "";
};

/**
 * Cloudflare's managed challenge usually clears by itself in a real browser within a few seconds: give it up to
 * `maxMs` before handing the page back. Returns a note ("" when nothing happened).
 */
export async function waitThroughInterstitial(page: Page, maxMs = 12000): Promise<string> {
  let kind = await detectChallenge(page);
  if (kind !== "cloudflare") return "";
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    await sleep(500);
    kind = await detectChallenge(page);
    if (kind !== "cloudflare") {
      await page.waitForLoadState("load", { timeout: 5000 }).catch(() => {});
      await settleContent(page);
      return ` (Cloudflare check passed after ${Math.round((Date.now() - start) / 100) / 10} s)`;
    }
  }
  return "";
}

export async function detectChallenge(page: Page): Promise<string> {
  if (pendingDialogs.has(page)) return "";
  try {
    return (await withTimeout(page.evaluate(CHALLENGE_FN), 1000, "challenge check")) || "";
  } catch {
    return "";
  }
}

// ── afterAction: compact post-action page state ─────────────────────

export async function afterAction(page: Page, opts?: { beforeUrl?: string; beforePages?: number; settleMs?: number }): Promise<string> {
  const ctx = page.context();
  const beforeUrl = opts?.beforeUrl ?? page.url();
  const beforePages = opts?.beforePages ?? ctx.pages().length;
  const settle = opts?.settleMs ?? 1500;
  const start = Date.now();
  let change: "nav" | "tab" | "dialog" | null = null;

  while (Date.now() - start < settle) {
    if (page.isClosed()) break;
    if (pendingDialogs.has(page)) { change = "dialog"; break; }
    if (page.url() !== beforeUrl) { change = "nav"; break; }
    if (ctx.pages().length > beforePages) { change = "tab"; break; }
    await sleep(100);
  }
  if (page.isClosed()) return "\n→ (tab closed)";

  const flags: string[] = [];
  const dialog = pendingDialogs.get(page);
  if (dialog) {
    flags.push(` [DIALOG pending: ${dialog.type()} "${dialog.message().slice(0, 60)}" — call rover_alert accept|dismiss]`);
  } else {
    if (change === "nav") await page.waitForLoadState("load", { timeout: 2000 }).catch(() => {});
    if (page.url() !== beforeUrl) flags.push(" [NAVIGATED]");
  }

  const pagesNow = ctx.pages();
  if (pagesNow.length > beforePages) {
    for (const np of pagesNow.slice(beforePages)) {
      let opener: Page | null = null;
      try { opener = await withTimeout(np.opener(), 500, "opener"); } catch {}
      if (opener === page) {
        activePage = np;
        ownedPages.add(np);
        await np.waitForLoadState("domcontentloaded", { timeout: 1500 }).catch(() => {});
        flags.push(` [NEW TAB opened: ${shortUrl(np.url(), 60)} — now active]`);
      } else {
        flags.push(` [NEW TAB opened: ${shortUrl(np.url(), 60)}]`);
      }
    }
  }

  let title = "";
  if (!dialog) {
    try { title = await withTimeout(page.title(), 1000, "title"); } catch {}
    const ch = await detectChallenge(page);
    if (ch) flags.push(` [CHALLENGE: ${ch} detected]`);
  }

  return `\n→ ${shortUrl(page.url(), 90)}${title ? ` | "${title.slice(0, 50)}"` : ""}${flags.join("")}`;
}


// ── Tabs ────────────────────────────────────────────────────────────

export async function playwrightTabs(action: string, tabIndex?: number, url?: string): Promise<any> {
  await ensureBrowser();
  if (!context) throw new Error("No browser context");

  // Before pages(): it may open this process's own tab
  const active = action === "list" || action === "close" ? await getActivePage({ allowDialog: true }).catch(() => null) : null;
  const pages = context.pages();

  switch (action) {
    case "list":
      return pages.map((p, i) => ({
        index: i,
        url: p.url(),
        title: p.url(), // title requires await, return url for speed
        active: p === active,
        dialog: pendingDialogs.has(p),
      }));

    case "new": {
      const newPage = await context.newPage();
      setupPageListeners(newPage);
      activePage = newPage;
      ownedPages.add(newPage);
      let note = "";
      if (url) {
        const target = normalizeUrl(url);
        try {
          await newPage.goto(target, { timeout: 15000, waitUntil: "load" });
        } catch (e: any) {
          const msg = cleanError(e);
          if (/Timeout/i.test(msg)) note = " (load timed out after 15 s — DOM may still be loading)";
          else throw new Error(`New tab opened (now active) but navigation to ${target} failed: ${msg}`);
        }
      }
      return { index: context.pages().indexOf(newPage), url: newPage.url(), active: true, note };
    }

    case "close": {
      const idx = tabIndex !== undefined ? tabIndex : (active ? pages.indexOf(active) : pages.length - 1);
      const target = pages[idx];
      if (!target) throw new Error(`Tab ${idx} not found (${pages.length} tabs open) — run rover_tabs list`);
      const wasActive = target === active;
      pendingDialogs.delete(target);
      await target.close({ runBeforeUnload: false }).catch(() => {});
      const remaining = context.pages();
      let nowActive: number | null = null;
      if (wasActive) {
        // Re-target to the left neighbour, else the right one
        const next = fallbackPage(remaining[Math.min(Math.max(idx - 1, 0), remaining.length - 1)] || null);
        activePage = next;
        nowActive = next ? remaining.indexOf(next) : null;
      } else if (active && !active.isClosed()) {
        nowActive = remaining.indexOf(active);
      }
      return { closed: idx, remaining: remaining.length, activeIndex: nowActive, activeUrl: activePage && !activePage.isClosed() ? activePage.url() : null };
    }

    case "switch": {
      if (tabIndex === undefined) throw new Error("tabIndex required for switch — run rover_tabs list to see indexes");
      if (!pages[tabIndex]) throw new Error(`Tab ${tabIndex} not found (${pages.length} tabs open) — run rover_tabs list`);
      activePage = pages[tabIndex];
      ownedPages.add(pages[tabIndex]);
      await pages[tabIndex].bringToFront().catch(() => {});
      let title = "";
      if (!pendingDialogs.has(pages[tabIndex])) {
        try { title = await withTimeout(pages[tabIndex].title(), 1500, "title"); } catch {}
      }
      return { switched: tabIndex, url: pages[tabIndex].url(), title, dialog: pendingDialogs.has(pages[tabIndex]) };
    }

    default:
      throw new Error(`Unknown tab action: ${action} (use list, switch, new, close)`);
  }
}


// ── Alert/Dialog Handling ───────────────────────────────────────────

export async function playwrightAlertHandle(action: string, text?: string): Promise<string> {
  const page = await getActivePage({ allowDialog: true });
  // Prefer the active page's dialog; fall back to any pending dialog
  let dialog = pendingDialogs.get(page);
  let dialogPage = page;
  if (!dialog) {
    for (const [p, d] of pendingDialogs) { if (!p.isClosed()) { dialog = d; dialogPage = p; break; } }
  }
  if (!dialog) return "No dialog pending.";

  const message = dialog.message();
  const type = dialog.type();
  const def = dialog.defaultValue();

  switch (action) {
    case "check":
      return `Dialog pending: ${type} "${message}"${def ? ` (default: "${def}")` : ""}${dialogPage !== page ? ` on tab ${shortUrl(dialogPage.url(), 60)}` : ""} — call rover_alert accept${type === "prompt" ? " (with text)" : ""} or dismiss.`;
    case "accept":
    case "type": {
      pendingDialogs.delete(dialogPage);
      try { await dialog.accept(type === "prompt" ? (text ?? def) : undefined); } catch (e: any) { return `Dialog "${message}" was already handled (${cleanError(e)})`; }
      const suffix = dialogPage.isClosed() ? "" : await afterAction(dialogPage, { beforeUrl: dialogPage.url(), settleMs: 400 });
      return `Accepted ${type} "${message}"${type === "prompt" && text ? ` with text` : ""}${suffix}`;
    }
    case "dismiss": {
      pendingDialogs.delete(dialogPage);
      try { await dialog.dismiss(); } catch (e: any) { return `Dialog "${message}" was already handled (${cleanError(e)})`; }
      const suffix = dialogPage.isClosed() ? "" : await afterAction(dialogPage, { beforeUrl: dialogPage.url(), settleMs: 400 });
      return `Dismissed ${type} "${message}"${suffix}`;
    }
    default:
      return `Unknown action "${action}" — use check, accept, or dismiss. Dialog pending: ${type} "${message}"`;
  }
}


// ── Popup / New Window ──────────────────────────────────────────────

export async function playwrightPopup(action: string, urlPattern?: string, timeout = 10000): Promise<any> {
  await ensureBrowser();
  if (!context) throw new Error("No browser context");
  const active = await getActivePage({ allowDialog: true }).catch(() => null);

  switch (action) {
    case "list":
      return context.pages().map((p, i) => ({ index: i, url: p.url(), active: p === active }));

    case "wait": {
      const newPage = await context.waitForEvent("page", { timeout, predicate: p => !urlPattern || p.url().includes(urlPattern) })
        .catch(() => { throw new Error(`No new tab/popup appeared within ${timeout} ms${urlPattern ? ` matching "${urlPattern}"` : ""}. If it already opened, use rover_popup switch_to_popup or rover_tabs list.`); });
      setupPageListeners(newPage);
      await newPage.waitForLoadState("domcontentloaded", { timeout: 10000 }).catch(() => {});
      activePage = newPage;
      ownedPages.add(newPage);
      return { url: newPage.url(), index: context.pages().indexOf(newPage), active: true };
    }

    case "switch_to_popup": {
      const pages = context.pages();
      const candidates = pages.filter(p => p !== active && (!urlPattern || p.url().includes(urlPattern)));
      const popup = candidates[candidates.length - 1];
      if (!popup) throw new Error(`No popup${urlPattern ? ` matching "${urlPattern}"` : ""} open — run rover_tabs list`);
      activePage = popup;
      ownedPages.add(popup);
      await popup.bringToFront().catch(() => {});
      return { switched_to: context.pages().indexOf(popup), url: popup.url(), active: true };
    }

    case "switch_to_main": {
      const pages = context.pages();
      let main: Page | undefined;
      if (active) {
        try { main = (await withTimeout(active.opener(), 1000, "opener")) || undefined; } catch {}
      }
      if (!main || main.isClosed()) main = pages.find(p => p !== active && !p.isClosed() && (!OWN_TAB || ownedPages.has(p)));
      if (!main) throw new Error("No other tab to switch to — run rover_tabs list");
      activePage = main;
      await main.bringToFront().catch(() => {});
      return { switched_to: context.pages().indexOf(main), url: main.url(), active: true };
    }

    case "close": {
      const pages = context.pages();
      let target: Page | undefined;
      if (urlPattern) {
        target = pages.find(p => p.url().includes(urlPattern));
        if (!target) throw new Error(`No popup matching "${urlPattern}" — run rover_tabs list`);
      } else {
        if (pages.length <= 1) throw new Error("Only one page open — nothing to close");
        target = pages[pages.length - 1];
      }
      let opener: Page | null = null;
      try { opener = await withTimeout(target.opener(), 800, "opener"); } catch {}
      const wasActive = target === active;
      pendingDialogs.delete(target);
      await target.close().catch(() => {});
      if (wasActive) {
        const remaining = context.pages();
        activePage = fallbackPage((opener && !opener.isClosed()) ? opener : (remaining[remaining.length - 1] || null));
      }
      return { closed: target.url(), activeUrl: activePage && !activePage.isClosed() ? activePage.url() : null };
    }

    default:
      throw new Error(`Unknown popup action: ${action} (use list, wait, switch_to_popup, switch_to_main, close)`);
  }
}


// ── Connection State ────────────────────────────────────────────────

export function isPlaywrightConnected(): boolean {
  return browser !== null && browser.isConnected();
}

export function getCdpPort(): number {
  return resolvedCdpPort;
}

// ── Disconnect ──────────────────────────────────────────────────────

export async function disconnectPlaywright(): Promise<void> {
  if (browser) {
    // Don't close the browser — just disconnect. User may want to keep it.
    await browser.close().catch(() => {});
    browser = null;
    context = null;
    activePage = null;
  }
}

// ── Close Browser (full shutdown) ───────────────────────────────────

export async function closeBrowser(): Promise<void> {
  if (launchedPid) {
    try { process.kill(launchedPid); } catch {}
    launchedPid = null;
  }
  await disconnectPlaywright();
}

// ══════════════════════════════════════════════════════════════════════
// IMPROVEMENTS over OpenClaw & browser-use
// ══════════════════════════════════════════════════════════════════════


// ── Connection Recovery (like OpenClaw's forceDisconnect pattern) ────
// If Playwright gets stuck, force a fresh CDP connection

export async function forceReconnect(): Promise<string> {
  // Remember where we were
  let prevUrl = "";
  try { if (activePage && !activePage.isClosed()) prevUrl = activePage.url(); } catch {}

  // Null out cached connection
  if (browser) {
    browser.close().catch(() => {}); // fire and forget — may hang
  }
  browser = null;
  context = null;
  activePage = null;
  pendingDialogs.clear();

  // Fresh connect
  await ensureBrowser();
  const ctx = context as BrowserContext | null;
  if (!ctx) throw new Error("Reconnected but no browser context");

  const pages = ctx.pages();
  let how = "";
  if (prevUrl && !(OWN_TAB && prevUrl === "about:blank")) {
    const exact = pages.find(p => p.url() === prevUrl);
    const prefix = exact || OWN_TAB ? exact : pages.find(p => p.url().startsWith(prevUrl.split("#")[0])) || pages.find(p => prevUrl.startsWith(p.url()) && p.url().length > 12);
    if (exact) { activePage = exact; how = "same target"; }
    else if (prefix) { activePage = prefix; how = `target re-matched by URL prefix`; }
  }
  if (activePage) ownedPages.add(activePage);
  else if (OWN_TAB) {
    activePage = await getActivePage({ allowDialog: true });
    return `Reconnected to CDP on port ${resolvedCdpPort}. The previous tab was not found: now on a new tab. Run rover_navigate to go back to your page.`;
  } else {
    activePage = pages[pages.length - 1] || null;
    how = prevUrl ? `TARGET CHANGED — previous tab (${shortUrl(prevUrl, 60)}) not found; now on the last tab` : "no previous target";
  }
  const idx = activePage ? pages.indexOf(activePage) : -1;
  return `Reconnected to CDP on port ${resolvedCdpPort} — ${pages.length} tab(s). Active: [${idx}] ${activePage ? shortUrl(activePage.url(), 80) : "(none)"} (${how}). Run rover_tabs list to verify.`;
}
