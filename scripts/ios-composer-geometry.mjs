#!/usr/bin/env node
// Measure the iOS thread composer in real Chromium at iPhone size, and
// capture screenshots. jsdom has no layout, so padding, button width,
// auto-grow and caret visibility are checked here.
//
//   node scripts/ios-composer-geometry.mjs [--source <dir with client.ts and Web/>] [--out <dir>] [--no-assert] [--webkit]
//
// The page is the real bundle (esbuild, as Xcode builds it). Only the owner
// is fake: openViewer serves two threads and a short transcript.
import { mkdirSync, writeFileSync, cpSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Playwright is a desktop development dependency.
const { chromium, webkit } = createRequire(join(root, "apps/desktop/package.json"))("@playwright/test");
const args = process.argv.slice(2);
const option = name => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const source = resolve(option("--source") ?? join(root, "apps/ios"));
const out = resolve(option("--out") ?? join(root, ".local/ios-composer-geometry"));
const assert = !args.includes("--no-assert");
const viewer = join(root, "packages/federation/relay/viewer.ts");
mkdirSync(out, { recursive: true });

// Replace only openViewer. Everything else is the shipped viewer module.
const fake = join(out, "fake-viewer.ts");
writeFileSync(fake, `export * from ${JSON.stringify(viewer)};
import { tuple } from ${JSON.stringify(viewer)};
import { turnReceipt } from ${JSON.stringify(join(root, "scripts/ios-turn-fixture.mjs"))};
const turns = new Map();
const texts = [
  ["user", "Can you check why the phone cannot send while the thread is busy?"],
  ["assistant", "The composer was gated on transcript freshness. **Send** now depends only on real blockers."],
  ["user", "Great, ship it."],
  ["assistant", "Opened the PR. Tests:\\n\\n- scrolled-up Send stays live\\n- pushed items render in place"],
];
export async function openViewer(host, identity, signal, changed, offline) {
  identity.socket.addEventListener("close", () => { if (!signal.aborted) offline(); });
  const noop = () => {};
  return {
    navigation: 3, todos: 0, scopes: globalThis.__scopes ?? 7, dashboard: false,
    steer: true, checkLiveness: noop, close: () => identity.socket.close(), followThread: noop, followText: noop,
    async read(method, params) {
      if (method === "command.dispatch") {
        const receipt = turnReceipt(params, host.id, globalThis.__queue === true ? "queued" : "dispatched");
        turns.set(params.get(3), receipt);
        return receipt;
      }
      if (method === "command.receipt") return turns.get(params.get(3));
      if (method === "thread.history") {
        return tuple(texts.map(([role, text], i) => tuple("t" + i, [tuple("m" + i, role, text, "message", 0)])), undefined, undefined, tuple(1, 0))
          .set(5, globalThis.__working === true);
      }
      const scope = params.get(2);
      if (scope.get(1) === "exact") {
        const key = scope.get(3);
        return new Map([[6, [tuple(key.get(1), undefined, undefined, "Phone composer").set(17, key.get(2))]]]);
      }
      const rows = ["0", "1"].map(id => tuple(id, undefined, undefined, id === "0" ? "Phone composer" : "Release notes")
        .set(8, Date.now()).set(17, "codex").set(18, "recent"));
      return new Map([[6, rows]]);
    },
  };
}
`);

const bundle = join(out, "Web/client.js");
cpSync(join(source, "Web"), join(out, "Web"), { recursive: true });
await build({
  entryPoints: [join(source, "client.ts")], bundle: true, platform: "browser", target: "safari18",
  outfile: bundle, logLevel: "error",
  plugins: [{
    name: "fake-owner",
    setup(b) {
      b.onResolve({ filter: /relay\/viewer$/ }, ({ importer }) => importer === fake ? undefined : { path: fake });
      // A historical copy outside the repository resolves shared packages here.
      b.onResolve({ filter: /^\.\.\/\.\.\/packages\// }, ({ path }) => ({ path: join(root, path.slice(6)) + (path.endsWith(".ts") ? "" : ".ts") }));
    },
  }],
});

const host = { id: "00000000-0000-4000-8000-000000000001", hostname: "mini.example.com", label: "M4 Mini",
  key: "A".repeat(43), team: "team.cloudflareaccess.com", device: "A".repeat(43), protocol: 3, provisioned: true };
const bridge = `(() => {
  window.webkit = { messageHandlers: { phone: { postMessage: async ({ action, slot }) => {
    if (action === "read" && slot === "hosts") return ${JSON.stringify(JSON.stringify([host]))};
    if (action === "public") return ${JSON.stringify(host.device)};
    if (action === "open") return "ready";
    return "";
  } } } };
})();`;

const failures = [];
const expect = (ok, message) => { if (!ok) failures.push(message); };
// The app is a WebKit page. --webkit needs `playwright install webkit`.
const browser = await (args.includes("--webkit") ? webkit : chromium).launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true });
  await page.addInitScript(bridge);
  await page.goto(pathToFileURL(join(out, "Web/index.html")).href);
  await page.locator(".thread").first().click();
  await page.locator("footer textarea").waitFor();
  await page.waitForTimeout(300);
  const shot = name => page.screenshot({ path: join(out, name + ".png") });
  await shot("empty");
  const measure = () => page.evaluate(`(() => {
    const editor = document.querySelector("footer textarea");
    const send = document.getElementById("send");
    const bubble = document.getElementById("composer") ?? editor.parentElement;
    const style = getComputedStyle(editor);
    const box = element => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, bottom: r.bottom }; };
    return {
      editor: box(editor), send: box(send), bubble: box(bubble), dot: send.querySelector(".dot") ? box(send.querySelector(".dot")) : undefined,
      padding: { top: parseFloat(style.paddingTop), left: parseFloat(style.paddingLeft), right: parseFloat(style.paddingRight) },
      lineHeight: parseFloat(style.lineHeight), scrollTop: editor.scrollTop, scrollHeight: editor.scrollHeight, clientHeight: editor.clientHeight,
      label: send.getAttribute("aria-label") ?? send.textContent.trim(), viewport: innerWidth,
    };
  })()`);
  const empty = await measure();
  expect(empty.send.width <= 44, "Send is " + empty.send.width + "px wide");
  expect(empty.padding.top >= 8 && empty.editor.x + empty.padding.left - empty.bubble.x >= 12, "textarea padding " + JSON.stringify(empty.padding));
  expect(empty.label === "Send", "Send's accessible name is " + JSON.stringify(empty.label));
  expect(empty.bubble.width >= empty.viewport - 18, "composer bubble is " + empty.bubble.width + "px of " + empty.viewport);
  expect(empty.editor.height <= 46, "an empty field is " + empty.editor.height + "px tall");
  const heights = [];
  for (const lines of [1, 2, 3, 6, 9, 14]) {
    await page.locator("footer textarea").fill(Array.from({ length: lines }, (_, i) => "Line " + (i + 1)).join("\n"));
    await page.locator("footer textarea").press("End");
    const m = await measure();
    heights.push(m.editor.height);
    // The arrow's centre sits on the last visible line's centre.
    if (m.dot) {
      const lastLine = m.editor.bottom - m.padding.top - m.lineHeight / 2;
      expect(Math.abs(m.dot.y + m.dot.height / 2 - lastLine) <= 1.5, lines + " lines: send centre " + (m.dot.y + m.dot.height / 2) + " vs last line " + lastLine);
    }
    expect(m.scrollTop + m.clientHeight >= m.scrollHeight - 1, lines + " lines: caret line scrolled out of view");
    if (lines === 3) await shot("three-lines");
    if (lines === 14) await shot("capped");
  }
  for (let i = 1; i < heights.length; i++) {
    expect(heights[i] >= heights[i - 1], "height shrank while typing: " + heights.join(", "));
  }
  expect(heights[1] > heights[0] && heights[2] > heights[1], "field does not grow with lines: " + heights.join(", "));
  expect(Math.abs(heights.at(-1) - 154) <= 1 && heights.at(-2) === heights.at(-1), "field does not stop at the 154px cap: " + heights.join(", "));
  await page.locator("footer textarea").fill("x".repeat(16385));
  await page.waitForTimeout(50);
  await shot("too-long");
  await page.locator("footer textarea").fill("Sent from the phone");
  await page.locator("#send").click();
  await page.waitForTimeout(100);
  const sent = await measure();
  expect(sent.editor.height <= 46, "field did not shrink after sending: " + sent.editor.height);
  await shot("sent");
  // A thread that is working offers Steer and Queue above the field.
  expect(await page.locator("#delivery").isHidden(), "an idle thread offers Steer");
  for (const width of [320, 390]) {
    const busy = await browser.newPage({ viewport: { width, height: 844 }, deviceScaleFactor: 2, hasTouch: true });
    await busy.addInitScript(bridge);
    await busy.addInitScript("globalThis.__working = true;");
    await busy.goto(pathToFileURL(join(out, "Web/index.html")).href);
    await busy.locator(".thread").first().click();
    await busy.locator("#delivery").waitFor();
    for (const choice of ["Queue", "Steer"]) {
      await busy.locator("#delivery label", { hasText: choice }).tap();
      const row = await busy.evaluate(`(() => {
        const box = node => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, height: r.height }; };
        return { labels: [...document.querySelectorAll("#delivery label")].map(box), note: box(document.getElementById("delivery-note")),
          field: box(document.getElementById("composer")), wide: document.documentElement.scrollWidth,
          checked: document.querySelector("#delivery input:checked").value };
      })()`);
      expect(row.checked === choice.toLowerCase(), choice + " was not chosen by its tap at " + width + "px");
      expect(row.labels.every(label => label.height >= 44), "tap targets " + JSON.stringify(row.labels));
      expect(row.labels[0].right <= row.labels[1].x && row.labels[1].right <= row.note.x, "the choices overlap at " + width + "px");
      expect(row.note.right <= width && row.wide <= width, "the choice overflows " + width + "px");
      expect(Math.max(row.note.bottom, row.labels[1].bottom) <= row.field.y, "the choice covers the field at " + width + "px");
      await busy.screenshot({ path: join(out, choice.toLowerCase() + "-" + width + ".png") });
    }
    // A queued reply keeps its line, and the next draft can still go.
    await busy.evaluate("globalThis.__queue = true;");
    for (const [i, text] of ["Then update the release notes", "Use the shorter title", "Check the links too"].entries()) {
      await busy.locator("footer textarea").fill(text);
      expect(await busy.locator("#send").getAttribute("aria-disabled") === "false", "Send is blocked behind " + i + " queued replies");
      if (i === 2) break;
      await busy.locator("#send").tap({ force: true });
      await busy.waitForTimeout(100);
    }
    const waiting = await busy.evaluate(`(() => {
      const box = node => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom }; };
      return { line: box(document.getElementById("receipt")), text: document.getElementById("receipt").textContent,
        note: box(document.getElementById("delivery-note")), last: box([...document.querySelectorAll("#delivery label")].at(-1)),
        field: box(document.getElementById("composer")), wide: document.documentElement.scrollWidth };
    })()`);
    expect(waiting.text.startsWith("2 replies queued on M4 Mini"), "the queued line reads " + waiting.text);
    expect(Math.max(waiting.line.right, waiting.note.right, waiting.wide) <= width, "a queued reply overflows " + width + "px");
    expect(waiting.last.right <= waiting.note.x && waiting.note.bottom <= waiting.field.y, "the note overlaps at " + width + "px");
    await busy.screenshot({ path: join(out, "queued-" + width + ".png") });
    await busy.close();
  }
  writeFileSync(join(out, "heights.json"), JSON.stringify({ empty, heights }, null, 2));
} finally {
  await browser.close();
}
console.log("screenshots in " + out);
if (failures.length) {
  console.error(failures.map(message => "FAIL " + message).join("\n"));
  if (assert) process.exitCode = 1;
} else console.log("composer geometry ok");
