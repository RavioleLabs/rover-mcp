// ── Rover MCP v2 — bridge/session: Cookies, storage, sessions, cookie banners, fingerprint, legacy batch.
// Split from playwright-bridge.ts (one scope) — see playwright-bridge.ts for the barrel.

import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync, chmodSync } from "fs";
import { join, resolve as resolvePath } from "path";
import { MASK, READ_TIMEOUT_MS, ROVER_DIR, cleanError, normalizeUrl, pendingDialogs, shortUrl, withTimeout } from "./state.js";
import { ensureBrowser, getActivePage, getContext } from "./lifecycle.js";
import { playwrightClick, playwrightPress, playwrightScroll, playwrightType } from "./input.js";
import { playwrightNavigate, playwrightWait } from "./navigation.js";
import { playwrightSelect } from "./forms.js";
// ── Cookies ─────────────────────────────────────────────────────────

export interface CookieOpts { url?: string; name?: string; value?: string; domain?: string; all?: boolean; reveal?: boolean }

export function cookieView(c: any, reveal: boolean): Record<string, any> {
  const masked = c.httpOnly && !reveal;
  const v = String(c.value ?? "");
  return {
    name: c.name,
    value: masked ? `${MASK} (httpOnly, ${v.length} chars — pass reveal:true to show)` : (v.length > 80 ? v.slice(0, 77) + "…" : v),
    domain: c.domain, path: c.path,
    expires: c.expires && c.expires > 0 ? new Date(c.expires * 1000).toISOString().slice(0, 10) : "session",
    httpOnly: !!c.httpOnly, secure: !!c.secure, sameSite: c.sameSite,
  };
}

/**
 * Cookie jar access. 'get' is scoped to the ACTIVE page's URL (or the given url)
 * so a whole-profile dump (every logged-in site) never lands in the agent context
 * by accident — pass all:true for the full jar (capped at 200, httpOnly values masked
 * unless reveal:true). 'delete' without a name requires all:true.
 */
export async function playwrightCookies(action: string, params?: CookieOpts): Promise<any> {
  await ensureBrowser();
  const context = getContext();
  if (!context) throw new Error("No browser context");
  const reveal = !!params?.reveal;

  switch (action) {
    case "get":
    case "list": {
      if (params?.all) {
        const jar = await context.cookies();
        const shown = jar.slice(0, 200).map(c => cookieView(c, reveal));
        return { scope: "all (entire profile)", total: jar.length, shown: shown.length, cookies: shown };
      }
      let url = params?.url ? normalizeUrl(params.url) : "";
      if (!url) {
        const page = await getActivePage({ allowDialog: true });
        url = page.url();
      }
      if (!/^https?:/i.test(url)) {
        return { scope: url || "(no page)", total: 0, cookies: [], hint: "Active tab is not on an http(s) page — pass url, or all:true for the whole jar." };
      }
      const cookies = await context.cookies(url);
      return { scope: url.length > 100 ? url.slice(0, 99) + "…" : url, total: cookies.length, cookies: cookies.map(c => cookieView(c, reveal)) };
    }

    case "set": {
      if (!params?.name || params.value === undefined) throw new Error("name and value required");
      let domain = params.domain;
      if (!domain) {
        const page = await getActivePage({ allowDialog: true });
        const u = page.url();
        if (!/^https?:/i.test(u)) throw new Error("Active tab is not on an http(s) page — pass domain (e.g. '.example.com')");
        domain = new URL(u).hostname;
      }
      await context.addCookies([{ name: params.name, value: params.value, domain, path: "/" }]);
      return { set: params.name, domain };
    }

    case "delete": {
      if (!params?.name && !params?.all) {
        throw new Error("delete without a name would clear EVERY cookie in the profile (all logins). Pass name, or all:true to confirm.");
      }
      if (params?.name) {
        const before = (await context.cookies()).filter(c => c.name === params.name && (!params.domain || c.domain.includes(params.domain))).length;
        await context.clearCookies(params.domain ? { name: params.name, domain: params.domain } : { name: params.name });
        return { cleared: params.name, matched: before };
      }
      const total = (await context.cookies()).length;
      await context.clearCookies();
      return { cleared: "all", count: total };
    }

    default:
      throw new Error(`Unknown cookie action: ${action} (use get, set, delete)`);
  }
}


// ── Storage (localStorage / sessionStorage) ─────────────────────────

