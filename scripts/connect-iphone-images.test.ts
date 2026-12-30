// Standalone macOS proof that a real Paste on an iPhone reaches the computer.
// The app, its Keychain, file store and WebKit are real. Only the socket is
// local, and the clipboard is filled by the test. See apps/ios/README.md.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { WebSocket, WebSocketServer as SocketServer } from "ws";
import { memoryActionReceipts } from "../apps/desktop/src/main/__tests__/helpers/connect-receipts";
import { ConnectReads } from "../apps/desktop/src/main/federation/connect-reads";
import { Pwf3IdentityKeyStore } from "../apps/desktop/src/main/federation/pwf3-identity-key-store";
import { ConnectBridge } from "../packages/federation/src/pwf3-transport/connect-bridge";
import { phoneOptions } from "../packages/federation/src/pwf3-transport/connect-host";
import { Session } from "../packages/federation/src/pwf3-transport/session";
import { generateFederationIdentityKeyPair } from "../packages/federation/src/federation-identity";

const { buildSync } = createRequire(resolve("package.json"))("esbuild");
const { WebSocketServer } = createRequire(resolve("apps/desktop/package.json"))("ws") as { WebSocketServer: typeof SocketServer };
const tool = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { encoding: "utf8", timeout: 240000 }).trim();
const sim = (...args: string[]) => tool("xcrun", "simctl", ...args);
type Owner = ConstructorParameters<typeof ConnectReads>[0];

