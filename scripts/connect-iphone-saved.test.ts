// Standalone macOS proof that a thread survives what iOS does to an app.
// The app is frozen, its web process is killed and the app is ended. The app, its
// SQLite file and WebKit are real. Only the socket is local. See apps/ios/README.md.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { WebSocket, WebSocketServer as SocketServer } from "ws";
import { ConnectReads } from "../apps/desktop/src/main/federation/connect-reads";
import { Pwf3IdentityKeyStore } from "../apps/desktop/src/main/federation/pwf3-identity-key-store";
import { ConnectBridge } from "../packages/federation/src/pwf3-transport/connect-bridge";
import { phoneOptions } from "../packages/federation/src/pwf3-transport/connect-host";
import { bindSocket } from "../packages/federation/src/pwf3-transport/ws-carrier";
import { generateFederationIdentityKeyPair } from "../packages/federation/src/federation-identity";

const { buildSync } = createRequire(resolve("package.json"))("esbuild");
const { WebSocketServer } = createRequire(resolve("apps/desktop/package.json"))("ws") as { WebSocketServer: typeof SocketServer };
const tool = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { encoding: "utf8", timeout: 240000 }).trim();
const sim = (...args: string[]) => tool("xcrun", "simctl", ...args);
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
type Owner = ConstructorParameters<typeof ConnectReads>[0];
type State = { title: string; status: string; tone: string; doing: string; draft: string; keys: string[]; top: string; offset: number;
  lists: number; gap: boolean; paused: number; read: number; returned: number };

// Another build of the app to time, such as the one before a change. It has
// to start, and is not held to anything else.
const source = process.env.PHONE_SOURCE ?? "apps/ios", timing = !!process.env.PHONE_SOURCE;
/** One way, in milliseconds, for every message. A phone on its own network is no faster. */
const latency = Number(process.env.PHONE_LATENCY ?? 60);

