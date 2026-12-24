// Rover MCP — script engine: run a whole sequence of browser actions in ONE tool call.
// The agent inspects the page (rover_scan / rover_form_audit / rover_playbook), writes the steps, runs them here.
// Between steps a random human-like pause is inserted; the run stops at the first failure (or challenge/dialog)
// and reports the step to resume from, the captured variables and what the page looks like now.

import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync, renameSync } from "fs";
import { homedir } from "os";
import { join, resolve as resolvePath } from "path";
import * as pw from "./playwright-bridge.js";
import { runDecision, QUESTIONS, type Questions } from "./jev.js";
import { JevAbstentionError } from "./semantic.js";
import { EXPECTATION, PostconditionError, type Expectation } from "./bridge/expectation.js";
import { boundedText } from "./output-budget.js";

// ── Types ───────────────────────────────────────────────────────────

export interface Condition {
  text?: string;       // visible text anywhere on the page (any frame)
  selector?: string;   // a visible element matches this CSS selector
  url?: string;        // current URL contains this substring
  var?: string;        // a captured/provided variable is non-empty
  equals?: string;     // with var: the variable equals this value
  not?: Condition;
  any?: Condition[];
  all?: Condition[];
}

export interface Step {
  do?: string;         // action name (see ACTIONS); "kind" (rover_batch) and "type" (flows) are accepted aliases
  kind?: string;
  // target
  id?: number; query?: string; selector?: string;
  // payloads
  url?: string; action?: string; text?: string; value?: string; fields?: Record<string, string> | string; path?: string; filePath?: string;
  key?: string; direction?: string; amount?: number; container?: string; timeout?: number; disappear?: boolean; state?: string;
  maxLength?: number; maxChars?: number; scope?: "main" | "all"; filter?: string; mode?: string; code?: string; ms?: number; index?: number; name?: string; domain?: string;
  loadState?: string; changes?: boolean; intervalMs?: number; timeoutMs?: number;
  // options
  human?: boolean; clear?: boolean; pressEnter?: boolean; submit?: boolean; react?: boolean; doubleClick?: boolean;
  semantic?: boolean;
  expect?: Expectation;
  questions?: Questions;
  minConfidence?: number;
  source?: "text" | "image";
  waitFor?: string;
  optional?: boolean;  // a failure here does not stop the script
  as?: string;         // capture the step's output into a variable
  // control flow
  if?: Condition; then?: Step[]; else?: Step[];
  times?: number; until?: Condition; while?: Condition; steps?: Step[];
  items?: string | string[];   // repeat over a list: each iteration sets {{item}} (or {{<as>}})
  // shorthand conditions for assert/if
  var?: string; equals?: string;
  note?: string;
}

export interface ScriptOptions {
  vars?: Record<string, string>;
  delayMs?: [number, number];
  stopOnError?: boolean;
  resumeFrom?: number;
  maxJevCalls?: number;
  /** Resolve {{ALIAS}} vault placeholders; returns the substituted text and whether a secret went in. */
  resolveSecrets?: (s: string) => Promise<{ text: string; substituted: boolean; missing: string[]; values: string[] }>;
}

export interface StepResult { label: string; ok: boolean; detail: string; ms: number; skipped?: boolean; output?: string }

export interface ScriptResult {
  ok: boolean;
  steps: StepResult[];
  completed: number;
  total: number;
  failedAt?: number;     // 1-based top-level step index
  stopReason?: string;
  vars: Record<string, string>;
  elapsedMs: number;
  delay: [number, number];
  pageState: string;
  changes?: string;
}

const ACTIONS = ["navigate", "click", "type", "select", "fill", "upload", "press", "scroll", "hover", "wait", "smart_wait", "watch",
  "read", "extract", "scan", "eval", "sleep", "assert", "if", "repeat", "tab", "alert", "cookie_accept", "date", "session", "note", "decide"];
const ALIASES: Record<string, string> = { fill_form: "fill", key: "press", keyboard: "press", goto: "navigate", open: "navigate", set_date: "date",
  wait_for: "wait", check: "assert", sleep_ms: "sleep", pause: "sleep", tabs: "tab", dialog: "alert", cookie: "cookie_accept", cookies_accept: "cookie_accept",
  snapshot: "scan", loop: "repeat", cond: "if", log: "note", input: "type", choose: "select" };
const MUTATING = new Set(["navigate", "click", "type", "select", "fill", "upload", "press", "scroll", "date", "alert", "cookie_accept", "tab"]);
const MAX_STEPS = 200;
const MAX_DEPTH = 3;
const MAX_LOOP = 50;

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const rand = (a: number, b: number) => a + Math.random() * (b - a);

