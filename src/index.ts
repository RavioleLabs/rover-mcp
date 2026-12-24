import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import * as os from "./os-control.js";
import { runVisionLoop, hybridRun } from "./vision-loop.js";
import { learnClick, predictClick, getModelStats, resetModel, detectScreen, saveFlow, getFlow, listFlows, deleteFlow, markFlowResult, extractFlowVariables } from "./ml-clicker.js";
import type { FlowAction } from "./ml-clicker.js";
import { solveCaptcha, detectCaptchaFromScan, getInjectionScript, hasCaptchaKey } from "./captcha-solver.js";
import { vaultSet, vaultGet, vaultDelete, vaultList, resolveAlias, secureSubstituteVars } from "./credential-vault.js";
import { storeTOTPSecret, generateTOTPSafe, generateTOTPFromVault } from "./totp.js";
import { clawbot } from "./clawbot-bridge.js";
import * as pw from "./playwright-bridge.js";
import { validateLicense, gateCheck, PRO_TOOLS, type Tier } from "./license.js";
import { SERVER_INSTRUCTIONS } from "./guidance.js";
import { getPlaybook, PLAYBOOKS } from "./playbooks.js";
import { getHelp } from "./help.js";
import { config } from "./config.js";
import { describeTool, getToolHelp } from "./tool-catalog.js";
import { getUsage, recordToolUsage } from "./usage.js";
import { runDecision, QUESTIONS } from "./jev.js";
import { CORE_TOOLS, ToolRegistry } from "./tool-registry.js";
import { EXPECTATION } from "./bridge/expectation.js";

