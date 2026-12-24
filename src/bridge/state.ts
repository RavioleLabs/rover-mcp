// ── Rover MCP v2 — bridge/state: Config, shared mutable state (refs, buffers, dialogs), tiny helpers.
// Split from playwright-bridge.ts (one scope) — see playwright-bridge.ts for the barrel.

import { type Page, type BrowserContext, type Dialog, type Download, type Frame } from "playwright-core";
import { homedir } from "os";
import { join, resolve } from "path";
import type { Kind } from "./targeting.js";
// ── Config ──────────────────────────────────────────────────────────

export const ROVER_DIR = join(homedir(), ".rover-mcp");
const DEFAULT_USER_DATA_DIR = join(ROVER_DIR, "browser-data");
// MCP configs do not go through a shell, so a leading ~ has to be expanded here
export const USER_DATA_DIR = process.env.ROVER_USER_DATA_DIR ? resolve(process.env.ROVER_USER_DATA_DIR.replace(/^~(?=\/|$)/, homedir())) : DEFAULT_USER_DATA_DIR;
export const CUSTOM_PROFILE = USER_DATA_DIR !== DEFAULT_USER_DATA_DIR;
export const PORT_FILE = join(ROVER_DIR, "cdp-port");
export const DEFAULT_CDP_PORT = 9222;
export const CDP_PORT = parseInt(process.env.ROVER_CDP_PORT || "0") || 0; // 0 = use default
export const OWN_TAB = process.env.ROVER_OWN_TAB === "1"; // several Rover processes share one browser: never fall back to a tab this one did not open

export const HUMAN_DEFAULT = process.env.ROVER_HUMAN === "1" || process.env.ROVER_HUMAN === "true";
export const HUMAN_DISABLED = process.env.ROVER_HUMAN === "0" || process.env.ROVER_HUMAN === "false";
export const READ_TIMEOUT_MS = 4000;
export const MASK = "••••";

// Sites behind behavioural bot detection (PerimeterX/HUMAN, DataDome, Akamai, Cloudflare BM): human-paced input
// is the default there unless ROVER_HUMAN=0. Extend with ROVER_HUMAN_DOMAINS="example.com,other.io".
export const PROTECTED_DOMAINS = [
  "fiverr.com", "upwork.com", "freelancer.com", "malt.", "linkedin.com", "instagram.com", "facebook.com", "tiktok.com",
  "x.com", "twitter.com", "amazon.", "ebay.", "booking.com", "airbnb.", "ticketmaster.", "leboncoin.fr", "vinted.",
  "indeed.", "glassdoor.", "zillow.com", "walmart.com", "bestbuy.com", "nike.com", "adidas.", "shopify.com",
];
export const EXTRA_HUMAN_DOMAINS = (process.env.ROVER_HUMAN_DOMAINS || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);

// Runtime overrides (rover_mode): human on/off everywhere, and the input driver.
export let humanOverride: boolean | null = null;
export type InputMode = "cdp" | "os";
export let inputMode: InputMode = process.env.ROVER_INPUT === "os" ? "os" : "cdp";

/** OS-level input driver (real mouse/keyboard), injected by index.ts; used when inputMode === "os". */
export interface OsDriver {
  activate(): Promise<void>;
  click(x: number, y: number): Promise<void>;
  type(text: string, human: boolean): Promise<void>;
  key(key: string): Promise<void>;
  guard(): Promise<void>;
}
export let osDriver: OsDriver | null = null;
export function getOsDriver(): OsDriver | null { return osDriver; }
/** True when rover_mode input=os is active and a driver exists (real mouse/keyboard). */
export function osInputActive(): boolean { return inputMode === "os" && !!osDriver; }
export function setOsDriver(d: OsDriver): void { osDriver = d; }
export function getInputMode(): InputMode { return inputMode; }
export function setInputMode(m: InputMode): string {
  if (m === "os" && !osDriver) throw new Error("OS input driver unavailable on this platform (macOS + python3/pyobjc required).");
  inputMode = m;
  return m;
}
export function setHumanOverride(v: boolean | null): void { humanOverride = v; }
export function getHumanOverride(): boolean | null { return humanOverride; }
export function isProtectedHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return [...PROTECTED_DOMAINS, ...EXTRA_HUMAN_DOMAINS].some(d => host.includes(d));
  } catch {
    return false;
  }
}

/** Human-like input by default on bot-protected hosts (and everywhere when ROVER_HUMAN=1 / rover_mode human=on). */
export function humanDefault(page: Page): boolean {
  if (humanOverride !== null) return humanOverride;
  if (HUMAN_DISABLED) return false;
  if (HUMAN_DEFAULT) return true;
  return isProtectedHost(page.url());
}

/** Screen coordinates (macOS points) of a random point inside an element, for the real mouse. */

// ── State ───────────────────────────────────────────────────────────

// Pages this server process created or navigated: when the active page is lost, prefer one of these over "the last tab"
// (another Rover process or the user may own the newest tab).
export const ownedPages = new Set<Page>();