export async function playwrightStorage(action: string, key?: string, value?: string, storageType = "local"): Promise<any> {
  const page = await getActivePage();
  const storage = storageType === "session" ? "sessionStorage" : "localStorage";
  const ev = <T>(p: Promise<T>) => withTimeout(p, READ_TIMEOUT_MS, "rover_storage");

  switch (action) {
    case "get":
      if (key) {
        return await ev(page.evaluate(([s, k]) => (window as any)[s].getItem(k), [storage, key]));
      }
      return await ev(page.evaluate((s) => {
        const store = (window as any)[s];
        const items: Record<string, string> = {};
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i);
          if (k) items[k] = store.getItem(k);
        }
        return items;
      }, storage));

    case "set":
      if (!key) throw new Error("key required");
      await ev(page.evaluate(([s, k, v]) => (window as any)[s].setItem(k, v), [storage, key, value || ""]));
      return { set: key };

    case "delete":
      if (key) {
        await ev(page.evaluate(([s, k]) => (window as any)[s].removeItem(k), [storage, key]));
        return { deleted: key };
      }
      await ev(page.evaluate((s) => (window as any)[s].clear(), storage));
      return { cleared: storage };

    default:
      throw new Error(`Unknown storage action: ${action}`);
  }
}


// ── Cookie Banner Accept ────────────────────────────────────────────

export async function playwrightCookieAccept(): Promise<string> {
  const page = await getActivePage();
  const refusal = "(?!.*(?:sans accepter|without accept|refus|reject|d[ée]clin|deny|only|uniquement|seulement|necessary|n[ée]cessaires|essen[tc]i|param[èe]tr|pr[ée]f[ée]ren|settings|manage|g[ée]rer|personnalis|customi[sz]e))";
  // Labels that can only be a consent banner, then any "accept / OK" button, but only inside a block about cookies or privacy
  const explicit = new RegExp(`^${refusal}(?:tout accepter|accepter tout|(?:accept|allow) all|accept(?:er)?(?: all| tous)?(?: the| les)? cookies|accepter (?:et|&) (?:fermer|continuer)|autoriser tous les cookies)\\b`, "i");
  const generic = new RegExp(`^${refusal}(?:accepter|j['’]accepte|(?:i )?accept|(?:i )?agree|allow|autoriser|tout autoriser|ok|got it|(?:j['’]ai )?compris|d['’]accord|(?:alle )?akzeptieren|aceptar|accetta|aceitar)(?![a-zà-ÿ0-9])`, "i"); // no "u" flag: Playwright cannot pass quotes in such a pattern
  const aboutConsent = (el: Element): boolean => {
    const words = /cookie|consent|gdpr|rgpd|privacy|vie priv[ée]e|confidentialit|traceur|donn[ée]es personnelles|personal data|datenschutz|privacidad/i;
    let node: Element | null = el;
    for (let i = 0; node && i < 8; i++) {
      if (words.test(`${node.id} ${node.getAttribute("class") || ""} ${node.getAttribute("aria-label") || ""}`)) return true;
      const text = (node as HTMLElement).innerText || "";
      // On the page itself a footer link is enough to mention cookies: only a small block counts, never the whole body
      if (text.length > (window.top === window ? 1500 : 5000) || (window.top === window && node === document.body)) return false;
      if (words.test(text)) return true;
      const root: Node = node.getRootNode();
      node = node.parentElement || (root instanceof ShadowRoot ? root.host : null);
    }
    return false;
  };
  let failure = "";
  for (const name of [explicit, generic]) {
    for (const frame of page.frames()) {
      const found = frame.getByRole("button", { name });
      const count = Math.min(await withTimeout(found.count(), 1500, "cookie banner").catch(() => 0), 10);
      for (let i = 0; i < count; i++) {
        const btn = found.nth(i);
        try {
          if (!(await btn.isVisible())) continue;
          if (name === generic && !(await btn.evaluate(aboutConsent, undefined, { timeout: 1500 }))) continue;
          const label = ((await btn.innerText({ timeout: 1500 })) || (await btn.getAttribute("aria-label", { timeout: 1500 })) || "").trim();
          await btn.click({ timeout: 3000, noWaitAfter: true });
          return `Cookie banner accepted via: "${label}"`;
        } catch (e) { failure = cleanError(e); }
      }
    }
  }
  if (failure) throw new Error(`Cookie banner found, but its button could not be clicked: ${failure}`);
  return "No cookie banner found";
}


// ── Fingerprint Spoof ───────────────────────────────────────────────

