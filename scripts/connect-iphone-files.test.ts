// Standalone macOS proof that a file a reply links opens in the iPhone's own
// viewer, and source code at its line. The app, its bridge, WebKit, Quick Look
// and the computer's file reader are real. Only the socket is local. See apps/ios/README.md.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { WebSocket, WebSocketServer as SocketServer } from "ws";
import { memoryActionReceipts } from "../apps/desktop/src/main/__tests__/helpers/connect-receipts";
import { ConnectReads } from "../apps/desktop/src/main/federation/connect-reads";
import { readReplyFile } from "../apps/desktop/src/main/federation/connect-reply-files";
import { Pwf3IdentityKeyStore } from "../apps/desktop/src/main/federation/pwf3-identity-key-store";
import { ConnectBridge } from "../packages/federation/src/pwf3-transport/connect-bridge";
import { phoneOptions } from "../packages/federation/src/pwf3-transport/connect-host";
import { Session } from "../packages/federation/src/pwf3-transport/session";
import { generateFederationIdentityKeyPair } from "../packages/federation/src/federation-identity";

const { buildSync } = createRequire(resolve("package.json"))("esbuild");
const { WebSocketServer } = createRequire(resolve("apps/desktop/package.json"))("ws") as { WebSocketServer: typeof SocketServer };
const tool = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { encoding: "utf8", timeout: 240000 }).trim();
const sim = (...args: string[]) => tool("xcrun", "simctl", ...args);
const runtime = process.env.PHONE_RUNTIME ?? "com.apple.CoreSimulator.SimRuntime.iOS-26-2";
type Owner = ConstructorParameters<typeof ConnectReads>[0];

/** One page with a title, larger than one piece and than one message to Swift. */
function pdf(title: string) {
  const text = `BT /F1 30 Tf 60 700 Td (${title}) Tj /F1 15 Tf 0 -44 Td (12 steps passed. 1 step needs another look.) Tj ET`;
  const objects = ["<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
    `<</Length ${text.length}>>stream\n${text}\nendstream`, "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
    `<</Length 1800000>>stream\n${"0".repeat(1_800_000)}\nendstream`];
  let body = "%PDF-1.4\n";
  const at = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj${object}endobj\n`;
    return offset;
  });
  const start = body.length;
  return Buffer.from(body + `xref\n0 ${at.length + 1}\n0000000000 65535 f \n`
    + at.map(offset => String(offset).padStart(10, "0") + " 00000 n \n").join("")
    + `trailer<</Size ${at.length + 1}/Root 1 0 R>>\nstartxref\n${start}\n%%EOF`, "latin1");
}

/** The line that the reply links, far below the first screen. */
const LINE = 152;
function rust() {
  const steps = ["cart", "address", "shipping", "coupon", "tax", "payment", "receipt"];
  const lines = ["//! Retries for the checkout playtest.", "", "use std::time::Duration;", ""];
  for (let i = 0; lines.length < LINE - 3; i++) {
    const step = steps[i % steps.length]!, n = Math.floor(i / steps.length) + 1;
    lines.push(`/// How often to try ${step} again in round ${n}.`, `pub const ${step.toUpperCase()}_TRIES_${n}: u32 = ${2 + i % 4};`, "");
  }
  lines.length = LINE - 3;
  lines.push("/// Waits longer after each failure.", "pub fn delay(attempt: u32) -> Duration {", "    Duration::from_millis(250 << attempt.min(6))", "}", "");
  for (const step of steps) {
    lines.push(`/// Whether ${step} may run again after this many failures.`, `pub fn retry_${step}(attempt: u32) -> bool {`,
      `    attempt < ${step.toUpperCase()}_TRIES_1`, "}", "");
  }
  return lines.join("\n");
}