// ── Saved scripts (~/.rover-mcp/scripts/<name>.json) ────────────────

const SCRIPTS_DIR = join(homedir(), ".rover-mcp", "scripts");

function scriptPath(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw new Error(`Invalid script name "${name}" — letters, digits, '.', '_' or '-' (max 64).`);
  const p = resolvePath(SCRIPTS_DIR, `${name}.json`);
  if (!p.startsWith(SCRIPTS_DIR + "/")) throw new Error("Invalid script name");
  return p;
}

export interface SavedScript { name: string; steps: Step[]; vars?: Record<string, string>; delayMs?: [number, number]; description?: string; savedAt: string; runs: number; lastOk?: boolean; lastRunAt?: string }

export function saveScript(name: string, steps: Step[], extra: { vars?: Record<string, string>; delayMs?: [number, number]; description?: string } = {}): SavedScript {
  mkdirSync(SCRIPTS_DIR, { recursive: true, mode: 0o700 });
  const p = scriptPath(name);
  let prev: SavedScript | null = null;
  try { if (existsSync(p)) prev = JSON.parse(readFileSync(p, "utf8")); } catch {}
  const s: SavedScript = { name, steps, vars: extra.vars, delayMs: extra.delayMs, description: extra.description, savedAt: new Date().toISOString(), runs: prev?.runs ?? 0, lastOk: prev?.lastOk, lastRunAt: prev?.lastRunAt };
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  renameSync(tmp, p);
  return s;
}

export function loadScript(name: string): SavedScript {
  const p = scriptPath(name);
  if (!existsSync(p)) throw new Error(`No saved script "${name}" — rover_script action=list shows the saved ones.`);
  return JSON.parse(readFileSync(p, "utf8")) as SavedScript;
}

export function listScripts(): SavedScript[] {
  if (!existsSync(SCRIPTS_DIR)) return [];
  return readdirSync(SCRIPTS_DIR).filter(f => f.endsWith(".json")).sort().map(f => {
    try { return JSON.parse(readFileSync(join(SCRIPTS_DIR, f), "utf8")) as SavedScript; } catch { return null; }
  }).filter((s): s is SavedScript => !!s);
}

export function deleteScript(name: string): boolean {
  const p = scriptPath(name);
  if (!existsSync(p)) return false;
  unlinkSync(p);
  return true;
}

export function markScriptRun(name: string, ok: boolean): void {
  try {
    const s = loadScript(name);
    s.runs = (s.runs || 0) + 1; s.lastOk = ok; s.lastRunAt = new Date().toISOString();
    writeFileSync(scriptPath(name), JSON.stringify(s, null, 2), { mode: 0o600 });
  } catch {}
}

// ── Validation ──────────────────────────────────────────────────────