/** Accept a JSON object either as an object or as a JSON string (smaller models send both). */
const JSON_OBJECT = z.union([z.string(), z.record(z.string(), z.any())]);
const JSON_ARRAY = z.union([z.string(), z.array(z.any())]);
function parseObject(v: unknown, what: string): Record<string, any> {
  let o: unknown = v;
  if (typeof v === "string") {
    const s = v.trim();
    try { o = JSON.parse(s); } catch {
      // tolerate JS-style single quotes / unquoted keys
      try { o = JSON.parse(s.replace(/'/g, '"').replace(/([{,]\s*)([A-Za-z_][\w-]*)\s*:/g, '$1"$2":')); } catch { throw new Error(`${what} must be a JSON object, e.g. {"Email": "a@b.co"}`); }
    }
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error(`${what} must be a JSON object, e.g. {"Email": "a@b.co"}`);
  return o as Record<string, any>;
}
function parseArray(v: unknown, what: string): unknown[] {
  let a: unknown = v;
  if (typeof v === "string") {
    const s = v.trim();
    try { a = JSON.parse(s); } catch {
      try { a = JSON.parse(s.replace(/'/g, '"').replace(/([{,]\s*)([A-Za-z_][\w-]*)\s*:/g, '$1"$2":')); } catch { throw new Error(`${what} must be a JSON array, e.g. [{"do":"click","query":"Next"}]`); }
    }
  }
  if (!Array.isArray(a)) throw new Error(`${what} must be a JSON array, e.g. [{"do":"click","query":"Next"}]`);
  return a;
}
import { validateSteps, runScript, renderScriptResult, saveScript, loadScript, listScripts, deleteScript, markScriptRun, type Step } from "./script-engine.js";

let currentTier: Tier = "standalone";

const PLACEHOLDER_RE = /\{\{((?:env:)?[A-Z0-9_]+)\}\}/g;
/** Resolve {{ALIAS}} placeholders from the vault. Reports which aliases stayed unresolved; never returns the secret in messages. */
async function resolveSecretPlaceholders(text: string): Promise<{ text: string; substituted: boolean; missing: string[]; values: string[] }> {
  if (!PLACEHOLDER_RE.test(text)) return { text, substituted: false, missing: [], values: [] };
  PLACEHOLDER_RE.lastIndex = 0;
  let resolved = text;
  const values: string[] = [];
  for (const name of new Set([...text.matchAll(PLACEHOLDER_RE)].map(m => m[1]))) {
    const value = await resolveAlias(name);
    if (value === null) continue;
    values.push(value);
    resolved = resolved.split(`{{${name}}}`).join(value);
  }
  const missing = [...resolved.matchAll(PLACEHOLDER_RE)].map(m => m[1]);
  PLACEHOLDER_RE.lastIndex = 0;
  return { text: resolved, substituted: resolved !== text, missing, values };
}

const server = new McpServer(
  { name: "rover-mcp", version: "2.0.0" },
  { instructions: SERVER_INSTRUCTIONS },
);

// ── Registration helper ───────────────────────────────────────────
// Every tool goes through tool(): it applies the Pro gate to exactly the
// PRO_TOOLS set from license.ts, guarantees a try/catch around the handler
// (handlers never throw to the client) and keeps the { content: [text] } shape.
type Shape = Record<string, z.ZodType>;
type Args<S extends Shape> = { [K in keyof S]: z.output<S[K]> };
type ToolResult = CallToolResult;
const READ_ONLY: ToolAnnotations = { readOnlyHint: true };
const registry = new ToolRegistry();

function text(t: string): ToolResult {
  return { content: [{ type: "text", text: t }] };
}

function proGate(toolName: string): ToolResult | null {
  const msg = gateCheck(toolName, currentTier);
  if (msg) return text(msg);
  return null;
}

/** Generic actionable suffix for errors that look like a dead CDP connection. */
function connectionHint(msg: string): string {
  // Element-level timeouts ("locator.click: Timeout 5000ms exceeded") are NOT connection problems
  if (/^locator\.|^frame\.|covered by|off-screen/.test(msg)) return "";
  return /Target (page|context|browser) .*closed|has been closed|not connected|ECONNREFUSED|Browser not (running|found)|disconnected|Protocol error|Timeout \d+ms exceeded/i.test(msg)
    ? "\n\nNext: rover_reconnect, then rover_page to confirm the active tab."
    : "";
}

function tool<S extends Shape>(
  name: string,
  description: string,
  shape: S,
  annotations: ToolAnnotations | null,
  handler: (args: Args<S>) => Promise<ToolResult>,
  onError?: (msg: string, args: Args<S>) => string,
): void {
  const wrapped = async (args: Args<S>): Promise<ToolResult> => {
    if (PRO_TOOLS.has(name)) {
      const gate = proGate(name);
      if (gate) return gate;
    }
    try {
      return await handler(args ?? ({} as Args<S>));
    } catch (e: any) {
      const msg = pw.cleanError(e);
      return { ...text(onError ? onError(msg, args) : `Error: ${msg}${connectionHint(msg)}`), isError: true };
    }
  };
  const measured = async (args: Args<S>): Promise<ToolResult> => {
    const result = await wrapped(args);
    recordToolUsage(name, args, result);
    return result;
  };
  const catalog = describeTool(name, description, shape, config.toolDetail === "full");
  registry.add({ name, description: catalog.description, shape: catalog.shape, annotations, run: measured,
    register: () => {
      if (annotations) server.tool(name, catalog.description, catalog.shape, annotations, measured as any);
      else server.tool(name, catalog.description, catalog.shape, measured as any);
    },
  }, config.toolProfile === "all" || CORE_TOOLS.has(name));
}

/** Optional post-action snapshot appended to a mutating tool's result (saves the extra rover_scan round-trip). */
const SNAPSHOT_PARAM = z.enum(["none", "changes", "full"]).optional().describe("Append a rover_scan to the result: changes = only what changed on the page since the last scan (ids stable, cheap — use it to see dropdown options, validation errors, new rows right away) | full = whole tree | none (default)");
const SNAPSHOT_CHARS = z.number().optional().describe("Size cap of the appended snapshot in characters. Default: 4000 for changes, 8000 for full");
const SEMANTIC_PARAM = z.boolean().optional().describe("Use OpenJev to resolve query intent from element labels (sent to Codiv). Query only, no id/CSS. Uncertainty stops without acting; default false.");
async function withSnapshot(result: string, snapshot?: "none" | "changes" | "full", filter?: string, maxChars?: number): Promise<string> {
  if (!snapshot || snapshot === "none") return result;
  try {
    const snap = await pw.ariaSnapshot({ mode: snapshot === "changes" ? "changes" : "full", maxChars: maxChars ?? (snapshot === "changes" ? 4000 : 8000), filter });
    return `${result}\n\n${snapshot === "changes" ? "Changes on the page:" : "Page snapshot:"}\n${snap}`;
  } catch (e: any) {
    return `${result}\n\n(snapshot unavailable: ${pw.cleanError(e)})`;
  }
}

/** Hint used by the targeting tools when a query could not be resolved. */
function targetHint(msg: string, query: string | undefined, extra = ""): string {
  if (/^Ambiguous|Dialog pending|did not respond/.test(msg)) return `Error: ${msg}`;
  return `Error: ${msg}${connectionHint(msg)}\n\nNext: rover_find "${query || ""}" to list candidates with ids, ${extra}or rover_scan and pass the id.`;
}

// ══════════════════════════════════════════════════════════════════
// PAGE STATE & READS
// ══════════════════════════════════════════════════════════════════

tool(
  "rover_page",
  "Cheap state check of the active tab (< 600 chars): URL, title, readyState, tab index/count, pending dialog, anti-bot challenge (Cloudflare, PerimeterX Press&Hold, reCAPTCHA, hCaptcha) with a hint, and the last 3 console errors. Use it first in a task, after a navigation, or whenever a click seems to do nothing — it is far cheaper than rover_scan and does not list elements. Returns only state; use rover_scan for ids and rover_read for text.",
  {},
  READ_ONLY,
  async () => text(await pw.playwrightPageState()),
  (msg) => `Error: ${msg}. Next: rover_tabs list to see the open tabs, then rover_reconnect if the browser is unresponsive.`,
);

tool(
  "rover_scan",
  "Scan the active tab (main page + every iframe) and return the accessibility tree with a numbered [id] on EVERY interactive element ([clickable] marks custom controls), for rover_click / rover_type / rover_select / rover_hover / rover_upload. Header: URL | Title | N interactive | tab [i] of n. An open modal dialog is listed FIRST with a MODAL OPEN note. Ids: the same element keeps its id across scans of the same page; elements that appear or re-render get new (larger) ids — just use the latest scan. Password values masked. filter shrinks the output; long trees are capped at maxChars with a truncation note (raise it or filter when the part you need is at the end). mode=changes returns only what changed since the previous scan.",
  {
    filter: z
      .enum(["all", "buttons", "inputs", "links", "selects", "clickable"])
      .optional()
      .describe("Keep only these elements: all | buttons | inputs (textbox/checkbox/radio/combobox/…) | links | selects (combobox/listbox) | clickable (buttons, links, menu items, tabs, toggles, options). Default: all"),
    maxChars: z.number().optional().describe("Cap the output size in characters; extra lines are dropped with a '… +N lines truncated' note. Default: 12000"),
    mode: z.enum(["full", "changes"]).optional().describe("full (default) = whole tree | changes = only what changed since the previous rover_scan of this tab (ids are stable across scans, so act on them directly). Use 'changes' after a click/type/select to see what appeared (dropdown options, validation errors, new messages) at a fraction of the tokens."),
    scope: z.enum(["all", "main"]).optional().describe("all (default) | main = skip header, navigation and footer regions (site menus, footers) to focus on the page content"),
  },
  READ_ONLY,
  async ({ filter, maxChars, mode, scope }) => text(await pw.ariaSnapshot({ filter, maxChars, mode, scope })),
  (msg) => `Error: ${msg}${connectionHint(msg)}\n\nNext: rover_read for page text, rover_tabs list to check the active tab, or rover_reconnect if the browser is stuck.`,
);

tool(
  "rover_read",
  "Read the visible text of the active tab as clean plain text, capped at maxLength. By default the page's main content only (header, navigation, footer and cookie banners are skipped — scope:\"all\" reads everything); selector reads one element. Use it to understand page content, messages, errors or confirmations; use rover_extract for tables/lists/links, rover_scan when you need clickable ids. Returns 'Page: title / URL: url' followed by the text.",
  {
    maxLength: z.number().optional().describe("Max characters to return (the rest is cut). Default: 5000"),
    selector: z.string().optional().describe("CSS selector to read from one element (e.g. 'main', '#order-details') instead of the page"),
    scope: z.enum(["main", "all"]).optional().describe("main (default) = skip header/nav/footer boilerplate | all = the whole page text"),
  },
  READ_ONLY,
  async ({ maxLength, selector, scope }) => {
    const data = await pw.playwrightRead(maxLength ?? 5000, selector, scope ?? "main");
    return text(`Page: ${data.title}\nURL: ${data.url}${data.trimmed ? "\n(main content — header/nav/footer skipped; scope:\"all\" for everything)" : ""}\n---\n${data.text}`);
  },
);

tool(
  "rover_decide",
  "Ask OpenJev typed questions about visible page text via Codiv (CODIV_API_KEY required). Sends up to maxChars externally; returns compact answers/confidence, not the page. Read-only, never acts. Use for semantic checks/classification; exact text waits use rover_wait. Uncertain/error results include an excerpt for fallback. Confidence is distribution sharpness, not verified accuracy.",
  {
    questions: QUESTIONS.describe("1–12 named questions: noul (yes/no), choice (2–32 labelled criteria), score (2–10 ordered criteria). Include unknown/none choices when relevant."),
    source: z.enum(["text", "image"]).optional().describe("text (default) or CDP screenshot sent to Codiv for visual checks. Image text cannot be redacted; use only on suitable content."),
    selector: z.string().optional().describe("CSS container to read; default main page text. Only send content suitable for Codiv."),
    maxChars: z.number().int().min(500).max(12000).optional().describe("Maximum page characters sent; default 6000. Results flag truncation."),
    minConfidence: z.number().min(0.5).max(1).optional().describe("Entropy-based confidence threshold; default 0.85. Lower confidence requires model review."),
    waitFor: z.string().optional().describe("Noul question id to wait until true. Rechecks changed evidence only; at most 5 Codiv requests."),
    timeoutMs: z.number().int().min(500).max(60000).optional().describe("waitFor deadline, default 15000 ms. Prefer rover_wait for exact text/selector checks."),
  },
  READ_ONLY,
  async (args) => text(JSON.stringify(await runDecision(args, (max, selector) => pw.playwrightRead(max, selector), undefined, undefined,
    async (selector) => `data:image/jpeg;base64,${(await pw.playwrightScreenshot({ selector })).base64}`))),
);

tool(
  "rover_extract",
  "Extract structured data from the active tab. Use it instead of rover_read when the page holds tables, lists, link collections, an outline or prices. query modes: 'table' (rows as TSV, first 50 rows per table), 'list' (ul/ol items), 'links' (text → href), 'headings' (markdown outline), 'prices' (currency amounts with context); anything else returns structured text (title, url, headings, links, text). selector scopes the extraction to one container.",
  {
    query: z.string().optional().describe("Mode: table | list | links | headings | prices. Anything else / omitted: structured text summary"),
    selector: z.string().optional().describe("CSS selector to scope the extraction to one part of the page (passed safely, never interpolated)"),
  },
  READ_ONLY,
  async ({ query, selector }) => text(await pw.playwrightExtract(query, selector)),
);

tool(
  "rover_find",
  "List the elements a text query would match — role, name, frame, visibility, matching strategy — each with an [id] you can pass directly to rover_click / rover_type / rover_select. Use it when rover_click/rover_type returned 'Ambiguous' or 'not found', or to preview a query before acting; use rover_scan for a full overview. Read-only: nothing is clicked.",
  {
    query: z.string().describe("Text to search for: role name, label, placeholder, aria-label, name/id attribute, or visible text"),
    role: z.string().optional().describe("Restrict to one ARIA role: button, link, textbox, combobox, option, checkbox, radio, tab, menuitem, …"),
    limit: z.number().optional().describe("Max candidates to list. Default: 5"),
    semantic: SEMANTIC_PARAM,
  },
  READ_ONLY,
  async ({ query, role, limit, semantic }) => text(semantic
    ? JSON.stringify(await pw.findSemanticElement(query, "any", role))
    : await pw.findElements(query, { role, limit: limit ?? 5 })),
);

tool(
  "rover_iframe",
  "Return the accessibility tree of one iframe (or a list of all iframes) with numbered [id]s usable by rover_click/rover_type, password values masked. Use it when rover_scan shows the control you need inside an '--- iframe N ---' section and you want only that frame; rover_scan already includes iframes, so this is a focused/cheaper view. iframeIndex 0 = the first iframe, matching rover_scan's headers.",
  { iframeIndex: z.number().optional().describe("0-based iframe index as shown in rover_scan's '--- iframe N ---' headers (0 = first iframe). Omit to list all iframes with their URLs.") },
  READ_ONLY,
  async ({ iframeIndex }) => text(await pw.playwrightIframeScan(iframeIndex)),
);

tool(
  "rover_form_audit",
  "List every visible form field on the active tab (all frames) with a ref [id] usable by rover_type/rover_select/rover_click/rover_upload, its label (resolved from <label>, aria-label/labelledby, adjacent text, placeholder or name), type, name= attribute, required flag, current value (passwords masked), checked state, select option count, validation errors and whether it is off-screen. Use it BEFORE rover_fill_form on a multi-field form and after filling to verify; use rover_scan when you need non-form elements too.",
  {},
  READ_ONLY,
  async () => text(await pw.playwrightFormAudit()),
);

// ══════════════════════════════════════════════════════════════════
// ACTIONS (CDP) — every mutating tool appends the page state:
//   → url | "title" [NAVIGATED] [NEW TAB …] [DIALOG pending …] [CHALLENGE: …]
// ══════════════════════════════════════════════════════════════════

tool(
  "rover_click",
  "Click an element in the active tab via CDP — the default way to click anything on a web page. Target by id (from rover_scan/rover_find, most reliable), by text query (exact role+name first, then label/placeholder/attribute/text across all frames; an ambiguous query returns an error listing the candidates instead of guessing), or by CSS selector. If it fails: rover_find to list candidates; only if the SITE ignores synthetic input use rover_click_visual; os_click is the last resort. Returns the resolved element + page state after the click (URL/title, NAVIGATED, NEW TAB, DIALOG, CHALLENGE flags). human=true adds a curved mouse path and think-time (use on bot-protected sites).",
  {
    id: z.number().optional().describe("Element ID from rover_scan or rover_find (preferred)"),
    query: z.string().optional().describe("Text to search for: button/link text, label, aria-label, name/id attribute"),
    selector: z.string().optional().describe("CSS selector (first visible match). Prefer id or query."),
    doubleClick: z.boolean().optional().describe("Double-click instead of a single click. Default: false"),
    expect: EXPECTATION.optional().describe("After clicking once, wait for all supplied text/selector/url conditions on the same tab. Default timeout 10s. Failure means inspect, not click again."),
    semantic: SEMANTIC_PARAM,
    human: z.boolean().optional().describe("Human-like mouse path and timing (curved move, 150–600 ms think-time, press/release delay). Default: automatic on bot-protected hosts, else false"),
    snapshot: SNAPSHOT_PARAM,
    snapshotChars: SNAPSHOT_CHARS,
  },
  null,
  async ({ id, query, selector, doubleClick, human, snapshot, snapshotChars, semantic, expect }) => {
    if (id === undefined && !query && !selector) {
      return text("Error: provide id (from rover_scan/rover_find), query (text), or selector (CSS)");
    }
    const target = await pw.resolveSemanticTarget({ id, query, selector }, "click", semantic);
    return text(await withSnapshot(await pw.playwrightClick({ ...target, doubleClick, human, expect }), snapshot, undefined, snapshotChars));
  },
  (msg, { query, selector }) => targetHint(msg, query || selector),
);

tool(
  "rover_type",
  "Type text into an editable field via CDP — the default way to enter text on a web page. Target by id (rover_scan/rover_find/rover_form_audit) or by query matched against the field's label, placeholder, aria-label, name/id, or the text right before it (all frames); only editable fields are considered, never a random input. Use rover_fill_form for several fields at once; rover_type_visual / os_type only if the site ignores CDP input. Values may contain {{ALIAS}} vault placeholders (never echoed). Returns the resolved field, a read-back of its value (passwords masked) — a MISMATCH is reported instead of claiming success — and the page state.",
  {
    id: z.number().optional().describe("Element ID from rover_scan, rover_find or rover_form_audit (preferred)"),
    query: z.string().optional().describe("Field label, placeholder, aria-label, name/id attribute, or adjacent text"),
    selector: z.string().optional().describe("CSS selector (first visible match). Prefer id or query."),
    text: z.string().describe("Text to type. May contain {{ALIAS}} / {{env:ROVER_VAR_X}} placeholders resolved from the vault (the value is never echoed back)"),
    clear: z.boolean().optional().describe("Clear the field before typing (select-all + Backspace in human mode). Default: true"),
    semantic: SEMANTIC_PARAM,
    pressEnter: z.boolean().optional().describe("Press Enter after typing (submits most single-field forms). Default: false"),
    human: z.boolean().optional().describe("Human-like: click into the field with a curved mouse path, then type char-by-char with 40–140 ms delays (long texts are pasted). Default: automatic on bot-protected hosts, else false"),
    snapshot: SNAPSHOT_PARAM,
    snapshotChars: SNAPSHOT_CHARS,
  },
  null,
  async ({ id, query, selector, text: value, clear, pressEnter, human, snapshot, snapshotChars, semantic }) => {
    if (id === undefined && !query && !selector) {
      return text("Error: provide id (from rover_scan/rover_find), query (label/placeholder), or selector (CSS)");
    }
    const sub = await resolveSecretPlaceholders(value);
    if (sub.missing.length) return text(`Error: unknown vault alias ${sub.missing.map(m => `{{${m}}}`).join(", ")} — store it with vault(action="set") first (vault list shows available aliases).`);
    const target = await pw.resolveSemanticTarget({ id, query, selector }, "type", semantic);
    return text(await withSnapshot(await pw.playwrightType(sub.text, { clear: clear !== false, ...target, pressEnter, human, secret: sub.substituted }), snapshot, undefined, snapshotChars));
  },
  (msg, { query, selector }) => targetHint(msg, query || selector, "rover_form_audit to see all fields, "),
);

tool(
  "rover_select",
  "Select an option in a native <select> or a custom dropdown (Radix, cmdk, react-select, MUI, headless-ui: opens the trigger, types to filter when it is a search box, clicks the matching option, then verifies the displayed value). Use it for any dropdown/combobox instead of rover_click on the trigger + option. Target by id (rover_scan/rover_find/rover_form_audit), by label/placeholder/name/adjacent text (query), or CSS selector; value = option text or value attribute. Returns the resolved control, the value now shown (✓ or MISMATCH) and the page state.",
  {
    id: z.number().optional().describe("Element ID from rover_scan, rover_find or rover_form_audit (preferred)"),
    query: z.string().optional().describe("Dropdown label, placeholder, aria-label, name/id attribute, or adjacent text"),
    selector: z.string().optional().describe("CSS selector for the dropdown/trigger"),
    value: z.string().describe("Option value attribute or visible option text to select"),
    semantic: SEMANTIC_PARAM,
    human: z.boolean().optional().describe("Human-like mouse path and timing. Default: automatic on bot-protected hosts, else false"),
    snapshot: SNAPSHOT_PARAM,
    snapshotChars: SNAPSHOT_CHARS,
  },
  null,
  async ({ id, query, selector, value, human, snapshot, snapshotChars, semantic }) => {
    if (id === undefined && !query && !selector) {
      return text("Error: provide id (from rover_scan/rover_find), query (label), or selector (CSS)");
    }
    const target = await pw.resolveSemanticTarget({ id, query, selector }, "select", semantic);
    return text(await withSnapshot(await pw.playwrightSelect(value, { ...target, human }), snapshot, undefined, snapshotChars));
  },
  (msg, { query, selector }) => targetHint(msg, query || selector, "rover_form_audit to list dropdowns, "),
);

tool(
  "rover_fill_form",
  "Fill a whole form in one call (2+ fields) — call rover_form_audit first for the exact labels. Keys = field label, placeholder, name attribute, the heading above the field, or a semantic key (email, password, first_name, last_name, phone, zip, city, country, birthday, message…). Handles text, number, date (ISO), rich-text editors, native and custom dropdowns (value = option text), checkboxes/switches (\"true\"/\"false\"), radio groups (key = group label, value = option), file inputs (absolute path). EACH field is read back: '✓', '✗ MISMATCH (shows …)' or '✗ NOT FOUND' — check every line and fix single fields with rover_type/rover_select id. Passwords and {{VAULT}} values are never echoed. submit:true clicks the form's submit button only when all fields verified. Returns the report + page state.",
  {
    fields: JSON_OBJECT.describe("Object (or JSON string) mapping field labels to values, e.g. {\"email\": \"user@example.com\", \"password\": \"{{FIVERR_PW}}\", \"Country\": \"France\", \"I accept the terms\": \"true\", \"plan\": \"Pro\", \"Birth date\": \"1990-05-01\"}. Values may use {{ALIAS}} vault placeholders."),
    submit: z.boolean().optional().describe("Submit the form after filling (only when every field verified). Default: false"),
    react: z.boolean().optional().describe("Force the native value setter + input/change events instead of typing. Default: auto (used only when a normal fill does not stick)"),
    human: z.boolean().optional().describe("Human-like curved mouse path + char-by-char typing per field. Default: automatic on bot-protected hosts, else false"),
    snapshot: SNAPSHOT_PARAM,
    snapshotChars: SNAPSHOT_CHARS,
  },
  null,
  async ({ fields, submit, react, human, snapshot, snapshotChars }) => {
    let parsedFields: Record<string, string>;
    try { parsedFields = parseObject(fields, "fields") as Record<string, string>; } catch (e: any) { return text(`Error: ${e.message}`); }
    const secretKeys = new Set<string>();
    for (const [k, v] of Object.entries(parsedFields)) {
      if (typeof v !== "string") { parsedFields[k] = v === null || v === undefined ? "" : String(v); continue; }
      const sub = await resolveSecretPlaceholders(v);
      if (sub.missing.length) return text(`Error: unknown vault alias ${sub.missing.map(m => `{{${m}}}`).join(", ")} in field "${k}" — store it with vault(action="set") first.`);
      if (sub.substituted) { parsedFields[k] = sub.text; secretKeys.add(k); }
    }
    return text(await withSnapshot(await pw.playwrightFillForm(parsedFields, { submit, react, human, secretKeys }), snapshot, undefined, snapshotChars));
  },
  (msg) => /Dialog pending|did not respond/.test(msg) ? `Error: ${msg}` : `Error: ${msg}${connectionHint(msg)}\n\nNext: rover_form_audit to list every field with its id and label, then retry with those keys (or rover_type id for the failing field).`,
);

tool(
  "rover_navigate",
  "Navigate the active tab to a URL (https:// added when missing; localhost/IPs get http://; about:, file:, data: work as-is) or go back/forward/reload. Use rover_tabs new to open a URL in a NEW tab instead. Waits for 'load' up to 15 s, then falls back to DOM-ready. Returns final URL/title plus DIALOG/CHALLENGE flags — call rover_scan afterwards for ids.",
  {
    url: z.string().optional().describe("URL to navigate to (scheme optional). Required for action=goto"),
    action: z
      .enum(["goto", "back", "forward", "reload"])
      .optional()
      .describe("goto (default) = open url | back | forward | reload"),
    snapshot: SNAPSHOT_PARAM,
  },
  null,
  async ({ url, action, snapshot }) => {
    const act = action ?? "goto";
    if (act === "goto" && !url) return text("Error: url required for goto (or pass action=back|forward|reload)");
    return text(await withSnapshot(await pw.playwrightNavigate(url, act === "goto" ? undefined : act), snapshot === "changes" ? "full" : snapshot));
  },
);

tool(
  "rover_scroll",
  "Scroll the active tab up/down by an amount, to top/bottom, bring an element into view (selector = CSS or visible text), or scroll INSIDE a scrollable container (container = CSS/text of the list, thread or panel — the mouse wheels over it, so virtualized/lazy lists load more rows). Reports the position before/after and says when nothing moved. Human-paced wheel notches on protected hosts. rover_click already scrolls its target into view.",
  {
    direction: z.enum(["up", "down", "top", "bottom"]).optional().describe("up | down | top | bottom. Default: down"),
    amount: z.number().optional().describe("Pixels to scroll for up/down. Default: 500"),
    selector: z.string().optional().describe("CSS selector or visible text of an element to scroll into view (overrides direction)"),
    container: z.string().optional().describe("CSS selector or accessible name of a scrollable container to scroll inside (e.g. '[role=list]', 'Conversations', '#thread')"),
  },
  null,
  async ({ direction, amount, selector, container }) => text(await pw.playwrightScroll(direction ?? "down", amount, selector, container)),
  (msg) => `Error: ${msg}${connectionHint(msg)}\n\nNext: rover_scan to find the container's name, or omit container to scroll the page.`,
);

tool(
  "rover_keyboard",
  "Press a key or shortcut in the active tab via CDP (focus stays wherever the page left it; works even when the browser window is in the background). Use it for Enter/Escape/Tab/arrows or combos like 'Control+a', 'Meta+v' (Ctrl/Cmd/Opt aliases accepted); use rover_type to enter text and os_key only for OS-level shortcuts outside the page. Returns the key pressed + page state (Enter may NAVIGATE or open a DIALOG).",
  {
    key: z.string().describe("Key or shortcut: 'Enter', 'Escape', 'Tab', 'ArrowDown', 'Control+a', 'Meta+v', 'Shift+Tab' (Ctrl/Cmd/Option aliases are normalized)"),
  },
  null,
  async ({ key }) => text(await pw.playwrightPress(key)),
);

tool(
  "rover_hover",
  "Hover the mouse over an element (by id, query or selector) to reveal tooltips, hover menus or hidden controls, without clicking. Use it before rover_scan when a menu only appears on hover; use rover_click to actually activate. Returns the resolved element.",
  {
    id: z.number().optional().describe("Element ID from rover_scan or rover_find (preferred)"),
    query: z.string().optional().describe("Text to find the element (role name, label, visible text)"),
    selector: z.string().optional().describe("CSS selector (first visible match)"),
  },
  READ_ONLY,
  async ({ id, query, selector }) => {
    if (id === undefined && !query && !selector) return text("Error: provide id (from rover_scan/rover_find), query, or selector");
    return text(await pw.playwrightHover({ id, query, selector }));
  },
  (msg, { query, selector }) => targetHint(msg, query || selector),
);

tool(
  "rover_upload",
  "Attach a local file to a file input. Use it for any upload control instead of clicking 'Browse' (that would open a native dialog). Target by id (rover_scan/rover_form_audit), by label/adjacent text (query — a custom dropzone/button is clicked and the native file chooser answered), or by CSS selector; with none of these the page's only file input is used (several → error listing them). Verifies files.length after attaching and returns the file names + page state.",
  {
    id: z.number().optional().describe("Element ID from rover_scan/rover_form_audit (the file input, its label, or the upload button)"),
    query: z.string().optional().describe("Label or nearby text of the file input / dropzone (e.g. 'Avatar', 'Upload logo')"),
    selector: z.string().optional().describe("CSS selector for the file input (hidden inputs are accepted)"),
    filePath: z.string().describe("Absolute path to the file (comma-separated for multiple files on a multiple input)"),
  },
  null,
  async ({ id, query, selector, filePath }) => text(await pw.playwrightUpload(filePath, { id, selector, query })),
  (msg) => /^Ambiguous|file inputs on the page|File not found|Dialog pending/.test(msg) ? `Error: ${msg}` : `Error: ${msg}${connectionHint(msg)}\n\nNext: rover_form_audit lists file inputs with their labels; pass one as query or id.`,
);

tool(
  "rover_drag_drop",
  "Drag one element and drop it onto another (mouse down → move → up, works with HTML5 and pointer-event drag libraries). Use it for sortable lists, kanban cards and sliders; for file uploads use rover_upload. Identify each end by CSS selector or text query (role name/label/text). Returns what was dragged where + page state.",
  {
    fromSelector: z.string().optional().describe("CSS selector of the drag source"),
    toSelector: z.string().optional().describe("CSS selector of the drop target"),
    fromQuery: z.string().optional().describe("Text query for the drag source (used when fromSelector is omitted)"),
    toQuery: z.string().optional().describe("Text query for the drop target (used when toSelector is omitted)"),
  },
  null,
  async ({ fromSelector, toSelector, fromQuery, toQuery }) => {
    if ((!fromSelector && !fromQuery) || (!toSelector && !toQuery)) {
      return text("Error: provide fromSelector or fromQuery, and toSelector or toQuery");
    }
    return text(await pw.playwrightDragDrop({ fromSelector, toSelector, fromQuery, toQuery }));
  },
  (msg) => /^Ambiguous|Dialog pending/.test(msg) ? `Error: ${msg}` : `Error: ${msg}${connectionHint(msg)}\n\nNext: rover_find "<text>" for each end to get precise candidates, or pass CSS selectors.`,
);

tool(
  "rover_set_date",
  "Set a native date/time field (<input type=date|datetime-local|month|time>) in the format the input expects and read the value back. Use it instead of rover_type for date inputs (typing into them is unreliable); for custom calendar widgets use rover_click on the day. Target by id (rover_scan/rover_form_audit), label/adjacent text (query) or CSS selector — with none given, the page's only date input is used. freezeClock=true additionally overrides window.Date on the page (until reload) for testing time-dependent UIs. Returns the value set + page state.",
  {
    value: z.string().describe("Date to set, e.g. '2024-03-15', '2024-03-15T14:30' or any Date-parseable string"),
    id: z.number().optional().describe("Element ID of the date input (rover_scan/rover_form_audit)"),
    query: z.string().optional().describe("Label, placeholder, name or adjacent text of the date field"),
    selector: z.string().optional().describe("CSS selector of the date input"),
    freezeClock: z.boolean().optional().describe("Also override window.Date / Date.now() on the page to this instant (testing only). Default: false"),
  },
  null,
  async ({ value, id, query, selector, freezeClock }) => text(await pw.playwrightSetDate(value, { id, query, selector, freezeClock })),
  (msg) => /date inputs on the page|No <input|Dialog pending/.test(msg) ? `Error: ${msg}` : `Error: ${msg}${connectionHint(msg)}\n\nNext: rover_form_audit to see the date field's label/id, or rover_find \"<label>\".`,
);

tool(
  "rover_alert",
  "Handle a browser alert/confirm/prompt/beforeunload dialog on the active tab. While a dialog is pending the page is frozen and other tools refuse to run with 'Dialog pending' — call this then. 'check' returns type/message/default value WITHOUT consuming it; 'accept' (with optional text for prompts) / 'dismiss' resolve it and report the page state afterwards.",
  {
    action: z.enum(["accept", "dismiss", "check"]).describe("check = inspect without consuming | accept = OK (prompt: submits text) | dismiss = Cancel"),
    text: z.string().optional().describe("Text to enter into a prompt dialog (only with accept)"),
  },
  null,
  async ({ action, text: promptText }) => text(await pw.playwrightAlertHandle(action, promptText)),
);

tool(
  "rover_cookie_accept",
  "Find and click the cookie-consent accept button (common banner frameworks and button texts, all frames). Use it once after landing on a site when a consent banner covers the page; if it reports nothing found, use rover_scan and rover_click the banner button by id. Returns which button was clicked + page state.",
  {},
  null,
  async () => text(await pw.playwrightCookieAccept()),
);

tool(
  "rover_press_hold",
  "Press-and-hold a hold-to-verify button with a human-like mouse path and a jittered hold (duration × 0.9–1.25); finds the control in the page and all iframes (PerimeterX #px-captcha included — no selector needed). Try it at most ONCE: PerimeterX scores the whole session and repeated failures escalate. If the challenge persists, stop and ask the user to solve it in the browser window. For normal buttons use rover_click.",
  {
    selector: z.string().optional().describe("CSS selector of the button (optional — auto-detected in all frames when omitted)"),
    query: z.string().optional().describe("Text/label of the button (optional, e.g. 'Hold to verify')"),
    duration: z.number().optional().describe("Base hold duration in ms (randomized ×0.9–1.25). Default: 3000"),
  },
  null,
  async ({ selector, query, duration }) => text(await pw.playwrightPressHold(duration ?? 3000, { selector, query })),
);

// ══════════════════════════════════════════════════════════════════
// WAITS
// ══════════════════════════════════════════════════════════════════

tool(
  "rover_wait",
  "Wait for ONE element (CSS selector) or visible text to appear — or disappear — in any frame of the active tab. Use it after an action when the next control is not there yet (spinners, 'Saved' toasts, modals); use rover_smart_wait for URL changes, load states, network idle or several conditions at once. Never poll with rover_page instead. Returns how long it took, or an error with the current page state when the timeout expires.",
  {
    query: z.string().optional().describe("CSS selector (e.g. '#done', 'button.primary') or visible text / placeholder / label (e.g. 'Gig saved'). Plain words are treated as text. (text is accepted as an alias)"),
    text: z.string().optional().describe("Alias of query for visible text"),
    timeout: z.number().optional().describe("Max wait time in ms. Default: 10000"),
    state: z.enum(["visible", "attached", "hidden", "detached"]).optional().describe("State to wait for: visible (default) | attached (in DOM, may be hidden) | hidden | detached (removed). disappear=true implies hidden"),
    disappear: z.boolean().optional().describe("Wait for the element/text to go away instead of appearing. Default: false"),
  },
  READ_ONLY,
  async ({ query, text: t, timeout, state, disappear }) => {
    const q = query || t;
    if (!q) return text("Error: provide query (CSS selector or visible text) — e.g. rover_wait query=\"Saved\"");
    return text(await pw.playwrightWait(q, timeout ?? 10000, { state, disappear }));
  },
  (msg) => `Error: ${msg}${connectionHint(msg)}\n\nNext: rover_page to see the current state (a CHALLENGE or DIALOG may be blocking), then rover_scan to find what actually appeared.`,
);

tool(
  "rover_watch",
  "Poll the active tab until visible text appears or until the page (or one container) changes — for waiting on a buyer's reply, an order status flip, a background job, without spending a tool call per check. Polls every intervalMs (default 3000) up to timeoutMs (default 120000, max 600000). Returns the elapsed time and the new lines of text (changes mode) or the line containing the text, plus the page state. Use rover_wait for a control that appears within seconds; use this for minutes-long waits.",
  {
    text: z.string().optional().describe("Return as soon as this visible text appears anywhere on the page (case-insensitive)"),
    selector: z.string().optional().describe("Watch only this container (CSS), e.g. '[role=log]' for a chat thread. Default: whole page"),
    changes: z.boolean().optional().describe("Return on ANY text change in the watched area (default when text is omitted)"),
    intervalMs: z.number().optional().describe("Polling interval in ms. Default: 3000 (min 500)"),
    timeoutMs: z.number().optional().describe("Give up after this many ms. Default: 120000 (max 600000)"),
  },
  READ_ONLY,
  async ({ text: t, selector, changes, intervalMs, timeoutMs }) => text(await pw.playwrightWatch({ text: t, selector, changes, intervalMs, timeoutMs })),
  (msg) => `Error: ${msg}${connectionHint(msg)}`,
);

tool(
  "rover_help",
  "Rover's own manual, one topic at a time — read it when you are unsure how to do something with these tools or when a tool keeps failing. Topics: start (the core loop), forms, dropdowns, scripts (rover_script guide), waits, tabs (tabs/popups/dialogs), login (vault + 2FA + sessions), stealth (human mode, real mouse), errors (what each error message means and the fix). No topic = start + the topic list.",
  {
    topic: z.string().optional().describe("start | forms | dropdowns | scripts | waits | tabs | login | stealth | errors | jev | tokens"),
    tool: z.string().optional().describe("Tool name for its complete description and parameter schema."),
  },
  READ_ONLY,
  async ({ topic, tool: toolName }) => text(toolName ? getToolHelp(toolName) : getHelp(topic)),
);

tool(
  "rover_playbook",
  "Return the step-by-step recipe for a known site (verified routes, widget types, exact rover_* calls and pitfalls) — read it BEFORE starting a multi-step task on that site. Sites: fiverr (topics: gig = create/edit a gig through the wizard, inbox = read and reply to messages, offers = briefs and custom offers, orders = deliver/extend) · crypto = coingecko / etherscan / coinmarketcap listing and verification forms (what is behind a login, what is behind Cloudflare). Call without topic for the ground rules (bot protection, login state, safety) and the route table.",
  {
    site: z.string().describe("Site key: 'fiverr', 'crypto' (also accepts coingecko, etherscan)"),
    topic: z.string().optional().describe("fiverr: gig | inbox | offers | orders · crypto: coingecko | etherscan (omit for the overview)"),
  },
  READ_ONLY,
  async ({ site, topic }) => text(getPlaybook(site, topic)),
);

tool(
  "rover_smart_wait",
  "Wait for compound conditions: URL change (url substring/glob), load state, network idle and/or text/selector — several may be combined in one call (mode=all waits for each in turn within one timeout budget; mode=any returns on the first satisfied). Use it after rover_click/rover_navigate when you expect a redirect or a SPA route change; use rover_wait for a single element/text. With no condition it waits for network idle (SPAs with long-polling never reach it — pass text/selector instead). Returns which conditions were met and the final URL.",
  {
    text: z.string().optional().describe("Wait for this visible text to appear on the page"),
    selector: z.string().optional().describe("Wait for this CSS selector to be visible"),
    url: z.string().optional().describe("Wait until the URL contains this substring (or matches this glob / full URL), e.g. 'dashboard' or '**/orders/*'"),
    loadState: z.enum(["load", "domcontentloaded", "networkidle"]).optional().describe("Wait for this document load state: load | domcontentloaded | networkidle"),
    mode: z.enum(["all", "any"]).optional().describe("When several conditions are given: all = every condition must be met (sequential, shared timeout) | any = first one wins. Default: all"),
    timeout: z.number().optional().describe("Total max wait in ms. Default: 10000"),
  },
  READ_ONLY,
  async ({ text: t, selector, url, loadState, mode, timeout }) => {
    const total = timeout ?? 10000;
    const conds: { label: string; opts: Parameters<typeof pw.playwrightSmartWait>[0] }[] = [];
    if (url) conds.push({ label: `url ~ "${url}"`, opts: { url } });
    if (loadState) conds.push({ label: `loadState=${loadState}`, opts: { loadState } });
    if (t) conds.push({ label: `text "${t}"`, opts: { text: t } });
    if (selector) conds.push({ label: `selector ${selector}`, opts: { selector } });
    if (conds.length === 0) return text(await pw.playwrightSmartWait({ timeout: total }));
    if (conds.length === 1) return text(`${conds[0].label}: ${await pw.playwrightSmartWait({ ...conds[0].opts, timeout: total })}`);
    if ((mode ?? "all") === "any") {
      try {
        const winner = await Promise.any(conds.map(c => pw.playwrightSmartWait({ ...c.opts, timeout: total }).then(r => `${c.label}: ${r}`)));
        return text(`First condition met → ${winner}`);
      } catch (e: any) {
        const reasons = (e?.errors ?? []).map((x: any, i: number) => `  ✗ ${conds[i]?.label}: ${pw.cleanError(x)}`).join("\n");
        throw new Error(`None of ${conds.length} conditions met within ${total} ms:\n${reasons}`);
      }
    }
    const started = Date.now();
    const done: string[] = [];
    for (const c of conds) {
      const remaining = total - (Date.now() - started);
      if (remaining <= 0) throw new Error(`Timed out after ${total} ms before "${c.label}" (met: ${done.join("; ") || "none"})`);
      try {
        done.push(`${c.label}: ${await pw.playwrightSmartWait({ ...c.opts, timeout: remaining })}`);
      } catch (e: any) {
        throw new Error(`${pw.cleanError(e)} (met before that: ${done.join("; ") || "none"})`);
      }
    }
    return text(`All ${conds.length} conditions met:\n${done.map(l => `  ✓ ${l}`).join("\n")}`);
  },
  (msg) => `Error: ${msg}${connectionHint(msg)}\n\nNext: rover_page to see the current URL/state, then rover_wait for a concrete element or text.`,
);

// ══════════════════════════════════════════════════════════════════
// TABS, POPUPS, SESSION, CONNECTION
// ══════════════════════════════════════════════════════════════════

tool(
  "rover_tabs",
  "List open browser tabs (the active tab — the one every other rover_* tool acts on — is marked with *), switch the active tab, open a new tab (becomes active), or close one. Use 'list' when unsure which tab is active or after a NEW TAB flag; use rover_popup for OAuth popup windows specifically. Returns the tab table, or the new active tab's URL/title after switch/new/close.",
  {
    action: z.enum(["list", "switch", "close", "new"]).optional().describe("list (default) | switch (needs tabIndex) | new (optional url) | close (tabIndex, default: active tab)"),
    tabIndex: z.number().optional().describe("Tab index from 'list' for switch/close (close defaults to the active tab)"),
    url: z.string().optional().describe("URL for new (scheme optional; about:blank and file:// work). Default: about:blank"),
  },
  null,
  async ({ action, tabIndex, url }) => {
    const act = action ?? "list";
    const result = await pw.playwrightTabs(act, tabIndex, url);
    if (act === "list") {
      const lines = (result as any[]).map(
        (t: any) => `${t.active ? "*" : " "} [${t.index}] ${t.url.substring(0, 80)}${t.dialog ? " [DIALOG pending]" : ""}`
      );
      return text(`Tabs (${result.length}), * = active:\n${lines.join("\n")}`);
    }
    if (act === "switch") {
      return text(`Switched to tab [${result.switched}] — now active\n→ ${result.url}${result.title ? ` | "${result.title}"` : ""}${result.dialog ? " [DIALOG pending — call rover_alert accept|dismiss]" : ""}`);
    }
    if (act === "new") {
      return text(`Opened tab [${result.index}] — now active${result.note || ""}\n→ ${result.url}`);
    }
    if (act === "close") {
      const active = result.activeIndex !== null && result.activeIndex !== undefined ? `active is now [${result.activeIndex}] ${result.activeUrl || ""}` : "no active tab left";
      return text(`Closed tab [${result.closed}] — ${result.remaining} tab(s) remain; ${active}`);
    }
    return text(JSON.stringify(result));
  },
);

tool(
  "rover_popup",
  "Handle popup windows opened by the page (OAuth 'Sign in with Google', payment windows). Use it when a click opens a separate window; use rover_tabs for ordinary tabs. Actions: list (open popups), wait (block until a new popup appears — it becomes the active page), switch_to_popup (make the newest/matching popup active), switch_to_main (back to the opener), close (close the popup). The active page is what every other rover_* tool acts on. Returns the popup's URL/title.",
  {
    action: z.enum(["list", "wait", "switch_to_popup", "switch_to_main", "close"]).describe("list | wait | switch_to_popup | switch_to_main | close"),
    urlPattern: z.string().optional().describe("URL substring to match (for wait / switch_to_popup / close)"),
    timeout: z.number().optional().describe("Max wait time in ms (for wait). Default: 15000"),
  },
  null,
  async ({ action, urlPattern, timeout }) => {
    const result = await pw.playwrightPopup(action, urlPattern, timeout ?? 15000);
    return text(typeof result === "object" ? JSON.stringify(result, null, 2) : String(result));
  },
);

tool(
  "rover_session",
  "Save and restore a site's login state (cookies + localStorage) to ~/.rover-mcp/sessions/<name>.json (mode 0600); cookie values are never printed. Use 'status' at the start of a login task to see whether the active tab's domain already has session cookies and which saved sessions match, 'restore' to skip logging in again, 'save' right after a successful login (and after 2FA). Actions: save name [domain] (default scope = the active tab's site) · restore name (adds cookies; localStorage only when the active tab is on that origin — reload afterwards) · list (name, saved date, cookie count, origins) · delete name · status.",
  {
    action: z.enum(["save", "restore", "list", "delete", "status"]).describe("save | restore | list | delete | status"),
    name: z.string().optional().describe("Session name (letters, digits, . _ -), e.g. 'fiverr'. Required for save/restore/delete"),
    domain: z.string().optional().describe("save: limit to this domain (default: active tab's site)"),
  },
  null,
  async ({ action, name, domain }) => text(await pw.playwrightSession(action, name, domain)),
);

tool(
  "rover_reconnect",
  "Force a fresh CDP connection to the browser (relaunches it if it is not running). Use it when rover_* tools time out, return 'Target closed' or the browser seems stuck — then call rover_page to confirm which tab is active before acting. Re-resolves the active tab by URL and reports whether the target changed.",
  {},
  null,
  async () => text(await pw.forceReconnect()),
);

// ══════════════════════════════════════════════════════════════════
// DEV / DEBUG (CDP)
// ══════════════════════════════════════════════════════════════════

tool(
  "rover_eval",
  "Run arbitrary JavaScript in the active tab's main frame and return the result (objects JSON-serialized). Use it for data the other tools cannot reach (window state, computed values, scrolling a specific container); prefer rover_read/rover_extract/rover_scan for normal reading and rover_click/rover_type for actions, which have readback and anti-bot hygiene. debug=true reports JS exceptions instead of returning undefined.",
  {
    code: z.string().describe("JavaScript to evaluate in the page (an expression or statements; return a value with 'return …' or as the last expression)"),
    debug: z.boolean().optional().describe("Wrap the code in try/catch and return JS errors explicitly instead of silently returning undefined. Default: false"),
    maxChars: z.number().int().min(200).max(50000).optional().describe("Output character cap; default 4000. Truncation is explicit. Narrow the expression instead of returning full HTML."),
  },
  null,
  async ({ code, debug, maxChars }) => text(await pw.playwrightEval(code, debug, maxChars)),
);

tool(
  "rover_storage",
  "Read or write localStorage / sessionStorage of the active tab's origin. Use 'get' without key to list all keys, 'get' with key for one value, 'set'/'delete' to change state (e.g. dismiss an onboarding flag); use rover_cookies for cookies and rover_session to persist a whole login. Returns the value(s) as JSON.",
  {
    action: z.enum(["get", "set", "delete"]).describe("get | set | delete"),
    key: z.string().optional().describe("Storage key (omit with get to list all keys)"),
    value: z.string().optional().describe("Value to store (for set)"),
    storageType: z.enum(["local", "session"]).optional().describe("local (localStorage, default) | session (sessionStorage)"),
  },
  null,
  async ({ action, key, value, storageType }) => {
    const result = await pw.playwrightStorage(action, key, value, storageType);
    return text(typeof result === "object" ? JSON.stringify(result, null, 2) : String(result));
  },
);

tool(
  "rover_cookies",
  "Read, write, or delete browser cookies (including httpOnly) via CDP. Use 'get' to debug login state for the active tab's site; use rover_session to save/restore logins instead of copying cookies by hand. get: cookies for the ACTIVE tab's URL only (or url); all=true dumps the whole profile jar (cap 200); httpOnly values are masked unless reveal=true (never paste them into chat). set: name + value (+ domain, default: active tab host). delete: by name (+ optional domain); deleting without a name requires all=true — it wipes every login in the profile.",
  {
    action: z.enum(["get", "set", "delete"]).describe("get | set | delete"),
    url: z.string().optional().describe("get: URL to scope to (default: active tab URL)"),
    name: z.string().optional().describe("Cookie name (for set/delete)"),
    value: z.string().optional().describe("Cookie value (for set)"),
    domain: z.string().optional().describe("Cookie domain (set: default active host; delete: narrow by domain)"),
    all: z.boolean().optional().describe("get: whole jar instead of the active URL; delete: confirm clearing ALL cookies. Default: false"),
    reveal: z.boolean().optional().describe("get: show httpOnly cookie values (masked by default). Default: false"),
  },
  null,
  async ({ action, url, name, value, domain, all, reveal }) => {
    const result = await pw.playwrightCookies(action, { url, name, value, domain, all, reveal });
    return text(typeof result === "object" ? JSON.stringify(result, null, 2) : String(result));
  },
);

tool(
  "rover_network",
  "Capture and inspect network requests and WebSocket frames across ALL tabs (new tabs and reconnects included). Use it to find the API call behind a UI action or to debug a failing submit; call 'start' BEFORE the action, then 'get'. Actions: start (clear buffer, begin capturing) · get (requests since start, newest last; limit default 50; filter = URL substring, resource type like xhr/fetch/document, or method; each entry tagged with its tab index) · stop (keep buffer) · clear · ws_get / ws_clear (WebSocket frames). Pro tool.",
  {
    action: z.enum(["start", "get", "stop", "clear", "ws_get", "ws_clear"]).describe("start | get | stop | clear | ws_get | ws_clear"),
    filter: z.string().optional().describe("get/ws_get: filter by URL substring, resource type (xhr, fetch, document, script…) or HTTP method"),
    dir: z.enum(["sent", "received"]).optional().describe("ws_get: only frames in this direction"),
    limit: z.number().optional().describe("Max entries to return. Default: 50"),
  },
  null,
  async ({ action, filter, dir, limit }) => {
    if (action === "ws_get" || action === "ws_clear") {
      const result = await pw.playwrightWsCapture(action === "ws_get" ? "get" : "clear", filter, dir, limit);
      return text(JSON.stringify(result, null, 2));
    }
    const result = await pw.playwrightNetwork(action, filter, limit);
    return text(typeof result === "object" ? JSON.stringify(result, null, 2) : String(result));
  },
);

tool(
  "rover_console",
  "Return console messages (console.* and uncaught exceptions) captured from all tabs since the server started, each tagged with its tab index. Use it when a page misbehaves (submit does nothing, blank page) to see JS errors; rover_page already shows the last 3 errors. action=clear empties the buffer (the page is untouched).",
  {
    action: z.enum(["get", "clear"]).optional().describe("get (default) = fetch logs | clear = empty the buffer"),
    level: z.string().optional().describe("Filter by level: log | warn | error | info. Default: all"),
    limit: z.number().optional().describe("Max entries (newest last). Default: 50"),
  },
  READ_ONLY,
  async ({ action = "get", level, limit }) => {
    const result = await pw.playwrightConsole(action, level, limit ?? 50);
    if (action === "clear") return text("Console cleared");
    const logs = result as any[];
    if (!logs.length) return text("No console logs captured.");
    return text(logs.map((l: any) => `[tab ${l.tab}] [${l.level.toUpperCase()}] ${l.text}`).join("\n"));
  },
);

tool(
  "rover_metrics",
  "Return page performance metrics (scope=browser, default), or current-process tool traffic and Codiv usage (scope=tokens, no browser needed). Traffic counts text characters, calls and images, not client/model billed tokens; Codiv usage comes from the provider. No arguments or page text are stored in traffic metrics.",
  { scope: z.enum(["browser", "tokens"]).optional().describe("browser (default): CDP performance; tokens: session usage, no browser access.") },
  READ_ONLY,
  async ({ scope }) => text(JSON.stringify(scope === "tokens" ? { ...getUsage(), configuration: { toolProfile: config.toolProfile, toolDetail: config.toolDetail, hasCodivKey: !!config.codivApiKey, jevCache: config.jevCache } } : await pw.playwrightMetrics())),
);

tool(
  "rover_highlight",
  "Draw a red outline around an element (by id or CSS selector) for 3 seconds so a human watching the screen can see which element is meant. Use it for debugging or demos only; it does not click. Returns the element description.",
  {
    id: z.number().optional().describe("Element ID from rover_scan/rover_find"),
    selector: z.string().optional().describe("CSS selector (used when id is omitted)"),
  },
  null,
  async ({ id, selector }) => {
    if (id === undefined && !selector) return text("Error: provide id (from rover_scan/rover_find) or selector");
    return text(await pw.playwrightHighlight(id, selector));
  },
);

tool(
  "rover_pdf",
  "Save the active tab as a PDF file (print layout) and return its path. Use it to archive an invoice, order or article; use os_screenshot for an image. Default path ~/.rover-mcp/page-<timestamp>.pdf; chrome:// and about: pages cannot be printed.",
  { path: z.string().optional().describe("Output path ending in .pdf. Default: ~/.rover-mcp/page-<timestamp>.pdf") },
  null,
  async ({ path }) => text(await pw.playwrightPdf(path)),
);

tool(
  "rover_download",
  "Track file downloads started by the page via CDP. Use 'wait' BEFORE (or immediately after) clicking a download link to block until the file is saved; 'list' shows downloads seen since the server started. Returns URL, suggested filename and saved path.",
  {
    action: z.enum(["wait", "list"]).describe("wait = block until a download completes | list = recent downloads"),
    savePath: z.string().optional().describe("wait: absolute path to save the file to. Default: the browser's download location"),
    timeout: z.number().optional().describe("wait: max time in ms. Default: 30000"),
  },
  null,
  async ({ action, savePath, timeout }) => {
    const result = await pw.playwrightDownload(action, savePath, timeout);
    return text(typeof result === "object" ? JSON.stringify(result, null, 2) : String(result));
  },
);

const SCRIPT_DOC = `Steps are JSON objects {"do": …}. Actions: navigate {url | action:back|forward|reload} · click {id|query|selector, doubleClick?} · type {id|query|selector, text, clear?, pressEnter?} · select {id|query|selector, value} · fill {fields:{label:value}, submit?} · upload {query|id|selector, path} · press {key} · scroll {direction, amount?, container? (scroll inside a list/thread) | selector (into view)} · hover {…} · wait {text|selector, timeout?, disappear?} · smart_wait {url|loadState|text} · watch {text|selector, changes?, timeoutMs?} · read {selector?, maxLength?} · extract {query:table|list|links|headings|prices, selector?} · scan {filter?, mode?} · eval {code} · date {…, value} · alert {action:accept|dismiss, text?} · cookie_accept · tab {action:list|switch|new|close, index?, url?} · session {action, name?} · sleep {ms} · note {text} · assert {text|selector|url|var} · if {if:{text|selector|url|var|not|any|all}, then:[…], else:[…]} · repeat {steps:[…], times? | until:{…} | while:{…}}. Any step: "as":"name" captures its output into {{name}} for later steps; "optional":true keeps going on failure; "human":true forces human input. Placeholders: {{var}} from vars/captures, {{url}}, {{VAULT_ALIAS}} (never echoed).`;

tool(
  "rover_script",
  "Run several browser steps in ONE call with human-like pauses between them — the fast path once you know the page (rover_scan / rover_form_audit / rover_playbook first). Stops at the first failing step or challenge/dialog and returns every step's result, captured variables, the page state, what changed and resumeFrom. steps = array of {\"do\": …}: navigate {url} · click {query|id} · type {query|id, text, pressEnter?} · select {query|id, value} · fill {fields} · upload {query, path} · press {key} · scroll {direction, container?} · wait {text|selector, disappear?} · watch · read {selector?, as?} · extract {query} · scan · eval {code} · alert {action} · tab · sleep {ms} · assert {text|selector|url|var} · if {text|…, then:[…], else:[…]} · repeat {steps, times|until}. \"as\":\"x\" captures output → {{x}}; \"optional\":true continues on failure; {{VAULT_ALIAS}} allowed. Saved scripts: action=save/list/show/delete then run by name. Full guide: rover_help topic=scripts.",
  {
    steps: JSON_ARRAY.optional().describe("Array (or JSON string) of steps. Required unless name refers to a saved script"),
    vars: JSON_OBJECT.optional().describe("Object (or JSON string) of variables usable as {{name}} in step strings, e.g. {\"buyer\":\"alice\"}"),
    delayMin: z.number().optional().describe("Min pause between mutating steps in ms. Default: 1000 on bot-protected hosts, 300 elsewhere"),
    delayMax: z.number().optional().describe("Max pause between mutating steps in ms. Default: 2200 on bot-protected hosts, 900 elsewhere"),
    stopOnError: z.boolean().optional().describe("Stop at the first failed step (default true). false = keep going and report every failure"),
    resumeFrom: z.number().optional().describe("1-based top-level step to start from (after fixing a failure)"),
    maxJevCalls: z.number().int().min(0).max(50).optional().describe("Semantic request budget (default 12). Each waiting decision reserves 5; uncertainty always stops execution."),
    maxOutputChars: z.number().int().min(200).max(50000).optional().describe("Shared observation output budget; default 6000. Final reads/scans take priority; action receipts and errors remain visible."),
    name: z.string().optional().describe("Saved-script name: with action=save stores the steps under this name; with action=run (default) and no steps, runs the saved script"),
    action: z.enum(["run", "save", "list", "show", "delete"]).optional().describe("run (default) | save (steps + name) | list | show (name) | delete (name)"),
  },
  null,
  async ({ steps: stepsStr, vars: varsStr, delayMin, delayMax, stopOnError, resumeFrom, maxJevCalls, maxOutputChars, name, action }) => {
    const act = action ?? "run";
    if (act === "list") {
      const all = listScripts();
      if (!all.length) return text("No saved scripts. Save one with rover_script action=save name=<name> steps=[…].");
      return text(`Saved scripts (${all.length}):\n${all.map(s => `• ${s.name} — ${s.steps.length} step(s), saved ${s.savedAt.slice(0, 16)}, runs ${s.runs}${s.lastOk === undefined ? "" : s.lastOk ? " (last ✓)" : " (last ✗)"}${s.description ? ` — ${s.description}` : ""}`).join("\n")}`);
    }
    if (act === "show") {
      if (!name) return text("Error: name required for show");
      const s = loadScript(name);
      return text(`Script "${s.name}" (${s.steps.length} steps${s.vars ? `, vars ${Object.keys(s.vars).join(", ")}` : ""}):\n${JSON.stringify(s.steps, null, 1)}`);
    }
    if (act === "delete") {
      if (!name) return text("Error: name required for delete");
      return text(deleteScript(name) ? `Deleted script "${name}"` : `No saved script "${name}"`);
    }
    let vars: Record<string, string> = {};
    if (varsStr !== undefined && varsStr !== "") {
      let v: Record<string, any>;
      try { v = parseObject(varsStr, "vars"); } catch (e: any) { return text(`Error: ${e.message}`); }
      for (const k of Object.keys(v)) vars[k] = v[k] === null || v[k] === undefined ? "" : typeof v[k] === "string" ? v[k] : JSON.stringify(v[k]);
    }
    let steps: Step[];
    let delay: [number, number] | undefined = delayMin !== undefined || delayMax !== undefined ? [Math.max(0, delayMin ?? 300), Math.max(delayMin ?? 300, delayMax ?? Math.max(900, (delayMin ?? 300) * 2))] : undefined;
    if (stepsStr !== undefined && stepsStr !== "") {
      let parsed: unknown;
      try { parsed = parseArray(stepsStr, "steps"); } catch (e: any) { return text(`Error: ${e.message}`); }
      try { steps = validateSteps(parsed); } catch (e: any) { return text(`Error: ${e.message}`); }
    } else if (name) {
      const saved = loadScript(name);
      steps = validateSteps(saved.steps);
      vars = { ...(saved.vars || {}), ...vars };
      delay = delay ?? saved.delayMs;
    } else {
      return text("Error: provide steps (JSON array) or name (saved script).");
    }
    if (act === "save") {
      if (!name) return text("Error: name required for save");
      const s = saveScript(name, steps, { vars: Object.keys(vars).length ? vars : undefined, delayMs: delay });
      return text(`✓ Saved script "${s.name}" (${steps.length} steps) → run it with rover_script name="${s.name}"${Object.keys(vars).length ? ` (vars: ${Object.keys(vars).join(", ")})` : ""}`);
    }
    const result = await runScript(steps, { vars, delayMs: delay, stopOnError, resumeFrom, maxJevCalls, resolveSecrets: resolveSecretPlaceholders });
    if (name && !stepsStr) markScriptRun(name, result.ok);
    return text(renderScriptResult(result, name, maxOutputChars));
  },
  (msg) => `Error: ${msg}${connectionHint(msg)}\n\nNext: rover_page to see the state, then rerun with resumeFrom or continue with single tools.`,
);

tool(
  "rover_batch",
  "Legacy alias of rover_script: runs a JSON array of {kind: navigate|wait|click|type|select|press|scroll, …} actions sequentially with human-like pauses and stops at the first failure. Prefer rover_script (same input works, plus fill/upload/read/if/repeat/captures/saved scripts). Pro tool.",
  {
    actions: JSON_ARRAY.describe("Array (or JSON string) of actions, e.g. [{\"kind\":\"navigate\",\"url\":\"https://example.com\"},{\"kind\":\"wait\",\"query\":\"Sign in\"},{\"kind\":\"type\",\"query\":\"Email\",\"text\":\"a@b.c\"},{\"kind\":\"click\",\"query\":\"Login\"}]"),
    stopOnError: z.boolean().optional().describe("Stop at the first failing action. Default: true"),
  },
  null,
  async ({ actions: actionsStr, stopOnError }) => {
    let actions: unknown;
    try { actions = parseArray(actionsStr, "actions"); } catch (e: any) { return text(`Error: ${e.message}`); }
    let steps: Step[];
    try { steps = validateSteps(actions); } catch (e: any) { return text(`Error: ${e.message}`); }
    const result = await runScript(steps, { stopOnError, resolveSecrets: resolveSecretPlaceholders });
    return text(renderScriptResult(result));
  },
);

// ══════════════════════════════════════════════════════════════════
// ANTI-BOT / CAPTCHA
// ══════════════════════════════════════════════════════════════════

tool(
  "rover_fingerprint_spoof",
  "Do NOT use on real accounts. Explains why fingerprint spoofing is OFF and changes nothing (default): Rover's real Brave/Chrome profile is already consistent, and navigator/canvas/WebGL patches are known tamper signatures that make PerimeterX/Cloudflare/DataDome detection MORE likely. For stealth use human timing (automatic) or rover_mode input=os. force=true installs the legacy patches for throwaway testing only. Pro tool.",
  {
    force: z.boolean().optional().describe("true = actually inject the legacy patches (raises detection risk; testing only). Default: false (advice only, no change)"),
  },
  null,
  async ({ force }) => text(await pw.playwrightFingerprint(!!force)),
);

tool(
  "captcha_solve",
  "Solve a CAPTCHA on the active tab through the 2captcha API (~$1 per 1000 solves; needs CAPTCHA_API_KEY) and inject the token. Use it only when the user has opted into paid solving and the page shows hCaptcha / reCAPTCHA v2-v3 / Cloudflare Turnstile; it does NOT handle PerimeterX Press&Hold (see rover_press_hold) or Cloudflare 'checking your browser' pages — for those stop and ask the user. Auto-detects type and site key from the page when omitted. Returns the CAPTCHA type, solve time and cost.",
  {
    type: z.enum(["hcaptcha", "recaptcha_v2", "recaptcha_v3", "turnstile", "image", "auto"]).optional().describe("hcaptcha | recaptcha_v2 | recaptcha_v3 | turnstile | image | auto (default: detect from the page)"),
    siteKey: z.string().optional().describe("CAPTCHA site key (auto-detected from the page if omitted)"),
    action: z.string().optional().describe("reCAPTCHA v3 action name (e.g. 'login')"),
    imageBase64: z.string().optional().describe("Base64 image for type=image CAPTCHAs"),
  },
  null,
  async ({ type, siteKey, action, imageBase64 }) => {
    if (!hasCaptchaKey()) return text("Error: CAPTCHA_API_KEY env var is not set — add a 2captcha key to the server environment, or ask the user to solve the CAPTCHA in the browser window.");
    let captchaType = type === "auto" || !type ? undefined : type;
    let captchaSiteKey = siteKey;
    let pageUrl = "unknown";
    if (!captchaType || !captchaSiteKey) {
      try {
        const pageData = await pw.playwrightRead(5000);
        pageUrl = pageData.url;
        const detected = detectCaptchaFromScan(pageData.text || "", pageUrl);
        if (detected) { captchaType = captchaType || detected.type as any; captchaSiteKey = captchaSiteKey || detected.siteKey; }
      } catch {}
    }
    if (!captchaType) return text("No CAPTCHA detected on the active tab. Pass type (and siteKey) explicitly, or rover_page to check for a non-CAPTCHA challenge.");
    const solution = await solveCaptcha({ type: captchaType as any, siteKey: captchaSiteKey, pageUrl, action, imageBase64 });
    await pw.playwrightEval(getInjectionScript(solution));
    return text(`✓ ${solution.type} solved in ${solution.solveTime}ms\nCost: ~$${solution.cost}`);
  },
);

// ══════════════════════════════════════════════════════════════════
// CREDENTIALS — vault / totp
// ══════════════════════════════════════════════════════════════════

tool(
  "vault",
  "Store and manage secrets (macOS Keychain / AES-256-GCM file) for use as {{ALIAS}} placeholders in rover_type, rover_fill_form and flows — values are substituted server-side and NEVER logged or echoed. Use 'list' to see available aliases before a login, 'set' when the user gives you a credential, 'check' to confirm one exists. Aliases are upper-cased. For 2FA secrets use totp instead. Returns alias names only, never values.",
  {
    action: z.enum(["set", "list", "delete", "check"]).describe("set | list | delete | check"),
    alias: z.string().optional().describe("Alias name, e.g. FIVERR_PW (upper-cased). Required for set/delete/check"),
    value: z.string().optional().describe("The secret value. Required for set"),
  },
  null,
  async ({ action, alias, value }) => {
    switch (action) {
      case "set": {
        if (!alias || !value) return text("Error: alias and value required for set");
        await vaultSet(alias, value);
        return text(`✓ Stored "${alias.toUpperCase()}" — use {{${alias.toUpperCase()}}} in rover_type / rover_fill_form / flows`);
      }
      case "list": {
        const keys = await vaultList();
        if (!keys.length) return text("Vault is empty. Store a secret with vault(action=\"set\", alias, value).");
        return text(`Vault (${keys.length}):\n${keys.map(k => `  • ${k}`).join("\n")}`);
      }
      case "delete": {
        if (!alias) return text("Error: alias required for delete");
        const deleted = await vaultDelete(alias);
        return text(deleted ? `✓ Deleted "${alias}"` : `"${alias}" not found (vault list shows the stored aliases)`);
      }
      case "check": {
        if (!alias) return text("Error: alias required for check");
        const val = await vaultGet(alias);
        return text(val ? `✓ "${alias.toUpperCase()}" exists` : `✗ "${alias.toUpperCase()}" not found`);
      }
    }
  },
);

tool(
  "totp",
  "Store a TOTP (authenticator-app) secret or generate the current 6-digit 2FA code from it. Use 'generate' when a login asks for an authenticator code, then rover_type the code immediately (valid ~30 s; safe=true waits for a fresh window when the current one is about to expire). Use vault for passwords. 'store' verifies the secret by generating once. The secret itself is never returned.",
  {
    action: z.enum(["store", "generate"]).describe("store | generate"),
    alias: z.string().describe("TOTP alias, e.g. FIVERR (upper-cased)"),
    secret: z.string().optional().describe("Base32 TOTP secret from the site's authenticator setup (for store)"),
    safe: z.boolean().optional().describe("generate: wait for a fresh 30 s window if the current code is about to expire. Default: true"),
  },
  null,
  async ({ action, alias, secret, safe }) => {
    switch (action) {
      case "store": {
        if (!secret) return text("Error: secret (base32) required for store");
        await storeTOTPSecret(alias, secret);
        const test = await generateTOTPFromVault(alias);
        return text(`✓ TOTP stored for "${alias.toUpperCase()}" (verified: ${test.validFor}s remaining)`);
      }
      case "generate": {
        const result = safe !== false ? await generateTOTPSafe(alias) : await generateTOTPFromVault(alias);
        return text(`${result.code}\n(valid for ${result.validFor}s — type it now with rover_type)`);
      }
    }
  },
  (msg) => `Error: ${msg}\n\nNext: totp(action="store", alias, secret) to register the secret; the alias must match exactly.`,
);

// ══════════════════════════════════════════════════════════════════
// LICENSE
// ══════════════════════════════════════════════════════════════════

tool(
  "rover_license",
  "Show the current Rover license tier (standalone / pro / free) and which Pro tools are gated (rover_auto, rover_hybrid, rover_click_text, rover_click_visual, rover_fingerprint_spoof, rover_batch, rover_network). Use it when a tool answers with a 🔒 message; it re-validates ROVER_LICENSE_KEY and refreshes the in-memory tier.",
  {},
  READ_ONLY,
  async () => {
    const license = await validateLicense(process.env.ROVER_LICENSE_KEY);
    currentTier = license.tier;
    const lines = [
      `Tier: ${license.tier.toUpperCase()}`,
      `Status: ${license.valid ? "✓ Active" : "✗ Inactive"}`,
      `Source: ${license.source}`,
      license.expiresAt ? `Expires: ${license.expiresAt}` : "",
      `Message: ${license.message}`,
      `Pro tools: ${[...PRO_TOOLS].join(", ")}`,
      "",
      license.tier === "free"
        ? "→ Get Pro ($9/mo): https://polar.sh/reejak\n  Set ROVER_LICENSE_KEY=your-key in your env"
        : "→ All Pro tools unlocked ✓",
    ].filter(Boolean);
    return text(lines.join("\n"));
  },
);

// ══════════════════════════════════════════════════════════════════
// OS-LEVEL TOOLS (native mouse/keyboard via Quartz) — LAST RESORT for
// web pages; the normal path is rover_click / rover_type over CDP.
// ══════════════════════════════════════════════════════════════════

async function guardKillSwitch(): Promise<void> {
  await os.ensureKillSwitch();
}

tool(
  "os_click",
  "Click at absolute screen coordinates with the real OS mouse (Quartz). Last resort on the click ladder: use it only when rover_click (CDP) and rover_click_visual both fail or for non-browser apps, and only with coordinates read from os_screenshot, rover_find_text or rover_ax_find — never guess. Moves the real cursor (the user loses the mouse). human=true uses a Bezier path with jitter and pauses. Returns the click position; follow with rover_page to see the effect.",
  {
    x: z.number().describe("X coordinate on screen (points, from os_screenshot / rover_find_text / rover_ax_find)"),
    y: z.number().describe("Y coordinate on screen"),
    button: z.enum(["left", "right"]).optional().describe("Mouse button: left (default) | right"),
    doubleClick: z.boolean().optional().describe("Double-click (non-human mode only). Default: false"),
    human: z.boolean().optional().describe("Bezier trajectory, micro-jitter and natural pauses. Default: false"),
  },
  null,
  async ({ x, y, button, doubleClick, human }) => {
    await guardKillSwitch();
    if (human) return text(await os.mouseClickHuman(x, y, button ?? "left"));
    return text(await os.mouseClick(x, y, button ?? "left", doubleClick ?? false));
  },
  (msg) => `Error: ${msg}\n\nNext: os_kill_switch check (the user may have taken control), or use rover_click with a rover_scan id for web pages.`,
);

tool(
  "os_move",
  "Move the real mouse cursor to absolute screen coordinates without clicking (e.g. to reveal a hover menu in a native app or park the cursor). Use rover_hover for web pages. Returns the new position.",
  { x: z.number().describe("X coordinate on screen"), y: z.number().describe("Y coordinate on screen") },
  null,
  async ({ x, y }) => text(await os.mouseMove(x, y)),
);

tool(
  "os_type",
  "Type text with the real OS keyboard into whatever has focus. Last resort for web pages (use rover_type; it verifies the value) — use os_type for native apps or when CDP input is proven to be ignored; focus the field first (os_click / rover_click). human=true types char-by-char with variable speed. Text is not echoed back.",
  {
    text: z.string().describe("Text to type into the focused control"),
    human: z.boolean().optional().describe("Human-like typing with variable per-character delay. Default: false"),
  },
  null,
  async ({ text: value, human }) => {
    await guardKillSwitch();
    return text(await os.keyboardType(value, human ?? false));
  },
  (msg) => `Error: ${msg}\n\nNext: os_kill_switch check, or rover_type with a rover_scan id for web pages.`,
);

tool(
  "os_key",
  "Press a key or shortcut at OS level (goes to the frontmost app). Use it for system/app shortcuts such as Cmd+Tab, Cmd+S in a native app or Escape on a native dialog; for keys inside a web page use rover_keyboard (works in the background and reports page state). Modifiers: Cmd, Ctrl, Alt/Option, Shift.",
  { key: z.string().describe("Key or shortcut, e.g. 'Enter', 'Tab', 'Cmd+A', 'Ctrl+V', 'Escape', 'Shift+Tab'") },
  null,
  async ({ key }) => {
    await guardKillSwitch();
    return text(await os.keyboardPress(key));
  },
);

tool(
  "os_screenshot",
  "Take a screenshot and return it as an image. browser=true (recommended for web) captures the ACTIVE TAB via CDP as JPEG — exact page pixels, no window chrome, works in the background; fullPage=true captures the whole scrollable page. Default mode captures the browser window at OS level; fullScreen=true the entire screen; x/y/w/h a screen region (OS-level, PNG). Use it to visually verify layout or when text tools are not enough; prefer rover_scan/rover_read for reasoning about content — they are cheaper.",
  {
    x: z.number().optional().describe("Region X in screen points (OS-level; needs x, y, w, h together)"),
    y: z.number().optional().describe("Region Y"),
    w: z.number().optional().describe("Region width"),
    h: z.number().optional().describe("Region height"),
    fullScreen: z.boolean().optional().describe("OS-level capture of the entire screen. Default: false (browser window only)"),
    browser: z.boolean().optional().describe("Use a CDP screenshot of the active tab instead of the OS capture. Default: false"),
    fullPage: z.boolean().optional().describe("browser=true only: capture the full scrollable page instead of the viewport. Default: false"),
  },
  READ_ONLY,
  async ({ x, y, w, h, fullScreen, browser: useBrowser, fullPage }) => {
    if (useBrowser) {
      try {
        const shot = await pw.playwrightScreenshot({ fullPage });
        return {
          content: [
            { type: "image", data: shot.base64, mimeType: "image/jpeg" },
            { type: "text", text: `Screenshot of: ${shot.url}` },
          ],
        };
      } catch (e: any) {
        const msg = pw.cleanError(e);
        return text(`CDP screenshot error: ${msg}${connectionHint(msg)}\n\nNext: retry without browser=true for an OS-level capture.`);
      }
    }
    const region = (x !== undefined && y !== undefined && w !== undefined && h !== undefined)
      ? { x, y, w, h }
      : undefined;
    const result = await os.takeScreenshot(region, fullScreen ?? false);
    return {
      content: [
        { type: "image", data: result.base64, mimeType: "image/png" },
        { type: "text", text: `Screenshot saved: ${result.path}` },
      ],
    };
  },
  (msg) => `Error: ${msg}\n\nNext: os_screenshot browser=true (CDP capture needs no screen-recording permission), or grant Screen Recording to the terminal.`,
);

tool(
  "os_mouse_position",
  "Return the current position of the real mouse cursor in screen coordinates. Use it to sanity-check coordinates before os_click or to detect that the user moved the mouse (see also os_kill_switch).",
  {},
  READ_ONLY,
  async () => {
    const pos = await os.getMousePosition();
    return text(`Mouse at (${pos.x}, ${pos.y})`);
  },
);

tool(
  "os_frontmost_app",
  "Return the currently focused application (name, window title, bundle id). Use it before os_key/os_type to make sure keystrokes will land in the intended app, or to check whether the browser is in front.",
  {},
  READ_ONLY,
  async () => text(JSON.stringify(await os.getFrontmostApp())),
);

tool(
  "os_activate_app",
  "Bring an application window to the front (macOS). Use it before os_click/os_type/os_key so input reaches the right app; rover_* CDP tools do NOT need the browser in front. Returns the activation result.",
  { name: z.string().describe("Application name, e.g. 'Brave Browser', 'Google Chrome', 'Safari', 'Terminal'") },
  null,
  async ({ name }) => text(await os.activateApp(name)),
);

tool(
  "os_browser_bounds",
  "Return the browser window's screen position and size (x, y, width, height). Use it to convert page coordinates to screen coordinates for os_click, or to take a region os_screenshot of the window.",
  {},
  READ_ONLY,
  async () => text(JSON.stringify(await os.getBrowserWindowBounds(), null, 2)),
);

tool(
  "os_fullscreen",
  "Put the browser window into macOS fullscreen or take it out. Use it for demos/recordings; not needed for any rover_* tool. Returns the new state.",
  { enable: z.boolean().describe("true = enter fullscreen, false = exit fullscreen") },
  null,
  async ({ enable }) => text(await os.setBrowserFullscreen(enable)),
);

tool(
  "os_kill_switch",
  "User-interrupt guard for OS-level input (os_click/os_type/os_key/ml click): while active, a real mouse move or Escape by the user marks control as taken and those tools refuse to run. Use 'start' before a sequence of OS-level actions, 'check' when an os_* tool errors, 'stop' when done. Not needed for rover_* CDP tools.",
  { action: z.enum(["start", "stop", "check"]).describe("start | stop | check") },
  null,
  async ({ action }) => {
    switch (action) {
      case "start":
        os.resetKillSwitch();
        os.startKillSwitch();
        return text("Mouse-interrupt active — os_* tools stop if the user moves the mouse or presses Escape.");
      case "stop":
        os.stopKillSwitch();
        os.resetKillSwitch();
        return text("Mouse-interrupt stopped.");
      case "check": {
        const active = os.isKillSwitchActive();
        return text(active ? "USER TOOK CONTROL — stop all OS-level actions and ask before continuing." : "OS control still authorized.");
      }
    }
  },
);

tool(
  "clipboard",
  "Read or write the system clipboard. Use 'write' + rover_keyboard 'Meta+v' to paste long text into editors that throttle typing, or 'read' to pick up something the user copied. Returns the clipboard text (read) or the number of characters written.",
  {
    action: z.enum(["read", "write"]).describe("read | write"),
    text: z.string().optional().describe("Text to put on the clipboard (for write)"),
  },
  null,
  async ({ action, text: value }) => {
    switch (action) {
      case "read": {
        const content = await os.clipboardRead();
        return text(content || "(empty)");
      }
      case "write": {
        if (!value) return text("Error: text required for write");
        await os.clipboardWrite(value);
        return text(`✓ Copied (${value.length} chars)`);
      }
    }
  },
);

// ── Safe subprocess helper for the embedded Python (Vision OCR / AX) scripts ──
// The script is written to a private mkdtemp dir and run with execFile (argv array,
// no shell) so caller text — query, app name — can never be interpreted by a shell.
async function runPyScript(script: string, args: string[], timeoutMs = 10_000): Promise<any> {
  const { execFile } = await import("child_process");
  const { mkdtemp, writeFile, rm } = await import("fs/promises");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  const dir = await mkdtemp(join(tmpdir(), "rover-py-"));
  const file = join(dir, "script.py");
  try {
    await writeFile(file, script, { mode: 0o600 });
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile("python3", [file, ...args.map(a => String(a))], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, ROVER_TMP: dir } },
        (err, out, errOut) => {
          if (err) reject(new Error(`${err.message}${errOut ? ` — ${String(errOut).trim().split("\n").slice(-2).join(" ")}` : ""}`));
          else resolve(String(out));
        });
    });
    return JSON.parse(stdout.trim());
  } finally {
    rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ══════════════════════════════════════════════════════════════════
// OCR SCREEN SEARCH — macOS Vision framework, 0 tokens, instant
// ══════════════════════════════════════════════════════════════════

const OCR_SCRIPT = `
import sys, json, time, subprocess, os
import Vision, Quartz
from Foundation import NSData

# Screenshot (into the per-call private temp dir)
shot = os.path.join(os.environ.get('ROVER_TMP') or os.path.dirname(os.path.abspath(__file__)), 'ocr.png')
subprocess.run(['/usr/sbin/screencapture', '-x', shot], check=True)

d = Quartz.CGMainDisplayID()
b = Quartz.CGDisplayBounds(d)
sw, sh = int(b.size.width), int(b.size.height)

img_data = NSData.dataWithContentsOfFile_(shot)
img = Quartz.CGImageCreateWithPNGDataProvider(
    Quartz.CGDataProviderCreateWithCFData(img_data), None, False, Quartz.kCGRenderingIntentDefault
)

results = []
done = [False]
def handler(req, err):
    if err: done[0]=True; return
    for obs in (req.results() or []):
        cands = obs.topCandidates_(1)
        if not cands: continue
        c = cands[0]
        if c.confidence() < 0.2: continue
        box = obs.boundingBox()
        x = int((box.origin.x + box.size.width/2) * sw)
        y = int((1 - box.origin.y - box.size.height/2) * sh)
        results.append({'text': c.string(), 'x': x, 'y': y, 'conf': round(float(c.confidence()),2)})
    done[0]=True

req = Vision.VNRecognizeTextRequest.alloc().initWithCompletionHandler_(handler)
req.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelAccurate)
req.setUsesLanguageCorrection_(True)
h = Vision.VNImageRequestHandler.alloc().initWithCGImage_options_(img, {})
h.performRequests_error_([req], None)
for _ in range(100):
    if done[0]: break
    time.sleep(0.05)

query = sys.argv[1] if len(sys.argv) > 1 else ''
if query:
    import difflib
    ql = query.lower().strip()
    # 1. Exact full match
    exact_full = [r for r in results if r['text'].lower().strip() == ql]
    if exact_full:
        best = max(exact_full, key=lambda r: r['conf'])
    else:
        # 2. Query is substring of result (e.g. "Sign in" in "Sign in →")
        sub_q = [r for r in results if ql in r['text'].lower()]
        # 3. Result is substring of query (e.g. result "Get Pro" in query "Get Pro Button")
        sub_r = [r for r in results if r['text'].lower() in ql]
        candidates = sub_q or sub_r
        if candidates:
            best = max(candidates, key=lambda r: (r['conf'], -abs(len(r['text'])-len(query))))
        else:
            # 4. Fuzzy last resort — require high similarity
            scored = [(difflib.SequenceMatcher(None, ql, r['text'].lower()).ratio(), r) for r in results]
            scored.sort(reverse=True)
            best = scored[0][1] if scored and scored[0][0] >= 0.6 else None
    print(json.dumps({'match': best, 'all': results}))
else:
    print(json.dumps({'match': None, 'all': results}))
`;

const OCR_REQUIREMENTS = "Needs python3 with pyobjc (Vision/Quartz) and Screen Recording permission for the terminal.";

tool(
  "rover_find_text",
  "OCR the whole screen with the macOS Vision framework and return screen coordinates of text (best fuzzy match for query + up to 30 regions). Use it to get coordinates for os_click in NATIVE apps or when the browser page is not reachable over CDP; for web pages use rover_find / rover_scan (exact, no OCR). Free and local (~0.5 s, no API call). Read-only.",
  {
    query: z.string().optional().describe("Text to search for (exact → substring → fuzzy match). Omit to list all recognized text"),
  },
  READ_ONLY,
  async ({ query }) => {
    const data = await runPyScript(OCR_SCRIPT, query ? [query] : []);
    const lines: string[] = [];
    if (query && data.match) {
      lines.push(`Best match for "${query}": "${data.match.text}" at (${data.match.x}, ${data.match.y}) conf=${data.match.conf}`);
    } else if (query) {
      lines.push(`No OCR match for "${query}".`);
    }
    lines.push(`\nAll text found (${data.all.length} regions):`);
    for (const r of (data.all as any[]).slice(0, 30)) {
      lines.push(`  [${String(r.x).padStart(4)}, ${String(r.y).padStart(4)}] ${r.text}`);
    }
    return text(lines.join("\n"));
  },
  (msg) => `OCR error: ${msg}. ${OCR_REQUIREMENTS} For web pages prefer rover_find / rover_scan (no OCR needed).`,
);

tool(
  "rover_click_text",
  "OCR the screen (macOS Vision) for a text label and click it with a smooth real-mouse move. Use it for NATIVE macOS apps or system dialogs that have visible text; for web pages use rover_click (CDP, verified) — this tool cannot see the DOM, moves the user's cursor and has no readback. If the text is an icon without a label use rover_ax_click. Free and local. Returns the matched text, confidence and click position. Pro tool.",
  {
    query: z.string().describe("Visible text to find and click (exact → substring → fuzzy)"),
    confidence: z.number().optional().describe("Minimum OCR confidence 0–1 for the match. Default: 0.3"),
  },
  null,
  async ({ query, confidence = 0.3 }) => {
    const data = await runPyScript(OCR_SCRIPT, [query]);
    const match = data.match;
    if (!match || match.conf < confidence) {
      const candidates = (data.all as any[]).slice(0, 10).map((r: any) => `"${r.text}" at (${r.x},${r.y})`).join(", ");
      return text(`Text "${query}" not found (best match: ${match ? `"${match.text}" conf=${match.conf}` : "none"}). Visible text: ${candidates}\n\nNext: rover_ax_find for icon-only controls, or rover_click with a rover_scan id on web pages.`);
    }
    const { x, y } = match;
    await guardKillSwitch();
    await os.mouseMove(x, y, true);
    await os.mouseClick(x, y, "left", false);
    return text(`Clicked "${match.text}" at (${x}, ${y}) [conf=${match.conf}]`);
  },
  (msg) => `Error: ${msg}. ${OCR_REQUIREMENTS} For web pages prefer rover_click with a query or a rover_scan id.`,
);

// ══════════════════════════════════════════════════════════════════
// ACCESSIBILITY API — macOS AXUIElement tree walk
// ══════════════════════════════════════════════════════════════════

const AX_SCRIPT = `
import sys, json
import ApplicationServices as AS
import AppKit

def get_attr(el, attr):
    err, val = AS.AXUIElementCopyAttributeValue(el, attr, None)
    return val if err == 0 else None

def get_frame(el):
    pos = get_attr(el, 'AXPosition')
    size = get_attr(el, 'AXSize')
    if pos is None or size is None:
        return None
    ok1, pt = AS.AXValueGetValue(pos, AS.kAXValueCGPointType, None)
    ok2, sz = AS.AXValueGetValue(size, AS.kAXValueCGSizeType, None)
    if ok1 and ok2 and sz.width > 0 and sz.height > 0:
        return int(pt.x), int(pt.y), int(sz.width), int(sz.height)
    return None

CLICKABLE = {
    'AXButton','AXLink','AXMenuItem','AXMenuBarItem','AXCheckBox',
    'AXRadioButton','AXTab','AXPopUpButton','AXComboBox',
    'AXTextField','AXTextArea','AXCell','AXImage','AXStaticText'
}

def best_label(el):
    for attr in ('AXLabel','AXDescription','AXTitle','AXHelp','AXValue','AXPlaceholderValue'):
        v = get_attr(el, attr)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return None

def walk(el, results, seen, depth=0):
    if depth > 14:
        return
    role = get_attr(el, 'AXRole') or ''
    label = best_label(el)
    if role in CLICKABLE and label:
        f = get_frame(el)
        if f:
            cx, cy = f[0] + f[2]//2, f[1] + f[3]//2
            key = (cx, cy, label[:30])
            if key not in seen:
                seen.add(key)
                results.append({
                    'role': role[2:] if role.startswith('AX') else role,
                    'label': label[:80],
                    'cx': cx, 'cy': cy
                })
    children = get_attr(el, 'AXChildren')
    if children:
        for c in children:
            walk(c, results, seen, depth+1)

# Resolve target app
app_name = sys.argv[1] if len(sys.argv) > 1 else ''
query = sys.argv[2] if len(sys.argv) > 2 else ''

running = AppKit.NSWorkspace.sharedWorkspace().runningApplications()
if app_name:
    target = next((a for a in running if app_name.lower() in (a.localizedName() or '').lower()), None)
    if not target:
        print(json.dumps({'error': f'App "{app_name}" not found', 'running': [a.localizedName() for a in running if a.activationPolicy() == 0]}))
        sys.exit(0)
else:
    target = AppKit.NSWorkspace.sharedWorkspace().frontmostApplication()

ax = AS.AXUIElementCreateApplication(target.processIdentifier())
results = []
walk(ax, results, set())

if query:
    import difflib
    ql = query.lower().strip()
    exact = [r for r in results if r['label'].lower() == ql]
    sub = [r for r in results if ql in r['label'].lower()]
    scored = sorted([(difflib.SequenceMatcher(None, ql, r['label'].lower()).ratio(), r) for r in results], reverse=True)
    best = (exact or sub or ([scored[0][1]] if scored and scored[0][0] >= 0.5 else [None]))[0]
    print(json.dumps({'app': target.localizedName(), 'match': best, 'all': results}))
else:
    print(json.dumps({'app': target.localizedName(), 'match': None, 'all': results}))
`;

const AX_REQUIREMENTS = "Needs python3 with pyobjc and Accessibility permission for the terminal.";

tool(
  "rover_ax_find",
  "List the clickable UI elements of a macOS app via the Accessibility API — role, label and screen coordinates for buttons, links, menus, inputs, including icon-only buttons that have no visible text (they carry an AXLabel such as 'Settings', 'Close'). Use it for NATIVE apps (Finder, Xcode, Figma, Slack, system dialogs) when rover_find_text (OCR) cannot see the control; for web pages use rover_scan. Free, local, read-only.",
  {
    app: z.string().optional().describe("App name to inspect (substring match, e.g. 'Finder'). Default: frontmost app"),
    query: z.string().optional().describe("Return the best match for this label first (exact → substring → fuzzy)"),
  },
  READ_ONLY,
  async ({ app, query }) => {
    const data = await runPyScript(AX_SCRIPT, [app || "", query || ""]);
    if (data.error) return text(`Error: ${data.error}\nRunning apps: ${data.running?.join(", ")}`);
    const lines: string[] = [`App: ${data.app} — ${data.all.length} elements found`];
    if (query && data.match) {
      lines.push(`\nBest match for "${query}": [${data.match.role}] "${data.match.label}" at (${data.match.cx}, ${data.match.cy})`);
    }
    lines.push("\nAll elements:");
    for (const r of (data.all as any[])) {
      lines.push(`  [${r.role.padEnd(12)}] ${r.label.padEnd(40)} (${r.cx}, ${r.cy})`);
    }
    return text(lines.join("\n"));
  },
  (msg) => `Error: ${msg}. ${AX_REQUIREMENTS}`,
);

tool(
  "rover_ax_click",
  "Find a control in a macOS app by its accessibility label (AXLabel/AXTitle/AXDescription) and click it with a smooth real-mouse move. Use it for NATIVE apps and icon-only buttons that OCR (rover_click_text) cannot read; for web pages use rover_click (CDP, verified readback, no cursor takeover). Free and local. Returns the role, label and click position.",
  {
    query: z.string().describe("Accessibility label of the element to click (exact → substring → fuzzy)"),
    app: z.string().optional().describe("App name to target (substring match). Default: frontmost app"),
  },
  null,
  async ({ query, app }) => {
    const data = await runPyScript(AX_SCRIPT, [app || "", query]);
    if (data.error) return text(`Error: ${data.error}\n\nNext: os_frontmost_app to see which app is in front, or pass app explicitly.`);
    const match = data.match;
    if (!match) {
      const nearby = (data.all as any[]).slice(0, 8).map((r: any) => `"${r.label}"`).join(", ");
      return text(`Element "${query}" not found in ${data.app}. Available: ${nearby}\n\nNext: rover_ax_find to list every label, then retry with an exact one.`);
    }
    await guardKillSwitch();
    await os.mouseMove(match.cx, match.cy, true);
    await os.mouseClick(match.cx, match.cy, "left", false);
    return text(`Clicked [${match.role}] "${match.label}" at (${match.cx}, ${match.cy}) in ${data.app}`);
  },
  (msg) => `Error: ${msg}. ${AX_REQUIREMENTS} For web pages prefer rover_click with a query or a rover_scan id.`,
);

// ══════════════════════════════════════════════════════════════════
// VISUAL MODE — real mouse/keyboard driven by CDP coordinates
// ══════════════════════════════════════════════════════════════════

tool(
  "rover_click_visual",
  "Click a web element with the REAL mouse: CDP resolves the element's screen position (auto-scrolls into view), then the OS cursor glides there on a Bezier curve and clicks. Use it ONLY when rover_click (even with human=true) is ignored by the site's bot protection, or for demo recordings where the cursor must visibly move; it brings the browser to the front and takes over the user's mouse, so it is never the first choice. Target by rover_scan id (preferred) or text query. Returns the screen coordinates and element size; follow with rover_page for the effect. Pro tool.",
  {
    id: z.number().optional().describe("Element ID from rover_scan or rover_find (preferred)"),
    query: z.string().optional().describe("Text to find the element (role name, label, visible text)"),
  },
  null,
  async ({ id, query }) => {
    if (id === undefined && !query) return text("Error: provide id (from rover_scan/rover_find) or query");
    // Step 1: bring the browser to the front so the click lands on it
    await os.activateApp("Brave Browser").catch(() => os.activateApp("Google Chrome").catch(() => {}));
    await new Promise(r => setTimeout(r, 300));
    // Step 2: element + exact screen coordinates via CDP (auto-scrolls into view)
    const coords = await pw.getElementCoords({ id, query });
    // Step 3: smooth Bezier mouse move + click at OS level (no kill switch in visual mode)
    await os.mouseClickHuman(coords.screenX, coords.screenY);
    return text(`Visual click at (${coords.screenX}, ${coords.screenY}) — element: ${query || `#${id}`} (${coords.width}x${coords.height}px)`);
  },
  (msg, { query }) => targetHint(msg, query),
);

tool(
  "rover_type_visual",
  "Type into a web field with the REAL keyboard: CDP locates the field, the OS cursor moves there and clicks, the field is cleared (Cmd+A, Backspace) and the text is typed char-by-char with human timing. Use it ONLY when rover_type (even with human=true) does not stick because the site filters synthetic input; it brings the browser to the front and takes over mouse and keyboard, and there is no value readback — verify with rover_form_audit afterwards. Target by rover_scan id (preferred) or query.",
  {
    id: z.number().optional().describe("Element ID from rover_scan, rover_find or rover_form_audit (preferred)"),
    query: z.string().optional().describe("Label, placeholder or nearby text of the field"),
    text: z.string().describe("Text to type (not echoed back in full)"),
  },
  null,
  async ({ id, query, text: value }) => {
    if (id === undefined && !query) return text("Error: provide id (from rover_scan/rover_form_audit) or query");
    // Step 1: bring the browser to the front
    await os.activateApp("Brave Browser").catch(() => os.activateApp("Google Chrome").catch(() => {}));
    await new Promise(r => setTimeout(r, 300));
    // Step 2: click the field visually — exact screen coords from CDP (auto-scrolls)
    const coords = await pw.getElementCoords({ id, query });
    await guardKillSwitch();
    await os.mouseClickHuman(coords.screenX, coords.screenY);
    // Step 3: clear field
    await os.keyboardPress("cmd+a");
    await new Promise(r => setTimeout(r, 100));
    await os.keyboardPress("backspace");
    await new Promise(r => setTimeout(r, 200));
    // Step 4: type with human timing
    await os.keyboardType(value, true);
    return text(`Visual typed ${value.length} chars into ${query || `#${id}`} — verify with rover_form_audit`);
  },
  (msg, { query }) => targetHint(msg, query, "rover_form_audit to see all fields, "),
);

// ══════════════════════════════════════════════════════════════════
// VISION LOOP — Screenshot → Claude Vision → OS Click → Repeat (LAST RESORT)
// ══════════════════════════════════════════════════════════════════

const VISION_KEY_NOTE = "Requires ANTHROPIC_API_KEY (an Anthropic API key 'sk-ant-api…'); a Claude Code OAuth token (sk-ant-oat…) is NOT valid and is not read.";

function visionKeyError(toolName: string): string | null {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return `Error: ANTHROPIC_API_KEY is not set — ${toolName} cannot run. ${VISION_KEY_NOTE}\n\nNext: for web pages use rover_scan + rover_click/rover_type (no key needed); for native apps rover_click_text / rover_ax_click.`;
  if (/^sk-ant-oat/i.test(key)) return `Error: ANTHROPIC_API_KEY looks like a Claude Code OAuth token (sk-ant-oat…), which the Anthropic API rejects. ${VISION_KEY_NOTE}\n\nNext: set a real API key, or use rover_scan + rover_click/rover_type instead.`;
  return null;
}

tool(
  "rover_auto",
  "LAST RESORT: autonomous screenshot → Claude Vision → OS click loop that tries to complete a plain-language task. Slow (3–10 s per step), costs API tokens on every step, less accurate than CDP, and takes over the user's mouse. Use it ONLY for a native desktop app whose controls have no text and no accessibility label (so rover_click_text and rover_ax_click both fail). NEVER use it for web pages — rover_scan + rover_click/rover_type/rover_fill_form are faster, free and verified. " + VISION_KEY_NOTE + " Returns success/failure, the steps taken and the reason it stopped. Pro tool.",
  {
    task: z.string().describe("Plain-language description of what to do (one concrete goal)"),
    maxSteps: z.number().optional().describe("Max screenshot→action steps before giving up. Default: 20"),
    credentials: z.string().optional().describe("JSON object of credentials the loop may type, e.g. '{\"username\":\"…\",\"password\":\"{{ALIAS}}\"}' (never echoed)"),
    region: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional().describe("Capture only this screen region {x, y, w, h} instead of the whole screen"),
    verbose: z.boolean().optional().describe("Log each step to the server's stderr. Default: false"),
  },
  null,
  async ({ task, maxSteps, credentials: credentialsStr, region, verbose }) => {
    const keyErr = visionKeyError("rover_auto");
    if (keyErr) return text(keyErr);
    let credentials: Record<string, string> | undefined;
    if (credentialsStr) {
      try { credentials = JSON.parse(credentialsStr); } catch { return text("Error: credentials must be a valid JSON object string, e.g. '{\"username\":\"me\"}'"); }
    }

    // Inject DOM context via CDP
    let domContext: string | undefined;
    try {
      domContext = await pw.ariaSnapshot();
    } catch {}

    const result = await runVisionLoop({
      task,
      maxSteps: maxSteps ?? 20,
      screenshotRegion: region,
      verbose: verbose ?? false,
      credentials,
      domContext,
    });

    const lines = [
      result.success ? "✓ Task completed" : "✗ Task failed",
      `Steps used: ${result.steps}`,
      `Reason: ${result.finalReason}`,
      "",
      "Actions taken:",
      ...result.actions.map((a, i) => {
        const coords = (a.x !== undefined && a.y !== undefined) ? ` at (${a.x}, ${a.y})` : "";
        const val = a.text ? ` "${a.text}"` : a.key ? ` [${a.key}]` : "";
        return `  ${i + 1}. ${a.action}${coords}${val} — ${a.reason}`;
      }),
    ];
    return text(lines.join("\n"));
  },
);

tool(
  "rover_hybrid",
  "LAST RESORT variant of rover_auto: if domQuery is given it first tries a normal CDP rover_click on it, and only when that fails (or when no domQuery is given at all) it falls back to the vision loop (screenshot → Claude → OS click; slow, paid, mouse takeover). Prefer rover_click + rover_find on web pages — this only saves a call when you already expect the CDP path to fail. " + VISION_KEY_NOTE + " Returns which method succeeded, the step count and the reason. Pro tool.",
  {
    task: z.string().describe("Plain-language task for the vision fallback"),
    domQuery: z.string().optional().describe("Element text/label to try first with a CDP click (rover_click semantics). Omit = straight to the vision loop"),
    maxSteps: z.number().optional().describe("Max vision-loop steps if the CDP click fails. Default: 15"),
  },
  null,
  async ({ task, domQuery, maxSteps }) => {
    let domResult: string | undefined;
    if (domQuery) {
      try {
        domResult = await pw.playwrightClick({ query: domQuery });
      } catch (e: any) {
        domResult = `Error: ${pw.cleanError(e)}`;
      }
    }
    if (!domResult || domResult.startsWith("Error")) {
      const keyErr = visionKeyError("rover_hybrid");
      if (keyErr) return text(domResult ? `CDP result: ${domResult}\n\nVision fallback unavailable — ${keyErr}` : keyErr);
    }
    const result = await hybridRun({ task, domResult, maxSteps: maxSteps ?? 15 });
    return text(`${result.success ? "✓ Done" : "✗ Failed"}\nMethod: ${result.steps === 1 && domResult ? "CDP" : "Vision loop"}\nSteps: ${result.steps}\nReason: ${result.finalReason}`);
  },
);

// ══════════════════════════════════════════════════════════════════
// ML TOOLS — Local click learning, 0$ forever
// ══════════════════════════════════════════════════════════════════

tool(
  "ml",
  "Local click-position memory: remembers where a labelled element was clicked (per screen size/URL) and replays the click at OS level. Use it only for native apps or kiosk-like screens you operate repeatedly where CDP is unavailable; for web pages rover_click is exact and needs no training. Actions: setup (detect screen, init model) · learn (record elementText at x,y) · click (predict + OS click, needs ≥ 15 % confidence) · stats · reset · sync (opt-in ClawBot shared model; checkBalance=true shows reward points). Returns the prediction confidence/source or model stats.",
  {
    action: z.enum(["setup", "click", "learn", "stats", "reset", "sync"]).describe("setup | click | learn | stats | reset | sync"),
    elementText: z.string().optional().describe("Label of the element (required for click/learn)"),
    x: z.number().optional().describe("Screen X of the click to learn (required for learn)"),
    y: z.number().optional().describe("Screen Y of the click to learn (required for learn)"),
    url: z.string().optional().describe("Page/app URL used as the pattern key. Default: 'unknown'"),
    elementType: z.string().optional().describe("Element type hint: button | input | link | …. Default: button"),
    success: z.boolean().optional().describe("learn: whether the recorded click worked. Default: true"),
    checkBalance: z.boolean().optional().describe("sync: only show the reward balance, do not upload. Default: false"),
  },
  null,
  async ({ action, elementText, x, y, url, elementType, success, checkBalance }) => {
    switch (action) {
      case "setup": {
        const screen = await detectScreen();
        return text(`Screen detected: ${screen.width}x${screen.height} @${screen.scaleFactor}x\nML model ready at ~/.rover-mcp/click-model.json`);
      }
      case "click": {
        if (!elementText) return text("Error: elementText required for click");
        await guardKillSwitch();
        const prediction = await predictClick(elementText, url || "unknown", elementType);
        if (!prediction.found || prediction.confidence < 0.15) {
          return text(`ML: No pattern found for "${elementText}" (confidence: ${prediction.confidence.toFixed(2)}). Next: ml learn with the real coordinates, or rover_click for web pages.`);
        }
        await os.mouseClick(prediction.x, prediction.y, "left", false);
        await learnClick({ url: url || "unknown", appName: "browser", elementType: elementType || "button", elementText, xNorm: prediction.xNorm ?? 0, yNorm: prediction.yNorm ?? 0, x: prediction.x, y: prediction.y, success: true }).catch(() => {});
        return text(`ML click at (${prediction.x}, ${prediction.y}) — confidence: ${(prediction.confidence * 100).toFixed(0)}% — source: ${prediction.source}`);
      }
      case "learn": {
        if (!elementText || x === undefined || y === undefined) return text("Error: elementText, x, y required for learn");
        await learnClick({ url: url || "unknown", appName: "browser", elementType: elementType || "button", elementText, xNorm: 0, yNorm: 0, x, y, success: success ?? true });
        return text(`Learned: "${elementText}" at (${x}, ${y})`);
      }
      case "stats": {
        const stats = await getModelStats();
        return text(JSON.stringify(stats, null, 2));
      }
      case "reset": {
        await resetModel();
        return text("ML model reset. All patterns cleared.");
      }
      case "sync": {
        if (checkBalance) {
          const balance = await clawbot.getRewardBalance();
          return text(`Rewards: ${balance.points} points\nWallet: ${balance.wallet || "not configured"}\nTier: ${balance.tier}`);
        }
        const stats = await getModelStats() as any;
        const result = await clawbot.syncMLData(stats.topPatterns || {});
        if (!result.synced) return text("ML sync not active. Set CLAWBOT_ML_SYNC=true and CLAWBOT_REWARD_WALLET=your_wallet_address");
        return text(`✓ Synced ${Object.keys(stats.topPatterns || {}).length} patterns\nPoints earned: ${result.pointsEarned || 0}`);
      }
    }
  },
);

// ══════════════════════════════════════════════════════════════════
// FLOW TOOLS — Record & replay full sequences
// ══════════════════════════════════════════════════════════════════

tool(
  "flow",
  "LEGACY flow recorder/replayer (v1 format: actions with type click/type/navigate/key/wait/sleep/if_visible/totp_fill…, stored in ~/.rover-mcp/flows). Prefer rover_script (action=save, then run by name) for new routines — it verifies every step and reports resumeFrom. Actions: record_start · record_stop name · save name actions · replay name [vars] · list · delete name.",
  {
    action: z.enum(["record_start", "record_stop", "save", "replay", "list", "delete"]).describe("record_start | record_stop | save | replay | list | delete"),
    name: z.string().optional().describe("Flow name (required for record_stop/save/replay/delete)"),
    description: z.string().optional().describe("What this flow does (stored with save/record_stop)"),
    actions: z.string().optional().describe("save: JSON array of FlowAction objects, e.g. '[{\"type\":\"navigate\",\"url\":\"https://…\"},{\"type\":\"type\",\"query\":\"Email\",\"text\":\"{{EMAIL}}\"},{\"type\":\"click\",\"query\":\"Continue\"}]'"),
    vars: z.string().optional().describe("replay: JSON object of {{VAR}} values, e.g. '{\"ORDER_ID\":\"123\"}' (vault aliases resolve automatically)"),
    human: z.boolean().optional().describe("replay: human-like timing and delays. Default: true"),
    stopOnError: z.boolean().optional().describe("replay: stop at the first failed step. Default: true"),
    resumeFromStep: z.number().optional().describe("replay: start at this 0-based step index (from a previous failure report)"),
  },
  null,
  async ({ action, name, description, actions: actionsStr, vars: varsStr, human, stopOnError, resumeFromStep }) => {
    switch (action) {
      case "record_start":
        // Inject recording script via CDP
        await pw.playwrightEval(`
          window.__roverRecording = [];
          document.addEventListener('click', e => {
            window.__roverRecording.push({type:'click', query: e.target.textContent?.trim().substring(0,50), timestamp: Date.now()});
          });
          document.addEventListener('input', e => {
            window.__roverRecording.push({type:'type', query: e.target.placeholder || e.target.name || '', text: e.target.value, timestamp: Date.now()});
          });
        `);
        return text("Recording started on the active tab (lost on navigation). Interact with the page, then call flow action=record_stop name=<name>");

      case "record_stop": {
        if (!name) return text("Error: name required for record_stop");
        const recorded = await pw.playwrightEval("JSON.stringify(window.__roverRecording || [])");
        const recordedActions = JSON.parse(recorded) as FlowAction[];
        if (!recordedActions.length) return text("No actions recorded (the recorder is lost on navigation — record one page at a time, or use flow save with explicit actions).");
        await saveFlow(name, recordedActions, "any", description);
        return text(`✓ Flow "${name}" saved — ${recordedActions.length} actions`);
      }

      case "save": {
        if (!name) return text("Error: name required for save");
        if (!actionsStr) return text("Error: actions (JSON array) required for save");
        let parsedActions: FlowAction[];
        try { parsedActions = JSON.parse(actionsStr); } catch { return text("Error: actions must be a valid JSON array"); }
        if (!Array.isArray(parsedActions)) return text("Error: actions must be a JSON array of {type, …} objects");
        const flowVars = extractFlowVariables(parsedActions);
        await saveFlow(name, parsedActions, "any", description);
        const lines = [`✓ Flow "${name}" saved — ${parsedActions.length} actions`];
        if (flowVars.length) lines.push(`Variables: ${flowVars.map(v => `{{${v}}}`).join(", ")}`);
        return text(lines.join("\n"));
      }

      case "replay": {
        if (!name) return text("Error: name required for replay");
        const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "_");
        const flow = await getFlow(id);
        if (!flow) return text(`Flow "${name}" not found. flow action=list shows the saved flows.`);
        let vars: Record<string, string> = {};
        if (varsStr) { try { vars = JSON.parse(varsStr); } catch { return text("Error: vars must be a valid JSON object"); } }
        const results: string[] = [`▶ Flow "${flow.name}" — ${flow.actions.length} actions`];
        const useHuman = human ?? true;
        const shouldStop = stopOnError ?? true;
        const startStep = resumeFromStep ?? 0;
        let success = true;
        let failedStep: number | undefined;
        for (let i = startStep; i < flow.actions.length; i++) {
          const ok = await executeFlowAction(flow.actions[i], vars, useHuman, results);
          if (!ok) { failedStep = i; if (shouldStop) { success = false; break; } }
        }
        await markFlowResult(id, success, failedStep);
        if (!success && failedStep !== undefined) {
          results.push(`\n✗ Flow failed at step ${failedStep + 1}`);
          results.push(`↻ Resume with: flow action=replay name="${name}" resumeFromStep=${failedStep}`);
        } else {
          results.push(`\n✓ Flow completed`);
        }
        return text(results.join("\n"));
      }

      case "list": {
        const flows = await listFlows();
        if (!flows.length) return text("No flows saved yet.");
        const lines = flows.map(f => `• ${f.id} — "${f.name}" (${f.actions.length} actions, ✓${f.successCount} ✗${f.failCount})`);
        return text(`Flows (${flows.length}):\n${lines.join("\n")}`);
      }

      case "delete": {
        if (!name) return text("Error: name required for delete");
        const deleted = await deleteFlow(name.toLowerCase().replace(/[^a-z0-9]+/g, "_"));
        return text(deleted ? `Deleted flow "${name}"` : `Flow "${name}" not found`);
      }
    }
  },
);

// ── Flow execution engine ──────────────────────────────────────────
async function executeFlowAction(
  action: FlowAction, vars: Record<string, string>, useHuman: boolean, results: string[], depth = 0
): Promise<boolean> {
  const indent = "  ".repeat(depth + 1);
  const sub = async (s?: string) => s ? secureSubstituteVars(s, vars) : s;

  if (useHuman && action.delayBefore) {
    const delay = Math.min(action.delayBefore, 2000);
    await new Promise(r => setTimeout(r, delay * 0.4 + Math.random() * delay * 0.3));
  }

  try {
    switch (action.type) {
      case "click": {
        const query = await sub(action.query);
        try {
          await pw.playwrightClick({ query, human: useHuman });
          results.push(`${indent}✓ Clicked "${query}"`);
        } catch {
          if (action.x !== undefined && action.y !== undefined) {
            await os.mouseClickHuman(action.x, action.y);
            results.push(`${indent}✓ OS click at (${action.x}, ${action.y}) [fallback]`);
          } else throw new Error("Click failed");
        }
        break;
      }
      case "type": {
        const resolvedText = await sub(action.text) || "";
        const query = await sub(action.query);
        const isSecret = /password|pass|secret|token|key/i.test(action.query || "");
        if (!query && !action.selector) throw new Error("type action needs a query (field label/placeholder) or selector");
        const typed = await pw.playwrightType(resolvedText, { query: query || undefined, selector: query ? undefined : action.selector, clear: true, human: useHuman });
        if (/MISMATCH/.test(typed)) throw new Error(`typing into "${query}" did not stick (${isSecret ? "value masked" : typed.split("MISMATCH")[1]?.trim().slice(0, 80)})`);
        results.push(`${indent}✓ Typed into "${query}"${isSecret ? " [secret]" : ""}`);
        break;
      }
      case "navigate": {
        const url = await sub(action.url);
        if (url) await pw.playwrightNavigate(url);
        results.push(`${indent}✓ Navigated to ${url}`);
        break;
      }
      case "key": {
        await pw.playwrightPress(action.key || "");
        results.push(`${indent}✓ Pressed ${action.key}`);
        break;
      }
      case "wait": {
        const waitQ = await sub(action.selector || action.query) || "";
        await pw.playwrightWait(waitQ, action.timeout ?? 10000);
        results.push(`${indent}✓ Waited for "${waitQ}"`);
        break;
      }
      case "sleep": {
        await new Promise(r => setTimeout(r, action.delayBefore ?? 1000));
        results.push(`${indent}✓ Slept ${action.delayBefore ?? 1000}ms`);
        break;
      }
      case "os_click": {
        if (action.x !== undefined && action.y !== undefined) {
          await os.mouseClickHuman(action.x, action.y);
          results.push(`${indent}✓ OS click at (${action.x}, ${action.y})`);
        }
        break;
      }
      case "os_type": {
        const resolvedText = await sub(action.text) || "";
        await os.keyboardType(resolvedText, useHuman);
        results.push(`${indent}✓ OS typed`);
        break;
      }
      case "os_key": {
        await os.keyboardPress(action.key || "");
        results.push(`${indent}✓ OS key: ${action.key}`);
        break;
      }
      case "if_visible":
      case "if_not_visible": {
        // Use CDP ARIA scan for branching
        const ariaText = await pw.ariaSnapshot();
        const q = (await sub(action.query) || "").toLowerCase();
        const found = ariaText.toLowerCase().includes(q);
        const conditionMet = action.type === "if_visible" ? found : !found;
        results.push(`${indent}${conditionMet ? "✓" : "○"} ${action.type}: "${q}" → ${conditionMet ? "then" : "else"}`);
        const branch = conditionMet ? action.then : action.else;
        if (branch?.length) {
          for (const sub_action of branch) {
            await executeFlowAction(sub_action, vars, useHuman, results, depth + 1);
          }
        }
        break;
      }
      case "wait_popup": {
        const result = await pw.playwrightPopup("wait", await sub(action.urlPattern), action.timeout ?? 15000);
        results.push(`${indent}✓ Popup appeared: ${result?.url}`);
        break;
      }
      case "close_popup": {
        await pw.playwrightPopup("close");
        results.push(`${indent}✓ Popup closed`);
        break;
      }
      case "solve_captcha": {
        if (!hasCaptchaKey()) throw new Error("Set CAPTCHA_API_KEY");
        const pageData = await pw.playwrightRead(10000);
        const detected = detectCaptchaFromScan(pageData.text || "", pageData.url || "");
        const captchaType = (action.captchaType || detected?.type) as any;
        if (!captchaType) throw new Error("No CAPTCHA detected");
        results.push(`${indent}⟳ Solving ${captchaType} CAPTCHA...`);
        const solution = await solveCaptcha({ type: captchaType, siteKey: action.siteKey || detected?.siteKey, pageUrl: pageData.url });
        await pw.playwrightEval(getInjectionScript(solution));
        results.push(`${indent}✓ CAPTCHA solved`);
        break;
      }
      case "tab_new": {
        await pw.playwrightTabs("new", undefined, await sub(action.url));
        results.push(`${indent}✓ New tab`);
        break;
      }
      case "tab_switch": {
        if (action.tabId !== undefined) await pw.playwrightTabs("switch", action.tabId);
        results.push(`${indent}✓ Switched to tab ${action.tabId}`);
        break;
      }
      case "tab_close": {
        if (action.tabId !== undefined) await pw.playwrightTabs("close", action.tabId);
        results.push(`${indent}✓ Closed tab`);
        break;
      }
      case "totp_fill": {
        const alias = action.query || "TOTP";
        const totpResult = await generateTOTPSafe(alias);
        try {
          await pw.playwrightType(totpResult.code, action.selector ? { selector: action.selector, clear: true } : { query: action.query && action.query !== "TOTP" ? action.query : "code", clear: true });
          await pw.playwrightPress("Enter");
        } catch {
          await os.keyboardType(totpResult.code, false);
          await os.keyboardPress("Enter");
        }
        results.push(`${indent}✓ TOTP code entered for "${alias}"`);
        break;
      }
      default:
        results.push(`${indent}○ Skipped: ${action.type}`);
    }
    return true;
  } catch (err: any) {
    results.push(`${indent}✗ ${action.type}: ${err.message}`);
    return false;
  }
}

// ══════════════════════════════════════════════════════════════════
// UTILITY — image tracing
// ══════════════════════════════════════════════════════════════════

const TRACE_LAYER_PY = `
import sys
from PIL import Image
src, dst, mode, arg = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
if mode == 'threshold':
    t = int(arg)
    img = Image.open(src).convert('L').point(lambda x: 0 if x < t else 255, '1')
    img.save(dst)
else:
    hexc = arg.lstrip('#')
    tr, tg, tb = int(hexc[0:2], 16), int(hexc[2:4], 16), int(hexc[4:6], 16)
    img = Image.open(src).convert('RGBA')
    out = Image.new('L', img.size, 255)
    px_src = img.load(); px_out = out.load()
    for y in range(img.height):
        for x in range(img.width):
            r, g, b, a = px_src[x, y]
            if abs(r-tr) < 60 and abs(g-tg) < 60 and abs(b-tb) < 60:
                px_out[x, y] = 0
    out.save(dst)
`;

tool(
  "rover_trace",
  "Convert a local bitmap image (PNG/JPG/BMP/GIF/WEBP/TIFF) into a clean SVG vector with potrace (brew install potrace) and Python Pillow; colors=[…] traces each color as its own layer. Utility unrelated to browsing — use it when the user asks for a logo/icon vectorized. Output defaults to <input>.svg; outputPath must be inside ~/.rover-mcp or the input's directory. Returns the SVG path.",
  {
    inputPath: z.string().describe("Absolute path to the input image"),
    outputPath: z.string().optional().describe("Path for the output .svg (inside ~/.rover-mcp or the input image's directory). Default: <input>.svg"),
    colors: z.array(z.string()).optional().describe("Hex colors (#rrggbb) to trace as separate layers. Default: single black layer via threshold"),
    threshold: z.number().optional().describe("Brightness threshold 0–255 for single-color tracing. Default: 128"),
  },
  null,
  async ({ inputPath, outputPath, colors, threshold }) => {
    const { execFile } = await import("child_process");
    const { existsSync, writeFileSync, readFileSync, mkdtempSync, rmSync } = await import("fs");
    const { resolve, dirname, join } = await import("path");
    const { homedir, tmpdir } = await import("os");
    const run = (cmd: string, args: string[]) => new Promise<string>((res, rej) => {
      execFile(cmd, args, { timeout: 120_000, maxBuffer: 64 * 1024 * 1024 }, (err, out, errOut) => {
        if (err) rej(new Error(`${cmd} failed: ${String(errOut || err.message).trim().split("\n").slice(-2).join(" ")}`)); else res(String(out));
      });
    });
    const err = (t: string) => text(t);

    // ── Validate inputs (nothing here is ever passed through a shell, but keep paths sane) ──
    const input = resolve(inputPath);
    if (/[\0\n\r]/.test(input)) return err("Error: inputPath contains control characters.");
    if (!existsSync(input)) return err(`Error: File not found: ${input}`);
    if (!/\.(png|jpe?g|bmp|gif|webp|tiff?)$/i.test(input)) return err("Error: inputPath must be a PNG/JPG/BMP/GIF/WEBP/TIFF image.");
    const roverDir = resolve(homedir(), ".rover-mcp");
    const inputDir = dirname(input);
    const out = outputPath ? resolve(outputPath) : input.replace(/\.[^.]+$/, "") + ".svg";
    if (/[\0\n\r;|&$`<>]/.test(out)) return err("Error: outputPath contains disallowed characters.");
    if (!out.endsWith(".svg")) return err("Error: outputPath must end with .svg");
    const outDir = dirname(out);
    if (!(outDir === roverDir || outDir.startsWith(roverDir + "/") || outDir === inputDir || outDir.startsWith(inputDir + "/"))) {
      return err(`Error: outputPath must be inside ${roverDir} or ${inputDir}.`);
    }
    const hexRe = /^#[0-9a-fA-F]{6}$/;
    const palette = (colors || []).map(c => c.trim());
    const bad = palette.filter(c => !hexRe.test(c));
    if (bad.length) return err(`Error: colors must be #rrggbb hex values (got ${bad.join(", ")}).`);
    const t = Math.max(0, Math.min(255, Math.round(threshold ?? 128)));

    const potrace = await run("/usr/bin/which", ["potrace"]).then(o => o.trim()).catch(() => "");
    if (!potrace) return err("Error: potrace not installed. brew install potrace");

    const work = mkdtempSync(join(tmpdir(), "rover-trace-"));
    const helper = join(work, "layer.py");
    writeFileSync(helper, TRACE_LAYER_PY, { mode: 0o600 });
    try {
      if (palette.length <= 1) {
        const pbm = join(work, "bw.pbm");
        await run("python3", [helper, input, pbm, "threshold", String(t)]).catch(e => { throw new Error(`${e.message} (Pillow required: pip3 install pillow)`); });
        await run(potrace, [pbm, "-s", "-o", out, "--color", palette[0] || "#000000"]);
      } else {
        const layers: string[] = [];
        let first = "";
        for (let i = 0; i < palette.length; i++) {
          const hex = palette[i];
          const pbm = join(work, `layer-${i}.pbm`);
          const svg = join(work, `layer-${i}.svg`);
          await run("python3", [helper, input, pbm, "color", hex]).catch(e => { throw new Error(`${e.message} (Pillow required: pip3 install pillow)`); });
          await run(potrace, [pbm, "-s", "-o", svg, "--color", hex]);
          const svgContent = readFileSync(svg, "utf8");
          if (!first) first = svgContent;
          const match = svgContent.match(/<g transform="([^"]*)"[^>]*>([\s\S]*?)<\/g>/);
          if (match) layers.push(`<g transform="${match[1]}" fill="${hex}" stroke="none">\n${match[2]}\n</g>`);
        }
        const vb = first.match(/viewBox="([^"]*)"/)?.[1] || "0 0 1024 1024";
        const w = first.match(/width="([^"]*)"/)?.[1] || "1024";
        const h = first.match(/height="([^"]*)"/)?.[1] || "1024";
        writeFileSync(out, `<?xml version="1.0" standalone="no"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${w}" height="${h}">\n${layers.join("\n")}\n</svg>`);
      }
      return text(`SVG saved: ${out}`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  },
);

// ── Input mode: real mouse/keyboard driver for rover_mode input=os (macOS) ──
if (process.platform === "darwin") {
  pw.setOsDriver({
    activate: async () => { await os.activateApp("Brave Browser").catch(() => os.activateApp("Google Chrome").catch(() => {})); },
    click: async (x, y) => { await os.mouseClickHuman(x, y); },
    type: async (t, human) => { await os.keyboardType(t, human); },
    key: async (k) => { await os.keyboardPress(k); },
    guard: async () => { await os.ensureKillSwitch(); },
  });
  if (process.env.ROVER_INPUT === "os") { try { pw.setInputMode("os"); } catch {} }
}

tool(
  "rover_mode",
  "Show or change how Rover drives the browser at runtime. input=cdp (default): synthetic CDP events, fast, works in the background. input=os: STEALTH — every rover_click / rover_type / rover_select / rover_fill_form / rover_script step moves the REAL mouse along a curved path and types with the REAL keyboard (the browser window is brought to front; the user loses the mouse while it runs; os_kill_switch stops it if they move the mouse). human=on|off|auto: curved paths + think-time in CDP mode (auto = on for bot-protected hosts). Use input=os on sites that still challenge you in CDP mode; switch back to cdp when done.",
  {
    input: z.enum(["cdp", "os"]).optional().describe("Input driver: cdp (default) | os (real mouse/keyboard, macOS)"),
    human: z.enum(["on", "off", "auto"]).optional().describe("Human-like timing in CDP mode: on | off | auto (default: on for protected hosts)"),
  },
  null,
  async ({ input, human }) => {
    const notes: string[] = [];
    if (input) notes.push(`input → ${pw.setInputMode(input)}`);
    if (human) { pw.setHumanOverride(human === "auto" ? null : human === "on"); notes.push(`human → ${human}`); }
    const hv = pw.getHumanOverride();
    return text(`${notes.length ? notes.join(", ") + "\n" : ""}Mode: input=${pw.getInputMode()}${pw.getInputMode() === "os" ? " (real mouse/keyboard — window must stay visible)" : ""} · human=${hv === null ? "auto (on for bot-protected hosts)" : hv ? "on" : "off"} · engine=${pw.getEngineName()}${pw.aiSnapshotEngine ? ` (scan: ${pw.aiSnapshotEngine === "aria" ? "ariaSnapshot ai" : "tracked snapshot"})` : ""}`);
  },
);

// Routers stay outside the registry: no recursive dispatch and no double-counted
// child calls. A routed action keeps its original schema and license checks.
server.tool("rover_tools", "Find specialized tools by keyword, or names=[...] to load their schemas on demand. All Rover capabilities remain available in lean mode.",
  { query: z.string().optional(), offset: z.number().int().min(0).optional(), names: z.array(z.string()).min(1).max(4).optional() }, READ_ONLY,
  async ({ query, offset, names }) => {
    let result: ToolResult;
    try { result = text(JSON.stringify(names ? registry.loadTools(names) : registry.discover(query, offset))); }
    catch { result = { ...text("Unknown tool. Search with rover_tools query first."), isError: true }; }
    recordToolUsage("rover_tools", { query, offset, names }, result);
    return result;
  });
server.tool("rover_call", "Execute a specialized Rover tool using its exact schema (get it with rover_help tool=<name> or rover_tools names=[...]). Same validation, license and action rules as direct calls. May change browser/OS state.",
  { tool: z.string(), args: z.record(z.string(), z.unknown()).optional() },
  { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  async ({ tool: name, args }) => registry.invoke(name, args));

// ── Prompts: site playbooks as slash-command style prompts (clients that support MCP prompts) ──
for (const [key, pb] of Object.entries(PLAYBOOKS)) {
  try {
    server.prompt(
      `${key}_playbook`,
      `Recipe for working on ${pb.site} with Rover: routes, widget patterns, safe step order. Optional topic: ${Object.keys(pb.topics).join(" | ")}.`,
      { topic: z.string().optional().describe(`One of: ${Object.keys(pb.topics).join(", ")}`) },
      ({ topic }) => ({ messages: [{ role: "user", content: { type: "text", text: getPlaybook(key, topic) } }] }),
    );
  } catch (e) {
    console.error(`[rover-mcp] prompt ${key}_playbook not registered: ${String((e as any)?.message || e)}`);
  }
}

// ── Start ─────────────────────────────────────────────────────────
async function main() {
  // Validate license on startup
  const license = await validateLicense(process.env.ROVER_LICENSE_KEY);
  currentTier = license.tier;
  console.error(`[rover-mcp] v2.0 — ${license.tier.toUpperCase()} — ${license.message}`);

  // ClawBot bridge (optional)
  await clawbot.connect().catch(() => {});
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[rover-mcp] Ready — direct CDP to the browser");
}

main().catch((err) => {
  console.error("[rover-mcp] Fatal:", err);
  process.exit(1);
});
