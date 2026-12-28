#!/usr/bin/env node
// Measure the iPhone's Settings in a real browser at iPhone sizes, and capture
// screenshots. jsdom has no layout, so what fits is checked here.
//
//   node scripts/ios-settings-geometry.mjs [--webkit] [--out <dir>]
//
// The page is the real bundle (esbuild, as Xcode builds it). Only Swift and the
// computers are fake. --webkit uses Playwright's WebKit, which is closer to the
// iPhone, once `playwright install webkit` has fetched it.
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const desktop = createRequire(join(root, "apps/desktop/package.json"));
const playwright = desktop("@playwright/test"), { AxeBuilder } = desktop("@axe-core/playwright");
const at = process.argv.indexOf("--out"), engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const out = resolve(at < 0 ? join(root, ".local/ios-settings-geometry", engine) : process.argv[at + 1]);
const viewer = join(root, "packages/federation/relay/viewer.ts");
mkdirSync(out, { recursive: true });

const fake = join(out, "fake-viewer.ts");
writeFileSync(fake, `export * from ${JSON.stringify(viewer)};
import { ReadError, tuple } from ${JSON.stringify(viewer)};
export async function openViewer(host, identity, signal, changed, offline) {
  const scene = globalThis.__scene, noop = () => {};
  if (scene.revoked) throw (setTimeout(() => {}), new Error("Could not authenticate computer"));
  identity.socket.addEventListener("close", () => { if (!signal.aborted) offline(); });
  // The socket only listens once it has sent something.
  if (scene.way?.startsWith("direct")) identity.socket.send(new Uint8Array(1));
  if (scene.removed) setTimeout(() => offline(new ReadError(0x0203)), 60);
  return {
    navigation: 5, todos: 0, scopes: scene.scopes ?? 15, connect: scene.connect ?? 12, dashboard: !!scene.others, actions: true, routing: true, images: true, launch: true, steer: true,
    checkLiveness: noop, focusThread: noop, closeDashboard: noop, followThread: noop, followText: noop, close: () => identity.socket.close(),
    followDashboard: (_, listener) => listener.ready(),
    async read() {
      if (!scene.others) return new Map([[6, []], [10, tuple("complete", host.label)]]);
      return new Map([[2, new Uint8Array(32)], [3, tuple(1, 1)], [6, []], [10, tuple([tuple("local-" + host.id, "included"),
        ...scene.others.map(([name, state, access, version], i) => tuple("00000000-0000-4000-8000-0000000000" + (40 + i), state, access, name, version))], 90, "local-" + host.id, host.label)]]);
    },
  };
}
`);
cpSync(join(root, "apps/ios/Web"), join(out, "Web"), { recursive: true });
await build({
  entryPoints: [join(root, "apps/ios/client.ts")], bundle: true, platform: "browser", target: "safari18", logLevel: "error",
  define: { PWRAGENT_BUILD_COMMIT: '"3f9c2e71ab5d"', PWRAGENT_BUILD_MODIFIED: "false", PWRAGENT_BUILD_CONFIGURATION: '"Release"' },
  outfile: join(out, "Web/client.js"),
  plugins: [{ name: "fake-owner", setup(b) { b.onResolve({ filter: /relay\/viewer$/ }, ({ importer }) => importer === fake ? undefined : { path: fake }); } }],
});

const computers = names => names.map((label, i) => ({ id: "00000000-0000-4000-8000-00000000000" + (i + 1), label,
  hostname: ["studio", "mini", "office", "attic"][i] + ".example.com", key: "k7Qm2x".padEnd(43, "A"), device: ("h4Xw9pLz" + i).padEnd(43, "A"),
  team: "example-team.cloudflareaccess.com", protocol: 3, provisioned: true }));
