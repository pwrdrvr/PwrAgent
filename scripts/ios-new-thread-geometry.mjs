#!/usr/bin/env node
// Measure the iOS New thread sheet in real Chromium at iPhone sizes, and
// capture screenshots. jsdom has no layout, so what fits is checked here.
//
//   node scripts/ios-new-thread-geometry.mjs [--out <dir>]
//
// The page is the real bundle (esbuild, as Xcode builds it). Only the
// computers are fake: openViewer serves their launch targets.
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Playwright is a desktop development dependency.
const { chromium } = createRequire(join(root, "apps/desktop/package.json"))("@playwright/test");
const at = process.argv.indexOf("--out");
const out = resolve(at < 0 ? join(root, ".local/ios-new-thread-geometry") : process.argv[at + 1]);
const viewer = join(root, "packages/federation/relay/viewer.ts");
mkdirSync(out, { recursive: true });

const fake = join(out, "fake-viewer.ts");
writeFileSync(fake, `export * from ${JSON.stringify(viewer)};
import { ReadError, tuple } from ${JSON.stringify(viewer)};
export async function openViewer(host, identity, signal, changed, offline) {
  identity.socket.addEventListener("close", () => { if (!signal.aborted) offline(); });
  const noop = () => {}, scene = globalThis.__scene;
  return {
    navigation: 5, todos: 0, scopes: 15, dashboard: false, actions: true, images: true, launch: !scene.old,
    checkLiveness: noop, close: () => identity.socket.close(), followThread: noop, followText: noop,
    async read(method, params) {
      if (method === "connect.image") return tuple(scene.blind);
      if (scene.working && method !== "collection.read") return new Map([[4, "dispatching"]]);
      if (method === "command.dispatch") {
        scene.backends = scene.backends.map(backend => ({ ...backend, models: backend.models.slice(1), opens: backend.models[1]?.[0] }));
        throw new ReadError(0x0404, scene.refusal, false);
      }
      if (params.get(1) === 2) {
        const model = ([id, label, group, effort, efforts, speeds]) => tuple(id, label, group, effort, efforts, speeds);
        const rows = [tuple("scratch", "Scratch", "scratch"), tuple("app", scene.project ?? "PwrAgnt", "project", undefined, scene.old ? undefined : "worktree",
          scene.environments?.map(name => tuple(name.toLowerCase(), name)), scene.environments?.[0].toLowerCase())];
        const backends = scene.backends.map(({ id, label, models, opens, access = ["default", "auto", "full-access"] }) => scene.old ? tuple(id, label)
          : tuple(id, label, undefined, tuple(models.map(model), undefined, opens, undefined, access, scene.access ?? "default")));
        return new Map([[6, scene.scratch ? rows : rows.reverse()], [10, tuple(backends, backends[0].get(1))]]);
      }
      return new Map([[6, []]]);
    },
  };
}
`);
cpSync(join(root, "apps/ios/Web"), join(out, "Web"), { recursive: true });
await build({
  entryPoints: [join(root, "apps/ios/client.ts")], bundle: true, platform: "browser", target: "safari18",
  outfile: join(out, "Web/client.js"), logLevel: "error",
  plugins: [{
    name: "fake-owner",
    setup(b) { b.onResolve({ filter: /relay\/viewer$/ }, ({ importer }) => importer === fake ? undefined : { path: fake }); },
  }],
});

const hosts = names => names.map((label, i) => ({ id: "00000000-0000-4000-8000-00000000000" + (i + 1), hostname: "mac" + i + ".example.com", label,
  key: "A".repeat(43), team: "team.cloudflareaccess.com", device: "A".repeat(43), protocol: 3, provisioned: true }));
const levels = ["low", "medium", "high", "xhigh"], codex = { id: "codex", label: "Codex", opens: "terra", models: [
  ["terra", "GPT-6.1 Terra", undefined, "high", levels, ["standard", "fast"]], ["sol", "GPT-6.1 Sol", undefined, "medium", levels, ["standard", "fast", "ultrafast"]]] };
const claude = { id: "claude", label: "Claude", opens: "opus", models: [["opus", "Opus 5.6", undefined, "high", levels]] };
const long = { id: "codex", label: "Codex", opens: "@x/y", models: [
  ["@x/y", "Refuseless / community-model-70b-instruct-q6_K_M", "Refuseless", "xhigh", levels, ["standard", "fast"]]] };
