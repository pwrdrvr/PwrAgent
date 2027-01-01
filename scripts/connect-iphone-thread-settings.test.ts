// Native WKWebView interaction proof with synthetic owners. No operator
// conversation, pairing, phone or production service is used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const { build } = createRequire(resolve("package.json"))("esbuild");
const tool = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { encoding: "utf8", timeout: 240000 }).trim();
const sim = (...args: string[]) => tool("xcrun", "simctl", ...args);

test("native thread settings preserve a draft and require Full Access confirmation", { timeout: 600000 }, async t => {
  mkdirSync(resolve(".local"), { recursive: true });
  const dir = mkdtempSync(resolve(".local/iphone-thread-settings-"));
  const shots = resolve(process.env.PHONE_SHOTS ?? ".local/mobile-thread-settings/native");
  mkdirSync(shots, { recursive: true });
  const device = sim("create", "PwrAgent Thread Settings Test",
    process.env.PHONE_TYPE ?? "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
    process.env.PHONE_RUNTIME ?? "com.apple.CoreSimulator.SimRuntime.iOS-26-2");
  t.after(() => {
    try { sim("shutdown", device); } finally { sim("delete", device); rmSync(dir, { recursive: true, force: true }); }
  });
  sim("bootstatus", device, "-b");
  const app = join(dir, "ios"); mkdirSync(app);
  for (const name of ["Web", ...readdirSync("apps/ios").filter(name => name.endsWith(".swift")),
    "Info.plist", "PwrAgent.xcodeproj", "Signing.xcconfig", "bundle-client.sh"]) {
    cpSync(resolve("apps/ios", name), join(app, name), { recursive: true });
  }
  cpSync("apps/desktop/build/icon.icon", join(dir, "desktop/build/icon.icon"), { recursive: true });
  const swift = join(app, "PwrAgent.swift"), source = readFileSync(swift, "utf8"), hook = '    if input["action"] == "copy" {';
  assert.ok(source.includes(hook));
  writeFileSync(swift, source.replace(hook, `
    if input["action"] == "testReport" {
      let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("report.json")
      do { try Data(input["data"]!.utf8).write(to: file, options: .atomic); replyHandler("", nil) }
      catch { replyHandler(nil, "\\(error)") }
      return
    }
    if input["action"] == "testContinue" {
      let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("continue-" + input["slot"]!)
      Task { @MainActor in
        for _ in 0..<300 {
          if FileManager.default.fileExists(atPath: file.path) { replyHandler("", nil); return }
          try? await Task.sleep(nanoseconds: 100_000_000)
        }
        replyHandler(nil, "test checkpoint timed out")
      }
      return
    }
${hook}`));
  const fake = join(dir, "fake-viewer.ts"), viewer = resolve("packages/federation/relay/viewer.ts");
  writeFileSync(fake, `export * from ${JSON.stringify(viewer)};
import * as kit from ${JSON.stringify(resolve("scripts/ios-workflow-fixture.mjs"))};
import { running } from ${JSON.stringify(resolve("scripts/ios-thread-settings-scene.mjs"))};
const fleet = globalThis.fleet = kit.workflowFleet(running(kit));
export const openViewer = fleet.openViewer;
`);
  const key = "A".repeat(43);
  const host = { id: "00000000-0000-4000-8000-000000000001", hostname: "studio.invalid", label: "Studio",
    key, device: key, team: "fixture.cloudflareaccess.com", protocol: 3, provisioned: true };
  await build({ entryPoints: ["apps/ios/client.ts"], bundle: true, platform: "browser", target: "safari18",
    outfile: join(app, "Web/client.js"),
    define: { "window.webkit.messageHandlers.phone": "testPhone" },
    plugins: [{ name: "synthetic-owner", setup(b: { onResolve(filter: { filter: RegExp }, callback: (args: { importer: string }) => unknown): void }) {
      b.onResolve({ filter: /relay\/viewer$/ }, ({ importer }) => importer === fake || /ios-(inbox|workflow)-fixture/.test(importer)
        ? undefined : { path: fake });
    } }],
    banner: { js: `
      const native = message => window.webkit.messageHandlers.phone.postMessage(message);
      const kept = {};
      const testPhone = { async postMessage(message) {
        const { action, slot, data } = message;
        if (action === "read" && slot === "hosts") return ${JSON.stringify(JSON.stringify([host]))};
        if (action === "public") return "${key}";
        if (action === "open") return "ready";
        if (action === "next") return new Promise(() => {});
        if (action === "write") { kept[slot] = data; return ""; }
        return native(message);
      } };
      window.onerror = message => { void native({ action: "testReport", data: JSON.stringify({ error: String(message) }) }); };
    ` }, footer: { js: `
      (async () => {
        const until = async check => {
          for (let i = 0; i < 200; i++) { const value = check(); if (value) return value; await new Promise(r => setTimeout(r, 50)); }
          throw new Error("Native test readiness failed");
        };
        const click = (text, root = document.querySelector(".thread-settings-sheet")) => {
          const button = [...root.querySelectorAll("button")].find(item => item.textContent === text);
          if (!button || button.disabled) throw new Error("Unavailable button: " + text);
          button.click();
        };
        const checkpoint = async stage => {
          await native({ action: "testReport", data: JSON.stringify({ stage, commands: fleet.machines[0].commands.length,
            width: innerWidth, text: document.querySelector(".thread-settings-sheet")?.textContent,
            draft: document.querySelector("#composer textarea").value }) });
          await native({ action: "testContinue", slot: stage });
        };
        (await until(() => document.querySelector("#main .thread"))).click();
        const draft = await until(() => document.querySelector("#composer textarea"));
        draft.value = "Unsent synthetic draft"; draft.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector("#thread-settings").click();
        await until(() => document.querySelector(".thread-settings-sheet").textContent.includes("This turn: Fixture A"));
        await checkpoint("running");
        document.querySelector(".thread-settings-sheet .model-pill").click();
        const sheet = document.querySelector(".model-sheet");
        [...sheet.querySelectorAll("[data-model]")].find(item => JSON.parse(item.dataset.model)[1] === "b").click();
        click("Done", sheet);
        await checkpoint("model");
        click("Full Access"); click("Save access");
        if (!document.activeElement.hasAttribute("data-confirmation")) throw new Error("Confirmation did not receive focus");
        await checkpoint("confirmation");
        click("Keep current access"); click("Done");
        if (draft.value !== "Unsent synthetic draft" || fleet.machines[0].commands.length) throw new Error("Cancel changed draft or sent a command");
        await checkpoint("cancelled");
        await native({ action: "testReport", data: JSON.stringify({ stage: "done", commands: 0 }) });
      })().catch(error => native({ action: "testReport", data: JSON.stringify({ error: String(error) }) }));
    ` },
  });
  const output = join(dir, "DerivedData");
  tool("xcodebuild", "-quiet", "-project", join(app, "PwrAgent.xcodeproj"), "-scheme", "PwrAgent", "-configuration", "Debug",
    "-destination", "id=" + device, "-derivedDataPath", output, "-jobs", process.env.PHONE_JOBS ?? "2", "build");
  const product = join(output, "Build/Products/Debug-iphonesimulator/PwrAgent.app");
  const bundle = tool("plutil", "-extract", "CFBundleIdentifier", "raw", join(product, "Info.plist"));
  sim("install", device, product);
  const documents = join(sim("get_app_container", device, bundle, "data"), "Documents");
  const report = join(documents, "report.json");
  sim("launch", device, bundle);
  for (const stage of ["running", "model", "confirmation", "cancelled", "done"]) {
    let observed: { stage?: string; error?: string; commands?: number; draft?: string; text?: string } | undefined;
    for (let count = 0; count < 300; count++) {
      if (existsSync(report)) {
        observed = JSON.parse(readFileSync(report, "utf8"));
        if (observed?.error || observed?.stage === stage) break;
      }
      await sleep(100);
    }
    assert.equal(observed?.error, undefined); assert.equal(observed?.stage, stage);
    assert.equal(observed.commands, 0);
    if (stage === "done") continue;
    assert.equal(observed.draft, "Unsent synthetic draft");
    if (stage === "model" || stage === "confirmation") assert.match(observed.text!, /Not saved: Fixture B/);
    sim("io", device, "screenshot", join(shots, "thread-settings-" + stage + ".png"));
    writeFileSync(join(documents, "continue-" + stage), "");
  }
});