export const FINGERPRINT_ADVICE =
  "Not injected. Rover drives a REAL Brave/Chrome profile over CDP, so its fingerprint (navigator.*, plugins, canvas, WebGL, " +
  "fonts, TLS/HTTP2, timezone) is already internally consistent — the strongest anti-bot asset this tool has. Overriding " +
  "navigator.webdriver/plugins/languages, clobbering window.chrome or adding canvas/WebGL noise are the exact tamper signatures " +
  "PerimeterX, Cloudflare and DataDome test for (own-property checks, Function.prototype.toString, WebGL1/WebGL2 mismatches), so " +
  "spoofing makes detection MORE likely, not less. What actually lowers risk: human:true on click/type, think-time between steps, " +
  "a warm profile (rover_session), and surfacing challenges to the human (rover_page reports them). " +
  "If you still want the legacy patch set, call again with force:true — it stays active for every page load until the browser restarts.";

/**
 * Legacy fingerprint patch set. Off by default (see FINGERPRINT_ADVICE); force=true
 * installs it as an init script for the rest of the browser session.
 */
export async function playwrightFingerprint(force = false): Promise<string> {
  await ensureBrowser();
  const context = getContext();
  if (!context) throw new Error("No browser context");
  if (!force) return FINGERPRINT_ADVICE;

  await context.addInitScript(() => {
    // Override navigator properties
    Object.defineProperty(navigator, "webdriver", { get: () => false });
    Object.defineProperty(navigator, "languages", { get: () => ["en-US", "en", "fr"] });
    Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });

    // Spoof plugins
    Object.defineProperty(navigator, "plugins", {
      get: () => [
        { name: "Chrome PDF Plugin", filename: "internal-pdf-viewer" },
        { name: "Chrome PDF Viewer", filename: "mhjfbmdgcfjbbpaeojofohoefgiehjai" },
        { name: "Native Client", filename: "internal-nacl-plugin" },
      ],
    });

    // Override chrome.runtime to hide automation
    (window as any).chrome = { runtime: {} };

    // Canvas fingerprint noise
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function (type?: string) {
      const ctx = this.getContext("2d");
      if (ctx) {
        const imageData = ctx.getImageData(0, 0, this.width, this.height);
        for (let i = 0; i < imageData.data.length; i += 4) {
          imageData.data[i] ^= 1; // Tiny noise
        }
        ctx.putImageData(imageData, 0, 0);
      }
      return origToDataURL.call(this, type);
    };

    // WebGL fingerprint noise
    const getParameter = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function (pname: number) {
      if (pname === 37445) return "Intel Inc.";
      if (pname === 37446) return "Intel Iris OpenGL Engine";
      return getParameter.call(this, pname);
    };
  });

  return "Legacy fingerprint patches injected (navigator, canvas, WebGL) — applies to every page load until the browser restarts. " +
    "WARNING: these patches are well-known tamper signatures and raise PerimeterX/Cloudflare risk; restart the browser (rover_reconnect will not undo an init script) to remove them.";
}


// ── rover_session: save/restore cookies + localStorage per site ─────

export const SESSIONS_DIR = join(ROVER_DIR, "sessions");

export function sessionPath(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
    throw new Error(`Invalid session name "${name}" — use letters, digits, '.', '_' or '-' (max 64 chars).`);
  }
  const p = resolvePath(SESSIONS_DIR, `${name}.json`);
  if (!p.startsWith(SESSIONS_DIR + "/")) throw new Error("Invalid session name");
  return p;
}

export function domainMatches(cookieDomain: string, host: string): boolean {
  const d = cookieDomain.replace(/^\./, "").toLowerCase();
  const h = host.toLowerCase();
  return h === d || h.endsWith("." + d);
}

export interface StoredSession {
  savedAt: string;
  domain?: string;
  cookies: any[];
  origins: { origin: string; localStorage: { name: string; value: string }[] }[];
}

export function readSession(name: string): StoredSession {
  const p = sessionPath(name);
  if (!existsSync(p)) throw new Error(`No saved session "${name}" — run rover_session list.`);
  return JSON.parse(readFileSync(p, "utf8")) as StoredSession;
}