const scenes = {
  opens: { names: ["Studio", "Mini"], backends: [codex, claude], environments: ["Web app", "iPhone app"] },
  writing: { names: ["Studio", "Mini"], backends: [codex, claude], width: 375, height: 407, text: "The settings header overlaps on small phones. Fix it like the second shot.", fast: true },
  long: { names: ["Avery’s 16-inch MacBook Pro", "Mini"], project: "customer-notifications-service", backends: [long, claude], width: 320, height: 352, text: "Fix the flaky test",
    access: "full-access", environments: ["Notifications service with local queues"] },
  setup: { names: ["Studio", "Mini"], backends: [codex, claude], environments: ["Web app"], text: "Fix the flaky test", start: true, working: true, width: 320, height: 420 },
  plain: { names: ["Studio"], scratch: true, backends: [{ id: "acp:x", label: "Local agent", models: [], access: ["default"] }] },
  old: { names: ["Studio", "Mini"], old: true, backends: [codex, claude], width: 320, height: 568 },
  refused: { names: ["Studio", "Mini"], backends: [codex, claude], text: "Fix the flaky test", start: true, width: 320, height: 352,
    refusal: "GPT-6.1 Terra is no longer available on this computer. Choose another model." },
};

const failures = [];
const browser = await chromium.launch();
try {
  await Promise.all(Object.entries(scenes).map(async ([name, scene]) => {
    const expect = (ok, message) => { if (!ok) failures.push(name + ": " + message); };
    const page = await browser.newPage({ viewport: { width: scene.width ?? 375, height: scene.height ?? 667 }, deviceScaleFactor: 2, hasTouch: true });
    page.on("pageerror", error => failures.push(name + ": " + error.message));
    await page.addInitScript(`(() => {
      globalThis.__scene = ${JSON.stringify(scene)};
      window.webkit = { messageHandlers: { phone: { postMessage: async ({ action, slot }) => {
        if (action === "read" && slot === "hosts") return ${JSON.stringify(JSON.stringify(hosts(scene.names)))};
        return action === "public" ? "${"A".repeat(43)}" : action === "open" ? "ready" : "";
      } } } };
    })();`);
    await page.goto(pathToFileURL(join(out, "Web/index.html")).href);
    // The smallest phones start a thread from the Projects drawer.
    if ((scene.width ?? 375) > 351) await page.locator("#new-thread").click();
    else {
      await page.locator("#projects").click();
      await page.locator("#drawer-new-thread").click();
    }
    await page.locator(".start:enabled").waitFor();
    if (scene.text) await page.locator("#first-message").fill(scene.text);
    if (scene.fast) await page.getByLabel("Speed").selectOption("fast");
    if (scene.start) {
      await page.locator(".start").click();
      await page.locator(scene.working ? ".new-thread-progress:visible" : ".new-thread-error:visible").waitFor();
      // The computer has dropped the model. A Start that is off has to look it.
      if (!scene.working) await page.waitForFunction(() => document.querySelector(".pick.model.lost"));
    }
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(out, name + ".png") });
    const facts = await page.evaluate(() => {
      const box = node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const sheet = document.getElementById("new-thread-sheet"), shown = selector => [...sheet.querySelectorAll(selector)].filter(node => node.offsetParent);
      return {
        sheet: box(sheet), scrolls: sheet.scrollHeight - sheet.clientHeight, wide: sheet.scrollWidth - sheet.clientWidth,
        controls: shown(".pick, button").map(node => ({ name: node.getAttribute("aria-label") ?? node.querySelector("select")?.ariaLabel ?? node.textContent,
          ...box(node), cut: [...node.querySelectorAll("span")].some(text => text.scrollWidth > text.clientWidth), touch: box(node.querySelector("select") ?? node) })),
      };
    });
    expect(facts.sheet.height <= (scene.text ? 300 : 260), "the sheet is " + facts.sheet.height + "px tall");
    expect(facts.scrolls <= 0 && facts.wide <= 0, "the sheet scrolls by " + facts.scrolls + ", " + facts.wide);
    for (const [i, a] of facts.controls.entries()) {
      expect(a.left >= 0 && a.right <= (scene.width ?? 375) && a.bottom <= facts.sheet.bottom, a.name + " leaves the sheet");
      expect(a.touch.height >= 44, a.name + " is " + a.touch.height + "px high to touch");
      for (const b of facts.controls.slice(i + 1)) {
        expect(a.right <= b.left + .5 || b.right <= a.left + .5 || a.bottom <= b.top + .5 || b.bottom <= a.top + 4.5, a.name + " overlaps " + b.name);
      }
    }
    const dot = () => page.evaluate(() => getComputedStyle(document.querySelector(".start .dot")).backgroundColor);
    expect((await dot() === "rgb(255, 138, 31)") === (!scene.start || !!scene.working), "Start looks " + await dot());
    for (const control of facts.controls) if (/^(Access|Workspace)$/.test(control.name)) expect(!control.cut, control.name + " is cut short");
    const environment = facts.controls.find(control => control.name === "Environment");
    expect(!environment || !environment.cut || environment.width >= 50, "a long environment name has only " + environment?.width + "px");
    const model = facts.controls.find(control => control.name === "Model");
    expect(model && (!model.cut || model.width >= 100), "a long model name has only " + model?.width + "px");
    await page.close();
  }));
} finally {
  await browser.close();
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else console.log("New thread sheet geometry holds in " + Object.keys(scenes).length + " scenes. Screenshots: " + out);
