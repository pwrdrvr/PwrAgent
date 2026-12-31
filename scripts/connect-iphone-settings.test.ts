// Standalone macOS proof of the parts of Settings that only Swift can do: what
// a person chose survives a restart, the version is the app's own, Copy fills
// the clipboard, and a sign-in is reported and removed in the real Keychain.
// The address ends in .invalid, so nothing is ever reached.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const { buildSync } = createRequire(resolve("package.json"))("esbuild");
const tool = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { encoding: "utf8", timeout: 240000 }).trim();
const sim = (...args: string[]) => tool("xcrun", "simctl", ...args);

test("Settings keeps choices over a restart, and signs out for real", { timeout: 600000 }, async t => {
  mkdirSync(resolve(".local"), { recursive: true });
  const dir = mkdtempSync(resolve(".local/iphone-settings-"));
  const shots = resolve(process.env.PHONE_SHOTS ?? ".local/iphone-settings");
  mkdirSync(shots, { recursive: true });
  const device = sim("create", "PwrAgent Settings Test", process.env.PHONE_TYPE ?? "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
    process.env.PHONE_RUNTIME ?? "com.apple.CoreSimulator.SimRuntime.iOS-26-2");
  t.after(() => {
    try { sim("shutdown", device); } finally { sim("delete", device); rmSync(dir, { recursive: true, force: true }); }
  });
  sim("bootstatus", device, "-b");

  const app = join(dir, "ios"), id = randomUUID(), older = randomUUID();
  mkdirSync(app);
  for (const name of ["Web", ...readdirSync("apps/ios").filter(name => name.endsWith(".swift")), "Info.plist", "PwrAgent.xcodeproj", "Signing.xcconfig", "bundle-client.sh"]) {
    cpSync(resolve("apps/ios", name), join(app, name), { recursive: true });
  }
  cpSync("apps/desktop/build/icon.icon", join(dir, "desktop/build/icon.icon"), { recursive: true });
  const path = join(app, "PwrAgent.swift"), source = readFileSync(path, "utf8"), hook = '    if input["action"] == "copy" {';
  assert.ok(source.includes(hook));
  writeFileSync(path, source.replace(hook, `
    if input["action"] == "testGrant" {
      do { try Vault.write("access." + input["slot"]!, Data(input["data"]!.utf8)); replyHandler("", nil) }
      catch { replyHandler(nil, "storage-error") }
      return
    }
    if input["action"] == "testClipboard" { return replyHandler(UIPasteboard.general.string ?? "", nil) }
    if input["action"] == "testReport" {
      let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("report.json")
      do { try Data(input["data"]!.utf8).write(to: file, options: .atomic); replyHandler("", nil) }
      catch { replyHandler(nil, "\\(error)") }
      return
    }
${hook}`));
  const host = (slot: string, label: string) => ({ id: slot, hostname: label.toLowerCase() + ".invalid", label, team: "fixture.cloudflareaccess.com",
    key: Buffer.alloc(32, 9).toString("base64url"), protocol: 3, provisioned: true });
  buildSync({ entryPoints: ["apps/ios/client.ts"], bundle: true, platform: "browser", target: "safari18", outfile: join(app, "Web/client.js"),
    define: { "window.webkit.messageHandlers.phone": "testPhone", PWRAGENT_BUILD_COMMIT: '"0123456789ab"', PWRAGENT_BUILD_MODIFIED: "false",
      PWRAGENT_BUILD_CONFIGURATION: '"Debug"' },
    banner: { js: `
      const native = message => window.webkit.messageHandlers.phone.postMessage(message);
      const signedAt = Date.now() - 2 * 86400000, restarted = window.phoneApp.preferences !== "{}";
      const testPhone = { async postMessage(message) {
        const { action, slot } = message;
        if (action === "read" && slot === "hosts" && !restarted && !window.seeded) {
          window.seeded = true;
          const hosts = ${JSON.stringify([host(id, "Studio"), host(older, "Office")])};
          for (const host of hosts) {
            const device = await native({ action: "public", slot: host.id, data: "" });
            host.device = device.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
            // Swift counts from 2001. Office's sign-in is as older apps saved it.
            const since2001 = ms => ms / 1000 - 978307200;
            await native({ action: "testGrant", slot: host.id, data: JSON.stringify({ host: host.hostname, team: host.team, client: "client",
              tokenURL: "https://fixture.invalid/token", refresh: "SECRET-refresh", access: "SECRET-access", expires: since2001(Date.now() + 600000),
              ...(host.label === "Studio" && { signedIn: since2001(signedAt) }) }) });
          }
          await native({ action: "write", slot, data: JSON.stringify(hosts) });
        }
        return native(message);
      } };
      window.onerror = (message, _, line) => { void native({ action: "testReport", data: JSON.stringify({ error: line + " " + message }) }); };
    ` }, footer: { js: `
      const q = selector => document.querySelector(selector), all = selector => [...document.querySelectorAll(selector)];
      async function until(what, read) {
        for (let i = 0; i < 80; i++) { const value = read(); if (value) return value; await new Promise(done => setTimeout(done, 100)); }
        throw Error("Waited for " + what + ". " + document.body.innerText.slice(0, 900));
      }
      const row = text => all("#detail-main .set-row").find(row => row.textContent.startsWith(text));
      const size = () => getComputedStyle(document.documentElement).fontSize + "/" + getComputedStyle(document.body).fontSize;
      const vault = (action, slot, host) => native({ action, slot, host, team: "fixture.cloudflareaccess.com" }).then(JSON.parse);
      (async () => {
        const report = { restarted, facts: window.phoneApp, size: size(), tab: undefined };
        await until("the computers", () => !q("#dock").hidden);
        report.tab = q("#dock [aria-current]")?.dataset.tab;
        // Two threads that the app read earlier, in its real database.
        if (!restarted) {
          const studio = JSON.parse(await native({ action: "read", slot: "hosts" })).find(host => host.id === "${id}");
          for (const key of ["1", "2"]) await native({ saved: "put", pairing: studio.id + "." + studio.device, key, data: JSON.stringify({
            meta: "{}", at: Date.now(), replace: true, remove: [], rows: [[0, "m", JSON.stringify({ text: "x".repeat(20000) })]] }) });
        }
        q("#settings").click();
        await until("both computers", () => row("Studio") && row("Office"));
        // Seed only the fixture phone's Keychain. The relaunched page must
        // discover the choice there and actually remove it through Settings.
        report.voiceBefore = await native({ voiceLaunch: "read" });
        if (!restarted) await native({ voiceLaunch: "always" });
        else {
          (await until("the saved voice choice", () => row("Ask before Full Access"))).click();
          await until("revocation", () => !row("Ask before Full Access"));
        }
        report.voiceAfter = await native({ voiceLaunch: "read" });
        const pick = (label, value) => {
          const field = row(label).querySelector("select");
          field.value = value;
          field.dispatchEvent(new Event("change", { bubbles: true }));
        };
        if (!restarted) {
          pick("Text size", "largest");
          pick("Open the app on", "Inbox");
          row("Return key sends").querySelector("input").click();
          await until("the larger text", () => size() !== report.size);
          report.larger = size();
        }
        report.version = row("PwrAgent Mobile").innerText;
        report.commit = row("Source commit").innerText;
        report.enter = row("Return key sends").querySelector("input").checked;
        report.held = await until("the saved threads", () => /\\d+ (KB|MB)/.test(row("On this iPhone")?.innerText) && row("On this iPhone").innerText);
        if (restarted) {
          row("Delete saved threads").click();
          (await until("the question", () => row("Keep saved threads") && row("Delete saved threads"))).click();
          report.left = await until("no saved threads", () => /No threads/.test(row("On this iPhone")?.innerText) && row("On this iPhone").innerText);
        }
        row("Copy diagnostics").click();
        await until("Copied", () => row("Copied"));
        report.copied = await native({ action: "testClipboard" });
        report.office = await vault("accessStatus", "${older}", "office.invalid");
        row("Studio").click();
        if (restarted) report.signIn = await until("no sign-in", () => row("Sign-in")?.innerText.includes("Not signed in") && row("Sign-in").innerText);
        else {
          report.signIn = await until("the sign-in", () => row("Sign-in")?.innerText.includes("Saved") && row("Sign-in").innerText);
          // The real failure of the real lookup, in words.
          report.why = await until("the problem", () => all("#detail-main .set-text").find(text => /look up|offline/.test(text.textContent))?.textContent);
          report.head = q(".set-hero").innerText;
          report.other = await vault("accessStatus", "${id}", "elsewhere.invalid");
          row("Sign out").click();
          await until("signed out", () => row("Sign-in")?.innerText.includes("Not signed in"));
        }
        report.saved = await vault("accessStatus", "${id}", "studio.invalid");
        report.paired = JSON.parse(await native({ action: "read", slot: "hosts" })).length;
        await native({ action: "testReport", data: JSON.stringify(report) });
      })().catch(error => native({ action: "testReport", data: JSON.stringify({ error: String(error) }) }));
    ` } });

  const output = join(dir, "DerivedData");
  tool("xcodebuild", "-quiet", "-project", join(app, "PwrAgent.xcodeproj"), "-scheme", "PwrAgent", "-configuration",
    "Debug", "-destination", "id=" + device, "-derivedDataPath", output, "-jobs", "4", "build");
  const product = join(output, "Build/Products/Debug-iphonesimulator/PwrAgent.app");
  const info = (key: string) => tool("plutil", "-extract", key, "raw", join(product, "Info.plist"));
  sim("install", device, product);
  async function run(name: string) {
    const file = join(sim("get_app_container", device, info("CFBundleIdentifier"), "data"), "Documents/report.json");
    rmSync(file, { force: true });
    sim("launch", device, info("CFBundleIdentifier"));
    for (let i = 0; i < 150 && !existsSync(file); i++) await sleep(200);
    sim("io", device, "screenshot", join(shots, "settings-" + name + ".png"));
    assert.ok(existsSync(file), "the app reported nothing");
    const report = JSON.parse(readFileSync(file, "utf8"));
    sim("terminate", device, info("CFBundleIdentifier"));
    assert.equal(report.error, undefined);
    return report;
  }

  const first = await run("chosen");
  assert.equal(first.restarted, false);
  assert.deepEqual([first.voiceBefore, first.voiceAfter], ["ask", "always"]);
  assert.equal(first.facts.version, info("CFBundleShortVersionString"));
  assert.equal(first.facts.build, info("CFBundleVersion"));
  assert.ok(first.version.includes(first.facts.version), first.version);
  assert.ok(first.commit.includes("0123456789") && first.commit.includes("Debug"), first.commit);
  assert.notEqual(first.larger, first.size);
  assert.equal(first.enter, true);
  assert.ok(!/Connected|Live/.test(first.head), first.head);
  // Only Cloudflare can say that a saved sign-in still holds.
  assert.match(first.signIn, /You signed in on this iPhone/);
  assert.ok(!first.signIn.includes("Signed in"), first.signIn);
  // Asked about an address that this sign-in is not for, there is none.
  assert.deepEqual(first.other, { saved: false });
  assert.deepEqual(first.office, { saved: true });
  assert.deepEqual(first.saved, { saved: false });
  assert.equal(first.paired, 2);
  assert.match(first.held, /2 threads · \d+ KB/);
  assert.ok(first.copied.includes("studio.invalid") && first.copied.includes("0123456789"), first.copied);
  assert.ok(!first.copied.includes("SECRET"));

  const second = await run("restarted");
  assert.equal(second.restarted, true);
  assert.equal("voiceLaunch" in JSON.parse(second.facts.preferences), false);
  assert.deepEqual([second.voiceBefore, second.voiceAfter], ["always", "ask"]);
  assert.equal(second.size, first.larger);
  assert.equal(second.tab, "Inbox");
  assert.equal(second.enter, true);
  assert.deepEqual(second.saved, { saved: false });
  assert.deepEqual(second.office, { saved: true });
  assert.equal(second.paired, 2);
  // Signing out kept them. Deleting them kept the pairings and the other sign-in.
  assert.match(second.held, /2 threads · \d+ KB/);
  assert.match(second.left, /No threads · \d+ KB/);
});