const others = [["Mini", "included", 7, 12], ["Laptop", "included", 3, 12], ["Office PC", "included", 7, 9], ["Attic", "not-responding"]];
const long = ["Avery’s extraordinarily well-named 16-inch MacBook Pro upstairs", "Mini"];
const scenes = {
  root: { names: ["Studio", "Office"], others },
  "root-preferences": { names: ["Studio", "Office"], others, bottom: true, preferences: { model: "recent", links: "app", enter: "send" } },
  "root-small": { names: ["Studio", "Office"], others, width: 320, height: 568 },
  "root-saved": { names: ["Studio", "Office"], others, to: "Saved threads" },
  "root-saved-delete": { names: ["Studio", "Office"], others, clear: true, to: "Delete saved threads?" },
  "root-saved-unknown": { names: long, unreadable: true, to: "Saved threads", width: 320, height: 568, preferences: { text: "largest" } },
  "root-long": { names: long, width: 320, height: 568 },
  "root-large-text": { names: ["Studio", "Office"], others, preferences: { text: "largest" }, width: 375, height: 667 },
  "connect-signed-out": { names: ["Studio"], signedOut: true, to: "PwrDrvr Connect" },
  "connect-signed-in": { names: ["Studio"], account: "Harold’s very long workspace name for all of the computers", to: "PwrDrvr Connect" },
  "connect-problem": { names: ["Studio"], signedOut: true, joins: true, to: "PwrDrvr Connect" },
  connected: { names: ["Studio"], others, open: "Studio" },
  "connected-others": { names: ["Studio"], others, open: "Studio", to: "Other computers through Studio" },
  relay: { names: ["Studio"], others, account: "Home", signedOut: true, way: "relay", open: "Studio" },
  "direct-lan": { names: long, others: [], account: "Home", signedOut: true, way: "direct-lan", open: "Avery’s", width: 320, height: 568 },
  "direct-wan": { names: ["Studio"], others, account: "Home", signedOut: true, way: "direct-wan", open: "Studio" },
  "sign-in": { names: ["Studio"], signedOut: true, open: "Studio" },
  offline: { names: ["Studio"], fail: "access:http-530", open: "Studio" },
  "no-internet": { names: ["Studio"], fail: "access:no-internet", open: "Studio", width: 320, height: 568 },
  removed: { names: ["Studio"], removed: true, open: "Studio" },
  "read-only-old": { names: ["Studio"], others: [["Mini", "included", 3, 9]], scopes: 3, connect: 9, open: "Studio" },
  "read-only-old-more": { names: ["Studio"], others: [["Mini", "included", 3, 9]], scopes: 3, connect: 9, open: "Studio", to: "What this iPhone may do" },
  forget: { names: ["Studio"], others, open: "Studio", forget: true },
  long: { names: long, others: [["Avery’s second unusually well-named MacBook Pro", "included", 7, 7]], open: "Avery’s", width: 320, height: 568 },
  "large-text": { names: ["Studio"], others, open: "Studio", preferences: { text: "largest" }, width: 375, height: 667 },
  pair: { names: ["Studio"], others, pair: true },
  none: { names: [] },
  "none-settings": { names: [], alone: true },
};

