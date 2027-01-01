#!/usr/bin/env node
// Measure the iPhone voice call in real Chromium at iPhone sizes, and capture
// screenshots. jsdom has no layout, so what fits is checked here.
//
//   node scripts/ios-voice-geometry.mjs [--out <dir>]
//
// The page is the real bundle (esbuild, as Xcode builds it). The computers, the
// voice service and the sound hardware are fakes. No microphone opens.
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Playwright is a desktop development dependency.
const { chromium, webkit } = createRequire(join(root, "apps/desktop/package.json"))("@playwright/test");
const at = process.argv.indexOf("--out");
const out = resolve(at < 0 ? join(root, ".local/ios-voice-geometry") : process.argv[at + 1]);
const source = join(root, "apps/ios"), viewer = join(root, "packages/federation/relay/viewer.ts");
mkdirSync(out, { recursive: true });
const fake = join(out, "fake-viewer.ts"), screen = join(out, "fake-screen.ts");
writeFileSync(fake, `export * from ${JSON.stringify(viewer)};
import { voiceFleet } from ${JSON.stringify(join(root, "scripts/ios-voice-fixture.mjs"))};
const fleet = globalThis.__fleet = voiceFleet(globalThis.__scene.machines, globalThis.__scene.fleet);
export const openViewer = fleet.openViewer;
`);
writeFileSync(screen, `import { phoneSound } from ${JSON.stringify(join(root, "scripts/ios-voice-fixture.mjs"))};
import { VoiceScreen as Real } from ${JSON.stringify(join(source, "voice-screen.ts"))};
const sound = globalThis.__sound = phoneSound(globalThis.__scene.sound);
export class VoiceScreen extends Real { constructor(port, native) { super(port, native, sound.platform); } }
`);
cpSync(join(source, "Web"), join(out, "Web"), { recursive: true });
await build({
  entryPoints: [join(source, "client.ts")], bundle: true, platform: "browser", target: "safari18",
  outfile: join(out, "Web/client.js"), logLevel: "error",
  plugins: [{ name: "fakes", setup(b) {
    b.onResolve({ filter: /relay\/viewer$/ }, ({ importer }) => importer.startsWith(out) || importer.includes("-fixture") ? undefined : { path: fake });
    b.onResolve({ filter: /\/voice-screen$/ }, () => ({ path: screen }));
  } }],
});

const id = n => "00000000-0000-4000-8000-00000000000" + n, now = Date.now(), ago = minutes => now - minutes * 60_000;
const choices = [{ id: "accept", label: "Approve once", effect: "allow", role: "primary" },
  { id: "session", label: "Approve for this session", effect: "allow", role: "other" }, { id: "decline", label: "Decline", effect: "decline", role: "decline" }];
const request = (key, title, thread, command, extra = []) => ({ item: { key, kind: "approval", label: "Approval", title, openedAtMs: ago(4), backend: "codex", threadId: "thread-" + key, threadTitle: thread, blocking: true },
  request: { title, fields: [], choices, sections: [{ kind: "code", label: "Command", text: command }, { kind: "fact", label: "Folder", text: "~/work/storefront" }, ...extra] } });
const long = "pnpm --filter storefront db:migrate --env staging --only 20261201_add_checkout_state,20261203_backfill_checkout_state,20261207_drop_legacy_cart --verbose --trace-warnings";
const names = ["Ship the checkout redesign", "Orders retry storm", "Move orders to the regional queue", "Upgrade the design tokens", "Release checklist for the winter launch, with every regional storefront", "Fix the flaky search test", "Write the billing FAQ"];
const machines = [
  { id: id(1), name: "Studio", items: [request("s1", "Codex wants to run a command", names[0], "pnpm test checkout")], threads: names.slice(0, 5).map((title, i) => ({ id: "t" + i, title, updatedAt: ago(i * 9 + 1), attention: i ? "recent" : "approval" })) },
  { id: id(2), name: "Avery’s 16-inch MacBook Pro", items: [request("m1", "Codex wants to run a command", names[1], long, [{ kind: "warning", text: "This command uses the network." }])], threads: names.slice(5).map((title, i) => ({ id: "u" + i, title, updatedAt: ago(i * 7 + 2) })) },
];
const row = (n, title, extra = {}) => ({ backend: "codex", threadId: "t" + n, title, computer: "Studio", ...extra });
const threads = { kind: "threads", title: "Needs attention", more: true, threads: [row(0, names[0], { waiting: true }), row(9, names[1], { owner: id(2), computer: machines[1].name, waiting: true }), row(1, names[4], { unread: true }), row(2, names[3], { running: true })] };
const said = (role, text) => ({ kind: "said", role, text, done: true });
const ask = (extra = {}) => ({ kind: "ask", ask: { ask: 1, computer: "Studio", backend: "codex", threadId: "thread-s1", title: names[0], key: "s1", state: "listening",
  question: "On Studio, the thread Ship the checkout redesign wants to run pnpm test checkout in the folder storefront. Should I approve it, yes or no?", ...extra } });