test("a thread stays through suspension, a lost web process, the end of the app and no network", { timeout: 600000 }, async t => {
  mkdirSync(resolve(".local"), { recursive: true });
  const dir = mkdtempSync(resolve(".local/iphone-saved-"));
  const shots = resolve(process.env.PHONE_SHOTS ?? ".local/iphone-saved");
  mkdirSync(shots, { recursive: true });
  const runtime = process.env.PHONE_RUNTIME ?? "com.apple.CoreSimulator.SimRuntime.iOS-26-2";
  // An older Simulator than the app supports still shows what iOS does to it.
  const old = Number(/iOS-(\d+)/.exec(runtime)?.[1]) < 18;
  const device = sim("create", "PwrAgent Saved Test", process.env.PHONE_TYPE ?? "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro", runtime);
  t.after(() => {
    try { sim("shutdown", device); } finally { sim("delete", device); rmSync(dir, { recursive: true, force: true }); }
  });
  sim("bootstatus", device, "-b");
  const shot = (name: string) => sim("io", device, "screenshot", join(shots, name + ".png"));

  const id = randomUUID(), identity = Pwf3IdentityKeyStore.fromPem(id, generateFederationIdentityKeyPair().privateKeyPem);
  const messages: { id: string; role: string; text: string }[] = [];
  const say = (count: number) => {
    for (let i = 0; i < count; i++) {
      const n = messages.length + 1;
      messages.push(n % 4 === 1 ? { id: "m" + n, role: "user", text: "Step " + n + ": check the next screen." }
        : { id: "m" + n, role: "assistant", text: "**Step " + n + "** is done.\n\n- The list keeps its place.\n- The header is 8 pt lower.\n\nNext, compare the two builds." });
    }
  };
  say(38);
  let working = false;
  const reads = new ConnectReads({
    ownerName: () => "Studio",
    gateway: { local: () => id, owners: () => new Map() },
    canonicalReview: async (pr: unknown) => pr,
    index: async () => ({ directories: [], threads: [
      { id: "a", title: "Compare the builds", source: "codex", updatedAt: 1_798_000_000_000, inbox: { inInbox: true }, linkedDirectories: [],
        ...(working && { threadStatus: "active" }) },
      { id: "b", title: "Update the changelog", source: "codex", updatedAt: 1_797_000_000_000, inbox: { inInbox: true }, linkedDirectories: [] },
    ] }),
    backends: () => [], todos: { list: () => [] },
    read: async ({ threadId, before, limit = 10 }: { threadId: string; before?: string; limit?: number }) => {
      const all = threadId === "a" ? messages : messages.slice(0, 3);
      const end = before ? all.findIndex(message => message.id === before) : all.length, start = Math.max(0, end - limit);
      const page = all.slice(start, end);
      return { replay: { messages: page, entries: page.map(message => ({ ...message, type: "message" })), pagination: { supportsPagination: true, hasPreviousPage: start > 0,
        ...(start > 0 && { previousCursor: all[start]!.id }) } } };
    },
    replies: { ownerId: () => id },
  } as unknown as Owner);
  t.after(() => reads.dispose());
  const changed = () => reads.invalidate(new Set([JSON.stringify(["codex", "a"])]));

  let key: Buffer | undefined, online = true, removed = false;
  let page: WebSocket | undefined, arrive = Promise.withResolvers<void>();
  const answers = new Map<number, (answer: { ok?: unknown; error?: string }) => void>();
  const life = new AbortController();
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1", handleProtocols: protocols => [...protocols][0] ?? false });
  await once(server, "listening");
  const wires = new Set<WebSocket>();
  t.after(() => { life.abort(); server.close(); for (const client of server.clients) client.terminate(); });
  server.on("connection", (socket: WebSocket, request) => {
    const [, kind, value = ""] = request.url!.split("/");
    if (kind === "key") {
      key = Buffer.from(value, "base64url");
      return socket.close();
    }
    if (kind === "drive") {
      page = socket;
      socket.on("message", data => {
        const { n, ...answer } = JSON.parse(String(data));
        if (n === undefined) return arrive.resolve();
        answers.get(n)?.(answer);
        answers.delete(n);
      });
      return;
    }
    if (!online) return socket.close(1013);
    wires.add(socket);
    socket.on("close", () => wires.delete(socket));
    const pins = () => removed ? [] : [{ id: "device-" + key!.toString("base64url"), key: key!, scopes: 15n }];
    const session = bindSocket(socket, phoneOptions({
      identity, origin: "null", signal: life.signal, dashboard: true, handle: reads.handle, closed: reads.closed,
      connected: new ConnectBridge().phone,
      local: { pins, pairing: () => false, observe() {}, subscribe: () => () => {} },
    }, pins, true));
    socket.on("close", () => reads.closed(session));
  });
  const endpoint = "ws://127.0.0.1:" + (server.address() as { port: number }).port;
  const offline = () => {
    online = false;
    for (const wire of wires) wire.terminate();
  };
  let asked = 0;
  async function ask<T = State>(op = "state", args: object = {}): Promise<T> {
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
  for (const name of ["Web", "PwrAgent.swift", "Access.swift", "LinkPage.swift", "Photos.swift", "Saved.swift", "Info.plist", "PwrAgent.xcodeproj", "Signing.xcconfig", "bundle-client.sh"]) {
    if (existsSync(resolve(source, name))) cpSync(resolve(source, name), join(app, name), { recursive: true });
  }
  cpSync("apps/desktop/build/icon.icon", join(dir, "desktop/build/icon.icon"), { recursive: true });
  function edit(name: string, from: string, to: string) {
    const path = join(app, name), text = readFileSync(path, "utf8");
    assert.ok(text.includes(from), from);
    writeFileSync(path, text.replaceAll(from, to));
  }
  edit("Web/index.html", "connect-src 'none'", "connect-src " + endpoint);
  // The process that holds the page, for this Mac to end as iOS does.
  edit("PwrAgent.swift", '    if input["action"] == "pasteImages" {', `
    if input["action"] == "testPid" {
      replyHandler(String(describing: view?.value(forKey: "_webProcessIdentifier") ?? ""), nil)
      return
    }
    if input["action"] == "pasteImages" {`);
  buildSync({ entryPoints: [join(source, "client.ts")], bundle: true, platform: "browser", target: "safari17", outfile: join(app, "Web/client.js"),
    define: { "window.webkit.messageHandlers.phone": "testPhone" },
    banner: { js: `
      Promise.withResolvers ??= () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
      // WebKit before iOS 18 has no X25519, which the handshake needs. This is not constant time, and only for a test.
      const curve = { name: "X25519" }, own = new WeakMap(), P = 2n ** 255n - 19n, mod = n => ((n % P) + P) % P;
      const number = bytes => [...bytes].reduceRight((sum, byte) => sum << 8n | BigInt(byte), 0n);
      const multiply = (secret, point) => {
        const k = Uint8Array.from(secret), u = number(point) & (1n << 255n) - 1n;
        k[0] &= 248; k[31] = k[31] & 127 | 64;
        const scalar = number(k);
        let [a, b, c, d] = [1n, 0n, u, 1n];
        for (let i = 254n; i >= 0n; i--) {
          const bit = scalar >> i & 1n;
          if (bit) [a, b, c, d] = [c, d, a, b];
          const e = mod(a + b), f = mod(a - b), g = e * e % P, h = f * f % P, x = mod((c - d) * e), y = mod((c + d) * f), z = mod(g - h);
          [a, b, c, d] = [g * h % P, z * mod(g + 121665n * z) % P, mod((x + y) ** 2n), u * mod((x - y) ** 2n) % P];
          if (bit) [a, b, c, d] = [c, d, a, b];
        }
        let inverse = 1n;
        for (let base = b, power = P - 2n; power; power >>= 1n, base = base * base % P) if (power & 1n) inverse = inverse * base % P;
        let out = a * inverse % P;
        return Uint8Array.from({ length: 32 }, () => { const byte = Number(out & 255n); out >>= 8n; return byte; });
      };
      const isCurve = algorithm => (algorithm.name ?? algorithm) === "X25519";
      const swap = (name, make) => { const old = crypto.subtle[name].bind(crypto.subtle); crypto.subtle[name] = async (...args) => make(...args) ?? old(...args); };
      if (${old}) {
        const token = (secret, point) => { const made = { type: secret ? "private" : "public", algorithm: curve }; own.set(made, { secret, point }); return made; };
        swap("generateKey", algorithm => {
          if (!isCurve(algorithm)) return;
          const secret = crypto.getRandomValues(new Uint8Array(32)), point = multiply(secret, Uint8Array.of(9, ...new Uint8Array(31)));
          return { privateKey: token(secret, point), publicKey: token(undefined, point) };
        });
        swap("importKey", (_, bytes, algorithm) => isCurve(algorithm) ? token(undefined, new Uint8Array(bytes.buffer ? bytes : new Uint8Array(bytes))) : undefined);
        swap("exportKey", (_, key) => own.get(key)?.point.slice().buffer);
        swap("deriveBits", (algorithm, key) => isCurve(algorithm) ? multiply(own.get(key).secret, own.get(algorithm.public).point).buffer : undefined);
      }
      const native = message => window.webkit.messageHandlers.phone.postMessage(message);
      const sleep = ms => new Promise(done => setTimeout(done, ms));
      const url64 = text => text.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
      const connections = new Map();
      const testPhone = { async postMessage(message) {
        const { action, slot, id, data } = message;
        if (action === "read" && slot === "hosts") {
          const device = url64(await native({ action: "public", slot: "${id}", data: "" }));
          await new Promise(done => { new WebSocket("${endpoint}/key/" + device).onclose = done; });
          await native({ action: "write", slot, data: JSON.stringify([{ id: "${id}", hostname: "studio.example.com", label: "Studio",
            team: "fixture.cloudflareaccess.com", key: "${Buffer.from(identity.key).toString("base64url")}", device, protocol: 3, provisioned: true }]) });
        }
        if (!id) return native(message);
        if (action === "open") {
          const socket = new WebSocket("${endpoint}/wire", "pwragent-fed.v3"), inbox = [], waiting = [];
          socket.binaryType = "arraybuffer";
          const connection = { socket, inbox, waiting, reason: "Disconnected" };
          connections.set(id, connection);
          socket.onmessage = async event => {
            await sleep(${latency});
            let text = "";
            for (const byte of new Uint8Array(event.data)) text += String.fromCharCode(byte);
            const wait = waiting.shift();
            if (wait) wait.resolve(btoa(text)); else inbox.push(btoa(text));
          };
          // Access.swift reports this close in the same words.
          socket.onclose = async event => {
            await sleep(${latency});
            if (event.code === 1008 && event.reason === "515") connection.reason = "access-removed";
            for (const wait of waiting.splice(0)) wait.reject(Error(connection.reason));
          };
          await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
          await sleep(${latency * 4});
          return "ready";
        }
        const connection = connections.get(id);
        if (action === "close") { connection?.socket.close(); return ""; }
        if (action === "next" && connection?.inbox.length) return connection.inbox.shift();
        if (!connection || connection.socket.readyState !== 1) throw Error(connection?.reason ?? "Disconnected");
        if (action === "send") { await sleep(${latency}); connection.socket.send(Uint8Array.from(atob(data), c => c.charCodeAt(0))); }
        if (action === "next") return new Promise((resolve, reject) => connection.waiting.push({ resolve, reject }));
        return "";
      } };
    ` }, footer: { js: `
      const q = selector => document.querySelector(selector), all = selector => [...document.querySelectorAll(selector)];
      const pane = q("#detail-main");
      // Old builds have no key on a message. Its text says which it is.
      const keyOf = node => /Step (\\d+)/.exec(node.textContent)?.[1];
      const articles = () => q("#detail").hidden ? [] : all("#detail-main > article").filter(keyOf);
      // When a message was first on screen, since the page began to load and since the app came back.
      let read = 0, returned = 0, back = 0, paused = 0, last = performance.now();
      setInterval(() => { const now = performance.now(); paused = Math.max(paused, now - last); last = now; }, 100);
      const look = () => {
        if (!read && articles().length) read = performance.now();
        if (back && !returned && articles().length) returned = Math.max(.1, performance.now() - back);
      };
      new MutationObserver(look).observe(document.body, { subtree: true, childList: true, attributes: true });
      document.addEventListener("visibilitychange", () => { if (!document.hidden) { back = performance.now(); returned = 0; look(); } });
      async function until(what, test) {
        for (let i = 0; i < 1000; i++) { const value = test(); if (value) return value; await sleep(10); }
        throw Error("Waited for " + what + ". " + document.body.innerText.slice(0, 400));
      }
      // The line above the composer. Old builds have none.
      const doing = () => q("#turn-state")?.hidden === false ? q("#turn-state").textContent : "";
      function state() {
        const y = pane.getBoundingClientRect().top;
        const top = articles().find(node => node.getBoundingClientRect().bottom > y);
        const status = q("#detail-status");
        return { title: q("#detail").hidden ? "" : q("#detail-title").textContent, status: status.textContent, tone: status.dataset.tone, doing: doing(), draft: q("footer textarea").value,
          keys: articles().map(keyOf), top: top ? keyOf(top) : "", offset: top ? Math.round(top.getBoundingClientRect().top - y) : 0,
          lists: all("#main .thread").length, gap: !!q("#detail-main > .gap"), paused, read, returned };
      }
      const ops = {
        state,
        pid: () => native({ action: "testPid" }),
        async open({ title }) {
          const row = await until("the list", () => all("#main .thread").find(node => node.textContent.includes(title)));
          const from = performance.now();
          row.click();
          await until("a message", () => articles().length);
          return performance.now() - from;
        },
        async back() { q("#back").click(); await until("the list", () => q("#detail").hidden); return state(); },
        async until({ status, doing: line, last, quiet }) {
          await until([status, line, last, quiet].filter(Boolean).join(), () => (!status || new RegExp(status).test(q("#detail-status").textContent))
            && (!line || new RegExp(line).test(doing()))
            && (!last || state().keys.at(-1) === last) && (!quiet || !articles().length));
          return state();
        },
        async scroll({ to }) {
          const node = articles().find(node => keyOf(node) === to);
          pane.scrollTop += node.getBoundingClientRect().top - pane.getBoundingClientRect().top + 24;
          await sleep(300);
          return state();
        },
        async type({ text }) {
          const field = q("footer textarea");
          field.value = text;
          field.dispatchEvent(new Event("input", { bubbles: true }));
          return state();
        },
        reset() { paused = 0; last = performance.now(); return state(); },
      };
      (function drive() {
        const socket = new WebSocket("${endpoint}/drive");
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
  if (old) {
    edit("PwrAgent.xcodeproj/project.pbxproj", "IPHONEOS_DEPLOYMENT_TARGET = 18.0", "IPHONEOS_DEPLOYMENT_TARGET = 17.0");
  }
  tool("xcodebuild", "-quiet", "-project", join(app, "PwrAgent.xcodeproj"), "-scheme", "PwrAgent", "-configuration",
    "Debug", "-destination", "id=" + device, "-derivedDataPath", output, "-jobs", "4", "build");
  const product = join(output, "Build/Products/Debug-iphonesimulator/PwrAgent.app");
  const bundle = tool("plutil", "-extract", "CFBundleIdentifier", "raw", join(product, "Info.plist"));
  sim("install", device, product);
  let pid = 0;
  const start = () => {
    arrive = Promise.withResolvers();
    pid = Number(/: (\d+)$/.exec(sim("launch", device, bundle))![1]);
  };
  const leave = () => sim("launch", device, "com.apple.Preferences");
  const back = () => sim("launch", device, bundle);
  /**
   * The Simulator leaves a hidden app running. An iPhone stops it: the app and
   * the process with its page are frozen where they are, with no event before or after.
   */
  async function suspend(ms: number) {
    const frozen = [pid, Number(await ask<string>("pid"))];
    leave();
    await sleep(1500);
    for (const one of frozen) process.kill(one, "SIGSTOP");
    await sleep(ms);
    return () => {
      for (const one of frozen) process.kill(one, "SIGCONT");
      back();
    };
  }
  const file = () => join(sim("get_app_container", device, bundle, "data"), "Library/Application Support/Saved/saved.db");
  const stored = (sql: string) => tool("/usr/bin/sqlite3", "file:" + file() + "?mode=ro", sql);
  const times: Record<string, number> = {};
  const same = (after: State, before: State, what: string) => {
    assert.deepEqual([after.title, after.draft, after.top], [before.title, before.draft, before.top], what);
    assert.ok(Math.abs(after.offset - before.offset) <= 1, what + ": " + after.offset + " for " + before.offset);
  };

  // The first time, everything comes from the computer.
  start();
  times["first time a thread is opened"] = await ask<number>("open", { title: "Compare the builds" });
  await ask("until", { status: timing ? "." : "^Up to date" });
  await ask("back");
  times["opened again"] = await ask<number>("open", { title: "Compare the builds" });
  await ask("until", { status: timing ? "." : "^Up to date" });
  if (timing) {
    await sleep(2000);
    (await suspend(8000))();
    await sleep(4000);
    times["back in the app"] = (await ask()).returned;
    sim("terminate", device, bundle);
    await sleep(500);
    start();
    await ask<number>("open", { title: "Compare the builds" });
    times["app started again, with a tap on the thread"] = (await ask()).read;
    console.log("Time to the first readable message (ms)", JSON.stringify(times, (_, value) => typeof value === "number" ? Math.round(value) : value, 2));
    return;
  }

  // Read further up, leave a draft, and go to another app until iOS stops this one.
  await ask("scroll", { to: "32" });
  await ask("type", { text: "Compare the headers too" });
  await sleep(1500);
  let before = await ask("reset");
  assert.equal(before.top, "32");
  const resume = await suspend(8000);
  say(3);
  working = true;
  changed();
  resume();
  let after = await ask("until", { status: "^Up to date", doing: "^Working", last: "41" });
  assert.ok(after.paused > 6000, "the page stood still for " + after.paused + " ms");
  same(after, before, "back from another app");
  assert.ok(new Set(after.keys).size === after.keys.length && after.keys.join() === after.keys.map(Number).sort((a, b) => a - b).join());
  times["back in the app"] = after.returned;
  shot("returned");
  console.log("Returned:", after.status);
  working = false;
  changed();
  before = await ask("until", { status: "^Up to date", doing: "^(?!Working)" });

  // iOS ends the page's process while the app is hidden, and nothing answers.
  const web = Number(await ask<string>("pid"));
  assert.ok(web > 1 && tool("ps", "-o", "comm=", "-p", String(web)).includes("WebContent"));
  leave();
  await sleep(1500);
  offline();
  arrive = Promise.withResolvers();
  process.kill(web, "SIGKILL");
  await sleep(1000);
  back();
  after = await ask("until", { status: "Saved copy from .+Reconnecting", last: "41" });
  assert.equal(after.doing, "", "a saved copy says nothing about what the thread does");
  same(after, before, "after iOS ended the page");
  assert.equal(after.lists, 2);
  shot("offline");

  // The app itself ends, with no network when it starts, and much has happened since.
  leave();
  await sleep(1000);
  sim("terminate", device, bundle);
  say(30);
  start();
  after = await ask("until", { status: "Saved copy from .+Reconnecting", last: "41" });
  same(after, before, "after iOS ended the app");
  times["app started again, back in the thread, without a network"] = after.read;
  assert.equal(after.lists, 2);
  online = true;
  after = await ask("until", { status: "^Up to date", last: "71" });
  same(after, before, "with thirty newer messages below");
  await sleep(3000);
  after = await ask();
  assert.equal(after.gap, false);
  assert.deepEqual(after.keys, Array.from({ length: 71 - Number(after.keys[0]) + 1 }, (_, i) => String(Number(after.keys[0]) + i)));
  shot("caught-up");

  // What is on disk: whole, out of backups, and only this thread and the list.
  leave();
  await sleep(1500);
  assert.equal(stored("PRAGMA integrity_check"), "ok");
  assert.equal(stored("SELECT count(*) FROM rows JOIN copies USING(pairing, key) WHERE key LIKE '%\"a\"%' AND body LIKE '%Step 71%'"), "1");
  assert.match(tool("xattr", join(file(), "..")), /com\.apple\.metadata:com_apple_backup_excludeItem/);
  console.log("Saved on the iPhone:", stored("SELECT count(*), sum(bytes) FROM copies"));

  // The computer removes this iPhone while the app is closed.
  sim("terminate", device, bundle);
  removed = true;
  start();
  after = await ask("until", { status: "removed access", quiet: "the messages to go" });
  assert.equal(after.lists, 0);
  await sleep(500);
  assert.equal(stored("SELECT count(*) FROM copies WHERE pairing<>'app'"), "0");
  assert.ok(!readFileSync(file()).includes("Step 71"));
  shot("removed");
  console.log("Time to the first readable message (ms)", JSON.stringify(times, (_, value) => typeof value === "number" ? Math.round(value) : value, 2));
});