const failures = [], browser = await playwright[engine].launch();
async function run(name, scene) {
  const { width = 393, height = 852 } = scene;
  // A page that owns axe has to come from a context of its own.
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true, reducedMotion: "reduce", locale: "en-GB", bypassCSP: true });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const expect = (ok, text) => { if (!ok) failures.push(name + ": " + text); };
  page.on("pageerror", error => failures.push(name + ": " + error));
  await page.addInitScript(({ scene, hosts }) => {
    globalThis.__scene = scene;
    const signedAt = Date.now() - 2 * 86400000;
    window.phoneApp = { version: "0.1.0", build: "1", system: "26.2", preferences: JSON.stringify(scene.preferences ?? {}) };
    const waits = {};
    window.webkit = { messageHandlers: { phone: { postMessage: async ({ action, slot, id, saved, connect }) => {
      if (connect === "relay") {
        if (!scene.way) throw new Error("access:connect-sign-in");
        if (action === "open") return "ready:direct";
        if (action !== "next") return "";
        return !waits[id] && scene.way !== "relay" ? (waits[id] = true, "direct:" + scene.way) : new Promise(() => {});
      }
      if (connect === "signIn") throw new Error("access:no-internet");
      if (connect) return JSON.stringify(scene.account ? { signedIn: true, workspace: scene.account, since: signedAt } : { signedIn: false });
      if (saved === "size" && !scene.unreadable) return JSON.stringify({ threads: 47, bytes: 6_240_000 });
      if (action === "read") return slot === "hosts" ? JSON.stringify(hosts) : "";
      if (action === "readLocal" && scene.forget) return JSON.stringify({ device: hosts[0].device, watched: [JSON.stringify([slot, "codex", "1"])], drafts: [[JSON.stringify([slot, "codex", "1"]), "x"], [JSON.stringify([slot, "codex", "2"]), "y"]] });
      if (action === "public") return hosts.find(host => host.id === slot).device;
      if (action === "open") {
        if (scene.fail) throw new Error(scene.fail);
        return scene.signedOut ? "sign-in" : "ready";
      }
      if (action === "accessStatus") return JSON.stringify(scene.signedOut ? { saved: false } : { saved: true, since: signedAt });
      if (action === "next") return new Promise(done => { waits[id] = done; });
      return "";
    } } } };
  }, { scene, hosts: computers(scene.names) });
  await page.goto(pathToFileURL(join(out, "Web/index.html")).href);
  // Until the computers have loaded, the page is not one a person can act on.
  await page.locator(scene.names.length ? "#dock" : "#main button").first().waitFor();
  await page.waitForTimeout(150);
  if (scene.alone) await page.locator("#main button", { hasText: "Settings" }).click();
  else if (scene.names.length) await page.evaluate(() => document.getElementById("settings").click());
  if (scene.open) await page.locator(".set-link", { hasText: scene.open }).first().click();
  if (scene.pair) await page.locator(".set-link", { hasText: "Pair another" }).click();
  if (scene.clear) await page.locator(".set-action.danger", { hasText: "Delete saved threads" }).click();
  if (scene.forget) await page.locator(".set-action.danger").click();
  if (scene.joins) await page.locator(".set-action", { hasText: "Sign in to PwrDrvr Connect" }).click();
  await page.waitForTimeout(150);
  const target = page.locator(scene.names.length || scene.alone ? "#detail-main" : "#main");
  // Everything below measures whatever is on the screen, so say what that must be.
  const title = scene.open ? scene.names.find(label => label.startsWith(scene.open)) : scene.pair ? "Pair a computer" : "Settings";
  if (scene.names.length || scene.alone) {
    const shown = await page.evaluate(() => document.getElementById("detail").hidden ? "the list" : document.getElementById("detail-title").textContent);
    expect(shown === title, "shows " + shown + " and not " + title);
  }
  if (scene.to) await page.locator(".set-group h2", { hasText: scene.to }).evaluate(node => { node.scrollIntoView({ block: "start" }); });
  if (scene.bottom || scene.forget) await target.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await page.screenshot({ path: join(out, name + ".png") });
  const wide = await target.evaluate(node => node.scrollWidth - node.clientWidth);
  expect(wide <= 0, "scrolls sideways by " + wide);
  const rows = await target.evaluate(node => [...node.querySelectorAll(".set-row, .set-hero h1, .set-foot, .set-group h2")].filter(row => row.checkVisibility()).map(row => {
    row.scrollIntoView({ block: "center" });
    const box = row.getBoundingClientRect(), frame = node.getBoundingClientRect();
    const text = [...row.querySelectorAll(".set-label, .set-value, .set-note")].filter(part => !part.hidden && part.textContent).map(part => {
      const range = document.createRange();
      range.selectNodeContents(part);
      const { left, right, top, bottom } = range.getBoundingClientRect();
      return { text: part.textContent, left, right, top, bottom };
    });
    const control = row.matches("button") ? row : row.querySelector("select, input");
    const hits = control && [[.1, .5], [.5, .5], [.95, .5]].map(([x, y]) => document.elementFromPoint(box.left + box.width * x, box.top + box.height * y))
      .every(hit => row.contains(hit));
    return { name: row.textContent.slice(0, 60), left: box.left - frame.left, right: frame.right - box.right, height: box.height, wide: row.scrollWidth - row.clientWidth, text, control: !!control, hits };
  }));
  if (scene.names.length && !scene.pair || scene.alone) expect(rows.length > 5, "has only " + rows.length + " rows");
  for (const { name: label, left, right, height, wide, text, control, hits } of rows) {
    expect(left >= 0 && right >= 0 && wide <= 1, label + " leaves the screen");
    if (control) expect(height >= 44 && hits, label + " is " + height + "px high" + (hits ? "" : " and is covered"));
    for (const [i, a] of text.entries()) {
      for (const b of text.slice(i + 1)) {
        expect(a.right <= b.left + .5 || b.right <= a.left + .5 || a.bottom <= b.top + 1.5 || b.bottom <= a.top + 1.5, "“" + a.text + "” is drawn over “" + b.text + "”");
      }
    }
  }
  const { violations } = await new AxeBuilder({ page }).options({ preload: false }).include(scene.names.length || scene.alone ? "#detail" : "#base").analyze();
  for (const { id, nodes } of violations) failures.push(name + ": axe " + id + " on " + nodes.map(({ target }) => target).join(", "));
  await context.close();
}
// A few pages at a time, as each one is mostly waiting.
const queue = Object.entries(scenes);
await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await run(...queue.shift()); }));
await browser.close();
for (const failure of failures) console.log("FAIL " + failure);
console.log(Object.keys(scenes).length + " scenes in " + engine + ", " + failures.length + " failures, screenshots in " + out);
process.exitCode = failures.length ? 1 : 0;
