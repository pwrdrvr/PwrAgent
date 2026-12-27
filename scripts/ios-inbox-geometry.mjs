#!/usr/bin/env node
// Measure the iOS action inbox in real Chromium at iPhone sizes, and capture
// screenshots. jsdom has no layout, so what fits is checked here.
//
//   node scripts/ios-inbox-geometry.mjs [--source <dir with client.ts and Web/>] [--out <dir>]
//
// The page is the real bundle (esbuild, as Xcode builds it). Only the
// computers are fake. `--source` captures an older page for comparison, and
// then only checks that it opens.
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Playwright is a desktop development dependency.
const { chromium } = createRequire(join(root, "apps/desktop/package.json"))("@playwright/test");
const option = (name, fallback) => { const at = process.argv.indexOf(name); return resolve(at < 0 ? fallback : process.argv[at + 1]); };
const source = option("--source", join(root, "apps/ios")), out = option("--out", join(root, ".local/ios-inbox-geometry"));
const current = existsSync(join(source, "inbox.ts"));
const viewer = join(root, "packages/federation/relay/viewer.ts");
mkdirSync(out, { recursive: true });

const fake = join(out, "fake-viewer.ts");
writeFileSync(fake, `export * from ${JSON.stringify(viewer)};
import { inboxFleet } from ${JSON.stringify(join(root, "scripts/ios-inbox-fixture.mjs"))};
const fleet = globalThis.__fleet = inboxFleet(globalThis.__scene.machines);
export const openViewer = fleet.openViewer;
`);
cpSync(join(source, "Web"), join(out, "Web"), { recursive: true });
await build({
  entryPoints: [join(source, "client.ts")], bundle: true, platform: "browser", target: "safari18",
  outfile: join(out, "Web/client.js"), logLevel: "error",
  plugins: [{
    name: "fake-owner",
    setup(b) { b.onResolve({ filter: /relay\/viewer$/ }, ({ importer }) => importer.startsWith(out) || importer.includes("ios-inbox-fixture") ? undefined : { path: fake }); },
  }],
});

const id = n => "00000000-0000-4000-8000-00000000000" + n, now = Date.now(), ago = minutes => now - minutes * 60_000;
const labels = { approval: "Approval", "mcp-approval": "App approval", questionnaire: "Questions", question: "Question", todo: "To-do" };
const waiting = (key, kind, title, minutes, { project, thread, detail, ...rest }) => ({ item: { key, kind, label: labels[kind], title, openedAtMs: ago(minutes),
  backend: "codex", threadId: "thread-" + key, threadTitle: thread, ...(detail && { detail }), ...(project && { project }), ...(kind !== "todo" && { blocking: true }) }, ...rest });
const choices = [{ id: "accept", label: "Approve once", effect: "allow", role: "primary" },
  { id: "session", label: "Approve for this session", effect: "allow", role: "other" }, { id: "decline", label: "Decline", effect: "decline", role: "decline" }];
