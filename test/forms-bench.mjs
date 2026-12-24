#!/usr/bin/env node
// Fast live test bench: drives the REAL Rover browser against test/fixtures/forms-bench.html (an offline page reproducing the widget patterns of a modern seller dashboard (the
// Fiverr seller-UI widget patterns) in a tab it opens and closes. Every check reads the fixture's window.__fx state
// back, so a PASS means the page really changed — not just that the tool returned "OK".
//   node test/forms-bench.mjs            all checks
//   node test/forms-bench.mjs --only=tags,select   run a subset (substring match on the check name)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist", "index.js");
const FIXTURE_DIR = join(ROOT, "test", "fixtures");
const ONLY = (process.argv.find(a => a.startsWith("--only=")) || "").slice(7).split(",").filter(Boolean);
const CALL_TIMEOUT = 40_000;
if (!existsSync(DIST)) { console.error("dist/index.js missing — run `npm run build`"); process.exit(1); }

const results = [];
let skipped = 0;
async function check(name, fn) {
  if (ONLY.length && !ONLY.some(o => name.includes(o))) { skipped++; return; }
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? "", ms: Date.now() - t0 });
  } catch (e) {
    results.push({ name, ok: false, detail: String(e?.message ?? e).replace(/\s+/g, " ").slice(0, 200), ms: Date.now() - t0 });
  }
}
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, e, what) => assert(JSON.stringify(a) === JSON.stringify(e), `${what}: expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`);

const transport = new StdioClientTransport({ command: process.execPath, args: [DIST], stderr: "pipe", env: { ...process.env, ROVER_HUMAN: process.env.ROVER_HUMAN ?? "0" } });
const client = new Client({ name: "rover-forms-bench", version: "1.0.0" });
await client.connect(transport);
async function call(tool, args = {}) {
  const res = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: CALL_TIMEOUT });
  const text = (res.content ?? []).filter(c => c.type === "text").map(c => c.text).join("\n");
  if (res.isError || /^Error:/.test(text)) throw new Error(text || "tool returned isError");
  return text;
}
async function callErr(tool, args = {}) { try { return { text: await call(tool, args), error: null }; } catch (e) { return { text: "", error: String(e.message) }; } }
async function fx(path) {
  const t = await call("rover_eval", { code: `JSON.stringify((() => { const p = ${JSON.stringify(path)}.split('.'); let v = window.__fx; for (const k of p) v = v == null ? v : v[k]; return v === undefined ? null : v; })())` });
  let v = t.replace(/^Result:\s*/, "").trim();
  try { v = JSON.parse(v); } catch {}
  if (typeof v === "string") { try { v = JSON.parse(v); } catch {} }
  return v;
}

