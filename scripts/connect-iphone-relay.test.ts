// Standalone macOS proof that an approved iPhone whose Cloudflare sign-in has
// ended reaches its computer through PwrDrvr Connect. The app, its page, the
// Keychain, URLSession and the computer's side are real. Only the browser step
// is replaced, and the service is local. See apps/ios/README.md.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { WebSocket, WebSocketServer as SocketServer } from "ws";
import { fakePwrDrvrConnect } from "../apps/desktop/src/main/__tests__/fake-pwrdrvr-connect";
import type { PwrDrvrConnectAccount } from "../apps/desktop/src/main/federation/cloudflare-setup-storage";
import { ConnectReads } from "../apps/desktop/src/main/federation/connect-reads";
import { PwrDrvrConnect } from "../apps/desktop/src/main/federation/pwrdrvr-connect";
import { Pwf3IdentityKeyStore } from "../apps/desktop/src/main/federation/pwf3-identity-key-store";
import { generateFederationIdentityKeyPair } from "../packages/federation/src/federation-identity";
import { ConnectBridge } from "../packages/federation/src/pwf3-transport/connect-bridge";
import type { PipeOutcome } from "../packages/federation/src/pwf3-quic/record-pipe";
import { PhoneRelay } from "../packages/federation/src/pwf3-transport/phone-relay";
import { phoneGatewayTag } from "../packages/federation/src/pwr-connect/phone";

const { buildSync } = createRequire(resolve("package.json"))("esbuild");
const { WebSocketServer } = createRequire(resolve("apps/desktop/package.json"))("ws") as { WebSocketServer: typeof SocketServer };
const tool = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { encoding: "utf8", timeout: 240000 }).trim();
const sim = (...args: string[]) => tool("xcrun", "simctl", ...args);
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
type Owner = ConstructorParameters<typeof ConnectReads>[0];

/** A PwrApps checkout with its dependencies: then the real service answers, started there by `pnpm run connect:dev`. */
const checkout = process.env.PWRAPPS_CHECKOUT;

/** The desktop's `pwr-link`. Then the app is built with its own, and the session has to move to QUIC. */
const program = process.env.PWR_LINK_BIN;