const projects = { web: { label: "storefront", repositories: ["github.com/acme/storefront"] }, api: { label: "orders-api", repositories: ["github.com/acme/orders-api"] } };
const diff = "@@ -14,7 +14,9 @@ export function retry(job) {\n   const attempts = job.attempts ?? 0;\n-  if (attempts > 3) throw new Error(\"gave up\");\n+  if (attempts > limit(job)) {\n+    return park(job);\n+  }\n   return delay(attempts);";
const machines = [
  { id: id(1), name: "Studio", projects, items: [
    waiting("s1", "approval", "Codex wants to run a command", 4, { project: "web", thread: "Ship the checkout redesign", detail: "pnpm db:migrate --env staging",
      request: { title: "Codex wants to run a command", fields: [], choices, note: "Approving for this session also allows later commands that start the same way.", sections: [
        { kind: "text", text: "The new checkout reads a column that staging does not have yet. This applies the two pending migrations." },
        { kind: "code", label: "Command", text: "pnpm db:migrate --env staging --only 20261201_add_checkout_state,20261203_backfill_checkout_state" }, { kind: "fact", label: "Folder", text: "~/work/storefront" },
        { kind: "warning", text: "This command uses the network." }] } }),
    waiting("s2", "todo", "Merge the retry fix once CI is green", 95, { project: "api", thread: "Orders retry storm", detail: "All 14 checks passed." }),
  ], threads: [{ id: "a", title: "Ship the checkout redesign", updatedAt: ago(4), attention: "approval" }, { id: "b", title: "Orders retry storm", updatedAt: ago(20), attention: "review" }] },
  { id: id(2), name: "Mini", projects, items: [
    waiting("m1", "questionnaire", "Which region should the new queue use?", 22, { project: "api", thread: "Move orders to the regional queue",
      request: { title: "Codex has 2 questions", sections: [], choices: [{ id: "submit", label: "Send answers", effect: "allow", role: "primary" }, { id: "dismiss", label: "Dismiss", effect: "decline", role: "decline" }], fields: [
        { id: "r", label: "Which region should the new queue use?", kind: "single", required: true, other: true, options: [{ value: "us", label: "us-east-1 (Recommended)", description: "Beside the database. Adds no latency." }, { value: "eu", label: "eu-west-1", description: "Closer to the new customers." }] },
        { id: "d", label: "What should happen to the old queue?", kind: "single", required: true, options: [{ value: "drain", label: "Drain it, then delete it" }, { value: "keep", label: "Keep it for a week" }] }] } }),
    waiting("m2", "approval", "Codex wants to change 2 files", 210, { project: "api", thread: "Orders retry storm",
      request: { title: "Codex wants to change 2 files", fields: [], choices, sections: [{ kind: "diff", label: "src/queue/retry.ts", text: diff }, { kind: "diff", label: "src/queue/limits.ts", text: diff }] } }),
  ], threads: [{ id: "c", title: "Move orders to the regional queue", updatedAt: ago(22), attention: "input" },
    { id: "d", title: "Orders retry storm", updatedAt: ago(1), attention: "approval" }] },
];
const travel = extra => ({ id: id(3), name: "Avery’s 16-inch MacBook Pro", ...extra });
const scenes = {
  list: { machines },
  small: { machines: [...machines, travel({ state: "not-responding" }), { id: id(4), name: "Build box", version: 10 }], width: 320, height: 568 },
  empty: { machines: [{ id: id(1), name: "Studio" }, { id: id(2), name: "Mini" }] },
  partial: { machines: [{ id: id(1), name: "Studio" }, travel({ state: "not-responding" })], width: 320, height: 568 },
  approval: { machines, open: "run a command" },
  questions: { machines, open: "Which region", width: 320, height: 700 },
  diff: { machines, open: "change 2 files", width: 320, height: 568 },
};
const failures = [];
const browser = await chromium.launch();
try {
  await Promise.all(Object.entries(scenes).filter(([name]) => current || name === "list").map(async ([name, scene]) => {
    const expect = (ok, message) => { if (!ok) failures.push(name + ": " + message); };
    const width = scene.width ?? 375;
    const page = await browser.newPage({ viewport: { width, height: scene.height ?? 667 }, deviceScaleFactor: 2, hasTouch: true });
    page.on("pageerror", error => failures.push(name + ": " + error.message));
    const host = { id: id(1), hostname: "studio.example.com", label: "Studio", key: "A".repeat(43), team: "team.cloudflareaccess.com", device: "A".repeat(43), protocol: 3, provisioned: true };
    await page.addInitScript(`(() => {
      globalThis.__scene = ${JSON.stringify(scene)};
      window.webkit = { messageHandlers: { phone: { postMessage: async ({ action, slot }) =>
        action === "read" && slot === "hosts" ? ${JSON.stringify(JSON.stringify([host]))} : action === "public" ? "${"A".repeat(43)}" : action === "open" ? "ready" : "" } } };
    })();`);
    await page.goto(pathToFileURL(join(out, "Web/index.html")).href);
    await page.locator("#attention").click();
    if (!current) {
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(out, "before.png") });
      return;
    }
    await page.locator("#inbox").click();
    await page.locator(".inbox-row, .inbox-gaps, #main > p").first().waitFor();
    if (scene.open) {
      await page.locator(".inbox-row", { hasText: scene.open }).click();
      await page.locator(".inbox-actions button").first().waitFor();
    }
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(out, name + ".png") });
    const facts = await page.evaluate(open => {
      const box = node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const shown = [...document.querySelectorAll("button, select, summary, .inbox-option, .inbox-field textarea")].filter(node => node.offsetParent);
      const pane = document.getElementById(open ? "detail-main" : "main");
      return { wide: [document.documentElement, pane].map(node => node.scrollWidth - node.clientWidth),
        controls: shown.map(node => ({ name: node.getAttribute("aria-label") ?? node.textContent.trim().slice(0, 40), inside: pane.contains(node), ...box(node) })),
        dock: [...document.querySelectorAll("#tabs button")].map(node => ({ name: node.textContent, cut: node.scrollWidth > node.clientWidth + 1, ...box(node) })),
        gap: box(pane), rows: [...document.querySelectorAll(".inbox-row")].map(box) };
    }, !!scene.open);
    expect(facts.wide.every(value => value <= 0), "the page scrolls sideways by " + facts.wide);
    // The list moves aside under an open item.
    for (const control of facts.controls.filter(({ inside }) => inside || !scene.open)) {
      expect(control.left >= -.5 && control.right <= width + .5, control.name + " leaves the screen: " + control.left + " to " + control.right);
      if (control.inside) expect(control.height >= 44, control.name + " is " + control.height + "px high to touch");
    }
    if (!scene.open) for (const tab of facts.dock) expect(!tab.cut && tab.width >= 44, tab.name + " is cut in the dock: " + tab.width);
    for (const [i, row] of facts.rows.entries()) if (i && !scene.open) expect(row.top >= facts.rows[i - 1].bottom - .5, "row " + i + " overlaps the one above");
    await page.close();
  }));
} finally {
  await browser.close();
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else console.log("The inbox holds in " + Object.keys(scenes).length + " scenes. Screenshots: " + out);