test("a native Paste reaches a new thread and a reply, and a draft survives a restart", { timeout: 600000 }, async t => {
  mkdirSync(resolve(".local"), { recursive: true });
  const dir = mkdtempSync(resolve(".local/iphone-images-"));
  const shots = resolve(process.env.PHONE_SHOTS ?? ".local/iphone-images");
  mkdirSync(shots, { recursive: true });
  const device = sim("create", "PwrAgent Image Test", process.env.PHONE_TYPE ?? "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
    process.env.PHONE_RUNTIME ?? "com.apple.CoreSimulator.SimRuntime.iOS-26-2");
  t.after(() => {
    try { sim("shutdown", device); } finally { sim("delete", device); rmSync(dir, { recursive: true, force: true }); }
  });
  sim("bootstatus", device, "-b");

  const id = randomUUID(), identity = Pwf3IdentityKeyStore.fromPem(id, generateFederationIdentityKeyPair().privateKeyPem);
  const threads: { id: string; title: string }[] = [];
  const turns: { thread: string; text: string; images: string[] }[] = [];
  const messages: object[] = [], choices: (object | undefined)[] = [];
  const receipts = new Map<string, object>();
  const reads = new ConnectReads({
    ownerName: () => "Studio",
    gateway: { local: () => id, owners: () => new Map() },
    canonicalReview: async (pr: unknown) => pr,
    index: async () => ({
      directories: [{ key: "/work", label: "Mobile", path: "/work", kind: "directory", gitStatus: { worktreeCreationAvailable: true } }],
      threads: threads.map(thread => ({ ...thread, source: "codex", updatedAt: Date.now(), model: "sees",
        linkedDirectories: [], inbox: { inInbox: true } })),
    }),
    backends: () => [{ id: "codex", label: "OpenAI" }, { id: "claude", label: "Text only" }],
    launch: async () => ({ workspace: "local", providers: new Map([["codex", "sees"], ["claude", "blind"]].map(([kind, model]) => [kind, {
      models: [{ id: model, label: model === "sees" ? "Sees images" : "Reads text", effort: "high", efforts: ["low", "high"], speeds: ["standard", "fast"] }],
      more: 0, model, speed: "standard", access: ["default", "auto", "full-access"], opens: "default" }])) }),
    actionReceipts: memoryActionReceipts().actionReceipts,
    prepareThread: async ({ title, choice }: { title?: string; choice?: object }) => async () => {
      choices.push(choice);
      threads.push({ id: "new", title: title || "New thread" });
      return { backend: "codex", threadId: "new", executionMode: "default" };
    },
    todos: { list: () => [] },
    read: async () => ({ replay: { messages, entries: messages.map(message => ({ ...message, type: "message" })), pagination: { hasPreviousPage: false } } }),
    pictures: {
      describe: async (_thread: unknown, list: unknown) => list,
      read: async (_thread: unknown, path: string) => ({ mediaType: path.endsWith(".png") ? "image/png" : "image/jpeg", bytes: readFileSync(path) }),
    },
    images: {
      refusal: async ({ model }: { model?: string }) => model === "blind" ? "Text only can’t read images." : undefined,
      stage: async (bytes: Buffer, type: string) => {
        const path = join(dir, createHash("sha256").update(bytes).digest("hex") + (type === "image/png" ? ".png" : ".jpg"));
        writeFileSync(path, bytes);
        return { type: "localImage", path };
      },
    },
    replies: {
      ownerId: () => id,
      submit: async (scope: string, { request, clientRequest }: { request: { threadId: string; input: { type: string; text?: string; path?: string }[] };
        clientRequest: { id: string; payloadHash: string } }, digest: string) => {
        const paths = request.input.flatMap(item => item.type === "localImage" ? item.path! : []);
        const text = request.input.find(item => item.type === "text")?.text ?? "";
        turns.push({ thread: request.threadId, text, images: paths });
        messages.push({ id: clientRequest.id, role: "user", text, parts: paths.map(url => ({ type: "image", url })) },
          { id: clientRequest.id + "-answer", role: "assistant", text: "The header is 8 pt taller in the second screen." });
        const receipt = { version: 1, id: clientRequest.id, ownerInstanceId: id, backend: "codex", threadId: request.threadId,
          payloadHash: clientRequest.payloadHash, nativePayloadHash: digest, state: "dispatched", acceptedAt: 1, updatedAt: 2,
          expiresAt: 3, result: { turnId: "turn" } };
        receipts.set(scope + clientRequest.id, receipt);
        reads.invalidate();
        return receipt;
      },
      get: async (scope: string, lookup: { id: string }) => receipts.get(scope + lookup.id) ?? null,
    },
  } as unknown as Owner);
  t.after(() => reads.dispose());

  let key: Buffer | undefined, step = Promise.withResolvers<string>(), phase = "1";
  const life = new AbortController();
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  t.after(() => { life.abort(); server.close(); for (const client of server.clients) client.terminate(); });
  server.on("connection", (socket: WebSocket, request) => {
    const [, kind, name = ""] = request.url!.split("/");
    if (kind === "test") {
      if (name === "key") key = Buffer.from(request.url!.split("/")[3]!, "base64url");
      else if (name.startsWith("shot-")) sim("io", device, "screenshot", join(shots, name.slice(5) + ".png"));
      else if (name !== "phase") step.resolve(decodeURIComponent(name));
      return socket.close(1000, phase);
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
    const path = join(app, name), source = readFileSync(path, "utf8");
    assert.ok(source.includes(from), from);
    writeFileSync(path, source.replaceAll(from, to));
  }
  edit("Web/index.html", "connect-src 'none'", "connect-src " + endpoint);
  // Fill the clipboard as other apps do, then send UIKit's own Paste action.
  edit("PwrAgent.swift", '    if input["action"] == "pasteImages" {', `
    if input["action"] == "testPaste", let view {
      Task { @MainActor in
        UIPasteboard.general.items = (input["data"] ?? "").split(separator: ",").enumerated().map { TestPicture.item(String($1), $0) }
        let content = view.scrollView.subviews.first { String(describing: type(of: $0)).contains("WKContentView") }!
        let paste = #selector(UIResponderStandardEditActions.paste(_:))
        // WebKit offers Paste once it has the page's focus and the new clipboard.
        for _ in 0..<50 where !content.isFirstResponder || !content.canPerformAction(paste, withSender: nil) {
          _ = content.becomeFirstResponder()
          try? await Task.sleep(nanoseconds: 100_000_000)
        }
        guard content.canPerformAction(paste, withSender: nil) else { return replyHandler(nil, "No Paste") }
        UIApplication.shared.sendAction(paste, to: content, from: nil, for: nil)
        replyHandler("", nil)
      }
      return
    }
    if input["action"] == "pasteImages" {`);
  // The system's picker opens, but no test can tap in it: it is another
  // process. Dismiss it, or answer as if these photos had been chosen.
  // Check the picker this bridge presented. Its presenter can itself be
  // a sheet, and the WebView need not stay in the foreground window.
  edit("Photos.swift", "  private weak var picker: PHPickerViewController?", `
  private weak var picker: PHPickerViewController?
  var presentedPhotoForTest: String {
    guard let picker, picker.presentingViewController != nil, picker.viewIfLoaded?.window != nil,
          !picker.isBeingPresented, !picker.isBeingDismissed else { return "" }
    return String(describing: type(of: picker))
  }`);
  edit("PwrAgent.swift", '    if input["action"] == "pickPhotos" {', `
    if input["action"] == "testPicker" {
      if input["data"] == "close" { photos.cancel() }
      replyHandler(photos.presentedPhotoForTest, nil)
      return
    }
    if input["action"] == "pickPhotos", let kinds = input["data"] {
      let providers = kinds.split(separator: ",").enumerated().map { index, kind in
        let provider = NSItemProvider()
        for (type, value) in TestPicture.item(String(kind), index) {
          provider.registerDataRepresentation(forTypeIdentifier: type, visibility: .all) { done in
            // The first answers last. Order is the person's, not the disk's.
            DispatchQueue.global().asyncAfter(deadline: .now() + (index == 0 ? 0.4 : 0)) { done(kind == "bad" ? Data([1, 2]) : value as? Data, nil) }
            return nil
          }
        }
        return provider
      }
      Task { @MainActor in replyHandler(await Photos.encoded(providers), nil) }
      return
    }
    if input["action"] == "pickPhotos" {`);
  writeFileSync(join(app, "PwrAgent.swift"), readFileSync(join(app, "PwrAgent.swift"), "utf8") + `
import ImageIO

/// Synthetic screens and photographs.
enum TestPicture {
  static func item(_ kind: String, _ index: Int) -> [String: Any] {
    if kind == "text" { return ["public.utf8-plain-text": "Plain words"] }
    let hues: [CGFloat] = [0.58, 0.08, 0.36, 0.78, 0.94, 0.16, 0.5, 0.66]
    let photo = kind != "png", size = photo ? CGSize(width: 1600, height: 1200) : CGSize(width: 590, height: 1278)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let image = UIGraphicsImageRenderer(size: size, format: format).image { context in
      UIColor(hue: hues[index % 8], saturation: photo ? 0.5 : 0.08, brightness: photo ? 0.75 : 0.97, alpha: 1).setFill()
      context.fill(CGRect(origin: .zero, size: size))
      UIColor(hue: hues[index % 8], saturation: 0.75, brightness: 0.7, alpha: 1).setFill()
      if photo { context.cgContext.fillEllipse(in: CGRect(x: 900, y: 150, width: 380, height: 380))
        context.fill(CGRect(x: 0, y: 800, width: 1600, height: 400))
      } else {
        context.fill(CGRect(x: 0, y: 0, width: 590, height: 210))
        for row in 0..<6 { context.fill(CGRect(x: 40, y: 280 + row * 150, width: row % 2 == 0 ? 510 : 380, height: 70)) }
      }
    }
    switch kind {
    // A provider that offers two formats of one picture is still one picture.
    case "png": return ["public.png": image.pngData()!, "public.jpeg": image.jpegData(compressionQuality: 0.8)!]
    case "jpeg": return ["public.jpeg": UIImage(cgImage: image.cgImage!, scale: 1, orientation: .right).jpegData(compressionQuality: 0.8)!]
    default:
      let data = NSMutableData(), target = CGImageDestinationCreateWithData(data, "public.heic" as CFString, 1, nil)!
      CGImageDestinationAddImage(target, image.cgImage!, [kCGImagePropertyOrientation: 6] as CFDictionary)
      CGImageDestinationFinalize(target)
      return ["public.heic": data as Data]
    }
  }
}
`);

  buildSync({ entryPoints: ["apps/ios/client.ts"], bundle: true, platform: "browser", target: "safari18", outfile: join(app, "Web/client.js"),
    define: { "window.webkit.messageHandlers.phone": "testPhone" },
    banner: { js: `
      const testSocket = path => new WebSocket("${endpoint}/" + path);
      const tell = path => new Promise(done => { testSocket("test/" + path).onclose = event => done(event.reason); });
      const native = message => window.webkit.messageHandlers.phone.postMessage(message);
      const connections = new Map();
      let testPhotos;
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
        if (action === "pickPhotos" && testPhotos) return native({ ...message, data: testPhotos.splice(0).join() });
        if (!id) return native(message);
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
    ` }, footer: { js: `
      const q = selector => document.querySelector(selector), all = selector => [...document.querySelectorAll(selector)];
      const sleep = ms => new Promise(done => setTimeout(done, ms));
      async function until(what, read) {
        for (let i = 0; i < 150; i++) { const value = await read(); if (value) return value; await sleep(100); }
        throw Error("Waited for " + what + ". " + document.body.innerText.slice(0, 300));
      }
      async function paste(field, kinds, box, count) {
        field.focus();
        await native({ action: "testPaste", data: kinds });
        await until(count + " images", () => all(box + " .shot").length === count && !q(box + " .shot.waiting"));
      }
      async function choose(box, kinds, count) {
        testPhotos = kinds.split(",");
        q(box + " .add-photos").click();
        await until(count + " images", () => all(box + " .shot").length === count && !q(box + " .shot.waiting") && !q(box + " .add-photos").disabled);
        testPhotos = undefined;
      }
      async function picker(name) {
        const box = "#new-thread-sheet[open] .compose-box";
        const button = await until("Add photos in New thread", () => {
          const target = q(box + ' button[aria-label="Add photos"]');
          if (!target || target.disabled) return;
          const rect = target.getBoundingClientRect();
          if (rect.width && rect.height && target.contains(document.elementFromPoint(
            rect.x + rect.width / 2, rect.y + rect.height / 2))) return target;
        });
        button.click();
        await until("the photo picker", () => q(box + " .shots-note").textContent.includes("Adding photos…"));
        await until("the system photo picker to appear", async () => (await native({ action: "testPicker" })).includes("PHPicker"));
        await tell("shot-" + name);
        await native({ action: "testPicker", data: "close" });
        await until("the picker to close", () => !q(box + " .shots-note").textContent.includes("Adding photos…"));
        await sleep(600);
      }
      const shot = async name => { await sleep(700); measure(); await tell("shot-" + name); };
      function type(field, text) { field.value = text; field.dispatchEvent(new Event("input", { bubbles: true })); }
      // The field being written in, and the line that counts its images, are
      // never under the button or the keyboard. Nothing is scrolled to help.
      function measure() {
        if (document.documentElement.scrollWidth > innerWidth) throw Error("Page scrolls sideways");
        const head = q("#new-thread-sheet[open] .row")?.getBoundingClientRect();
        for (let x = 24; head && x < innerWidth - 24; x += 12) {
          const over = document.elementFromPoint(x, head.bottom - 4);
          if (!over?.closest(".row")) throw Error("Over the sheet’s title: " + over?.outerHTML.slice(0, 80)
            + JSON.stringify([head.top, head.bottom, innerHeight, scrollY, visualViewport.offsetTop, visualViewport.height]));
        }
        const field = document.activeElement, view = window.visualViewport;
        if (field.tagName !== "TEXTAREA") return;
        for (const node of [field, field.closest("#composer, .compose-box").querySelector(".shots-note")]) {
          const rect = node.getBoundingClientRect(), x = rect.x + rect.width / 2;
          if (!rect.height) continue;
          for (const y of [rect.top + 2, rect.bottom - 2]) {
            if (y > view.offsetTop + view.height || !node.contains(document.elementFromPoint(x, y))) {
              throw Error("Covered " + (node.placeholder || node.textContent) + JSON.stringify([rect.top, rect.bottom, view.offsetTop, view.height]));
            }
          }
        }
      }
      async function first() {
        const form = "#new-thread-form";
        await until("New", () => !q("#new-thread").hidden);
        q("#new-thread").click();
        const field = await until("providers", () => q(".model-pill:enabled .name") && q(form + " textarea"));
        await shot("opens");
        await picker("picker");
        // WebKit gives a page the first and the last. Swift has all three.
        await paste(field, "png,heic,jpeg", form, 3);
        q(form + " .shot:last-child button").click();
        await paste(field, "heic", form, 3);
        type(field, "Match these screens.");
        await until("ready", () => !q(form + " .start").disabled);
        await shot("new-thread");
        const pick = (name, value) => {
          const select = q('#new-thread-sheet [aria-label="' + name + '"]');
          select.value = value;
          select.dispatchEvent(new Event("change"));
        };
        // The picker is this app's own sheet over the other one.
        const run = async (provider, name, setting) => {
          if (!q(".model-sheet[open]")) q(".model-pill").click();
          await until("the model picker", () => q(".model-sheet[open]"));
          q('.model-tabs [data-tab="' + provider + '"]')?.click();
          const row = all(".model-row").find(row => row.dataset.model === JSON.stringify([provider, name]));
          if (row.getAttribute("aria-pressed") !== "true") row.click();
          for (const value of setting ?? []) q('.model-foot input[value="' + value + '"]').click();
          if (setting) {
            await sleep(500);
            const sheet = q(".model-sheet").getBoundingClientRect();
            for (const node of [q(".model-foot"), ...all(".choices label")]) {
              const rect = node.getBoundingClientRect(), at = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
              if (!node.contains(at) || rect.bottom > sheet.bottom || rect.right > innerWidth) throw Error("Covered " + node.textContent);
            }
            await tell("shot-model-picker");
          }
          if (q(".model-sheet[open]")) q(".model-sheet .sheet-done").click();
          await until("the model picker to close", () => !q(".model-sheet[open]"));
        };
        await run("claude", "blind");
        await until("refusal", () => q(form + " .shots-note").textContent.includes("can’t read images"));
        await shot("refused");
        await run("codex", "sees", ["low", "fast"]);
        pick("Project", all('[aria-label="Project"] option').find(option => option.text === "Mobile").value);
        pick("Workspace", "worktree");
        await until("ready again", () => !q(form + " .start").disabled);
        await shot("chosen");
        q(form + " .start").click();
        await until("the sent message", () => all("#detail-main article.user .pictures img").filter(image => image.naturalWidth).length === 3 && q("#receipt").textContent === "Sent");
        await shot("sent");
        const editor = q("#composer textarea");
        editor.focus();
        await native({ action: "testPaste", data: "text" });
        await until("a normal text paste", () => editor.value === "Plain words");
        type(editor, "And these.");
        await paste(editor, "png,png", "#composer", 2);
        // Chosen photos join a paste: a sideways HEIC, and a screenshot. One is damaged.
        await choose("#composer", "heic,bad,png", 4);
        if (!q("#shots-note").textContent.includes("couldn’t be read")) throw Error(q("#shots-note").textContent);
        await shot("reply");
        await paste(editor, "png,png,png,png,png,png", "#composer", 8);
        if (!q("#shots-note").textContent.includes("2 not added. 8 is the most.")) throw Error(q("#shots-note").textContent);
        await shot("limit");
        // The draft is saved after a pause in typing.
        await sleep(1500);
      }
      async function second() {
        // The app opens in the thread that it was left in.
        await until("the saved draft", () => all("#composer .shot").length === 8 && !q("#composer .shot.waiting"));
        if (q("#composer textarea").value !== "And these.") throw Error("Lost the text");
        await shot("restored");
        q("#composer .shot button").click();
        if (all("#composer .shot").length !== 7) throw Error("Not removed");
        await until("Send", () => q("#send").ariaDisabled === "false");
        q("#send").click(); q("#send").click();
        await until("Sent", () => q("#receipt").textContent === "Sent" && !q("#composer .shot"));
        await sleep(500);
      }
      void tell("phase").then(phase => phase === "1" ? first() : second())
        .then(() => tell("done"), error => tell(encodeURIComponent("error " + error.message)));
    ` } });
  const output = join(dir, "DerivedData");
  tool("xcodebuild", "-quiet", "-project", join(app, "PwrAgent.xcodeproj"), "-scheme", "PwrAgent", "-configuration",
    "Debug", "-destination", "id=" + device, "-derivedDataPath", output, "-jobs", "4", "build");
  const product = join(output, "Build/Products/Debug-iphonesimulator/PwrAgent.app");
  const bundle = tool("plutil", "-extract", "CFBundleIdentifier", "raw", join(product, "Info.plist"));
  sim("install", device, product);
  // Show keys, not the system's introduction to them.
  sim("spawn", device, "defaults", "write", "com.apple.keyboard.preferences", "DidShowContinuousPathIntroduction", "-bool", "true");
  const run = async () => {
    step = Promise.withResolvers();
    sim("launch", device, bundle);
    const timer = setTimeout(() => step.resolve("error Simulator did not finish"), 60000);
    const result = await step.promise;
    clearTimeout(timer);
    if (result !== "done") sim("io", device, "screenshot", join(shots, "failure.png"));
    assert.equal(result, "done");
    sim("terminate", device, bundle);
  };
  const saved = () => {
    const folder = join(sim("get_app_container", device, bundle, "data"), "Library/Application Support/DraftImages", id);
    return existsSync(folder) ? readdirSync(folder).length : 0;
  };
  const sizes = (paths: string[]) => paths.map(path => {
    const [, width, height] = /pixelWidth: (\d+)\s+pixelHeight: (\d+)/.exec(tool("sips", "-g", "pixelWidth", "-g", "pixelHeight", path))!;
    return width + "x" + height;
  });
  await run();
  // One screenshot, one photograph and one HEIC, each upright and once.
  assert.deepEqual(turns.map(({ text }) => text), ["Match these screens."]);
  assert.deepEqual(sizes(turns[0]!.images), ["590x1278", "1200x1600", "1200x1600"]);
  assert.deepEqual(choices, [{ executionMode: "default", serviceTier: undefined, reasoningEffort: "low", fastMode: true, workMode: "worktree" }]);
  assert.equal(saved(), 8);
  phase = "2";
  await run();
  assert.deepEqual(turns.map(({ thread, text, images }) => [thread, text, images.length]), [["new", "Match these screens.", 3], ["new", "And these.", 7]]);
  // The first of the eight was removed, so the second leads.
  assert.deepEqual(sizes(turns[1]!.images), ["590x1278", "1200x1600", "590x1278", "590x1278", "590x1278", "590x1278", "590x1278"]);
  assert.equal(saved(), 0);
});
