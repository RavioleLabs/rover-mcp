#!/usr/bin/env node
// Regression tests for the 2.0.0 audit: ids and tabs, browser and profile choice, downloads, prices, cookie banners, secrets.
// Uses only throwaway browsers and profiles (HOME included): the real Rover browser is never touched.
//   node test/audit.mjs                        all groups, in parallel
//   node test/audit.mjs downloads ownTab       only these groups (ids prices cookies downloads secrets ownTab browsers)
// ROVER_TEST_BROWSER=/path/to/chromium to use another browser.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const executable = [process.env.ROVER_TEST_BROWSER, "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome"].find(p => p && existsSync(p));
assert(executable, "Set ROVER_TEST_BROWSER to a Chromium executable");
const W = mkdtempSync(join(tmpdir(), "rover-audit-"));
const BROWSER = join(W, "browser.sh");
// The browser gets the real HOME back: without a login keychain there, Chrome hangs at startup on macOS
writeFileSync(BROWSER, `#!/bin/sh\necho $$ >> "${W}/pids"\nHOME="${homedir()}" exec "${executable}" --headless=new --use-mock-keychain --disable-sync --disable-extensions --disable-component-update "$@"\n`);
chmodSync(BROWSER, 0o755);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const hits = [];
const FILLER = "Plain text so that rover_navigate does not wait for an empty page to render. ".repeat(4);
const http = createServer((q, r) => {
  const u = new URL(q.url, "http://x");
  if (u.pathname === "/hit") { hits.push(u.search.slice(1)); return r.end("ok"); }
  if (u.pathname.startsWith("/file/")) {
    r.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${u.pathname.slice(6)}"`, "content-length": 2000 });
    r.write("x".repeat(1000)); return setTimeout(() => r.end("y".repeat(1000)), Number(u.searchParams.get("ms")) || 0);
  }
  r.setHeader("content-type", "text/html; charset=utf-8");
  r.end(`<!doctype html><title>${u.searchParams.get("t") || ""}</title><body>${u.searchParams.get("h") || ""}<p>${FILLER}</p></body>`);
});
await new Promise(r => http.listen(0, "127.0.0.1", r));
const ORIGIN = `http://127.0.0.1:${http.address().port}`;
const url = (h, t = "") => `${ORIGIN}/p?t=${encodeURIComponent(t)}&h=${encodeURIComponent(h)}`;
const button = (label, tag) => `<button onclick="fetch('/hit?${tag}')">${label}</button>`;
const freePort = () => new Promise(r => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

/** A Rover process with its own HOME; by default its own profile too, so it can only launch a throwaway browser. */
async function rover(name, env = {}) {
  const home = join(W, name); mkdirSync(home, { recursive: true });
  const client = new Client({ name: "rover-audit", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [DIST], stderr: "ignore", env: { PATH: process.env.PATH, HOME: home, ROVER_HUMAN: "0", ROVER_BROWSER_PATH: BROWSER, ...(env.ROVER_CDP_PORT ? {} : { ROVER_USER_DATA_DIR: join(home, "profile") }), ...env } }));
  const call = async (tool, args = {}) => {
    const r = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 45_000 });
    return { text: r.content.filter(c => c.type === "text").map(c => c.text).join("\n"), isError: !!r.isError };
  };
  const ok = async (tool, args) => { const r = await call(tool, args); assert(!r.isError, `${tool}: ${r.text.slice(0, 200)}`); return r.text; };
  const js = async code => (await ok("rover_eval", { code })).replace(/^Result:\s*/, "").replace(/^"|"$/g, "").trim();
  return { home, call, ok, js, open: (h, t) => ok("rover_tabs", { action: "new", url: url(h, t) }), close: () => client.close() };
}
const idOf = (text, label) => Number(text.split("\n").find(l => l.includes(label) && /[[#]\d+/.test(l))?.match(/[[#](\d+)/)[1]);

const results = [];
async function check(name, fn) {
  const t0 = Date.now();
  try { await fn(); results.push(true); console.log(`PASS ${name} (${Date.now() - t0} ms)`); }
  catch (e) { results.push(false); console.log(`FAIL ${name}: ${String(e.message).replace(/\s+/g, " ").slice(0, 300)}`); }
}

const groups = {
  async ids() {
    const r = await rover("ids");
    for (const tool of ["rover_scan", "rover_find"]) await check(`an id from ${tool} never clicks on another tab`, async () => {
      const tag = tool.slice(6);
      await r.open(button("Delete", `${tag}-A`)); const id = idOf(await r.ok(tool, tool === "rover_find" ? { query: "Delete" } : {}), 'button "Delete"');
      await r.open(button("Delete", `${tag}-B`));
      const c = await r.call("rover_click", { id }); await sleep(300);
      assert(c.isError && /another tab/.test(c.text), c.text); assert(!hits.some(h => h.startsWith(tag)), `clicked ${hits}`);
      assert.equal((await r.call("rover_click", { id: idOf(await r.ok(tool, tool === "rover_find" ? { query: "Delete" } : {}), 'button "Delete"') })).isError, false); await sleep(300);
      assert(hits.includes(`${tag}-B`));
    });
    await check("an id from rover_form_audit never types on another tab", async () => {
      await r.open("<label>Email <input id=e></label>"); const id = idOf(await r.ok("rover_form_audit"), "Email");
      await r.open("<label>Email <input id=e></label>");
      assert((await r.call("rover_type", { id, text: "for A" })).isError); assert.equal(await r.js("document.querySelector('#e').value"), "");
    });
    await check("rover_form_audit gives usable ids after a scan of a similar tab", async () => {
      await r.open("<label>City <input id=e></label>"); await r.ok("rover_scan");
      await r.open("<label>City <input id=e></label>");
      await r.ok("rover_type", { id: idOf(await r.ok("rover_form_audit"), "City"), text: "Paris" }); assert.equal(await r.js("document.querySelector('#e').value"), "Paris");
    });
    await check("a rover_find id still works after a reload", async () => {
      await r.open(button("Again", "reload")); const id = idOf(await r.ok("rover_find", { query: "Again" }), 'button "Again"');
      await r.ok("rover_navigate", { action: "reload" }); await r.ok("rover_click", { id }); await sleep(300); assert(hits.includes("reload"));
    });
    await r.close();
  },
  async prices() {
    const r = await rover("prices");
    const cases = [
      ["350 000 €", "350 000 €"], ["350\u00a0000\u00a0€", "350 000 €"], ["1 250,50 €", "1 250,50 €"], ["1.234,56 €", "1.234,56 €"], ["$1,234.56", "$1,234.56"], ["$799", "$799"],
      ["₹1,00,000", "₹1,00,000"], ["₹12,34,567.00", "₹12,34,567.00"], ["$0.1234 / kWh", "$0.1234"], ["$1.0832", "$1.0832"], ["$799 256GB", "$799"], ["$19 250 reviews", "$19"],
      ["in 2024 350 €", "350 €"], ["v1.2 350 €", "350 €"], ["12 500 EUR", "12 500 EUR"], ["Price: 2 350 €", "2 350 €"],
      ["iPhone 15 999 €", "15 999 € (or 999 €)"], ["<span>iPhone 15</span> <span>999 €</span>", "999 € (or 15 999 €)"], ["<b>12</b><br>350 €", "350 €"], ["<table><tr><td>12</td><td>350 €</td></tr></table>", "350 €"],
      ["<span>1 299</span><sup>,99</sup> €", "1 299,99 €"],
    ];
    await r.open(cases.map(([h], i) => `<div id=p${i}>${h}</div>`).join(""));
    await check(`prices: ${cases.length} formats`, async () => {
      const wrong = [];
      for (let i = 0; i < cases.length; i++) {
        const got = (await r.ok("rover_extract", { query: "prices", selector: `#p${i}` })).split("\n")[1]?.split("  ←")[0];
        if (got !== cases[i][1]) wrong.push(`${cases[i][0]} → ${got}`);
      }
      assert.deepEqual(wrong, []);
    });
    await r.close();
  },
  async cookies() {
    const r = await rover("cookies");
    const accept = async h => { const from = hits.length; await r.open(h); const t = await r.call("rover_cookie_accept"); await sleep(200); return { t: t.text, isError: t.isError, hits: hits.slice(from).filter(x => x.startsWith("ck")) }; };
    const banner = label => `<div class=x9><p>We use cookies.</p>${button(label, "ck-yes")}</div>`;
    await check("cookie banners: usual accept labels", async () => {
      const missed = [];
      for (const l of ["Tout accepter", "Accepter &amp; Fermer", "Accepter et fermer", "Accepter tous les cookies", "Accepter les cookies", "J’accepte", "J'accepte", "Accept", "Accept all cookies", "Accept all &amp; continue", "Allow all", "I agree", "Got it", "OK", "Alle akzeptieren"]) if ((await accept(banner(l))).hits.join() !== "ck-yes") missed.push(l);
      assert.deepEqual(missed, []);
    });
    await check("cookie banners: a refusal or a settings button is never clicked", async () => {
      for (const l of ["Continuer sans accepter", "Accept only necessary cookies", "Accepter uniquement les essentiels", "Tout refuser", "Manage cookies"]) { const a = await accept(banner(l)); assert.deepEqual(a.hits, [], l); assert.match(a.t, /No cookie banner/); }
      assert.deepEqual((await accept(button("Continuer sans accepter", "ck-no") + button("Tout accepter", "ck-yes"))).hits, ["ck-yes"]);
    });
    await check("cookie banners: an unrelated OK or Accept button is never clicked", async () => {
      assert.deepEqual((await accept(button("OK", "ck-search") + banner("Accepter"))).hits, ["ck-yes"]);
      assert.deepEqual((await accept(`<main>${button("Accept", "ck-invite")}${button("OK", "ck-search")}</main><footer>Cookies and privacy policy</footer>`)).hits, []);
    });
    await check("cookie banners: covered button in the page, real one in an iframe", async () => {
      const frame = `<iframe style="position:fixed;inset:0;width:100%;height:100%" src="${url(banner("Accept all")).replace(/&/g, "&amp;")}"></iframe>`;
      assert.deepEqual((await accept(`<div>cookies ${button("Accept", "ck-covered")}</div>${frame}`)).hits, ["ck-yes"]);
    });
    await r.close();
  },
  async downloads() {
    const r = await rover("downloads"); const link = (id, path, delay = 0) => `<button id=${id} onclick="setTimeout(()=>{location.href='${ORIGIN}/file/${path}'},${delay})">${id}</button>`;
    const wait = async (n, timeout = 8000) => { const t = await r.call("rover_download", { action: "wait", savePath: join(W, "dl", n), timeout }); return t.isError ? t.text : JSON.parse(t.text); };
    await check("download already finished before wait", async () => { await r.open(link("a", "fast.bin")); await r.ok("rover_click", { selector: "#a" }); await sleep(800); const d = await wait("1"); assert.equal(d.filename, "fast.bin", String(d)); assert.equal(readFileSync(d.path).length, 2000); });
    await check("download still running when wait is called", async () => {
      await r.open(link("a", "slow.bin?ms=3500")); await r.ok("rover_click", { selector: "#a" });
      assert.match(String(await wait("2", 1000)), /still downloading/); const d = await wait("2"); assert.equal(d.filename, "slow.bin", String(d)); assert.equal(readFileSync(d.path).length, 2000);
    });
    await check("two exports in a row: each wait gets its own file", async () => {
      await r.open(link("a", "one.bin", 1500) + link("b", "two.bin", 1500));
      await r.ok("rover_click", { selector: "#a" }); assert.equal((await wait("3")).filename, "one.bin"); await sleep(300);
      await r.ok("rover_click", { selector: "#b" }); assert.equal((await wait("4")).filename, "two.bin");
    });
    await check("another open tab's download is left alone, a finished one is not served after a reconnect", async () => {
      await r.open(link("a", "other-tab.bin")); await r.ok("rover_click", { selector: "#a" }); await sleep(600);
      await r.open("nothing here"); assert.match(String(await wait("5", 700)), /No download started/);
      await r.open(link("a", "before.bin"), "DL"); await r.ok("rover_click", { selector: "#a" }); await sleep(600); await r.ok("rover_reconnect"); assert.match(String(await wait("6", 700)), /No download started/);
    });
    await r.close();
  },
  async secrets() {
    const env = { ROVER_VAR_ONE: "first-secret-value", ROVER_VAR_TWO: "second secret/value" }; const r = await rover("secrets", env); const leaks = t => Object.values(env).flatMap(v => [v, encodeURIComponent(v), v.slice(0, 8)]).filter(v => t.includes(v));
    await check("script output never shows a secret", async () => {
      await r.open("<label>One <input id=u></label><label>Two <input id=d></label><select id=s><option>first-secret-value</option></select>");
      const one = "{{env:ROVER_VAR_ONE}}", two = "{{env:ROVER_VAR_TWO}}";
      const t = await r.ok("rover_script", { delayMin: 1, delayMax: 2, stopOnError: false, steps: [{ do: "type", selector: "#u", text: one }, { do: "type", selector: "#d", text: two }, { do: "fill", fields: { One: one, Two: two } }, { do: "select", selector: "#s", value: one },
        { do: "eval", code: "document.querySelector('#u').value + '|' + document.querySelector('#d').value", as: "seen" }, { do: "wait", text: one + " missing", timeout: 200 },
        ...[0, 20, 28, 36, 44, 52, 60].map(n => ({ do: "navigate", url: `${ORIGIN}/p?pad=${"x".repeat(n)}&k=${two}` }))] });
      assert.deepEqual(leaks(t), [], t); assert.match(t, /••••/);
      assert.match(await r.js("location.search"), /second(%20| )secret/);
    });
    await check("a failed tool call is flagged as an error", async () => assert((await r.call("rover_click", { id: 999999 })).isError));
    await check("upload of a file with a comma in its name", async () => {
      const f = join(W, "a, b.txt"); writeFileSync(f, "1"); await r.open("<input id=f type=file>"); await r.ok("rover_upload", { selector: "#f", filePath: f }); assert.equal(await r.js("document.querySelector('#f').files[0].name"), "a, b.txt");
    });
    await r.close();
  },
  async ownTab() {
    const env = { ROVER_CDP_PORT: String(await freePort()), ROVER_OWN_TAB: "1" }; const x = await rover("own-x", { ...env, ROVER_USER_DATA_DIR: join(W, "shared") }); const nav = (r, t) => r.ok("rover_navigate", { url: url("x", t) });
    await nav(x, "X"); const y = await rover("own-y", env);
    await check("ROVER_OWN_TAB: first call lists its own active tab", async () => assert.match(await y.ok("rover_tabs", { action: "list" }), /^\s*\*.*about:blank/m));
    await check("ROVER_OWN_TAB: closing its tab or reconnecting never takes over another Rover's tab", async () => {
      await nav(y, "Y"); await y.ok("rover_tabs", { action: "close" }); await nav(y, "Y2"); assert.equal(await x.js("document.title"), "X"); assert.equal(await y.js("document.title"), "Y2");
      await y.ok("rover_tabs", { action: "close" }); await y.ok("rover_reconnect"); await nav(y, "Y3"); assert.equal(await x.js("document.title"), "X"); assert.equal(await y.js("document.title"), "Y3");
    });
    await check("ROVER_OWN_TAB: parallel first calls share one tab", async () => {
      const z = await rover("own-z", env); const before = (await x.ok("rover_tabs", { action: "list" })).match(/\[\d+\]/g).length;
      await Promise.all([nav(z, "Z"), z.call("rover_page"), z.call("rover_tabs", { action: "list" })]); assert.equal(await z.js("document.title"), "Z");
      assert.equal((await x.ok("rover_tabs", { action: "list" })).match(/\[\d+\]/g).length, before + 1); await z.close();
    });
    await x.close(); await y.close();
  },
  async browsers() {
    await check("ROVER_USER_DATA_DIR alone: own browser, found again by the next Rover, shared port file untouched", async () => {
      const a = await rover("dir", { ROVER_USER_DATA_DIR: "~/work" }); await a.open("x", "WORK"); await a.close();
      assert(existsSync(join(W, "dir", "work", "DevToolsActivePort")), "~ not expanded or wrong profile"); assert(!existsSync(join(W, "dir", ".rover-mcp", "cdp-port")));
      const b = await rover("dir", { ROVER_USER_DATA_DIR: "~/work" }); assert.match(await b.ok("rover_tabs", { action: "list" }), /t=WORK/); await b.close();
    });
    await check("ROVER_CDP_PORT with its profile already open elsewhere: fast, clear error", async () => {
      const profile = join(W, "taken"); const a = await rover("p1", { ROVER_CDP_PORT: String(await freePort()), ROVER_USER_DATA_DIR: profile }); await a.ok("rover_tabs", { action: "list" });
      assert(!existsSync(join(W, "p1", ".rover-mcp", "cdp-port")), "explicit port written to the shared file");
      const b = await rover("p2", { ROVER_CDP_PORT: String(await freePort()), ROVER_USER_DATA_DIR: profile }); const t0 = Date.now(); const t = await b.call("rover_tabs", { action: "list" });
      assert(t.isError && /already open/.test(t.text), t.text); assert(Date.now() - t0 < 12_000, `${Date.now() - t0} ms`); await a.close(); await b.close();
    });
  },
};

try {
  const only = process.argv.slice(2);
  await Promise.all(Object.entries(groups).filter(([n]) => !only.length || only.includes(n)).map(([n, g]) => g().catch(e => { results.push(false); console.log(`FAIL group ${n}: ${String(e.message).slice(0, 300)}`); })));
} finally {
  for (const pid of existsSync(join(W, "pids")) ? readFileSync(join(W, "pids"), "utf8").trim().split("\n") : []) { try { process.kill(Number(pid)); } catch {} }
  http.close(); await sleep(1000); rmSync(W, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
console.log(`\n${results.filter(Boolean).length}/${results.length} passed — audit regressions`);
process.exit(results.every(Boolean) ? 0 : 1);