export function sessionSummary(name: string, st: StoredSession): string {
  const origins = (st.origins || []).map(o => o.origin);
  const cookieDomains = [...new Set((st.cookies || []).map(c => String(c.domain || "").replace(/^\./, "")))];
  return `${name} — saved ${st.savedAt}${st.domain ? ` · domain ${st.domain}` : ""} · ${(st.cookies || []).length} cookie(s) on ${cookieDomains.slice(0, 4).join(", ")}${cookieDomains.length > 4 ? ` +${cookieDomains.length - 4}` : ""} · localStorage for ${origins.length} origin(s)${origins.length ? `: ${origins.slice(0, 3).join(", ")}${origins.length > 3 ? "…" : ""}` : ""}`;
}

/**
 * Persist or restore a site's login state. Files live in ~/.rover-mcp/sessions/<name>.json
 * (dir 0700, file 0600). Cookie values are never returned to the caller.
 */
export async function playwrightSession(action: string, name?: string, domain?: string): Promise<string> {
  await ensureBrowser();
  const context = getContext();
  if (!context) throw new Error("No browser context");

  switch (action) {
    case "save": {
      if (!name) throw new Error("name required for save (e.g. 'fiverr').");
      const state = await context.storageState();
      let cookies = state.cookies;
      let origins = state.origins;
      let scope = domain;
      if (!scope) {
        // Default scope: the active page's site
        const page = await getActivePage({ allowDialog: true });
        const u = page.url();
        if (/^https?:/i.test(u)) scope = new URL(u).hostname.replace(/^www\./, "");
      }
      if (scope) {
        const d = scope.replace(/^\./, "").toLowerCase();
        cookies = cookies.filter(c => domainMatches(c.domain, d) || domainMatches(d, c.domain.replace(/^\./, "")));
        origins = origins.filter(o => { try { return domainMatches(d, new URL(o.origin).hostname) || domainMatches(new URL(o.origin).hostname, d); } catch { return false; } });
      }
      if (!cookies.length && !origins.length) {
        throw new Error(`Nothing to save${scope ? ` for ${scope}` : ""} — no cookies or localStorage found. Log in first, or pass domain to widen the scope.`);
      }
      mkdirSync(SESSIONS_DIR, { recursive: true, mode: 0o700 });
      try { chmodSync(SESSIONS_DIR, 0o700); } catch {}
      const file = sessionPath(name);
      const stored: StoredSession = { savedAt: new Date().toISOString(), domain: scope, cookies, origins };
      writeFileSync(file, JSON.stringify(stored), { mode: 0o600 });
      try { chmodSync(file, 0o600); } catch {}
      return `Saved session "${name}" (${cookies.length} cookie(s), ${origins.length} origin(s) of localStorage${scope ? `, scope ${scope}` : ", whole profile"}) → ${file} (mode 0600).`;
    }

    case "restore": {
      if (!name) throw new Error("name required for restore — run rover_session list.");
      const st = readSession(name);
      let added = 0;
      if (st.cookies?.length) {
        const now = Date.now() / 1000;
        const live = st.cookies.filter(c => !c.expires || c.expires < 0 || c.expires > now);
        await context.addCookies(live as any);
        added = live.length;
      }
      const page = await getActivePage({ allowDialog: true });
      const cur = page.url();
      const curOrigin = /^https?:/i.test(cur) ? new URL(cur).origin : "";
      let lsRestored = 0;
      const skipped: string[] = [];
      for (const o of st.origins || []) {
        if (!o.localStorage?.length) continue;
        if (o.origin === curOrigin && !pendingDialogs.has(page)) {
          try {
            await withTimeout(page.evaluate((items: { name: string; value: string }[]) => {
              for (const it of items) localStorage.setItem(it.name, it.value);
            }, o.localStorage), 3000, "localStorage restore");
            lsRestored++;
          } catch { skipped.push(o.origin); }
        } else {
          skipped.push(o.origin);
        }
      }
      const expired = (st.cookies?.length || 0) - added;
      let msg = `Restored session "${name}": ${added} cookie(s) added${expired ? ` (${expired} expired, skipped)` : ""}`;
      if (lsRestored) msg += `, localStorage restored for ${curOrigin}`;
      if (skipped.length) msg += `. localStorage for ${skipped.join(", ")} NOT restored — the active tab is on ${curOrigin || "a non-http page"}; navigate there (rover_navigate) and run restore again if the site needs it (most logins are cookie-only)`;
      return msg + `. Reload the page (rover_navigate action:reload) to pick up the cookies.`;
    }

    case "list": {
      if (!existsSync(SESSIONS_DIR)) return "No saved sessions. Save one with rover_session save name:<site>.";
      const files = readdirSync(SESSIONS_DIR).filter(f => f.endsWith(".json")).sort();
      if (!files.length) return "No saved sessions. Save one with rover_session save name:<site>.";
      const lines = files.map(f => {
        const n = f.replace(/\.json$/, "");
        try { return sessionSummary(n, readSession(n)); } catch (e: any) { return `${n} — unreadable (${cleanError(e)})`; }
      });
      return `Saved sessions (${files.length}) in ${SESSIONS_DIR}:\n${lines.join("\n")}`;
    }

    case "delete": {
      if (!name) throw new Error("name required for delete — run rover_session list.");
      const p = sessionPath(name);
      if (!existsSync(p)) throw new Error(`No saved session "${name}".`);
      unlinkSync(p);
      return `Deleted session "${name}".`;
    }

    case "status": {
      const page = await getActivePage({ allowDialog: true });
      const u = page.url();
      if (!/^https?:/i.test(u)) return `Active tab is on ${shortUrl(u, 60)} — not an http(s) page, no session cookies to check.`;
      const host = new URL(u).hostname;
      const cookies = await context.cookies(u);
      const sessionLike = cookies.filter(c => c.httpOnly || /sess|auth|token|sid|login|jwt|_px|cf_/i.test(c.name));
      const saved = existsSync(SESSIONS_DIR)
        ? readdirSync(SESSIONS_DIR).filter(f => f.endsWith(".json")).map(f => f.replace(/\.json$/, "")).filter(n => { try { const st = readSession(n); return st.domain ? domainMatches(host, st.domain) || domainMatches(st.domain, host) : (st.cookies || []).some(c => domainMatches(host, c.domain)); } catch { return false; } })
        : [];
      return `${host}: ${cookies.length} cookie(s) for this URL, ${sessionLike.length} session-like (${sessionLike.slice(0, 6).map(c => c.name).join(", ")}${sessionLike.length > 6 ? "…" : ""}). ` +
        (sessionLike.length ? "Looks logged in (cookies present — verify with rover_read if unsure)." : "No session cookies — probably logged out.") +
        (saved.length ? ` Saved sessions for this site: ${saved.join(", ")}.` : " No saved session for this site.");
    }

    default:
      throw new Error(`Unknown session action: ${action} (use save, restore, list, delete, status)`);
  }
}