const talk = [said("user", "What needs my attention?"), said("assistant", "Two threads wait on you. Ship the checkout redesign wants to run its tests, and Orders retry storm on the MacBook Pro asks to change staging.")];
const live = [{ kind: "answer", sdp: "v=0\r\n" }, { kind: "live" }];
const tap = ask({ owner: id(2), computer: machines[1].name, key: "m1", title: names[1], state: "tap", threadId: "thread-m1", note: "This one has a warning to read, so it needs a tap.", question: "On Avery’s 16-inch MacBook Pro, the thread Orders retry storm is waiting on you: Codex wants to run a command" });
const scenes = {
  list: { idle: true },
  connecting: { events: [] },
  listening: { fleet: { version: 29 }, events: [...live] },
  summary: { events: [...live, ...talk, threads], voice: .3 },
  working: { events: [...live, talk[0], { kind: "thinking", active: true }, { kind: "tool", use: 1, tool: "read_thread", target: names[4], computer: machines[1].name, state: "running" }] },
  approval: { events: [...live, ...talk, threads, ask()] },
  tap: { events: [...live, ...talk, threads, tap] },
  edge: { events: [...live], edge: true },
  strip: { events: [...live, ...talk], hide: true },
  thread: { fleet: { version: 29 }, events: [...live, ...talk, { kind: "tool", use: 1, tool: "open_thread", state: "running" }, { kind: "open", thread: row(0, names[0]) }], hide: true },
  unsupportedKeyboard: { fleet: { version: 28 }, events: [...live], typing: true, keyboard: true },
  refusedKeyboard: { fleet: { version: 29 }, events: [...live], typing: true, keyboard: true, sendText: true, refuseText: true },
  unconfirmedKeyboard: { fleet: { version: 29 }, events: [...live], typing: true, keyboard: true, sendText: true, dropTextReply: true },
  keyboard: { fleet: { version: 29 }, events: [...live, ...talk], typing: true, keyboard: true },
  reopenedDraft: { fleet: { version: 29 }, events: [...live], typing: true, reopen: true },
  reopenedKeyboard: { fleet: { version: 29 }, events: [...live], typing: true, reopen: true, keyboard: true },
  typed: { fleet: { version: 29 }, events: [...live, ...talk], typing: true, sendText: true },
  approvalTyping: { fleet: { version: 29 }, events: [...live, ...talk], typing: true, later: ask() },
  muted: { events: [...live, ...talk], muted: true },
  lost: { events: [...live, ...talk], cut: true },
  old: { fleet: { voice: false } },
  busy: { fleet: { status: { state: "busy", acts: true, detail: "Voice is in use on the computer or another phone. End it there first." } } },
  denied: { sound: { allow: "denied" } },
};
const selection = process.argv.indexOf("--scene");
const selected = Object.entries(scenes).filter(([name]) => selection < 0 || name === process.argv[selection + 1]);
const failures = [];
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const sizes = [[320, 568], [390, 844]];
try {
  const tasks = selected.flatMap(([name, scene]) => (scene.keyboard ? [[320, 360], [390, 400]] : sizes).map(([width, height]) => async () => {
    const label = name + "-" + width;
    const expect = (ok, message) => { if (!ok) failures.push(label + ": " + message); };
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true, reducedMotion: "reduce" });
    page.on("pageerror", error => failures.push(label + ": " + error.message));
    const host = { id: id(1), hostname: "studio.example.com", label: "Studio", key: "A".repeat(43), team: "team.cloudflareaccess.com", device: "A".repeat(43), protocol: 3, provisioned: true };
    await page.addInitScript(`(() => {
      globalThis.__scene = ${JSON.stringify({ machines, fleet: scene.fleet, sound: scene.sound })};
      window.webkit = { messageHandlers: { phone: { postMessage: async ({ action, slot }) =>
        action === "read" && slot === "hosts" ? ${JSON.stringify(JSON.stringify([host]))} : action === "public" ? "${"A".repeat(43)}" : action === "open" ? "ready" : "" } } };
    })();`);
    await page.goto(pathToFileURL(join(out, "Web/index.html")).href);
    await page.locator(".thread").first().waitFor();
    if (!scene.idle) {
      await page.locator("#talk").click();
      if (scene.events) {
        await page.waitForFunction(() => globalThis.__fleet.line.tags.some(tag => tag.startsWith("start")));
        await page.evaluate(({ events, voice }) => { globalThis.__sound.voice = voice ?? 0; globalThis.__fleet.line.tell(...events); }, scene);
        if (scene.events.length) await page.waitForFunction(() => document.getElementById("voice").dataset.state !== "connecting");
        if (scene.muted) await page.getByRole("button", { name: "Mute" }).click();
        if (name === "strip") await page.getByRole("button", { name: "Minimize call" }).click();
        if (name === "thread") await page.locator("#detail:not([hidden])").waitFor();
        if (scene.cut) await page.evaluate(() => { globalThis.__fleet.line.refuse = new Error("Offline"); globalThis.__fleet.line.cut(); });
      } else await page.locator("#voice[data-state=ended]").waitFor();
    }
    if (scene.edge) {
      await page.mouse.move(8, 300);
      await page.mouse.down();
      await page.mouse.move(160, 300);
      await page.mouse.up();
      expect(!await page.locator("#voice").evaluate(node => node.open), "real edge hit did not minimize");
    }
    if (scene.typing) {
      await page.locator("#voice-text").fill("Read https://example.invalid/review?plain=text and keep this draft.");
      await page.locator("#voice-text").focus();
      if (scene.refuseText || scene.dropTextReply) await page.evaluate(({ refuseText, dropTextReply }) => Object.assign(globalThis.__fleet.line, { refuseText, dropTextReply }), scene);
      if (scene.sendText) await page.getByRole("button", { name: "Send to GPT Live" }).click();
      if (scene.later) {
        await page.evaluate(event => globalThis.__fleet.line.tell(event), scene.later);
        await page.locator(".voice-ask").waitFor();
        expect(await page.locator("#voice-text").evaluate(node => document.activeElement === node), "approval took text focus");
      }
    }
    if (scene.reopen) {
      await page.locator("#voice-text").fill("A long retained draft with several lines of plain text. ".repeat(12));
      await page.getByRole("button", { name: "Minimize call" }).click();
      await page.locator(".voice-back").click();
      const draft = await page.locator("#voice-text").evaluate(node => ({ height: node.clientHeight, scroll: node.scrollHeight, overflow: getComputedStyle(node).overflowY }));
      expect(draft.overflow === "auto", "reopened draft is not touch scrollable");
      expect(scene.keyboard ? draft.scroll > draft.height : draft.height > 44, "reopened draft lost its readable height or scroll range");
    }
    await page.evaluate(async () => { await document.fonts.ready; await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
    await page.screenshot({ path: join(out, label + ".png") });
    const facts = await page.evaluate(() => {
      const box = node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const voice = document.getElementById("voice"), strip = document.getElementById("voice-strip");
      const on = voice.open ? voice : !strip.hidden ? strip : document.getElementById("talk");
      const feed = voice.querySelector(".voice-feed");
      const hit = node => { const r = node.getBoundingClientRect(), top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return node === top || node.contains(top); };
      return {
        open: voice.open, strip: !strip.hidden, wide: [document.documentElement, voice, feed].map(node => node.scrollWidth - node.clientWidth),
        controls: [...(on.matches("button") ? [on] : on.querySelectorAll("button"))].filter(node => node.getClientRects().length && !node.hidden).map(node => ({ name: node.getAttribute("aria-label") ?? node.textContent.trim(), fixed: !feed.contains(node), hit: hit(node), cut: node.scrollWidth > node.clientWidth + 1 && !node.matches(".voice-thread, .voice-back"), ...box(node) })),
        feed: box(feed), microphone: voice.querySelector("[data-part=microphone]").textContent, stripText: strip.textContent,
        below: box(document.body.classList.contains("has-detail") ? document.getElementById("detail") : document.getElementById("base")), stripBox: box(strip), live: globalThis.__sound.live,
        enabled: !!globalThis.__sound.track?.enabled,
      };
    });
    expect(facts.wide.every(value => value <= 0), "the page scrolls sideways by " + facts.wide);
    for (const control of facts.controls) {
      expect(control.left >= -.5 && control.right <= width + .5, control.name + " leaves the screen");
      expect(control.height >= 44 && control.width >= 44 && !control.cut, control.name + " is too small: " + control.width + " by " + control.height);
      if (control.fixed) expect(control.hit && control.top >= 0 && control.bottom <= height + .5, control.name + " cannot be touched");
    }
    if (facts.open) expect(facts.feed.height >= (scene.keyboard ? 96 : height * .22), "only " + facts.feed.height + "px is left for the words");
    if (facts.strip) expect(facts.below.top >= facts.stripBox.bottom - .5 && facts.below.bottom <= height + .5, "the strip covers the page");
    // The screen and the hardware must agree, in every state.
    const says = facts.open ? facts.microphone === "Microphone is on" : facts.stripText.includes("Microphone on");
    if (facts.open || facts.strip) expect(says === (facts.live === 1 && facts.enabled), "it says “" + (facts.open ? facts.microphone : facts.stripText) + "” with " + facts.live + " live");
    else expect(facts.live === 0, "a microphone is open with no sign of it");
    await page.close();
  }));
  for (let index = 0; index < tasks.length; index += 4) await Promise.all(tasks.slice(index, index + 4).map(run => run()));
} finally {
  await browser.close();
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else console.log("The voice call holds in " + selected.length * sizes.length + " scenes. Screenshots: " + out);