// ── local server + own tab ─────────────────────────────────────
const port = await new Promise(r => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const httpd = spawn("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1"], { cwd: FIXTURE_DIR, stdio: "ignore" });
const url = `http://127.0.0.1:${port}/forms-bench.html`;
for (let i = 0; i < 50; i++) { try { await fetch(url); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
let myTab = -1;
const opened = await call("rover_tabs", { action: "new", url });
myTab = Number(opened.match(/tab \[(\d+)\]/)?.[1] ?? -1);
if (myTab < 0) { console.error("could not open the fixture tab:", opened); process.exit(1); }
const closeOwnTabs = async () => {
  const list = await call("rover_tabs", { action: "list" }).catch(() => "");
  for (const line of list.split("\n").reverse()) {
    if (/forms-bench\.html|about:blank/.test(line) && /\[(\d+)\]/.test(line) && /127\.0\.0\.1|about:blank/.test(line)) {
      const idx = Number(line.match(/\[(\d+)\]/)[1]);
      await call("rover_tabs", { action: "close", tabIndex: idx }).catch(() => {});
    }
  }
};

try {
  // ── scan / refs ──
  let catId = 0;
  await check("scan: numbered ids, comboboxes and pointer-cursor controls", async () => {
    const t = await call("rover_scan", { maxChars: 60000 });
    catId = Number(t.match(/\[(\d+)\] combobox "Category"/)?.[1] ?? 0);
    assert(catId > 0, "combobox Category missing");
    assert(/\[\d+\] textbox "Gig title"/.test(t), "textbox Gig title missing");
    assert(/\[\d+\] button "Notifications"/.test(t), "icon button with aria-label missing");
    assert(/iframe/.test(t) && /\[\d+\] textbox "Inner name"/.test(t), "iframe content not inlined");
    assert(/\[clickable\]/.test(t), "pointer-cursor controls not flagged [clickable]");
    const def = await call("rover_scan");
    assert(def.length <= 12500, `default scan too big: ${def.length} chars`);
    return `${(t.match(/^\s*\[\d+\]/gm) || []).length} ids, ${t.length} chars (default cap → ${def.length})`;
  });
  await check("scan: ids are stable across scans", async () => {
    const t = await call("rover_scan", { filter: "selects" });
    const again = Number(t.match(/\[(\d+)\] combobox "Category"/)?.[1]);
    eq(again, catId, "Category id");
  });
  await check("read: default scope=main skips header/nav/footer; scope=all keeps them", async () => {
    const m = await call("rover_read", { maxLength: 6000 });
    assert(/main content/.test(m), "no main-content note");
    assert(!/gigmarket\./.test(m), "header logo text leaked into scope=main");
    assert(/Create a new gig/.test(m) && /Gig title/.test(m), "main content missing");
    const a = await call("rover_read", { maxLength: 6000, scope: "all" });
    assert(/gigmarket\./.test(a), "scope=all lost the header");
    return `main ${m.length} chars vs all ${a.length}`;
  });
  await check("scan: scope=main hides banner/navigation elements", async () => {
    const t = await call("rover_scan", { scope: "main", filter: "clickable", maxChars: 20000 });
    assert(!/link "Dashboard"/.test(t) && !/button "Notifications"/.test(t), "header controls leaked into scope=main");
    assert(/button "Create an offer"/.test(t), "main content controls missing");
    assert(/scope=main \(\d+ header\/nav\/footer element/.test(t), "no skipped note");
  });
  await check("scan: filter=inputs keeps only inputs", async () => {
    const t = await call("rover_scan", { filter: "inputs" });
    assert(!/\[\d+\] button/.test(t) && !/\[\d+\] link/.test(t), "buttons/links leaked into filter=inputs");
    assert(/textbox "Gig title"/.test(t), "textbox missing");
  });

  // ── title + changes mode ──
  await check("type: Gig title (prefix-enforcing input) + scan mode=changes", async () => {
    await call("rover_scan", { filter: "inputs" });
    const t = await call("rover_type", { query: "Gig title", text: "I will build a fast WordPress site" });
    assert(/✓ value verified/.test(t), t.slice(0, 160));
    eq(await fx("overview.title"), "I will build a fast WordPress site", "title");
    const d = await call("rover_scan", { mode: "changes", filter: "inputs" });
    assert(/changes since last scan/.test(d), `no changes header: ${d.slice(0, 120)}`);
    assert(/Gig title/.test(d) && /build a fast WordPress site/.test(d), `diff does not show the new value: ${d.slice(0, 300)}`);
    assert(d.length < 2500, `diff too big: ${d.length} chars`);
    return `${d.split("\n").length} lines in diff`;
  });

  // ── custom comboboxes (fixture's Orca-style) ──
  await check("select: custom combobox by label (Category → dependent Subcategory)", async () => {
    const t = await call("rover_select", { query: "Category", value: "Programming & Tech" });
    assert(/✓/.test(t) && !/could not verify/.test(t), t.slice(0, 200));
    eq(await fx("overview.category"), "Programming & Tech", "category");
    const t2 = await call("rover_select", { query: "Subcategory", value: "Website Development" });
    assert(/✓/.test(t2), t2.slice(0, 200));
    eq(await fx("overview.subcategory"), "Website Development", "subcategory");
  });
  await check("select: typeahead combobox (Service type → WordPress)", async () => {
    const t = await call("rover_select", { query: "Service type", value: "WordPress" });
    assert(/✓/.test(t), t.slice(0, 200));
    eq(await fx("overview.serviceType"), "WordPress", "serviceType");
  });

  // ── real Fiverr DOM: react-select clone + portal "Choose ..." + heading→control ──
  await check("form_audit: react-select and portal selects listed as custom-select with heading labels", async () => {
    const t = await call("rover_form_audit");
    assert(/custom-select/.test(t), `no custom-select entries:\n${t.slice(0, 400)}`);
    assert(/Select the website type you support[^\n]*custom-select/.test(t), `portal select not labelled from its heading:\n${t.split("\n").filter(l => /custom-select/.test(l)).join("\n")}`);
    return t.split("\n").filter(l => /custom-select/.test(l)).length + " custom selects";
  });
  await check("select: react-select clone by placeholder text (Select A Category → readback via live region/container)", async () => {
    const t = await call("rover_select", { query: "Select A Category", value: "Programming & Tech" });
    assert(/✓/.test(t) && !/could not verify/.test(t), t.slice(0, 220));
    eq(await fx("meta.category"), "Programming & Tech", "meta.category");
  });
  await check("select: portal 'Choose ...' by its heading (options appear outside the control)", async () => {
    const t = await call("rover_select", { query: "Select the website type you support", value: "Business" });
    assert(/✓/.test(t) && !/could not verify/.test(t), t.slice(0, 220));
    eq(await fx("meta.websiteType"), "Business", "meta.websiteType");
  });
  await check("click: metadata tab strip (uppercase via CSS)", async () => {
    await call("rover_click", { query: "Website features" });
    eq(await fx("meta.tab"), "Website features", "tab");
  });

  // ── tags ──
  await check("type: tag input + Enter → chip readback", async () => {
    const t = await call("rover_type", { query: "Search tags", text: "wordpress", pressEnter: true });
    assert(/tag\/chip/.test(t), `no chip confirmation: ${t.slice(0, 200)}`);
    const t2 = await call("rover_type", { query: "Search tags", text: "elementor", pressEnter: true });
    assert(/tag\/chip/.test(t2), t2.slice(0, 200));
    eq(await fx("overview.tags"), ["wordpress", "elementor"], "tags");
  });

  // ── checkbox group / radio group via fill_form ──
  await check("fill_form: checkbox group + radio group by option label", async () => {
    const t = await call("rover_fill_form", { fields: JSON.stringify({ "Blog": "true", "E-commerce": "true", "Delivery language": "French" }) });
    assert(!/✗/.test(t), t);
    eq(await fx("overview.websiteType"), ["Blog", "E-commerce"], "websiteType");
    eq(await fx("overview.deliveryLanguage"), "French", "deliveryLanguage");
  });

  // ── pricing: 3 identical Save buttons ──
  await check("click: 3 identical 'Save' buttons → Ambiguous error, rover_find lists them, click by id", async () => {
    const r = await callErr("rover_click", { query: "Save" });
    assert(r.error && /Ambiguous: 3/.test(r.error), `expected Ambiguous: 3, got: ${(r.error || r.text).slice(0, 160)}`);
    const f = await call("rover_find", { query: "Save", role: "button" });
    const ids = [...f.matchAll(/^\[(\d+)\] button "Save"/gm)].map(m => Number(m[1]));
    eq(ids.length, 3, "rover_find Save count");
    await call("rover_click", { id: ids[1] });
    eq(await fx("pricing.saved.standard"), true, "standard saved");
    eq(await fx("pricing.saved.basic"), false, "basic untouched");
  });
  await check("fill_form: package column fields (aria-labelledby names) incl. combobox + native select", async () => {
    const t = await call("rover_fill_form", { fields: JSON.stringify({ "Basic Name": "Starter", "Basic Price": "50", "Basic Delivery time": "3 days", "Basic Revisions": "2" }) });
    assert(!/✗/.test(t), t);
    eq(await fx("pricing.cols.basic"), { name: "Starter", description: "", delivery: "3 days", revisions: "2", price: "50" }, "basic column");
  });
  await check("fill_form: extras checkbox reveals its price input", async () => {
    const t = await call("rover_fill_form", { fields: JSON.stringify({ "Extra fast delivery": "true", "Extra fast delivery price": "20" }) });
    assert(!/✗/.test(t), t);
    eq(await fx("pricing.extras.fast"), { on: true, price: "20" }, "extra");
  });

  // ── description: contenteditable rich text, long text, human mode ──
  const LONG = "I build fast, secure and SEO-friendly WordPress websites. ".repeat(6).trim();
  await check("type: contenteditable description (long text, non-human)", async () => {
    const t = await call("rover_type", { query: "Description", text: LONG });
    assert(/✓ value verified/.test(t), t.slice(0, 200));
    eq(await fx("description.text"), LONG, "description");
  });
  await check("type: contenteditable description with human=true (typed head + pasted tail)", async () => {
    const t0 = Date.now();
    const t = await call("rover_type", { query: "Description", text: LONG + " Extra.", human: true });
    assert(/✓ value verified/.test(t), t.slice(0, 200));
    eq(await fx("description.text"), LONG + " Extra.", "description");
    assert(Date.now() - t0 < 15000, `human typing took ${Date.now() - t0} ms`);
    return `${Date.now() - t0} ms`;
  });
  await check("click: Add FAQ then fill Question/Answer", async () => {
    await call("rover_click", { query: "Add FAQ" });
    const t = await call("rover_fill_form", { fields: JSON.stringify({ "Question 1": "Do you offer revisions?", "Answer 1": "Yes, two rounds." }) });
    assert(!/✗/.test(t), t);
    eq(await fx("description.faq"), [{ q: "Do you offer revisions?", a: "Yes, two rounds." }], "faq");
  });

  // ── gallery: drop zone with hidden input ──
  await check("form_audit lists hidden drop-zone file inputs with an id usable by rover_upload", async () => {
    const a = await call("rover_form_audit");
    const line = a.split("\n").find(l => /hidden drop-zone input/.test(l) && /Upload gig images|Gig images upload|Drag & drop/.test(l));
    assert(line, `no hidden file input line:\n${a.split("\n").filter(l => /file/.test(l)).join("\n")}`);
    assert(!/Upload delivery files/.test(a), "file input inside the closed modal should not be listed");
    const id = Number(line.match(/^\[(\d+)\]/)[1]);
    const u = await call("rover_upload", { id, filePath: join(FIXTURE_DIR, "testform-fr.html") });
    assert(/✓ 1 file/.test(u), u.slice(0, 200));
    eq(await fx("gallery.files"), ["testform-fr.html"], "gallery via audit id");
    await call("rover_eval", { code: "document.querySelector('#gallery-thumbs .rm').click(); 'removed'" });
  });
  await check("upload: drop zone 'Browse' → hidden file input", async () => {
    const t = await call("rover_upload", { query: "Browse", filePath: join(FIXTURE_DIR, "testform.html") });
    assert(/✓ 1 file/.test(t), t.slice(0, 200));
    eq(await fx("gallery.files"), ["testform.html"], "gallery");
  });

  // ── inbox: virtualized list, scroll-in-container, select, compose, attach, send ──
  await check("extract list: virtualized conversations list (nested role=listitem)", async () => {
    const t = await call("rover_extract", { query: "list", selector: "#inbox" });
    assert(/Conversations/.test(t) && /alice_dev/.test(t), t.slice(0, 200));
    assert(/scrollable/.test(t), "scrollable hint missing");
  });
  await check("scroll inside a container: rover_scroll container='Conversations' → new rows rendered", async () => {
    const t = await call("rover_scroll", { direction: "down", amount: 1500, container: "Conversations" });
    assert(/inside/.test(t) && !/nothing moved/.test(t), t.slice(0, 160));
    const r = await fx("inbox.rendered");
    assert(Array.isArray(r) && r[0] > 5, `rendered window did not move: ${JSON.stringify(r)}`);
    const top = await call("rover_scroll", { direction: "top", container: "#conv-list" });
    assert(/inside/.test(top), top.slice(0, 120));
  });
  await check("click with snapshot=changes appends only the diff", async () => {
    await call("rover_scan", { filter: "clickable" });
    const t = await call("rover_click", { query: "Quick responses", snapshot: "changes" });
    assert(/Changes on the page:/.test(t) && /changes since last scan/.test(t), t.slice(0, 200));
    assert(/Thanks! I will reply within 24 hours/.test(t), "the menu items that appeared are not in the diff");
    await call("rover_keyboard", { key: "Escape" });
  });
  await check("click: conversation row (tabindex div) by user name", async () => {
    await call("rover_click", { query: "alice_dev" });
    eq((await fx("inbox.selected"))?.user, "alice_dev", "selected");
  });
  await check("click: composite row by id lands on its text, not on the nested Star button (human + cdp)", async () => {
    const s = await call("rover_scan", { filter: "clickable", scope: "main", maxChars: 30000 });
    const line = s.split("\n").find(l => /\[\d+\] (listitem|generic) \[clickable\].*marco_design/.test(l));
    assert(line, `row for marco_design not numbered:\n${s.split("\n").filter(l => /marco_design/.test(l)).join("\n")}`);
    const id = Number(line.match(/\[(\d+)\]/)[1]);
    await call("rover_click", { id });
    eq((await fx("inbox.selected"))?.user, "marco_design", "selected via id (cdp)");
    assert(!((await fx("inbox.starred")) || []).includes("marco_design"), "the nested Star button was clicked instead of the row");
    await call("rover_click", { query: "alice_dev", human: true });
    eq((await fx("inbox.selected"))?.user, "alice_dev", "selected via human click");
    assert(!((await fx("inbox.starred")) || []).length, "human click hit a Star button");
  });
  await check("compose: type in contenteditable composer + attach + Send", async () => {
    const t = await call("rover_type", { query: "Type your message", text: "Hello! I can start today." });
    assert(/✓ value verified/.test(t), t.slice(0, 200));
    const u = await call("rover_upload", { query: "Attach files", filePath: join(FIXTURE_DIR, "testform-fr.html") });
    assert(/✓ 1 file/.test(u), u.slice(0, 200));
    eq(await fx("inbox.attachments"), ["testform-fr.html"], "attachments");
    await call("rover_click", { query: "Send" });
    const sent = await fx("inbox.sent");
    eq(sent?.[0]?.text, "Hello! I can start today.", "sent text");
    eq(sent?.[0]?.attachments, ["testform-fr.html"], "sent attachments");
  });
  await check("watch: changes mode returns the new thread line", async () => {
    // schedule a message to appear 1.2 s later, then watch the thread
    await call("rover_eval", { code: "setTimeout(() => { const d = document.createElement('div'); d.className = 'msg in'; d.textContent = 'Great, please send the offer.'; document.getElementById('thread').append(d); }, 1200); 'scheduled'" });
    const t = await call("rover_watch", { selector: "#thread", changes: true, intervalMs: 500, timeoutMs: 8000 });
    assert(/Page changed/.test(t) && /send the offer/.test(t), t.slice(0, 200));
  });

  // ── brief → offer modal ──
  await check("modal: Create an offer → fill (incl. combobox inside dialog) → Send offer", async () => {
    await call("rover_click", { query: "Create an offer" });
    eq(await fx("brief.modalOpen"), true, "modal open");
    const t = await call("rover_fill_form", { fields: JSON.stringify({ "Offer description": "Landing page in 3 days", "Price": "300", "Delivery time": "3 days", "Revisions": "2", "Add extra: fast delivery": "true" }) });
    assert(!/✗/.test(t), t);
    await call("rover_click", { query: "Send offer" });
    eq(await fx("offer"), { description: "Landing page in 3 days", price: "300", delivery: "3 days", revisions: "2", extra: true }, "offer");
    eq(await fx("modal"), null, "modal closed");
  });

  // ── orders: native select filter, confirm() + prompt() dialogs ──
  await check("select: native <select> by label (order Status filter)", async () => {
    const t = await call("rover_select", { query: "Status", value: "Late" });
    assert(/✓/.test(t), t.slice(0, 200));
    eq(await fx("orders.filter"), "late", "filter");
    await call("rover_select", { query: "Status", value: "All orders" });
  });
  await check("dialogs: Request extension → confirm accept → prompt with text", async () => {
    const t = await call("rover_click", { query: "Request extension" });
    assert(/DIALOG pending/.test(t), `no dialog flag: ${t.slice(0, 200)}`);
    const c = await call("rover_alert", { action: "check" });
    assert(/confirm/.test(c), c);
    const a = await call("rover_alert", { action: "accept" });
    assert(/prompt/.test(a) || /DIALOG pending/.test(a), `prompt not reported after confirm: ${a.slice(0, 200)}`);
    await call("rover_alert", { action: "accept", text: "3" });
    eq(await fx("orders.extension"), { order: "FO4K6L8M0", confirmed: true, days: "3" }, "extension");
  });
  await check("modal: Deliver now → drop zone upload + message → Deliver Work", async () => {
    await call("rover_click", { query: "Deliver now" });
    const u = await call("rover_upload", { query: "Delivery files upload", filePath: join(FIXTURE_DIR, "testform.html") });
    assert(/✓ 1 file/.test(u), u.slice(0, 200));
    const t = await call("rover_fill_form", { fields: JSON.stringify({ "Message to buyer": "Here is the final version." }) });
    assert(!/✗/.test(t), t);
    await call("rover_click", { query: "Deliver Work" });
    const d = await fx("orders.delivered");
    eq(d?.[0], { order: "FO1A2B3C4", files: ["testform.html"], message: "Here is the final version." }, "delivered");
  });

  // ── misc: FR labels, React-controlled input, iframe form, cookie banner, icon buttons, new tab, delayed content ──
  await check("fill_form: French labels with decorations (Prénom *, Nom :, E-mail ou nom d'utilisateur, Mot de passe, Date de naissance *, Pays)", async () => {
    const t = await call("rover_fill_form", { fields: JSON.stringify({ "Prénom": "Ada", "Nom": "Lovelace", "E-mail ou nom d'utilisateur": "ada@example.org", "Mot de passe": "S3cret!", "Date de naissance": "1990-05-01", "Pays": "France" }) });
    assert(!/✗/.test(t), t);
    assert(!/S3cret/.test(t), "password echoed in the report");
    const m = await fx("misc");
    eq([m.prenom, m.nom, m.login, m.mdp, m.ddn, m.pays], ["Ada", "Lovelace", "ada@example.org", "S3cret!", "1990-05-01", "FR"], "misc fields");
  });
  await check("type: React-style controlled input (naive value set is reverted) → value sticks", async () => {
    const t = await call("rover_type", { query: "Display name", text: "Reejak" });
    assert(/✓/.test(t), t.slice(0, 200));
    await new Promise(r => setTimeout(r, 400));
    eq(await fx("misc.controlled"), "Reejak", "controlled state");
  });
  await check("iframe: type into the embedded form and submit it", async () => {
    const t = await call("rover_type", { query: "Inner name", text: "inner-ok" });
    assert(/✓ value verified/.test(t), t.slice(0, 200));
    await call("rover_click", { query: "Inner submit" });
    eq(await fx("misc.iframeSubmitted"), { inner_name: "inner-ok" }, "iframe submit");
  });
  await check("cookie banner: rover_cookie_accept", async () => {
    const t = await call("rover_cookie_accept");
    assert(/accepted/i.test(t), t);
    assert(["accept-en", "accept-fr"].includes(await fx("misc.cookie")), "cookie state");
  });
  await check("click: icon-only button by aria-label", async () => {
    await call("rover_click", { query: "Notifications" });
    assert((await fx("misc.clicks")).includes("bell"), "bell not clicked");
  });
  await check("click: target=_blank link → NEW TAB flag → close it → back on the fixture", async () => {
    const t = await call("rover_click", { query: "Open preview" });
    assert(/NEW TAB/.test(t), `no NEW TAB flag: ${t.slice(0, 200)}`);
    await call("rover_tabs", { action: "close" });
    const p = await call("rover_page");
    assert(/forms-bench\.html/.test(p), `active tab is not the fixture: ${p.slice(0, 120)}`);
  });
  await check("wait: delayed content (Load notifications → 2 s)", async () => {
    await call("rover_click", { query: "Load notifications" });
    const t = await call("rover_wait", { query: "New 5-star review", timeout: 8000 });
    assert(/visible/.test(t), t);
    eq(await fx("misc.loaded"), true, "loaded");
  });
  await check("read: selector that matches nothing gives a clear error (no reconnect advice)", async () => {
    const r = await callErr("rover_read", { selector: "main.nope" });
    assert(r.error && /No element matches selector/.test(r.error) && !/reconnect/.test(r.error), r.error || r.text);
  });
  // ── rover_script: one call, many steps, human pauses, conditions, captures, resume, saved scripts ──
  await check("script: fill the offer modal in one call with if/assert + captures", async () => {
    await call("rover_eval", { code: "window.__fxReset(); 'reset'" });
    const steps = [
      { do: "read", selector: "#brief-title", as: "title" },
      { do: "click", query: "Create an offer" },
      { do: "fill", fields: { "Offer description": "Re: {{title}} — I can deliver in 3 days", "Price": "320", "Delivery time": "3 days", "Revisions": "1" } },
      { do: "if", text: "Send offer", then: [{ do: "click", query: "Send offer" }], else: [{ do: "note", text: "no send button" }] },
      { do: "assert", if: { not: { selector: "[role=dialog]" } } },
      { do: "eval", code: "JSON.stringify(window.__fx.offer)", as: "offer" },
    ];
    const t0 = Date.now();
    const t = await call("rover_script", { steps: JSON.stringify(steps), delayMin: 150, delayMax: 250 });
    assert(/✓ completed: 6\/6/.test(t), t.split("\n").slice(0, 9).join(" | "));
    const offer = await fx("offer");
    eq(offer?.description, "Re: Landing page for a SaaS launch — I can deliver in 3 days", "offer description via {{title}}");
    eq([offer?.price, offer?.delivery, offer?.revisions], ["320", "3 days", "1"], "offer fields");
    assert(/Vars: .*title=Landing page/.test(t) && /offer=/.test(t), "captured vars not reported");
    return `${Date.now() - t0} ms for 6 steps`;
  });
  await check("script: repeat/until loop scrolls the virtualized list", async () => {
    const steps = [
      { do: "hover", query: "Conversations" },
      { do: "repeat", steps: [{ do: "scroll", direction: "down", amount: 400 }, { do: "eval", code: "String(window.__fx.inbox.rendered[0] > 8)", as: "past" }], until: { var: "past", equals: "true" }, times: 12 },
    ];
    const t = await call("rover_script", { steps: JSON.stringify(steps), delayMin: 50, delayMax: 120 });
    assert(/✓ completed/.test(t), t.split("\n").slice(0, 6).join(" | "));
    assert(/until condition met after \d+ iteration/.test(t), "until condition not reported");
    await call("rover_hover", { query: "Conversations" });
    await call("rover_scroll", { direction: "up", amount: 9000 });
  });
  await check("script: failure stops, reports resumeFrom + page changes; optional steps continue", async () => {
    const steps = [
      { do: "click", query: "Load notifications" },
      { do: "click", query: "Nope button zzz", optional: true },
      { do: "wait", text: "New 5-star review", timeout: 6000 },
      { do: "click", query: "Definitely missing zzz" },
      { do: "note", text: "unreachable" },
    ];
    const t = await call("rover_script", { steps: JSON.stringify(steps), delayMin: 50, delayMax: 100 });
    assert(/✗ stopped: 2\/5/.test(t), t.split("\n")[0]);
    assert(/ 2 +○ /.test(t), "optional failure not marked ○");
    assert(/Resume: fix step 4 then rerun with resumeFrom=4/.test(t), "no resume hint");
    assert(!/unreachable/.test(t.split("Page now")[0].replace(/note/g, "")), "script continued after the failure");
    assert(/What changed on the page/.test(t) || /Page now:/.test(t), "no page context after failure");
  });
  await check("script: save / list / run by name with vars / delete", async () => {
    const steps = [{ do: "type", query: "Display name", text: "{{who}}" }, { do: "assert", text: "{{who}}" }];
    const s = await call("rover_script", { action: "save", name: "fx-demo", steps: JSON.stringify(steps), vars: JSON.stringify({ who: "default-name" }) });
    assert(/Saved script "fx-demo"/.test(s), s);
    const l = await call("rover_script", { action: "list" });
    assert(/fx-demo — 2 step/.test(l), l);
    const r = await call("rover_script", { name: "fx-demo", vars: JSON.stringify({ who: "Reejak-script" }), delayMin: 50, delayMax: 100 });
    assert(/✓ completed: 2\/2/.test(r), r.split("\n").slice(0, 4).join(" | "));
    await new Promise(res => setTimeout(res, 300));
    eq(await fx("misc.controlled"), "Reejak-script", "typed via saved script");
    const d = await call("rover_script", { action: "delete", name: "fx-demo" });
    assert(/Deleted script/.test(d), d);
  });
  await check("script: legacy rover_batch input (kind keys) still works", async () => {
    const t = await call("rover_batch", { actions: JSON.stringify([{ kind: "click", query: "Notifications" }, { kind: "press", key: "Escape" }]) });
    assert(/✓ completed: 2\/2/.test(t), t.split("\n")[0]);
  });
  await check("script: invalid step is rejected with a precise message", async () => {
    const r = await callErr("rover_script", { steps: JSON.stringify([{ do: "clik", query: "x" }]) });
    assert(r.error && /step 1: unknown action "clik"/.test(r.error), r.error || r.text);
  });
  await check("sonnet-style inputs: objects instead of JSON strings, alias keys, repeat over items", async () => {
    await call("rover_eval", { code: "window.__fxReset(); 'reset'" });
    // fill_form with a real object
    const f = await call("rover_fill_form", { fields: { "Prénom": "Ada", "Pays": "Belgique" } });
    assert(/✓/.test(f) && !/✗/.test(f), f);
    eq(await fx("misc.pays"), "BE", "pays via object fields");
    // script with alias keys + steps/vars as objects + repeat over items
    const steps = [
      { action: "type", target: "Gig title", value: "I will design a logo" },
      { type: "repeat", items: "{{tags}}", as: "tag", steps: [{ do: "type", label: "Search tags", text: "{{tag}}", pressEnter: true }] },
      { do: "wait", seconds: 0.2 },
      { action: "assert", text: "brand" },
    ];
    const t = await call("rover_script", { steps, vars: { tags: "logo, brand ,vector" }, delayMin: 50, delayMax: 100 });
    assert(/✓ completed: 4\/4/.test(t), t.split("\n").slice(0, 8).join(" | "));
    eq(await fx("overview.tags"), ["logo", "brand", "vector"], "tags via repeat items");
    eq(await fx("overview.title"), "I will design a logo", "title via alias keys");
    // help topics exist
    const h = await call("rover_help", { topic: "scripts" });
    assert(/rover_script steps=/.test(h), "help scripts topic missing");
    const idx = await call("rover_help");
    assert(/Topics: .*\bstart, forms/.test(idx), "help index missing");
  });
  await check("modal: open dialog is announced and listed first by rover_page / rover_scan / rover_form_audit", async () => {
    await call("rover_click", { query: "Create an offer" });
    const p = await call("rover_page");
    assert(/MODAL OPEN: "Create an offer"/.test(p), p);
    const s = await call("rover_scan", { filter: "inputs", maxChars: 3000 });
    assert(/MODAL OPEN: dialog "Create an offer"/.test(s), s.split("\n")[0]);
    const firstIds = s.split("\n").filter(l => /^\s*\[\d+\]/.test(l)).slice(0, 4).join(" ");
    assert(/Offer description/.test(firstIds) && /Price/.test(firstIds), `dialog fields not first: ${firstIds}`);
    const a = await call("rover_form_audit");
    assert(/MODAL OPEN "Create an offer"/.test(a) && /Offer description/.test(a), a.split("\n")[0]);
    await call("rover_keyboard", { key: "Escape" });
    eq(await fx("modal"), null, "modal closed");
    const t = await call("rover_page");
    assert(/tab \[\d+\] of \d+/.test(t) && !/MODAL OPEN/.test(t), t);
  });
  await check("mode: rover_mode reports and toggles human timing", async () => {
    const t = await call("rover_mode");
    assert(/input=cdp/.test(t) && /human=/.test(t), t);
    const off = await call("rover_mode", { human: "off" });
    assert(/human → off/.test(off), off);
    const back = await call("rover_mode", { human: "auto" });
    assert(/human=auto/.test(back), back);
  });

  await check("playbook: fiverr gig recipe available", async () => {
    const t = await call("rover_playbook", { site: "fiverr", topic: "gig" });
    assert(/manage_gigs\/new/.test(t) && /Select A Category/.test(t), t.slice(0, 200));
  });
} finally {
  await closeOwnTabs().catch(() => {});
  await client.close().catch(() => {});
  httpd.kill();
}

const w = Math.max(...results.map(r => r.name.length), 10);
console.log(`\n${"CHECK".padEnd(w)}  RESULT  TIME    DETAIL`);
for (const r of results) console.log(`${r.name.padEnd(w)}  ${r.ok ? "PASS  " : "FAIL  "}  ${String(r.ms + "ms").padEnd(7)} ${r.detail}`);
const failed = results.filter(r => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed${skipped ? ` (${skipped} skipped)` : ""} — forms-bench fixture`);
process.exit(failed ? 1 : 0);