// ── Batch Actions (like OpenClaw's "batch" kind) ────────────────────
// Execute multiple actions atomically — faster than separate tool calls

export interface BatchAction {
  kind: "click" | "type" | "press" | "navigate" | "wait" | "scroll" | "select";
  text?: string;
  query?: string;
  id?: number;
  key?: string;
  url?: string;
  selector?: string;
  direction?: string;
  timeout?: number;
  value?: string;
  disappear?: boolean;
  human?: boolean;
}

export async function playwrightBatch(actions: BatchAction[], stopOnError = true): Promise<{ results: { ok: boolean; result?: string; error?: string }[] }> {
  const results: { ok: boolean; result?: string; error?: string }[] = [];

  for (const action of actions) {
    try {
      let result: string;
      switch (action.kind) {
        case "click":
          if (action.id === undefined && !action.query && !action.selector) throw new Error("click needs query, id, or selector");
          result = await playwrightClick({ id: action.id, query: action.query, selector: action.selector, human: action.human });
          break;
        case "type":
          if (action.id === undefined && !action.query && !action.selector) throw new Error("type needs query (label/placeholder), id, or selector");
          if (action.text === undefined) throw new Error("type needs text");
          result = await playwrightType(action.text, { id: action.id, query: action.query, selector: action.selector, human: action.human });
          break;
        case "select":
          if (action.value === undefined && action.text === undefined) throw new Error("select needs value");
          result = await playwrightSelect(action.value ?? action.text ?? "", { id: action.id, query: action.query, selector: action.selector, human: action.human });
          break;
        case "press":
          result = await playwrightPress(action.key || "Enter");
          break;
        case "navigate":
          result = await playwrightNavigate(action.url);
          break;
        case "wait":
          result = await playwrightWait(action.selector || action.query || "", action.timeout, { disappear: action.disappear });
          break;
        case "scroll":
          result = await playwrightScroll(action.direction || "down", undefined, action.selector);
          break;
        default:
          throw new Error(`Unknown action kind "${(action as any).kind}" — use click, type, select, press, navigate, wait, scroll`);
      }
      results.push({ ok: true, result });
    } catch (e: any) {
      results.push({ ok: false, error: cleanError(e) });
      if (stopOnError) break;
    }
  }

  return { results };
}