/** Normalise aliases and validate shapes. Throws a precise message naming the bad step. */
export function validateSteps(input: unknown, depth = 0, prefix = ""): Step[] {
  if (!Array.isArray(input)) throw new Error(`${prefix || "steps"} must be a JSON array of {do: …} objects`);
  if (depth > MAX_DEPTH) throw new Error(`${prefix}: nesting deeper than ${MAX_DEPTH} levels is not supported`);
  const out: Step[] = [];
  input.forEach((raw, i) => {
    const where = `${prefix}${prefix ? "." : "step "}${i + 1}`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${where}: must be an object like {"do":"click","query":"Next"}`);
    const s: Step = { ...(raw as Step) };
    const r = raw as any;
    // Forgiving aliases (smaller models write {"action":"click","target":"Send"} or {"type":"type","label":"Email","value":"…"})
    let action = String(s.do ?? s.kind ?? r.action ?? r.type ?? r.tool ?? "").replace(/^rover_/, "").toLowerCase().trim();
    action = ALIASES[action] || action;
    if (!ACTIONS.includes(action)) throw new Error(`${where}: unknown action "${s.do ?? s.kind ?? r.action ?? r.type ?? ""}" — use one of ${ACTIONS.join(", ")}`);
    s.do = action;
    if (s.expect !== undefined) {
      if (action !== "click") throw new Error(`${where}: expect is only supported on click`);
      s.expect = EXPECTATION.parse(s.expect);
    }
    if (s.maxChars !== undefined) s.maxLength = s.maxChars;
    if (s.maxLength !== undefined && (!Number.isInteger(s.maxLength) || s.maxLength < 200 || s.maxLength > 50000)) throw new Error(`${where}: maxLength/maxChars must be 200..50000`);
    if (s.scope !== undefined && !["main", "all"].includes(s.scope)) throw new Error(`${where}: scope must be main or all`);
    if (!s.query) s.query = r.target ?? r.label ?? r.element ?? r.field ?? r.name_or_label ?? s.query;
    if (s.filePath && !s.path) s.path = s.filePath;
    if (!s.path && r.file) s.path = r.file;
    if (action === "type" && s.text === undefined && r.value !== undefined) s.text = String(r.value);
    if (action === "select" && s.value === undefined && r.option !== undefined) s.value = String(r.option);
    if (action === "navigate" && !s.url && (r.href || r.to)) s.url = r.href || r.to;
    if (action === "wait" && (r.ms !== undefined || r.seconds !== undefined) && !s.text && !s.selector && !s.query) { action = "sleep"; s.do = "sleep"; s.ms = r.ms ?? Math.round(Number(r.seconds) * 1000); }
    if (action === "wait" && !s.text && !s.selector && (r.for || r.until_text)) s.text = r.for || r.until_text;
    if (action === "if" && !s.if && r.condition && typeof r.condition === "object") s.if = r.condition;
    if (action === "repeat" && s.times === undefined && r.count !== undefined) s.times = Number(r.count);
    if (action === "press" && !s.key && r.keys) s.key = String(r.keys);
    if (typeof s.fields === "string") { try { s.fields = JSON.parse(s.fields); } catch { throw new Error(`${where}: fields must be a JSON object`); } }
    if (action === "fill" && !s.fields && r.values && typeof r.values === "object") s.fields = r.values;
    if (action === "sleep" && s.ms === undefined) s.ms = r.seconds !== undefined ? Math.round(Number(r.seconds) * 1000) : r.duration ?? 1000;
    const needsTarget = ["click", "type", "select", "hover", "date"].includes(action);
    if (s.semantic !== undefined && typeof s.semantic !== "boolean") throw new Error(`${where}: semantic must be boolean`);
    if (s.semantic && (!["click", "type", "select"].includes(action) || !s.query || s.id !== undefined || s.selector || /\{\{/.test(s.query))) throw new Error(`${where}: semantic requires click/type/select with a literal query only (no id, selector or secret placeholders)`);
    if (action === "decide") {
      s.questions = QUESTIONS.parse(s.questions);
      if (s.source !== undefined && !["text", "image"].includes(s.source)) throw new Error(`${where}: source must be text or image`);
      if (s.waitFor && (!Object.hasOwn(s.questions, s.waitFor) || s.questions[s.waitFor].type !== "noul")) throw new Error(`${where}: waitFor must name a noul question`);
      if (s.waitFor && s.timeoutMs !== undefined && (!Number.isInteger(s.timeoutMs) || s.timeoutMs < 500 || s.timeoutMs > 60000)) throw new Error(`${where}: timeoutMs must be 500..60000`);
      if (s.as && !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(s.as)) throw new Error(`${where}: decide capture name must use letters/digits/_/-`);
      if (s.minConfidence !== undefined && (!Number.isFinite(s.minConfidence) || s.minConfidence < 0.5 || s.minConfidence > 1)) throw new Error(`${where}: minConfidence must be 0.5..1`);
      if (s.maxLength !== undefined && (!Number.isInteger(s.maxLength) || s.maxLength < 500 || s.maxLength > 12000)) throw new Error(`${where}: maxLength must be 500..12000`);
    }
    if (needsTarget && s.id === undefined && !s.query && !s.selector) throw new Error(`${where} (${action}): needs id, query or selector`);
    if (action === "type" && typeof s.text !== "string") throw new Error(`${where} (type): needs text`);
    if (action === "select" && typeof s.value !== "string" && typeof s.text !== "string") throw new Error(`${where} (select): needs value`);
    if (action === "fill" && (!s.fields || typeof s.fields !== "object")) throw new Error(`${where} (fill): needs fields {label: value}`);
    if (action === "upload" && !s.path) throw new Error(`${where} (upload): needs path`);
    if (action === "navigate" && !s.url && !s.action) throw new Error(`${where} (navigate): needs url (or action back|forward|reload)`);
    if (action === "press" && !s.key) throw new Error(`${where} (press): needs key`);
    if (action === "wait" && !s.query && !s.selector && !s.text) throw new Error(`${where} (wait): needs text, selector or query`);
    if (action === "eval" && !s.code) throw new Error(`${where} (eval): needs code`);
    if (action === "assert" && !s.if && !s.text && !s.selector && !s.url && !s.var) throw new Error(`${where} (assert): needs a condition (text | selector | url | var | if)`);
    if (action === "if") {
      if (!s.if && !s.text && !s.selector && !s.url && !s.var) throw new Error(`${where} (if): needs a condition (if:{text|selector|url|var|not|any|all} or text/selector/url/var)`);
      if (!s.then && !s.else) throw new Error(`${where} (if): needs then and/or else steps`);
      if (s.then) s.then = validateSteps(s.then, depth + 1, `${where}.then`);
      if (s.else) s.else = validateSteps(s.else, depth + 1, `${where}.else`);
    }
    if (action === "repeat") {
      if (!s.steps) throw new Error(`${where} (repeat): needs steps`);
      s.steps = validateSteps(s.steps, depth + 1, `${where}.steps`);
      if (s.items === undefined && r.list !== undefined) s.items = r.list;
      if (s.items === undefined && r.each !== undefined) s.items = r.each;
      if (s.items !== undefined) {
        const arr = Array.isArray(s.items) ? s.items.map(String) : typeof s.items === "string" && /^\s*\[/.test(s.items) ? (() => { try { return (JSON.parse(s.items as string) as unknown[]).map(String); } catch { return null; } })() : null;
        if (arr) s.items = arr;
        else if (typeof s.items !== "string") throw new Error(`${where} (repeat): items must be an array or a comma-separated string`);
        if ((Array.isArray(s.items) ? s.items.length : 0) > MAX_LOOP) throw new Error(`${where} (repeat): at most ${MAX_LOOP} items`);
      }
      if (s.times === undefined && !s.until && !s.while && s.items === undefined) s.times = 1;
      if (s.times !== undefined && (s.times < 1 || s.times > MAX_LOOP)) throw new Error(`${where} (repeat): times must be 1..${MAX_LOOP}`);
    }
    if (action === "tab" && !s.action) s.action = "list";
    if (action === "alert" && !s.action) s.action = "accept";
    out.push(s);
  });
  if (depth === 0 && countSteps(out) > MAX_STEPS) throw new Error(`Script too long: ${countSteps(out)} steps (max ${MAX_STEPS}) — split it.`);
  return out;
}

function countSteps(steps: Step[]): number {
  let n = 0;
  for (const s of steps) { n++; for (const k of ["then", "else", "steps"] as const) if (s[k]) n += countSteps(s[k]!); }
  return n;
}

function condOf(s: Step): Condition {
  if (s.if) return s.if;
  const c: Condition = {};
  if (s.text) c.text = s.text; if (s.selector) c.selector = s.selector; if (s.url) c.url = s.url; if (s.var) c.var = s.var; if (s.equals) c.equals = s.equals;
  return c;
}

// ── Runner ──────────────────────────────────────────────────────────

const VAR_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_.:-]*)\s*\}\}/g;

export async function runScript(steps: Step[], opts: ScriptOptions = {}): Promise<ScriptResult> {
  const t0 = Date.now();
  const vars: Record<string, string> = { ...(opts.vars || {}) };
  const results: StepResult[] = [];
  let page = await pw.getActivePage({ allowDialog: true });
  const humanHost = pw.humanDefault(page);
  const delay: [number, number] = opts.delayMs ?? (humanHost ? [1000, 2200] : [300, 900]);
  const stopOnError = opts.stopOnError !== false;
  let failedAt: number | undefined;
  let stopReason: string | undefined;
  let secretUsed = false;
  // Every secret resolved during the run, hidden from whatever the script reports (URLs, read-backs, page text, errors)
  const secrets = new Set<string>();
  const mask = (s: string): string => maskSecrets(s, secrets);
  let jevCalls = 0;
  const maxJevCalls = opts.maxJevCalls ?? 12;
  if (!Number.isInteger(maxJevCalls) || maxJevCalls < 0 || maxJevCalls > 50) throw new Error("maxJevCalls must be an integer from 0 to 50");
  const reserveJevCall = (count = 1) => {
    if (jevCalls + count > maxJevCalls) throw new JevAbstentionError(`Script OpenJev budget exhausted (${maxJevCalls}); inspect state before continuing.`);
    jevCalls += count;
  };

  const sub = async (v: string | undefined): Promise<string | undefined> => {
    if (typeof v !== "string") return v;
    let out = v.replace(VAR_RE, (m, k) => {
      if (k === "url") { try { return pw.isPlaywrightConnected() ? page.url() : m; } catch { return m; } }
      if (k in vars) return vars[k];
      return m; // left for the vault resolver (or reported as missing)
    });
    if (opts.resolveSecrets && /\{\{/.test(out)) {
      const r = await opts.resolveSecrets(out);
      if (r.missing.length) throw new Error(`unknown variable/alias ${r.missing.map(x => `{{${x}}}`).join(", ")} — pass it in vars, capture it with "as", or store it in the vault`);
      if (r.substituted) secretUsed = true;
      for (const v of r.values) secrets.add(v);
      out = r.text;
    }
    return out;
  };

  const evalCond = async (c: Condition): Promise<boolean> => {
    if (c.not) return !(await evalCond(c.not));
    if (c.any) { for (const x of c.any) if (await evalCond(x)) return true; return false; }
    if (c.all) { for (const x of c.all) if (!(await evalCond(x))) return false; return true; }
    if (c.var !== undefined) {
      const v = vars[c.var];
      if (c.equals !== undefined) return String(v ?? "") === c.equals;
      return v !== undefined && v !== "" && v !== "null" && v !== "false" && v !== "0";
    }
    if (c.url) { const u = (await sub(c.url))!; return page.url().includes(u); }
    if (c.text) { try { await pw.playwrightWait((await sub(c.text))!, 1); return true; } catch { return false; } }
    if (c.selector) { try { await pw.playwrightWait(c.selector, 1); return true; } catch { return false; } }
    return false;
  };
  const describeCond = (c: Condition): string => c.not ? `not(${describeCond(c.not)})` : c.any ? `any(${c.any.map(describeCond).join(", ")})` : c.all ? `all(${c.all.map(describeCond).join(", ")})`
    : c.var ? `var ${c.var}${c.equals !== undefined ? ` == "${c.equals}"` : ""}` : c.url ? `url ~ "${c.url}"` : c.text ? `text "${c.text}"` : c.selector ? `selector ${c.selector}` : "(empty)";

  /** Run one step; returns the detail text. Throws on failure. */
  const runOne = async (s: Step, label: string): Promise<string> => {
    let target: { id?: number; query?: string; selector?: string } = { id: s.id, query: await sub(s.query), selector: s.selector };
    if (s.semantic) {
      reserveJevCall();
      target = await pw.resolveSemanticTarget(target, s.do as "click" | "type" | "select", true);
    }
    const human = s.human;
    switch (s.do) {
      case "navigate": return pw.playwrightNavigate(await sub(s.url), s.action && s.action !== "goto" ? s.action : undefined);
      case "click": return pw.playwrightClick({ ...target, doubleClick: s.doubleClick, human, expect: s.expect });
      case "type": {
        secretUsed = false;
        const text = (await sub(s.text))!;
        return pw.playwrightType(text, { ...target, clear: s.clear !== false, pressEnter: s.pressEnter, human, secret: secretUsed });
      }
      case "select": return pw.playwrightSelect((await sub(s.value ?? s.text))!, { ...target, human });
      case "fill": {
        const fields: Record<string, string> = {};
        const secretKeys = new Set<string>();
        for (const [k, v] of Object.entries(s.fields as Record<string, string>)) {
          secretUsed = false;
          fields[k] = (await sub(v === null || v === undefined ? "" : String(v)))!;
          if (secretUsed) secretKeys.add(k);
        }
        const r = await pw.playwrightFillForm(fields, { submit: s.submit, react: s.react, human, secretKeys });
        if (/✗/.test(r)) throw new Error(r.split("\n").filter(l => /✗/.test(l)).join(" | ").slice(0, 400) || "a field failed");
        return r;
      }
      case "upload": return pw.playwrightUpload((await sub(s.path))!, { id: s.id, query: target.query, selector: s.selector });
      case "press": return pw.playwrightPress(s.key!);
      case "scroll": return pw.playwrightScroll(s.direction || "down", s.amount, s.selector || target.query, await sub(s.container));
      case "hover": return pw.playwrightHover(target);
      case "date": return pw.playwrightSetDate((await sub(s.value ?? s.text))!, target);
      case "wait": return pw.playwrightWait((await sub(s.text || s.query || s.selector))!, s.timeout ?? 10000, { state: s.state as any, disappear: s.disappear });
      case "smart_wait": return pw.playwrightSmartWait({ text: await sub(s.text), selector: s.selector, url: await sub(s.url), loadState: s.loadState as any, timeout: s.timeout });
      case "watch": return pw.playwrightWatch({ text: await sub(s.text), selector: s.selector, changes: s.changes, intervalMs: s.intervalMs, timeoutMs: s.timeoutMs ?? s.timeout });
      case "read": {
        const r = await pw.playwrightRead(s.maxLength ?? 4000, s.selector);
        return r.text;
      }
      case "decide": {
        reserveJevCall(s.waitFor ? 5 : 1);
        const decisionPage = await pw.getActivePage();
        const decisionUrl = decisionPage.url();
        const result = await runDecision({ questions: s.questions!, selector: s.selector, maxChars: s.maxLength, minConfidence: s.minConfidence, source: s.source, waitFor: s.waitFor, timeoutMs: s.timeoutMs }, pw.playwrightRead, undefined, undefined,
          async (selector) => `data:image/jpeg;base64,${(await pw.playwrightScreenshot({ selector })).base64}`);
        if (decisionPage !== await pw.getActivePage() || decisionPage.url() !== decisionUrl) throw new JevAbstentionError("Page changed during decision; inspect state before branching.");
        if (result.status !== "answered" || result.truncated || !result.answers) {
          throw new JevAbstentionError(`OpenJev abstained; no branch chosen. ${JSON.stringify(result)}`);
        }
        if (s.as) {
          for (const [key, answer] of Object.entries(result.answers)) {
            const value = "value" in answer ? answer.value : "choice" in answer ? answer.choice : answer.score;
            vars[`${s.as}.${key}`] = String(value);
          }
        }
        return JSON.stringify(result.answers);
      }
      case "extract": return pw.playwrightExtract(s.query, s.selector);
      case "scan": return pw.ariaSnapshot({ filter: s.filter, maxChars: s.maxLength ?? 6000, scope: s.scope, mode: (s.mode as any) || "full" });
      case "eval": return pw.playwrightEval((await sub(s.code))!, true, s.maxLength);
      case "sleep": { const ms = Math.min(Math.max(0, s.ms ?? 1000), 60_000); await sleep(ms); return `slept ${ms} ms`; }
      case "note": return s.note || s.text || "";
      case "tab": {
        const r = await pw.playwrightTabs(s.action || "list", s.index, await sub(s.url));
        return typeof r === "string" ? r : JSON.stringify(r);
      }
      case "alert": return pw.playwrightAlertHandle(s.action || "accept", await sub(s.text));
      case "cookie_accept": return pw.playwrightCookieAccept();
      case "session": return pw.playwrightSession(s.action || "status", s.name, s.domain);
      case "assert": {
        const c = condOf(s);
        if (!(await evalCond(c))) throw new Error(`assertion failed: ${describeCond(c)}`);
        return `assert ${describeCond(c)} ✓`;
      }
      default: throw new Error(`unsupported action ${s.do}`);
    }
  };

  /** Execute a list; returns false when the script must stop. */
  const runList = async (list: Step[], prefix: string, startAt = 0): Promise<boolean> => {
    for (let i = startAt; i < list.length; i++) {
      const s = list[i];
      const label = `${prefix}${i + 1}`;
      const name = s.do === "if" ? `if ${describeCond(condOf(s))}` : s.do === "repeat" ? `repeat${s.times ? ` ×${s.times}` : ""}${s.until ? ` until ${describeCond(s.until)}` : ""}${s.while ? ` while ${describeCond(s.while)}` : ""}` : summarize(s);
      const t = Date.now();

      if (s.do === "if") {
        const holds = await evalCond(condOf(s));
        results.push({ label, ok: true, detail: `${name} → ${holds ? "then" : "else"}${holds ? (s.then ? "" : " (no then: skipped)") : (s.else ? "" : " (no else: skipped)")}`, ms: Date.now() - t });
        const branch = holds ? s.then : s.else;
        if (branch && !(await runList(branch, `${label}.`))) return false;
        continue;
      }
      if (s.do === "repeat") {
        // items: "{{tags}}" or "a,b,c" or [...] → one iteration per item with {{item}} / {{<as>}} set
        let items: string[] | null = null;
        if (s.items !== undefined) {
          const raw = Array.isArray(s.items) ? s.items : String((await sub(s.items)) ?? "");
          items = Array.isArray(raw) ? raw.map(String) : (/^\s*\[/.test(raw) ? (() => { try { return (JSON.parse(raw) as unknown[]).map(String); } catch { return raw.split(","); } })() : raw.split(",")).map(x => x.trim()).filter(Boolean);
          if (items.length > MAX_LOOP) items = items.slice(0, MAX_LOOP);
        }
        results.push({ label, ok: true, detail: items ? `repeat over ${items.length} item(s)` : name, ms: 0 });
        const max = items ? items.length : (s.times ?? MAX_LOOP);
        for (let k = 0; k < max; k++) {
          if (items) vars[s.as || "item"] = items[k];
          if (s.while && !(await evalCond(s.while))) { results.push({ label: `${label}.${k + 1}`, ok: true, detail: `while condition no longer holds — loop ended after ${k} iteration(s)`, ms: 0 }); break; }
          if (!(await runList(s.steps!, `${label}.${k + 1}.`))) return false;
          if (s.until && (await evalCond(s.until))) { results.push({ label: `${label}.${k + 1}`, ok: true, detail: `until condition met after ${k + 1} iteration(s)`, ms: 0 }); break; }
          if (k === max - 1 && (s.until || s.while) && s.times === undefined) results.push({ label: `${label}.${k + 1}`, ok: true, detail: `loop cap (${MAX_LOOP}) reached`, ms: 0 });
        }
        continue;
      }

      try {
        let detail = await runOne(s, label);
        if (s.as) vars[s.as] = String(detail ?? "").slice(0, 20_000);
        detail = mask(String(detail ?? ""));
        const observation = ["read", "extract", "scan", "eval", "decide", "watch"].includes(s.do!);
        // Keep useful observations separate from repetitive action receipts. They are budgeted when rendered.
        const flags = String(detail).match(/\[(?:NAVIGATED|NEW TAB|DIALOG pending|CHALLENGE:)[^\]]*\]/g) || [];
        const oneLine = observation ? "output below" : `${compact(String(detail).split("\n→ ")[0], 160)}${flags.length ? ` ${flags.join(" ")}` : ""}`;
        results.push({ label, ok: true, detail: `${name} → ${oneLine}${s.as ? ` (saved as {{${s.as}}})` : ""}`, ms: Date.now() - t,
          ...(observation ? { output: String(detail) } : {}) });
        // Safety stops: a challenge wall or an unexpected dialog ends the script (the agent decides what to do)
        if (/\[CHALLENGE:/.test(detail)) { stopReason = `anti-bot challenge detected after ${label} — stop, do not retry in a loop; ask the user to solve it in the browser`; return false; }
        if (/\[DIALOG pending/.test(detail)) {
          const next = list[i + 1];
          if (!(next && next.do === "alert")) { stopReason = `a dialog opened after ${label} — add an {"do":"alert","action":"accept|dismiss"} step or handle it with rover_alert`; return false; }
        }
      } catch (e: any) {
        const msg = mask(pw.cleanError(e));
        const abstained = e instanceof JevAbstentionError || e instanceof PostconditionError || s.do === "decide" || !!s.semantic;
        results.push({ label, ok: false, detail: `${name}: ${msg}`, ms: Date.now() - t, skipped: !!s.optional && !abstained });
        if (s.optional && !abstained) continue;
        if (stopOnError || abstained) {
          failedAt = failedAt ?? topIndex(label);
          stopReason = stopReason ?? `step ${label} failed`;
          return false;
        }
      }
      // human-like pause between steps (not after pure reads)
      if (MUTATING.has(s.do!) && i < list.length - 1) await sleep(rand(delay[0], delay[1]));
    }
    return true;
  };

  const start = Math.max(0, (opts.resumeFrom ?? 1) - 1);
  await runList(steps, "", start);
  page = await pw.getActivePage({ allowDialog: true }).catch(() => page);
  let pageState = "";
  try { pageState = await pw.playwrightPageState(); } catch (e: any) { pageState = `(page state unavailable: ${pw.cleanError(e)})`; }
  let changes: string | undefined;
  if (failedAt !== undefined || stopReason) {
    try {
      changes = await pw.ariaSnapshot({ mode: "changes", maxChars: 2500 });
      // no previous scan of this page → a full tree is noise here; show only the controls, briefly
      if (/first scan of this page/.test(changes.split("\n")[0])) changes = await pw.ariaSnapshot({ mode: "full", filter: "inputs", maxChars: 1200 });
    } catch {}
  }
  const ok = failedAt === undefined && !stopReason;
  // completed/total count TOP-LEVEL steps (nested branch/loop steps are listed but not counted)
  const topOk = new Set(results.filter(r => r.ok && !r.skipped && !r.label.includes(".")).map(r => r.label));
  for (const k of Object.keys(vars)) vars[k] = mask(String(vars[k]));
  return { ok, steps: results, completed: topOk.size, total: steps.length, failedAt, stopReason, vars, elapsedMs: Date.now() - t0, delay, pageState: mask(pageState), changes: changes && mask(changes) };
}

/** Replace secrets by the mask, URL-encoded or not, including one cut short by an ellipsis ("?token=abcd…"). */
function maskSecrets(s: string, secrets: Set<string>): string {
  const forms = [...secrets].flatMap(v => [v, encodeURIComponent(v), encodeURI(v)]).filter((v, i, all) => v.length > 2 && all.indexOf(v) === i).sort((a, b) => b.length - a.length);
  for (const f of forms) {
    s = s.split(f).join(pw.MASK);
    for (let n = f.length - 1; n > 2; n--) s = s.split(`${f.slice(0, n)}…`).join(`${pw.MASK}…`);
  }
  return s;
}

function topIndex(label: string): number { return Number(String(label).split(".")[0]) || 1; }

function summarize(s: Step): string {
  const tgt = s.id !== undefined ? `#${s.id}` : s.query ? `"${s.query}"` : s.selector ? s.selector : "";
  switch (s.do) {
    case "navigate": return `navigate ${s.url || s.action}`;
    case "click": return `click ${tgt}`;
    case "type": return `type ${tgt}`;
    case "select": return `select ${tgt} = "${s.value ?? s.text}"`;
    case "fill": return `fill ${Object.keys(s.fields as object).length} field(s)`;
    case "upload": return `upload ${tgt || "(only file input)"}`;
    case "press": return `press ${s.key}`;
    case "scroll": return `scroll ${s.direction || "down"}${s.container ? ` inside ${s.container}` : s.selector || s.query ? ` to ${s.selector || s.query}` : ""}`;
    case "hover": return `hover ${tgt}`;
    case "wait": return `wait ${s.disappear ? "gone " : ""}"${s.text || s.query || s.selector}"`;
    case "smart_wait": return `smart_wait ${s.url ? `url ~ ${s.url}` : s.text ? `"${s.text}"` : s.selector || s.loadState || "networkidle"}`;
    case "watch": return `watch ${s.text ? `"${s.text}"` : "changes"}${s.selector ? ` in ${s.selector}` : ""}`;
    case "read": return `read${s.selector ? ` ${s.selector}` : ""}`;
    case "extract": return `extract ${s.query || "text"}${s.selector ? ` ${s.selector}` : ""}`;
    case "scan": return `scan${s.mode === "changes" ? " changes" : ""}${s.filter ? ` ${s.filter}` : ""}`;
    case "eval": return "eval";
    case "sleep": return `sleep ${s.ms ?? 1000} ms`;
    case "tab": return `tab ${s.action}${s.index !== undefined ? ` ${s.index}` : ""}`;
    case "alert": return `alert ${s.action}`;
    case "date": return `date ${tgt} = ${s.value ?? s.text}`;
    case "session": return `session ${s.action}${s.name ? ` ${s.name}` : ""}`;
    case "assert": return `assert`;
    case "note": return `note`;
    default: return s.do || "?";
  }
}

function compact(s: string, max: number): string {
  const one = String(s ?? "").replace(/\s*\n\s*/g, " ⏎ ").replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
}

/** Render a ScriptResult as the compact text the agent reads. */
export function renderScriptResult(r: ScriptResult, name?: string, maxOutputChars = 6000): string {
  const head = `${name ? `Script "${name}"` : "Script"} — ${r.ok ? "✓ completed" : "✗ stopped"}: ${r.completed}/${r.total} step(s) ok · ${(r.elapsedMs / 1000).toFixed(1)} s · pauses ${(r.delay[0] / 1000).toFixed(1)}–${(r.delay[1] / 1000).toFixed(1)} s`;
  const lines = r.steps.map(s => ` ${s.label.padEnd(5)} ${s.ok ? "✓" : s.skipped ? "○" : "✗"} ${s.detail}${s.ms >= 1500 ? ` (${(s.ms / 1000).toFixed(1)} s)` : ""}`);
  const out = [head, ...lines];
  if (r.stopReason) out.push(`Stopped: ${r.stopReason}`);
  const captured = Object.entries(r.vars).filter(([, v]) => v !== undefined);
  if (captured.length) out.push(`Vars: ${captured.map(([k, v]) => `${k}=${compact(v, 80)}`).join(" · ")}`);
  // Prefer the final observations (typically the scan after an action), without silently losing earlier outputs.
  let remaining = maxOutputChars;
  const observations: string[] = [];
  for (const step of [...r.steps].reverse()) {
    if (step.output === undefined) continue;
    if (remaining < 200) { observations.unshift(`Output ${step.label}: omitted (output budget exhausted; increase maxOutputChars).`); continue; }
    const shown = boundedText(step.output, remaining);
    remaining -= shown.length;
    observations.unshift(`Output ${step.label}:\n${shown}`);
  }
  out.push(...observations);
  out.push(`Page now: ${r.pageState.replace(/\n/g, " · ")}`);
  if (!r.ok) {
    if (r.failedAt !== undefined) out.push(`Resume: fix step ${r.failedAt} then rerun with resumeFrom=${r.failedAt} (same steps) — or continue with single tools from here.`);
    if (r.changes && !/^\S+ \| .* \| \(no change/.test(r.changes)) out.push(`What changed on the page (rover_scan mode=changes):\n${r.changes.split("\n").slice(0, 40).join("\n")}`);
  }
  return out.join("\n");
}