test("a linked file opens in the iPhone's viewer and is gone when it closes", { timeout: 600000 }, async t => {
  mkdirSync(resolve(".local"), { recursive: true });
  const dir = realpathSync(mkdtempSync(resolve(".local/iphone-files-")));
  const shots = resolve(process.env.PHONE_SHOTS ?? ".local/iphone-files");
  mkdirSync(shots, { recursive: true });
  const device = sim("create", "PwrAgent Files Test", process.env.PHONE_TYPE ?? "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro", runtime);
  t.after(() => {
    try { sim("shutdown", device); } finally { sim("delete", device); rmSync(dir, { recursive: true, force: true }); }
  });
  sim("bootstatus", device, "-b");

  const out = join(dir, "out"), work = join(dir, "work");
  for (const folder of [out, work]) mkdirSync(folder);
  const report = join(out, "checkout playtest.pdf"), source = join(work, "retry.rs"), script = join(work, "client.ts"), page = join(work, "receipt.html"), gone = join(out, "old notes.md");
  writeFileSync(report, pdf("Checkout playtest"));
  writeFileSync(source, rust());
  writeFileSync(script, "// Uses the longer wait.\nexport const wait = (attempt: number) => 250 << Math.min(attempt, 6);\n");
  writeFileSync(page, "<!doctype html>\n<p>" + "Thank you for your order. ".repeat(900) + "</p>\n");
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

  const id = randomUUID(), identity = Pwf3IdentityKeyStore.fromPem(id, generateFederationIdentityKeyPair().privateKeyPem);
  const messages = [
    { id: "ask", role: "user", text: "Play through checkout and write up what you find. Start from `[plan](/plan.md)` and [plan.md](/plan.md)." },
    { id: "answer", role: "assistant", text: "I played through checkout and wrote the report. One retry waited too long, so I changed "
      + `[retry.rs](<${source}:${LINE}>). The two before it are [first.rs](/gone/first.rs) and\n[second.rs](/gone/second.rs)\n[third.rs](/gone/third.rs).\n\n:codex-file-citation{path="${report}" purpose="output"}\n\n[client.ts](<${script}>) uses it, and [receipt.html](<${page}:2>) says so. The earlier notes were in [old notes.md](<${gone}>).` },
  ];
  const opened: string[] = [];
  const reads = new ConnectReads({
    ownerName: () => "Studio",
    gateway: { local: () => id, owners: () => new Map() },
    canonicalReview: async (pr: unknown) => pr,
    index: async () => ({
      directories: [{ key: "/work", label: "Shop", path: "/work", kind: "directory" }],
      threads: [{ id: "one", title: "Playtest checkout", source: "codex", updatedAt: Date.now(), linkedDirectories: [], inbox: { inInbox: true } }],
    }),
    backends: () => [{ id: "codex", label: "OpenAI" }],
    actionReceipts: memoryActionReceipts().actionReceipts,
    todos: { list: () => [] },
    read: async () => ({ replay: { messages, entries: messages.map(message => ({ ...message, type: "message" })), pagination: { hasPreviousPage: false } } }),
    pictures: {
      describe: async (_thread: unknown, list: unknown) => list,
      read: async () => { throw new Error("no pictures"); },
      file: async (_thread: unknown, link: string) => {
        opened.push(link);
        return readReplyFile(link, work, []);
      },
    },
  } as unknown as Owner);
  t.after(() => reads.dispose());

  let key: Buffer | undefined;
  const step = Promise.withResolvers<string>(), life = new AbortController();
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  t.after(() => { life.abort(); server.close(); for (const client of server.clients) client.terminate(); });
  server.on("connection", (socket: WebSocket, request) => {
    const [, kind, name = ""] = request.url!.split("/");
    if (kind === "test") {
      if (name === "key") key = Buffer.from(request.url!.split("/")[3]!, "base64url");
      else if (name.startsWith("size-")) sim("ui", device, "content_size", name.slice(5));
      else if (name.startsWith("shot-")) sim("io", device, "screenshot", join(shots, name.slice(5) + ".png"));
      else step.resolve(decodeURIComponent(name));
      return socket.close(1000);
    }
    const pin = { id: "device-" + key!.toString("base64url"), key: key!, scopes: 15n };
    const session = new Session({
      pause() {}, resume() {}, close: () => socket.close(),
      write(bytes: Buffer, done: () => void) { socket.send(bytes, () => done()); },
    }, phoneOptions({
      identity, origin: "null", signal: life.signal, dashboard: true, handle: reads.handle, closed: reads.closed,
      connected: new ConnectBridge().phone,
      local: { pins: () => [pin], pairing: () => false, observe() {}, subscribe: () => () => {} },
    }, () => [pin], true));
    socket.on("message", data => session.receive(data as Buffer));
    socket.on("close", () => { session.close(); reads.closed(session); });
  });
  const endpoint = "ws://127.0.0.1:" + (server.address() as { port: number }).port;

  const app = join(dir, "ios");
  mkdirSync(app);
  for (const name of ["Web", ...readdirSync("apps/ios").filter(name => name.endsWith(".swift")), "Info.plist", "PwrAgent.xcodeproj", "Signing.xcconfig", "bundle-client.sh"]) {
    cpSync(resolve("apps/ios", name), join(app, name), { recursive: true });
  }
  cpSync("apps/desktop/build/icon.icon", join(dir, "desktop/build/icon.icon"), { recursive: true });
  function edit(name: string, from: string, to: string) {
    const path = join(app, name), text = readFileSync(path, "utf8");
    assert.ok(text.includes(from), from);
    writeFileSync(path, text.replaceAll(from, to));
  }
  edit("Web/index.html", "connect-src 'none'", "connect-src " + endpoint);
  // What the viewer shows, and a person's Done. No test can tap inside Quick Look.
  // In the text page the buttons are the app's own, so press those.
  edit("Files.swift", "  private func discard() {", `
  func shown(_ action: String) -> String {
    guard let viewer, viewer.viewIfLoaded?.window != nil, !viewer.isBeingPresented, !viewer.isBeingDismissed, let file,
      let bytes = try? Data(contentsOf: file), let window = viewer.view.window else {
      return (try? FileManager.default.subpathsOfDirectory(atPath: Self.folder.path).isEmpty) ?? true ? "closed" : ""
    }
    var facts: [String: Any] = ["name": file.lastPathComponent, "digest": SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined(),
      "covers": viewer.view.convert(viewer.view.bounds, to: window).minY <= 0]
    if action == "leave" { NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: nil) }
    facts["hidden"] = viewer.view.subviews.last?.backgroundColor == .black
    if action == "return" { NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil) }
    if let page = (viewer as? UINavigationController)?.topViewController as? TextPage {
      facts.merge(page.facts) { $1 }
      if action == "close" { TextPage.press(page.navigationItem.rightBarButtonItem) }
      if action == "share" { TextPage.press(page.navigationItem.leftBarButtonItem) }
      if action == "find" { TextPage.press(page.navigationItem.leftBarButtonItems?.last) }
      if action == "unshare" { page.presentedViewController?.dismiss(animated: false) }
    } else if action == "close" { viewer.dismiss(animated: true) { self.previewControllerDidDismiss(viewer as! QLPreviewController) } }
    return String(data: try! JSONSerialization.data(withJSONObject: facts), encoding: .utf8)!
  }

  private func discard() {`);
  edit("Files.swift", "import QuickLook", "import CryptoKit\nimport QuickLook");
  // Read the lines on screen from the text view, and count them here without the app's own code.
  writeFileSync(join(app, "Files.swift"), readFileSync(join(app, "Files.swift"), "utf8") + `
extension TextPage {
  static func press(_ item: UIBarButtonItem?) { item!.primaryAction!.performWithSender(nil, target: nil) }
  static func split(_ text: String) -> [String] {
    text.replacingOccurrences(of: "\\r\\n", with: "\\n").replacingOccurrences(of: "\\r", with: "\\n").components(separatedBy: "\\n")
  }
  /// Every line of odd texts, against a plain split.
  static let linesAgree: Bool = (0..<400).allSatisfy { _ in
    let text = (0..<Int.random(in: 0...12)).map { _ in ["a", "\\n", "\\r", "\\r\\n", "é", "😀", "\\u{2028}", "b "].randomElement()! }.joined()
    let lines = split(text)
    return (0...lines.count + 1).allSatisfy { n in
      range(ofLine: n, in: text).map { (text as NSString).substring(with: $0) } == (lines.indices.contains(n - 1) ? lines[n - 1] : nil)
    }
  }
  var facts: [String: Any] {
    let text = view as! UITextView, all = text.text as NSString
    func line(_ y: CGFloat) -> Int {
      let at = text.closestPosition(to: CGPoint(x: text.textContainerInset.left + 6, y: text.contentOffset.y + y))!
      return Self.split(all.substring(to: text.offset(from: text.beginningOfDocument, to: at))).count
    }
    var marked: [String] = [], height = -1.0
    text.textStorage.enumerateAttribute(.backgroundColor, in: NSRange(location: 0, length: all.length)) { value, range, _ in
      guard value != nil else { return }
      marked.append(all.substring(with: range))
      // How far down the sheet the mark starts, from 0 to 1.
      height = (text.caretRect(for: text.position(from: text.beginningOfDocument, offset: range.location)!).minY - text.contentOffset.y) / text.bounds.height
    }
    let font = text.font!, wide = { (s: String) in (s as NSString).size(withAttributes: [.font: font]).width }
    return ["text": true, "first": line(text.safeAreaInsets.top + 4), "last": line(text.bounds.height - 8), "marked": marked, "height": height, "size": font.pointSize,
      "fixed": abs(wide("iiii") - wide("WWWW")) < 0.01, "title": title ?? "", "sharing": presentedViewController is UIActivityViewController,
      "finding": text.findInteraction?.isFindNavigatorVisible ?? false,
      "linesAgree": Self.linesAgree]
  }
}
`);
  edit("PwrAgent.swift", '    if let action = input["file"], let window', `
    if let action = input["testViewer"] { return replyHandler(replyFile.shown(action), nil) }
    if let action = input["file"], let window`);

  buildSync({ entryPoints: ["apps/ios/client.ts"], bundle: true, platform: "browser", target: "safari17", outfile: join(app, "Web/client.js"),
    define: { "window.webkit.messageHandlers.phone": "testPhone" },
    banner: { js: (runtime.includes("iOS-17") ? readFileSync("scripts/fixtures/ios17-webkit.js", "utf8") : "") + `
      const testSocket = path => new WebSocket("${endpoint}/" + path);
      const tell = path => new Promise(done => { testSocket("test/" + path).onclose = () => done(); });
      const native = message => window.webkit.messageHandlers.phone.postMessage(message);
      const connections = new Map();
      const url64 = text => text.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
      const testPhone = { async postMessage(message) {
        const { action, slot, id, data } = message;
        if (action === "read" && slot === "hosts") {
          const device = url64(await native({ action: "public", slot: "${id}", data: "" }));
          await tell("key/" + device);
          const host = { id: "${id}", hostname: "studio.example.com", label: "Studio", team: "fixture.cloudflareaccess.com",
            key: "${Buffer.from(identity.key).toString("base64url")}", device, protocol: 3, provisioned: true };
          await native({ action: "write", slot, data: JSON.stringify([host]) });
        }
        if (!id || message.file) return native(message);
        if (action === "open") {
          const socket = testSocket("wire"), inbox = [], waiting = [];
          socket.binaryType = "arraybuffer";
          connections.set(id, { socket, inbox, waiting });
          socket.onmessage = event => {
            let text = "";
            for (const byte of new Uint8Array(event.data)) text += String.fromCharCode(byte);
            const wait = waiting.shift();
            if (wait) wait.resolve(btoa(text)); else inbox.push(btoa(text));
          };
          socket.onclose = () => { for (const wait of waiting.splice(0)) wait.reject(Error("Disconnected")); };
          await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
          return "ready";
        }
        const connection = connections.get(id);
        if (action === "close") { connection?.socket.close(); return ""; }
        if (!connection || connection.socket.readyState !== 1) throw Error("Disconnected");
        if (action === "send") connection.socket.send(Uint8Array.from(atob(data), c => c.charCodeAt(0)));
        if (action === "next") return connection.inbox.shift()
          ?? new Promise((resolve, reject) => connection.waiting.push({ resolve, reject }));
        return "";
      } };
      window.onerror = (message, _, line) => { void tell(encodeURIComponent("error " + line + " " + message)); };
      window.onunhandledrejection = event => { void tell(encodeURIComponent("error " + event.reason)); };
    ` }, footer: { js: `
      const sleep = ms => new Promise(done => setTimeout(done, ms));
      async function until(what, read) {
        for (let i = 0; i < 150; i++) { const value = await read(); if (value) return value; await sleep(100); }
        throw Error("Waited for " + what + ". " + document.body.innerText.slice(0, 300));
      }
      const link = name => [...document.querySelectorAll("button[data-file]")].find(node => node.textContent === name);
      const shown = (action = "") => native({ testViewer: action });
      const facts = async () => { const value = await shown(); return value !== "closed" && value && JSON.parse(value); };
      function check(what, holds, file) { if (!holds) throw Error(what + ": " + JSON.stringify(file)); }
      async function open(name, digest, look) {
        (await until(name, () => link(name))).click();
        let file = await until("the viewer", facts);
        check("Shows another file", file.name === name && file.digest === digest, file);
        check("Covers the whole screen", !file.covers, file);
        check("Is in the other viewer", !!file.text === !!look, file);
        // The app switcher takes its picture when the person leaves.
        check("Stays in view for the app switcher", JSON.parse(await shown("leave")).hidden, file);
        await shown("return");
        check("Stays covered", !(await facts()).hidden, file);
        // A file that has been handed over is no longer loading.
        if (link(name).hasAttribute("data-opening")) throw Error("Still loading " + name);
        await sleep(1200);
        await tell("shot-" + name.replaceAll(" ", "-"));
        if (look) {
          file = await facts();
          check("Is not fixed-width under its own name", file.fixed && file.title === name, file);
          check("Counts lines its own way", file.linesAgree, file);
          await look(file);
        }
        await shown("close");
        await until("the file to be gone", async () => await shown() === "closed");
        await sleep(600);
      }
      async function run() {
        (await until("the thread", () => [...document.querySelectorAll("#main .thread")].find(node => node.textContent.includes("Playtest checkout")))).click();
        await until("the links", () => link("checkout playtest.pdf"));
        await sleep(700);
        // The computer opens only what its replies link, not what the person wrote.
        if (link("plan.md")) throw Error("Offers a file from the person’s message");
        for (const node of document.querySelectorAll("button[data-file]")) {
          // A finger has more room than the name takes up.
          const { x, top, bottom, width } = node.getBoundingClientRect();
          for (const y of [top - 3, top + 1, bottom - 1, bottom + 3]) {
            if (!node.contains(document.elementFromPoint(x + width / 2, y))) throw Error("Small link " + node.textContent);
          }
        }
        if (document.documentElement.scrollWidth > innerWidth) throw Error("Page scrolls sideways");
        await tell("shot-reply");
        // How a file looks halfway.
        link("checkout playtest.pdf").setAttribute("data-opening", "");
        link("checkout playtest.pdf").style.setProperty("--share", "54%");
        await tell("shot-loading");
        link("checkout playtest.pdf").removeAttribute("data-opening");
        await open("checkout playtest.pdf", "${digest(readFileSync(report))}");
        // Quick Look has no type for Rust.
        await open("retry.rs", "${digest(readFileSync(source))}", async file => {
          check("Marks another line", JSON.stringify(file.marked) === ${JSON.stringify(JSON.stringify([rust().split("\n")[LINE - 1] + "\n"]))}, file);
          check("Is not at line ${LINE}", file.first < ${LINE - 3} && file.last > ${LINE + 3} && Math.abs(file.height - 1 / 3) < 0.05, file);
          await shown("share");
          await until("the share sheet", async () => (await facts()).sharing);
          await sleep(1500);
          await tell("shot-share");
          await shown("unshare");
          await until("the file again", async () => !(await facts()).sharing);
          await tell("size-accessibility-large");
          const larger = await until("larger text", async () => { const now = await facts(); return now.size > file.size * 1.3 && now; });
          check("Lost its font", larger.fixed, larger);
          await sleep(600);
          await tell("shot-retry.rs-larger");
          await tell("size-large");
          await until("the usual text", async () => (await facts()).size === file.size);
          await shown("find");
          await until("the find bar", async () => (await facts()).finding);
          await sleep(1000);
          await tell("shot-find");
        });
        // iOS takes this extension for a video. Without a line it opens at the top.
        await open("client.ts", "${digest(readFileSync(script))}", file => check("Is not at the top", file.first === 1 && !file.marked.length, file));
        // Quick Look draws a page, but a link to its line means the source. This line is longer than the screen.
        await open("receipt.html", "${digest(readFileSync(page))}", file =>
          check("Is not at the start of line 2", file.first === 1 && file.last === 2 && file.marked[0].startsWith("<p>"), file));
        link("old notes.md").click();
        await until("the reason", () => document.body.innerText.includes("Couldn’t open old notes.md. It may have moved"));
        await tell("shot-missing");
        if (await shown() !== "closed") throw Error("Opened a missing file");
      }
      void run().then(() => tell("done"), error => tell(encodeURIComponent("error " + error.message)));
    ` } });
  const output = join(dir, "DerivedData");
  tool("xcodebuild", "-quiet", "-project", join(app, "PwrAgent.xcodeproj"), "-scheme", "PwrAgent", "-configuration", "Debug",
    "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", output, "-jobs", "4", "ARCHS=arm64",
    ...(runtime.includes("iOS-17") ? ["IPHONEOS_DEPLOYMENT_TARGET=17.0"] : []), "build");
  const product = join(output, "Build/Products/Debug-iphonesimulator/PwrAgent.app");
  const bundle = tool("plutil", "-extract", "CFBundleIdentifier", "raw", join(product, "Info.plist"));
  sim("install", device, product);
  sim("launch", device, bundle);
  const timer = setTimeout(() => step.resolve("error Simulator did not finish"), 120000);
  const result = await step.promise;
  clearTimeout(timer);
  if (result !== "done") sim("io", device, "screenshot", join(shots, "failure.png"));
  assert.equal(result, "done");
  assert.deepEqual([...new Set(opened)], [report, source, script, page, gone]);
  const left = join(sim("get_app_container", device, bundle, "data"), "tmp/ReplyFiles");
  assert.deepEqual(existsSync(left) ? readdirSync(left) : [], []);
});