test("an iPhone without a Cloudflare sign-in reaches its computer through Connect", { timeout: 600000 }, async t => {
  const fake = checkout ? undefined : await fakePwrDrvrConnect();
  const approve = async (url: string) => fake ? fake.callback(url)
    : (await promisify(execFile)("pnpm", ["run", "--silent", "connect:dev", "approve", url, "alice"], { cwd: checkout })).stdout.trim();
  const origin = fake?.origin ?? "http://127.0.0.1:8790";
  t.after(() => fake?.stop());
  mkdirSync(resolve(".local"), { recursive: true });
  const dir = mkdtempSync(resolve(".local/iphone-relay-"));
  const shots = resolve(process.env.PHONE_SHOTS ?? ".local/iphone-relay");
  mkdirSync(shots, { recursive: true });
  const runtime = process.env.PHONE_RUNTIME ?? "com.apple.CoreSimulator.SimRuntime.iOS-26-2";
  const old = Number(/iOS-(\d+)/.exec(runtime)?.[1]) < 18;
  const device = sim("create", "PwrAgent Relay Test", process.env.PHONE_TYPE ?? "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro", runtime);
  t.after(() => {
    try { sim("shutdown", device); } finally { sim("delete", device); rmSync(dir, { recursive: true, force: true }); }
  });
  sim("bootstatus", device, "-b");
  const shot = (name: string) => sim("io", device, "screenshot", join(shots, name + ".png"));

  // The computer: what PwrAgent runs with "iPhones without Cloudflare" on.
  const id = randomUUID(), { privateKeyPem } = generateFederationIdentityKeyPair(), identity = Pwf3IdentityKeyStore.fromPem(id, privateKeyPem);
  const messages = Array.from({ length: 6 }, (_, i) => ({ id: "m" + i, role: i % 2 ? "assistant" : "user", text: "Step " + (i + 1) + " of the plan." }));
  // Each reply that the computer took, and what happens to the link right then.
  const taken = new Map<string, object>();
  let submitted = 0, lose = () => {};
  const reads = new ConnectReads({
    ownerName: () => "Studio", gateway: { local: () => id, owners: () => new Map() }, canonicalReview: async (pr: unknown) => pr,
    index: async () => ({ directories: [], threads: [
      { id: "a", title: "Compare the builds", source: "codex", updatedAt: 1_798_000_000_000, inbox: { inInbox: true }, linkedDirectories: [] }] }),
    backends: () => [], todos: { list: () => [] },
    read: async () => ({ replay: { messages, entries: messages.map(message => ({ ...message, type: "message" })),
      pagination: { supportsPagination: true, hasPreviousPage: false } } }),
    replies: {
      ownerId: () => id,
      submit: async (_scope: string, { clientRequest, request }: { clientRequest: { id: string; payloadHash: string }; request: { input: { text: string }[] } }, digest: string) => {
        submitted++;
        const now = Date.now();
        taken.set(clientRequest.id, { id: clientRequest.id, threadId: "a", backend: "codex", ownerInstanceId: id, payloadHash: digest, state: "dispatched",
          acceptedAt: now, updatedAt: now, expiresAt: now + 60000, result: { backend: "codex", threadId: "a", turnId: "one" } });
        messages.push({ id: "reply" + submitted, role: "user", text: request.input[0]!.text });
        lose();
        return taken.get(clientRequest.id);
      },
      get: async (_scope: string, request: { id: string }) => taken.get(request.id) ?? null,
    },
  } as unknown as Owner);
  let key: Buffer | undefined, removed = false;
  const refreshers = new Set<() => void>(), life = new AbortController(), keys = () => key && !removed ? [key] : [];
  const pipes: PipeOutcome[] = [], up = () => pipes.filter(outcome => "path" in outcome).length;
  const relay = new PhoneRelay({
    observePipe: outcome => { pipes.push(outcome); },
    identity, origin: "null", signal: life.signal, dashboard: true, handle: reads.handle, closed: reads.closed, connected: new ConnectBridge().phone,
    local: {
      pins: () => keys().map(raw => ({ id: "device-" + raw.toString("base64url"), key: raw, scopes: 15n })),
      pairing: () => false, observe() {}, subscribe: refresh => { refreshers.add(refresh); return () => { refreshers.delete(refresh); }; },
    },
  });
  let account: PwrDrvrConnectAccount | undefined;
  const connect = new PwrDrvrConnect({
    load: async () => account, save: async next => { account = next; }, openExternal: async url => { await fetch(await approve(url)); },
    origin: () => origin, log() {},
  });
  t.after(() => { life.abort(); connect.detach(); reads.dispose(); });
  await connect.attach({
    name: "Studio", roles: ["host", "viewer"], identityPrivateKeyPem: privateKeyPem, trusted: () => false, paired: () => new Set(),
    answer: () => Promise.reject(new Error("unused")), online() {},
    phones: () => ({ tag: phoneGatewayTag(identity.key), keys: () => keys().map(raw => raw.toString("base64url")),
      answer: (phone, join, signal) => relay.answer(phone, join, signal, program ? { command: [program], loopback: true } : undefined) }),
  });
  await connect.signIn();

  // The test's own line to the page, and the browser that says yes.
  const answers = new Map<number, (answer: { ok?: unknown; error?: string }) => void>();
  let page: WebSocket | undefined, arrive = Promise.withResolvers<void>();
  const web = createServer((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    if (url.pathname === "/key") {
      key = Buffer.from(url.searchParams.get("key")!, "base64url");
      return response.end();
    }
    void approve(url.searchParams.get("url")!).then(address => response.end(address));
  });
  const server = new WebSocketServer({ server: web });
  server.on("connection", (socket: WebSocket) => {
    page = socket;
    // iOS can also end this line while the app is away.
    socket.on("close", () => { if (page === socket) arrive = Promise.withResolvers(); });
    socket.on("message", data => {
      const { n, ...answer } = JSON.parse(String(data));
      if (n === undefined) return arrive.resolve();
      answers.get(n)?.(answer);
      answers.delete(n);
    });
  });
  await once(web.listen(0, "127.0.0.1"), "listening");
  t.after(() => { for (const client of server.clients) client.terminate(); web.close(); });
  const helper = "127.0.0.1:" + (web.address() as AddressInfo).port;
  let asked = 0;
  async function ask<T = string>(op: string, args: object = {}): Promise<T> {
    await arrive.promise;
    const n = ++asked;
    const answer = await new Promise<{ ok?: unknown; error?: string }>((done, fail) => {
      answers.set(n, done);
      page!.send(JSON.stringify({ n, op, args }));
      setTimeout(() => fail(new Error("No answer to " + op)), 30000).unref();
    });
    if (answer.error) { console.log(op, "failed:", answer.error); shot("failure"); }
    assert.equal(answer.error, undefined);
    return answer.ok as T;
  }

  const app = join(dir, "ios");
  mkdirSync(app);
  for (const name of ["Web", ...readdirSync("apps/ios").filter(name => name.endsWith(".swift")), "Info.plist", "PwrAgent.xcodeproj", "Signing.xcconfig", "bundle-client.sh"]) {
    cpSync(resolve("apps/ios", name), join(app, name), { recursive: true });
  }
  cpSync("apps/desktop/build/icon.icon", join(dir, "desktop/build/icon.icon"), { recursive: true });
  function edit(name: string, from: string | RegExp, to: string) {
    const path = join(app, name), text = readFileSync(path, "utf8"), next = text.replaceAll(from, to);
    assert.notEqual(next, text, String(from));
    writeFileSync(path, next);
  }
  edit("Web/index.html", "connect-src 'none'", "connect-src ws://" + helper + " http://" + helper);
  // The browser's click. Everything before and after it is the app's own.
  edit("ConnectBridge.swift", /let next = ASWebAuthenticationSession\([\s\S]*?if !next\.start\(\) \{[^}]*\}/g, `
      Task { @MainActor in
        var ask = URLComponents(string: "http://${helper}/approve")!
        ask.queryItems = [URLQueryItem(name: "url", value: request.url.absoluteString.replacingOccurrences(of: "+", with: "%2B"))]
        let (answer, _) = try await URLSession.shared.data(from: ask.url!)
        self.settle(.success(String(decoding: answer, as: UTF8.self)))
      }`);
  if (program) {
    cpSync("apps/ios/link", join(app, "link"), { recursive: true, filter: source => !source.endsWith("/target") });
    // Cargo builds it once for all runs.
    process.env.PWRAGENT_LINK_TARGET = resolve("apps/ios/link/target");
  }
  if (old) edit("PwrAgent.xcodeproj/project.pbxproj", "IPHONEOS_DEPLOYMENT_TARGET = 18.0", "IPHONEOS_DEPLOYMENT_TARGET = 17.0");
  buildSync({ entryPoints: ["apps/ios/client.ts"], bundle: true, platform: "browser", target: "safari17", outfile: join(app, "Web/client.js"),
    define: { "window.webkit.messageHandlers.phone": "testPhone" },
    banner: { js: `
      ${old ? readFileSync("scripts/fixtures/ios17-webkit.js", "utf8") : ""}
      const native = message => window.webkit.messageHandlers.phone.postMessage(message), heard = [];
      const testPhone = { async postMessage(message) {
        const { action, slot } = message;
        if (action === "read" && slot === "hosts" && !(await native(message))) {
          const device = (await native({ action: "public", slot: "${id}", data: "" })).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
          await fetch("http://${helper}/key?key=" + device, { mode: "no-cors" });
          await native({ action: "write", slot, data: JSON.stringify([{ id: "${id}", hostname: "studio.example.com", label: "Studio",
            team: "fixture.cloudflareaccess.com", key: "${Buffer.from(identity.key).toString("base64url")}", device, protocol: 3, provisioned: true }]) });
        }
        const answer = await native(message);
        if (message.connect && message.connect !== "relay") heard.push(answer);
        return answer;
      } };
    ` }, footer: { js: `
      const q = selector => document.querySelector(selector), all = selector => [...document.querySelectorAll(selector)];
      const sleep = ms => new Promise(done => setTimeout(done, ms));
      async function until(what, test) {
        for (let i = 0; i < 1500; i++) { const value = test(); if (value) return value; await sleep(10); }
        throw Error("Waited for " + what + ". " + document.body.innerText.slice(0, 900));
      }
      const row = text => all("#detail-main .set-row").find(row => (row.querySelector(".set-label") ?? row).textContent === text);
      const ops = {
        async see({ text }) { await until(text, () => new RegExp(text).test(document.body.innerText)); return document.body.innerText; },
        async gone({ text }) { await until("no " + text, () => !new RegExp(text).test(q("#receipt").innerText)); return ""; },
        async settings() { q("#settings").click(); await until("the list of computers", () => row("Studio")); return ""; },
        async tap({ label }) { const node = await until(label, () => row(label)); node.click(); return ""; },
        async back() { q("#back").click(); await until("the list", () => q("#detail").hidden); return ""; },
        async show({ label }) { row(label).scrollIntoView({ block: "center" }); await sleep(200); return ""; },
        async open({ title }) {
          const from = performance.now(), node = await until(title, () => all("#main .thread").find(node => node.textContent.includes(title)));
          node.click();
          await until("a message", () => all("#detail-main > article").length);
          return performance.now() - from;
        },
        async reply({ text }) {
          const editor = await until("the reply field", () => q("footer textarea"));
          editor.value = text;
          editor.dispatchEvent(new Event("input"));
          await until("Send", () => q("#send").ariaDisabled !== "true" && !q("#send").disabled);
          q("#send").click();
          return "";
        },
        heard: () => heard,
      };
      (function drive() {
        const socket = new WebSocket("ws://${helper}/drive");
        socket.onopen = () => socket.send("{}");
        socket.onclose = () => setTimeout(drive, 100);
        socket.onmessage = async event => {
          const { n, op, args } = JSON.parse(event.data);
          try { socket.send(JSON.stringify({ n, ok: await ops[op](args) })); }
          catch (error) { socket.send(JSON.stringify({ n, error: error.message })); }
        };
      })();
    ` } });
  const output = join(dir, "DerivedData");
  tool("xcodebuild", "-quiet", "-project", join(app, "PwrAgent.xcodeproj"), "-scheme", "PwrAgent", "-configuration",
    "Debug", "-destination", "id=" + device, "-derivedDataPath", output, "-jobs", "4",
    // Both ends are on this Mac, where some new UDP sockets get no traffic between its own addresses.
    ...(program ? ["PWRAGENT_DIRECT_QUIC=YES", "PWRAGENT_DIRECT_CONDITION_YES=PWRAGENT_DIRECT PWRAGENT_LOOPBACK"] : []), "build");
  const product = join(output, "Build/Products/Debug-iphonesimulator/PwrAgent.app");
  const bundle = tool("plutil", "-extract", "CFBundleIdentifier", "raw", join(product, "Info.plist"));
  sim("install", device, product);
  const start = () => {
    arrive = Promise.withResolvers();
    execFileSync("xcrun", ["simctl", "launch", device, bundle], { env: { ...process.env, SIMCTL_CHILD_PWRAGENT_CONNECT_ORIGIN: origin } });
  };

  // Paired and approved, with no sign-in for Cloudflare Access left.
  start();
  await ask("see", { text: "[Nn]eeds sign-in" });
  shot("expired");
  await ask("settings");
  await ask("show", { label: "Sign in to PwrDrvr Connect" });
  shot("settings-signed-out");
  await ask("tap", { label: "Sign in to PwrDrvr Connect" });
  await ask("see", { text: "Connected · Read and send" });
  await ask("show", { label: "Sign out of PwrDrvr Connect" });
  shot("settings-signed-in");
  assert.equal(relay.size > 0, true);
  await ask("back");
  await ask("open", { title: "Compare the builds" });
  shot("thread");
  // What Swift told the page about the account: that, and nothing that opens it.
  for (const answer of await ask<string[]>("heard")) assert.deepEqual(Object.keys(JSON.parse(answer)).filter(name => !["signedIn", "workspace", "since"].includes(name)), []);

  // The app ends, and starts again with nothing but its Keychain.
  sim("terminate", device, bundle);
  await sleep(1000);
  const from = Date.now(), before = up();
  start();
  await ask("see", { text: "^[\\s\\S]*Up to date" });
  console.log("Cold start to a current thread through the relay (ms):", Date.now() - from);
  shot("cold-start");

  if (program) {
    // The session moves below the open thread, which must not notice.
    const room = fake?.rooms.at(-1);
    for (let wait = 0; up() === before; wait++) { assert.ok(wait < 200, "no direct link: " + JSON.stringify(pipes)); await sleep(100); }
    await sleep(1000);
    const relayed = room?.frames;
    messages.push({ id: "m6", role: "user", text: "One more step, sent over QUIC." });
    await ask("back");
    await ask("open", { title: "Compare the builds" });
    await ask("see", { text: "One more step, sent over QUIC" });
    shot("direct");
    console.log("Direct links:", JSON.stringify(pipes), "relay frames after the move:", (room?.frames ?? 0) - (relayed ?? 0));
    // The thread has a session of its own. Closing it takes one frame that names the reason.
    if (room) assert.ok(room.frames <= relayed! + 1);
    assert.equal(pipes.some(outcome => "failed" in outcome), false);
  }

  if (fake) {
    // The way goes at the moment the computer has the reply, so its answer is
    // lost. The app has to come back by itself, ask for the receipt, and not
    // send the reply again.
    const rooms = fake.rooms.length;
    lose = () => {
      lose = () => {};
      fake.end("expired");
    };
    const lost = Date.now();
    await ask("reply", { text: "Sent as the signal drops." });
    await ask("see", { text: "Up to date[\\s\\S]*Sent as the signal drops" });
    await ask("gone", { text: "Sending|Checking delivery|not confirmed" });
    console.log("Back with the receipt after the relay ended (ms):", Date.now() - lost);
    assert.equal(submitted, 1);
    assert.ok(fake.rooms.length > rooms);
    shot("reply-once");

    // Out of sight for longer than iOS keeps the app's connections.
    sim("launch", device, "com.apple.Preferences");
    await sleep(12000);
    messages.push({ id: "m7", role: "assistant", text: "Written while the phone was away." });
    const back = Date.now();
    sim("launch", device, bundle);
    await ask("see", { text: "Up to date[\\s\\S]*Written while the phone was away" });
    console.log("Current again after 12 seconds in the background (ms):", Date.now() - back);
    assert.equal(submitted, 1);
    shot("back");
  }

  // The computer removes this iPhone while it is connected.
  removed = true;
  for (const refresh of [...refreshers]) refresh();
  await ask("see", { text: "removed access" });
  shot("removed");
  assert.equal(relay.size, 0);
});