// Element ref map: id → { selector info for re-locating }
export interface RefEntry {
  role: string;
  name: string;
  frameIndex: number;   // 0 = main frame, k = k-th frame of orderedFrames(); -1 = unknown (resolve via ariaRef / all frames)
  nth: number;
  // Refs registered by rover_scan (Playwright AI snapshot): exact element via the aria-ref selector engine
  ariaRef?: string;
  // Tab the element was read on: an id is never used on another tab
  page: Page;
  // Refs registered by rover_form_audit for custom controls: element stamped with data-rover-ref="<token>"
  attrToken?: string;
  // Refs registered by rover_find: re-resolved by re-running the same query
  find?: { query: string; kind: Kind; strategy: string; idx: number };
}
export const refMap = new Map<number, RefEntry>();
export let refCounter = 1;
export function nextRefId(): number { return refCounter++; }
// Stable numeric ids per (page document, aria-ref): the same element keeps the same [id] across scans until navigation.
export const ariaRefIds = new WeakMap<Page, Map<string, number>>();
export function stableIdFor(page: Page, ariaRef: string): number {
  let m = ariaRefIds.get(page);
  if (!m) { m = new Map(); ariaRefIds.set(page, m); }
  let id = m.get(ariaRef);
  if (id === undefined) { id = nextRefId(); m.set(ariaRef, id); }
  return id;
}
/** Forget the refs of one page (called when its main frame navigates). */
/** Last full AI snapshot per page — the baseline of rover_scan mode:"changes" on engines without tracked diffs. */
export const lastFullSnapshot = new WeakMap<Page, string>();

export function forgetPageRefs(page: Page, closed = false): void {
  ariaRefIds.delete(page);
  lastFullSnapshot.delete(page);
  // Refs re-resolved by query or by role + name survive a navigation, not the tab itself
  for (const [id, r] of refMap) if (r.page === page && (closed || r.ariaRef || r.attrToken)) refMap.delete(id);
}

// Event buffers
export const consoleBuffer: { level: string; text: string; timestamp: number; tab: number }[] = [];
export interface NetEntry { method: string; url: string; status?: number; type?: string; timestamp: number; tab: number; id: number; ms?: number }
export const networkBuffer: NetEntry[] = [];
export const wsBuffer: { url: string; data: string; direction: "sent" | "received"; timestamp: number; tab: number }[] = [];
export const pendingDialogs = new Map<Page, Dialog>();
/** One entry per download, added when it starts. `saved` = already handed out by rover_download wait. */
export interface DownloadEntry { url: string; path: string | null; suggestedFilename: string; timestamp: number; page: Page; download: Download; finishedAt?: number; saved?: boolean }
export const downloadBuffer: DownloadEntry[] = [];
export const listenedPages = new WeakSet<Page>();
export const listenedContexts = new WeakSet<BrowserContext>();
export const listenedSockets = new WeakSet<object>();
// Network capture state: 'start' clears the buffer and records startTs; 'get' only returns entries after startTs.
export const net = { capturing: false, startTs: 0, seq: 0 };
export const requestIds = new WeakMap<object, number>();
export const mousePos = new WeakMap<Page, { x: number; y: number }>();
export let hitMarks = false;
export function hitMarksActive(): boolean { return hitMarks; }
export function setHitMarksActive(v: boolean): void { hitMarks = v; }

// ── Small helpers ───────────────────────────────────────────────────

export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
export const rand = (min: number, max: number) => min + Math.random() * (max - min);

/** Strip ANSI codes from Playwright errors and keep the first meaningful line (+ the interception detail when an overlay blocks a click). */
export function cleanError(e: any): string {
  const raw = String(e?.message ?? e ?? "Unknown error").replace(/\x1b\[[0-9;]*m/g, "");
  const lines = raw.split("\n").map(l => l.trim());
  const first = lines.find(l => l) || raw;
  const blocker = lines.find(l => /intercepts pointer events/.test(l));
  if (blocker) {
    const what = blocker.replace(/^.*?(<[^>]+>).*$/, "$1").slice(0, 80);
    return `${first.slice(0, 160)} — the element is covered by ${what || "another element"} (banner, sticky bar or modal): close/accept it (rover_cookie_accept, rover_alert, Escape) or rover_scroll the element into the middle of the screen, then retry.`;
  }
  if (/outside of the viewport|not visible/.test(raw) && /^locator\./.test(first)) return `${first.slice(0, 160)} — element hidden or off-screen: rover_scan again and use a fresh id.`;
  return first.slice(0, 300);
}

// Runs in the page: for a composite control (a list row / card that CONTAINS other buttons — Star, Avatar, kebab menu),
// return a click point (relative to the element's box) on its own text, away from the nested controls.

export async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(
      `${what} did not respond within ${Math.round(ms / 1000)} s — renderer busy or blocked. ` +
      `Try rover_alert check (a dialog may be open), then rover_reconnect if it persists.`
    )), ms);
  });
  try {
    return await Promise.race([p, guard]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Add a scheme only when missing. about:/file:/data:/chrome:/blob:/javascript: pass through; localhost/IPs get http://. */
export function normalizeUrl(u: string): string {
  const s = (u || "").trim();
  if (!s) return s;
  const m = s.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/);
  const known = ["about", "data", "javascript", "blob", "file", "chrome", "brave", "edge", "view-source", "mailto", "chrome-extension", "devtools", "http", "https", "ws", "wss", "ftp"];
  if (m && (m[2].startsWith("//") || known.includes(m[1].toLowerCase()))) return s;
  if (s.startsWith("//")) return "https:" + s;
  const host = s.split(/[/?#]/)[0].split(":")[0].toLowerCase();
  if (host === "localhost" || host === "[::1]" || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.endsWith(".local") || host.endsWith(".localhost")) {
    return "http://" + s;
  }
  return "https://" + s;
}

export function shortUrl(u: string, max = 90): string {
  if (!u) return "";
  return u.length > max ? u.slice(0, max - 1) + "…" : u;
}

export function orderedFrames(page: Page): Frame[] {
  const main = page.mainFrame();
  const rest = page.frames().filter(f => f !== main && !f.isDetached());
  return [main, ...rest];
}
