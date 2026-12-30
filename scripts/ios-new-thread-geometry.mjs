#!/usr/bin/env node
// Measure the iOS New thread sheet, and the page of a thread that is being set
// up, in a real browser at iPhone sizes, and
// capture screenshots. jsdom has no layout, so what fits is checked here.
//
//   node scripts/ios-new-thread-geometry.mjs [--webkit] [--out <dir>]
//
// It uses Chromium. --webkit uses Playwright's WebKit, which is closer to the
// iPhone, once `playwright install webkit` has fetched it.
// The page is the real bundle (esbuild, as Xcode builds it). Only the
// computers are fake: openViewer serves their launch targets.
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Playwright is a desktop development dependency.
const playwright = createRequire(join(root, "apps/desktop/package.json"))("@playwright/test");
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
    navigation: 5, todos: 0, scopes: 15, starts: !!scene.steps && scene.steps !== "none", dashboard: false, actions: true, images: true, launch: !scene.old,
    checkLiveness: noop, close: () => identity.socket.close(), followThread: noop, followText: noop,
    async read(method, params) {
      if (method === "connect.image") return tuple(scene.blind);
      if (scene.steps && method.startsWith("command.")) {
        if (method === "command.dispatch") scene.sent = params;
        else if (scene.fails) throw new ReadError(0x0404, scene.fails, false);
        const now = Date.now(), { sent } = scene;
        const receipt = tuple(sent.get(3), sent.get(2), sent.get(5), "dispatching", now, now, now + 6e8, undefined, undefined, undefined,
          "thread.create", sent.get(6), tuple(1n, 0n));
        if (method === "command.receipt" && scene.steps !== "none") receipt.set(14, scene.steps.map(([id, began, ended, outcome]) =>
          tuple(id, now - began * 1000, ended === undefined ? undefined : now - ended * 1000, outcome)));
        return receipt;
      }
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
      return new Map([[6, method === "collection.read" && scene.steps ? [tuple("other", undefined, undefined, "Release notes for the next version of the app", undefined, 1, undefined, Date.now() - 9e5)
        .set(17, "codex").set(18, "recent").set(19, false)] : []]]);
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
const codexAll = { id: "codex", label: "OpenAI", opens: "GPT-6.1-Terra", models: [
  ...["GPT-6.3-Astra", "GPT-6.2-Sol", "GPT-6.1-Terra", "GPT-6-Luna"].map(name => [name, undefined, undefined, "high", [...levels, "max", ...name.endsWith("Astra") ? ["persistent"] : []], ["standard", "fast", "ultrafast"]]),
  ...["GPT-6.2-Astra", "GPT-6-Astra", "GPT-6.1-Sol", "GPT-6-Sol", "GPT-5.6-Sol"].map(name => [name, undefined, "Other", "medium", levels, ["standard", "fast"]])] };
const claudeAll = { id: "claude", label: "Claude", opens: "opus", models: [["opus", "Opus 5.6", undefined, "high", ["default", ...levels, "max"]],
  ["sonnet", "Sonnet 5.6", undefined, "medium", ["default", ...levels, "max"]], ["haiku", "Haiku 5.5"]] };
const grok = { id: "acp:grok", label: "Grok", opens: "grok", models: [["grok", "Grok 5", undefined, "high", ["high", "medium", "low"]]] };
const local = { id: "acp:x", label: "Local agent", models: [], access: ["default"] };
const started = [["codex", "GPT-6.3-Astra", "high", "fast"], ["claude", "opus", "xhigh"], ["codex", "GPT-6.2-Sol", "medium"], ["claude", "sonnet", "high"],
  ["acp:grok", "grok", "low"], ["codex", "gone", "low"]].map(([backend, model, effort, speed], i) => ({ backend, model, effort, speed, at: 100 - i }));
const all = [codexAll, claudeAll, grok, local], pick = { names: ["Studio", "Mini"], backends: all, recents: started, text: "Fix the flaky test" };
const scenes = {
  "picker-recent": { ...pick, picker: "Recent", width: 393, height: 852 },
  "picker-models": { ...pick, picker: "OpenAI", width: 393, height: 852 },
  "picker-persistent": { ...pick, picker: "OpenAI", row: "GPT-6.3-Astra", persistent: true, width: 375, height: 667 },
  "picker-default": { ...pick, picker: "Claude", row: "Opus 5.6", width: 320, height: 568 },
  "picker-plain": { ...pick, picker: "Local agent", row: "Local agent", closes: true, width: 393, height: 852 },
  "picker-search": { ...pick, picker: "Recent", search: "astra", width: 375, height: 407 },
  "picker-long": { names: ["Studio"], backends: [long, claude], recents: [{ backend: "codex", model: "@x/y", effort: "xhigh", speed: "fast", at: 1 }], picker: "Recent", width: 320, height: 568 },
  opens: { names: ["Studio", "Mini"], backends: [codex, claude], environments: ["Web app", "iPhone app"] },
  writing: { names: ["Studio", "Mini"], backends: [codex, claude], width: 375, height: 407, text: "The settings header overlaps on small phones. Fix it like the second shot.", fast: true },
  long: { names: ["Avery’s 16-inch MacBook Pro", "Mini"], project: "customer-notifications-service", backends: [long, claude], width: 320, height: 352, text: "Fix the flaky test",
    access: "full-access", environments: ["Notifications service with local queues"] },
  plain: { names: ["Studio"], scratch: true, backends: [{ id: "acp:x", label: "Local agent", models: [], access: ["default"] }] },
  old: { names: ["Studio", "Mini"], old: true, backends: [codex, claude], width: 320, height: 568 },
  refused: { names: ["Studio", "Mini"], backends: [codex, claude], text: "Fix the flaky test", start: true, width: 320, height: 352,
    refusal: "GPT-6.1 Terra is no longer available on this computer. Choose another model." },
};
// A thread that its computer is still making: its page, and its row.
const making = { names: ["Studio", "Mini"], backends: [codex, claude], environments: ["Web app"], text: "Fix the flaky test", worktree: true,
  steps: [["worktree", 48, 41], ["setup", 41]] };
const pages = {
  starting: { ...making, width: 393, height: 852 },
  "starting-keyboard": { ...making, width: 320, height: 352, names: ["Avery’s 16-inch MacBook Pro"], environments: ["Notifications service with local queues"],
    text: "The settings header overlaps on small phones when the project name is long. Fix it like the second shot.\n\nThen add a test for it." },
  "starting-old": { ...making, steps: "none" },
  "starting-failed": { ...making, width: 320, height: 568, fails: "The disk is full. Free some space on this computer, then start the thread again." },
};

const failures = [];
/** The picker has to be reachable and readable whole, at any size and with the keyboard up. */
async function checkPicker(page, name, scene, expect) {
  const sheet = page.locator(".model-sheet");
  await page.locator(".model-pill").click();
  await page.locator(".model-tabs button", { hasText: scene.picker }).click();
  if (scene.row) await page.locator(".model-row", { hasText: scene.row }).first().click();
  if (scene.persistent) await page.locator(".persistent").click();
  if (scene.search) await page.locator(".model-search").fill(scene.search);
  // A model with nothing left to choose closes the picker.
  if (scene.closes) await sheet.waitFor({ state: "hidden" });
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(out, name + ".png") });
  if (scene.closes) return;
  expect(await sheet.evaluate(node => node.open), "the picker closed with a level still to choose");
  const facts = await sheet.evaluate(sheet => {
    const box = node => { const { left, right, top, bottom, width, height } = node.getBoundingClientRect(); return { left, right, top, bottom, width, height }; };
    const seen = selector => [...sheet.querySelectorAll(selector)].filter(node => node.checkVisibility());
    const list = sheet.querySelector(".model-list");
    return {
      sheet: box(sheet), list: box(list), search: seen(".model-search").map(box)[0],
      lit: seen(".choices i").filter(bar => getComputedStyle(bar).backgroundColor === "rgb(255, 138, 31)").length,
      level: seen(".effort label").filter(label => label.querySelector("i")).findIndex(label => label.querySelector(":checked")) + 1, wide: list.scrollWidth - list.clientWidth,
      touch: seen("button, .choices label, .persistent, .model-search").map(node => ({ name: node.textContent || node.ariaLabel, ...box(node) })),
      foot: seen(".model-foot, .model-foot *").map(box), hit: seen(".choices label").map(node => {
        const { left, top, width, height } = node.getBoundingClientRect(), at = document.elementFromPoint(left + width / 2, top + height / 2);
        return { name: node.textContent, hit: node.contains(at), cut: node.querySelector("span").scrollWidth > node.clientWidth };
      }),
      rows: seen(".model-row").map(node => ({ name: node.textContent, ...box(node.querySelector(".name")), row: box(node), facts: node.querySelector(".runs") && box(node.querySelector(".runs")) })),
    };
  });
  const { width = 375, height = 667 } = scene;
  expect(facts.sheet.top >= 0 && facts.sheet.bottom <= height + .5, "the picker leaves the screen");
  expect(facts.list.height >= 96, "the list has only " + facts.list.height + "px");
  expect(facts.wide <= 0, "the list scrolls sideways by " + facts.wide);
  for (const { name, ...box } of facts.touch) expect(box.height >= 44 && box.width >= 44, name + " is " + box.width + " by " + box.height + "px to touch");
  expect(facts.lit === facts.level, facts.lit + " bars are lit for level " + facts.level);
  expect(!facts.search || facts.search.right <= width - 8, "the search field leaves the screen");
  for (const box of facts.foot) expect(box.left >= 0 && box.right <= width + .5 && box.bottom <= height + .5, "the level leaves the screen");
  for (const { name, hit, cut } of facts.hit) expect(hit && !cut, name + (hit ? " is cut short" : " cannot be tapped"));
  for (const { name, width, right, facts: beside } of facts.rows) {
    expect(width >= 90, name + " has only " + width + "px");
    expect(!beside || right <= beside.left + .5, name + " runs into its settings");
  }
}
/** The page of a thread that is being made. Its steps, its reason and the way back all have to fit. */
async function checkStarting(page, name, scene, expect) {
  await page.locator('select[aria-label="Workspace"]').selectOption("worktree");
  await page.locator(".start").click();
  await page.locator(scene.fails ? ".start-problem:visible" : scene.steps === "none" ? "#turn-state:visible" : ".startup .now").waitFor();
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(out, name + ".png") });
  const measure = () => page.evaluate(() => {
    const box = node => { const { left, right, top, bottom, width, height } = node.getBoundingClientRect(); return { left, right, top, bottom, width, height }; };
    const seen = selector => [...document.querySelectorAll(selector)].filter(node => node.checkVisibility());
    const list = document.getElementById("detail-content") ?? document.querySelector("#detail main"), nav = document.querySelector("#detail nav");
    return {
      nav: box(nav), wide: document.documentElement.scrollWidth - innerWidth, inner: list ? list.scrollWidth - list.clientWidth : 0,
      state: seen("#turn-state").map(box)[0], composer: seen("#detail footer").map(box)[0],
      steps: seen(".startup li").map(node => ({ name: node.textContent, ...box(node), text: box(node.querySelector("span")), time: box(node.querySelector("time")) })),
      buttons: seen("#detail .start-again button, #detail nav button").map(node => ({ name: node.ariaLabel || node.textContent, ...box(node) })),
      rows: seen("#main button.thread").map(node => ({ name: node.textContent, ...box(node), title: box(node.querySelector(".row-title")),
        when: box(node.querySelector(".row-age")), making: node.dataset.key.startsWith("start:"), at: box(node.querySelector("b")) })),
    };
  });
  const { width = 375, height = 667 } = scene, facts = await measure();
  expect(facts.wide <= 0 && facts.inner <= 0, "the page scrolls sideways by " + facts.wide + ", " + facts.inner);
  expect(!!facts.composer === !scene.fails && (!facts.composer || facts.composer.bottom <= height + .5), "the composer is " + JSON.stringify(facts.composer));
  expect(!!facts.state, "nothing says that it is starting");
  expect(await page.locator(".start-said").evaluate(node => node.offsetWidth <= 1), "the line for VoiceOver shows");
  expect(facts.steps.length === (scene.fails || scene.steps === "none" ? 0 : 3), facts.steps.length + " steps");
  for (const { name, text, time, ...row } of facts.steps) {
    expect(row.left >= 0 && row.right <= width, name + " leaves the page");
    expect(!time.width || text.right <= time.left + .5, name + " runs into its time");
  }
  for (const { name, ...box } of facts.buttons) {
    expect(box.height >= 44 && box.width >= 44, name + " is " + box.width + " by " + box.height + "px to touch");
    expect(box.left >= 0 && box.right <= width + .5, name + " leaves the page");
  }
  // Back in the list, its row comes first and looks like every other.
  await page.locator("#back").click();
  await page.waitForTimeout(700);
  await page.screenshot({ path: join(out, name + "-list.png") });
  const { rows } = await measure();
  expect(rows[0]?.making && rows.length === 1 + scene.names.length, "the list has " + rows.map(({ name }) => name).join(" / "));
  expect(!rows[1] || Math.abs(rows[0].title.left - rows[1].title.left) < 1, "the title does not line up with the next");
  for (const { name, title, when } of rows) expect(!when.width || title.right <= when.left + .5, name + " runs into its time");
  if (scene.fails) return;
  // Over another thread, the ring leads to it.
  await page.locator("#main button.thread").nth(1).click();
  await page.locator("#starting").waitFor();
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(out, name + "-ring.png") });
  const over = await measure();
  for (const { name, ...box } of over.buttons) {
    expect(box.height >= 44 && box.width >= 44, name + " is " + box.width + " by " + box.height + "px to touch");
    expect(box.left >= 0 && box.right <= width + .5, name + " leaves the title bar");
  }
  expect(Math.abs(over.nav.height - facts.nav.height) < 1, "the ring changes the title bar’s height");
}
const browser = await playwright[process.argv.includes("--webkit") ? "webkit" : "chromium"].launch();
try {
  await Promise.all(Object.entries({ ...scenes, ...pages }).map(async ([name, scene]) => {
    const expect = (ok, message) => { if (!ok) failures.push(name + ": " + message); };
    const page = await browser.newPage({ viewport: { width: scene.width ?? 375, height: scene.height ?? 667 }, deviceScaleFactor: 2, hasTouch: true });
    page.on("pageerror", error => failures.push(name + ": " + error.message));
    await page.addInitScript(`(() => {
      globalThis.__scene = ${JSON.stringify(scene)};
      window.webkit = { messageHandlers: { phone: { postMessage: async ({ action, slot }) => {
        if (action === "read" && slot === "hosts") return ${JSON.stringify(JSON.stringify(hosts(scene.names)))};
        if (action === "readLocal") return ${JSON.stringify(JSON.stringify({ device: "A".repeat(43), watched: [], drafts: [], recents: scene.recents ?? [] }))};
        return action === "public" ? "${"A".repeat(43)}" : action === "open" ? "ready" : "";
      } } } };
    })();`);
    await page.goto(pathToFileURL(join(out, "Web/index.html")).href);
    // The iPhone's own body text. Each desktop browser has another size.
    await page.evaluate(() => { document.documentElement.style.fontSize = "17px"; });
    // The smallest phones start a thread from the Projects drawer.
    if ((scene.width ?? 375) > 351) await page.locator("#new-thread").click();
    else {
      await page.locator("#projects").click();
      await page.locator("#drawer-new-thread").click();
    }
    await page.locator(".start:enabled").waitFor();
    if (scene.text) await page.locator("#first-message").fill(scene.text);
    if (scene.fast) {
      await page.locator(".model-pill").click();
      await page.locator(".speed label", { hasText: "Fast" }).click();
      await page.locator(".model-sheet .sheet-done").click();
      await page.locator(".model-sheet").waitFor({ state: "hidden" });
      await page.locator("#first-message").focus();
    }
    if (scene.picker) {
      await checkPicker(page, name, scene, expect);
      await page.close();
      return;
    }
    if (scene.steps) {
      await checkStarting(page, name, scene, expect);
      await page.close();
      return;
    }
    if (scene.start) {
      await page.locator(".start").click();
      await page.locator(".new-thread-error:visible").waitFor();
      // The computer has dropped the model. A Start that is off has to look it.
      await page.waitForFunction(() => document.querySelector(".model-pill.lost"));
    }
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(out, name + ".png") });
    const facts = await page.evaluate(() => {
      const box = node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const sheet = document.getElementById("new-thread-sheet"), shown = selector => [...sheet.querySelectorAll(selector)].filter(node => node.offsetParent);
      return {
        sheet: box(sheet), scrolls: sheet.scrollHeight - sheet.clientHeight, wide: sheet.scrollWidth - sheet.clientWidth,
        controls: shown(".pick, button").map(node => ({ name: node.getAttribute("aria-label") ?? node.querySelector("select")?.ariaLabel ?? node.textContent,
          ...box(node), cut: [...node.querySelectorAll(".name, .pick > span")].concat(node.matches(".pick") ? [...node.querySelectorAll("span")] : []).some(text => text.scrollWidth > text.clientWidth), touch: box(node.querySelector("select") ?? node) })),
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
    expect((await dot() === "rgb(255, 138, 31)") === !scene.start, "Start looks " + await dot());
    for (const control of facts.controls) if (/^(Access|Workspace)$/.test(control.name)) expect(!control.cut, control.name + " is cut short");
    const environment = facts.controls.find(control => control.name === "Environment");
    expect(!environment || !environment.cut || environment.width >= 50, "a long environment name has only " + environment?.width + "px");
    const model = facts.controls.find(control => control.name.startsWith("Model: "));
    expect(model && (!model.cut || model.width >= 100), "a long model name has only " + model?.width + "px");
    await page.close();
  }));
} finally {
  await browser.close();
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else console.log("New thread sheet geometry holds in " + (Object.keys(scenes).length + Object.keys(pages).length) + " scenes. Screenshots: " + out);
