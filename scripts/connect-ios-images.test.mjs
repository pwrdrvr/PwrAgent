import fc from "fast-check";
import { createHash, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { phoneOptions } from "../packages/federation/src/pwf3-transport/connect-host";
import { WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { tuple } from "../packages/federation/src/pwf3-navigation/wire";
import { Session } from "../packages/federation/src/pwf3-transport/session";
import { savedStore } from "./ios-saved-fixture.mjs";
import { ConnectImages, ImageRefusal } from "../apps/desktop/src/main/federation/connect-images";
import { connectOwnerPort } from "../apps/desktop/src/main/federation/connect-owner";
import { ConnectLive } from "../apps/desktop/src/main/federation/connect-live";
import { memoryActionReceipts } from "../apps/desktop/src/main/__tests__/helpers/connect-receipts";
import { runIsolatedGit } from "../apps/desktop/src/main/__tests__/helpers/isolated-git";
import * as gitRunner from "../apps/desktop/src/main/app-server/git-executable";
import { ownerPty } from "../apps/desktop/src/main/__tests__/helpers/phone-terminal";
import { phoneIdentity } from "../apps/desktop/src/main/__tests__/helpers/connect-phone";
import { gatewayId, link, topology } from "../apps/desktop/src/main/__tests__/helpers/connect-topology";

vi.mock("../apps/desktop/src/main/app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
const { call } = ConnectImages.prototype;
const uploads = vi.spyOn(ConnectImages.prototype, "call");
vi.mock("../apps/desktop/src/main/storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

// The bundled page, its wire client, a gateway and an owner behind it. Only
// Swift, the image codec and the model provider are stand-ins.
const boxId = "00000000-0000-4000-8000-000000000001";
vi.setConfig({ testTimeout: 20000 });
let dom, endPage;
async function quit() {
  // Close this phone's sessions on its own clock, even when the next launch
  // uses a different network. Otherwise teardown can schedule a real reconnect
  // that draws into the next page's document.
  if (endPage) {
    endPage();
    endPage = undefined;
    await pass(100);
  }
  vi.useRealTimers();
  dom?.window.close();
  dom = undefined;
  vi.resetModules();
}
beforeEach(() => { uploads.mockClear(); });
afterEach(quit);

/** A picture with a real header. The seed identifies it wherever it arrives. */
function picture(type, width, height, seed, size = 2000) {
  const data = Buffer.alloc(size, seed);
  if (type === "image/png") {
    data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    data.writeUInt32BE(width, 16);
    data.writeUInt32BE(height, 20);
  } else {
    data.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8]);
    data.writeUInt16BE(height, 7);
    data.writeUInt16BE(width, 9);
  }
  return data;
}
const size = data => data[0] === 0x89 ? [data.readUInt32BE(16), data.readUInt32BE(20)] : [data.readUInt16BE(9), data.readUInt16BE(7)];
const seed = data => data.at(-1);
const file = (name, type, data) => new File([data], name, { type });
const png = (seed, width = 300, height = 200, bytes) => file("image.png", "image/png", picture("image/png", width, height, seed, bytes));
const jpeg = (seed, width = 300, height = 200, bytes) => file("image.jpeg", "image/jpeg", picture("image/jpeg", width, height, seed, bytes));

/** One computer: its threads, and what its provider was given. */
function desk(id) {
  const desk = { id, threads: ["same"], turns: [], git: { worktreeCreationAvailable: true }, created: [], pending: [], remembered: [], stored: [], shown: [], pictures: new Map(), asked: [], models: new Map(), blind: new Set(), messages: new Map(), before: new Map(), receipts: new Map(), changed() {},
    backends: [{ id: "codex", label: "Codex", defaultModel: "sees" }, { id: "claude", label: "Claude", defaultModel: "blind" }],
    async create(request) {
      const threadId = "new-" + (desk.created.push(request));
      desk.threads.push(threadId);
      desk.models.set(threadId, request.model);
      return { backend: request.backend, threadId, executionMode: "default" };
    } };
  // The shipped owner port, over what this computer's providers offer now.
  const owner = connectOwnerPort({
    listBackends: async () => ({ backends: desk.backends.map(({ id, label, defaultModel, models }) => ({
      kind: id, label, available: true, capabilities: { createThread: true }, modelDefaults: { model: defaultModel, reasoningEffortsByModel: {} },
      executionModes: ["default", "auto", "full-access"].map(mode => ({ mode, label: mode, available: true })),
      launchpadOptions: { models: models ?? [{ id: defaultModel }] },
    })) }),
    readLaunchpadEnvironments: async () => new Map(desk.environment ? [["/work", desk.environment]] : []),
    readLaunchpadDefaults: async () => ({ backend: "codex", executionMode: "default", ...desk.defaults }),
    rememberPhoneLaunchSettings: async (backend, settings, project) => { desk.remembered.push({ backend, ...settings, ...project && { environment: project.environmentId } }); },
    startThread: request => desk.create(request),
    listPendingThreadStarts: () => { desk.looked = (desk.looked ?? 0) + 1; return desk.pending; },
    renameThread: async () => {},
  }, {});
  desk.live = new ConnectLive(listener => { desk.emit = (method, params) => listener({ backend: "codex", notification: { method, params: { threadId: "same", ...params } } }); return () => {}; });
  desk.prepareThread = owner.prepareThread;
  desk.port = {
    live: desk.live,
    index: async () => ({ directories: desk.directories ?? [{ key: "/work", label: "App", path: "/work", kind: "directory", gitStatus: desk.git }],
      threads: desk.threads.map(thread => ({ id: thread, source: "codex", title: thread + " on " + id, model: desk.models.get(thread) ?? "sees", updatedAt: 1,
        threadStatus: desk.running ? "active" : "idle",
        linkedDirectories: [], inbox: { inInbox: false } })) }),
    backends: owner.backends, launch: owner.launch, environments: owner.environments,
    actionReceipts: memoryActionReceipts().actionReceipts, prepareThread: request => desk.prepareThread(request),
    read: async ({ threadId }) => {
      desk.reads = (desk.reads ?? 0) + 1;
      if (desk.history) await desk.history;
      const messages = desk.messages.get(threadId) ?? [];
      const entries = messages.flatMap(message => [...desk.before.get(message.id) ?? [], { ...message, type: "message" }]);
      return { replay: { messages, entries: [...entries, ...desk.after ?? []], pagination: { hasPreviousPage: false } } };
    },
    stageFile: owner.stageFile,
    images: {
      async refusal({ backend, model }) {
        desk.asked.push(model);
        return desk.blind.has(model) || desk.blind.has(backend) ? "This model can’t read images." : undefined;
      },
      async stage(bytes) {
        desk.stored.push(Buffer.from(bytes));
        return { type: "localImage", path: "/staged/" + createHash("sha256").update(bytes).digest("hex") };
      },
    },
    pictures: {
      describe: async (_thread, messages) => messages,
      async read(_thread, url, preview) {
        desk.shown.push([url, preview]);
        const picture = desk.pictures.get(url);
        if (picture) return preview ? { ...picture, ...picture.small && { bytes: picture.small, reduced: true } } : picture;
        return { mediaType: "image/png", bytes: desk.stored.find(bytes => "image:" + seed(bytes) === url) ?? Buffer.alloc(0) };
      },
    },
    replies: {
      ownerId: () => id,
      async submit(scope, { request, clientRequest }, digest) {
        const key = scope + "/" + clientRequest.id;
        const saved = desk.receipts.get(key);
        if (saved) return saved;
        const seeds = request.input.filter(item => item.type === "localImage")
          .map(item => seed(desk.stored.find(bytes => item.path.endsWith(createHash("sha256").update(bytes).digest("hex")))));
        const text = request.input.filter(item => item.type === "text").map(item => item.text).join("");
        desk.input = request.input;
        desk.turns.push({ thread: request.threadId, text, images: seeds });
        desk.messages.set(request.threadId, [...desk.messages.get(request.threadId) ?? [],
          { id: clientRequest.id, role: "user", text, parts: seeds.map(seed => ({ type: "image", url: "image:" + seed, width: 300, height: 200 })) }]);
        const receipt = { version: 1, id: clientRequest.id, ownerInstanceId: id, backend: request.backend, threadId: request.threadId,
          payloadHash: clientRequest.payloadHash, nativePayloadHash: digest, state: "dispatched",
          acceptedAt: 1, updatedAt: 2, expiresAt: 3, result: { turnId: "turn" } };
        desk.receipts.set(key, receipt);
        desk.changed();
        return receipt;
      },
      get: async (scope, lookup) => desk.receipts.get(scope + "/" + lookup.id) ?? null,
    },
  };
  return desk;
}

async function network({ box = 14, attachments = false, shells = false, git = false } = {}) {
  const desks = { [gatewayId]: desk(gatewayId), [boxId]: desk(boxId) };
  const t = await topology(gatewayId, [boxId], id => desks[id].port, undefined, undefined, shells || git);
  const terminals = shells && [ownerPty(t.gateway), ownerPty(t.owners[0])];
  desks[gatewayId].changed = () => t.reads.invalidate();
  desks[boxId].changed = () => t.owners[0].state.changed();
  t.gateway.grants.set(boxId, 7);
  t.owners[0].grants.set(gatewayId, 7);
  // The list of the other computer comes from its navigation service, which
  // this topology leaves out. Its threads and turns are the real path.
  const { connectBridge } = t.gateway;
  const peer = connectBridge.peer.bind(connectBridge);
  connectBridge.peer = (session, policy, summaries, threads) => peer(session, policy, summaries && (async () => ({ ok: true, value: {
    kind: "Page", collection_rev: createHash("sha256").update(desks[boxId].threads.join()).digest(), range_rev: Buffer.alloc(32),
    resume_seq: 0n, baseline_token: Buffer.alloc(16), metadata: tuple("complete"),
    items: desks[boxId].threads.map((thread, i) => tuple(thread, undefined, undefined, thread + " on " + boxId, undefined, 1, undefined, 1000 - i)
      .set(17, "codex").set(18, "recent").set(19, false)),
  } })), threads);
  t.gateway.state.files = t.owners[0].state.files = attachments;
  t.gateway.state.git = t.owners[0].state.git = git;
  if (box) await link(t.gateway, t.owners[0], box);
  return { ...t, terminals, studio: desks[gatewayId], box: desks[boxId], user: phoneIdentity(), scopes: 15n, keychain: new Map(), files: new Map(), clipboard: [] };
}

/** The page, on one launch of the app. Swift's storage outlives it. */
async function launch(net, { frame, version, now } = {}) {
  await quit();
  const timers = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"];
  vi.useFakeTimers({ now, toFake: now === undefined ? timers : [...timers, "Date"] });
  const source = path => readFileSync(new URL("../apps/ios/" + path, import.meta.url), "utf8");
  dom = new JSDOM(source("Web/index.html"), { pretendToBeVisual: true });
  const { window } = dom;
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() {
    if (!this.open) return;
    this.open = false;
    // As in a browser, after whatever closed it has run on.
    setImmediate(() => this.dispatchEvent(new window.Event("close")));
  };
  const urls = new Set(), blobs = new Map();
  vi.spyOn(URL, "createObjectURL").mockImplementation(blob => {
    const url = "blob:" + (urls.size + 1) + "-" + Math.random();
    urls.add(url);
    blobs.set(url, blob);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(url => { urls.delete(url); });
  vi.stubGlobal("createImageBitmap", vi.fn(async blob => {
    const data = Buffer.from(await blob.arrayBuffer());
    if (seed(data) === 255) throw new Error("Damaged");
    const [width, height] = size(data);
    return { width, height, data, close: vi.fn() };
  }));
  window.HTMLCanvasElement.prototype.getContext = function() { return { drawImage: image => { this.source = image; }, fillRect() {} }; };
  window.HTMLCanvasElement.prototype.toBlob = function(done, type) {
    const { data, width, height } = this.source;
    const scale = this.width * this.height / (width * height);
    done(new Blob([picture(type, this.width, this.height, seed(data), Math.max(64, Math.round(data.length * scale)))], { type }));
  };
  const life = new AbortController();
  const sockets = new Map();
  const drop = () => { for (const socket of sockets.values()) socket.session.close(); };
  // A retry can fire on the computer's cleanup tick. The terminated phone
  // must be unable to open another socket, even if this network is reused.
  endPage = () => { life.abort(); drop(); };
  net.ended = endPage;
  const host = { id: gatewayId, hostname: "studio.example.com", label: "Studio", team: "team.cloudflareaccess.com",
    key: Buffer.from(net.gateway.identity.key).toString("base64url"), device: net.user.key.toString("base64url"), protocol: 3, provisioned: true };
  const { keychain, files, user } = net;
  const posted = [];
  async function native(message) {
    const { action, slot, id, data } = message;
    if (id && action === "open") {
      if (life.signal.aborted || net.unreachable) throw new Error("Disconnected");
      const inbox = [], waiting = [];
      const pin = { id: user.id, key: user.key, scopes: net.scopes };
      const options = phoneOptions({
        identity: net.gateway.identity, origin: "null", signal: life.signal, dashboard: true,
        handle: net.reads.handle, closed: net.reads.closed, connected: net.gateway.connectBridge.phone,
        services: net.reads.services,
        local: { pins: () => [pin], pairing: () => false, observe() {}, subscribe: () => () => {} },
      }, () => [{ ...pin, scopes: net.scopes }], true);
      if (version) options.profiles = new Map(options.profiles).set(13, version);
      const socket = { inbox, waiting, closed: false, close() {
        if (socket.closed) return;
        socket.closed = true;
        net.reads.closed(socket.session);
        for (const wait of waiting.splice(0)) wait.reject(new Error("Disconnected"));
      } };
      socket.session = new Session({ pause() {}, resume() {}, close: () => socket.close(),
        write(bytes, done) {
          const data = Buffer.from(bytes).toString("base64");
          const wait = waiting.shift();
          if (wait) wait.resolve(data);
          else inbox.push(data);
          queueMicrotask(done);
        } }, options);
      sockets.set(id, socket);
      return "ready";
    }
    if (id) {
      const socket = sockets.get(id);
      if (!socket || socket.closed) throw new Error("Disconnected");
      if (action === "close") socket.session.close();
      if (action === "send") {
        await frame?.(socket);
        if (socket.closed) throw new Error("Disconnected");
        socket.session.receive(Buffer.from(data, "base64"));
      }
      if (action === "next") {
        if (socket.inbox.length) return socket.inbox.shift();
        const wait = Promise.withResolvers();
        socket.waiting.push(wait);
        return wait.promise;
      }
      return "";
    }
    posted.push(message);
    if (action === "read") return slot === "hosts" ? JSON.stringify([host]) : keychain.get(slot) ?? "";
    if (message.saved) return net.saved?.handle(message) ?? "";
    if (action === "readLocal") {
      if (net.refuses?.("readLocal")) throw new Error("protected-data-unavailable");
      return keychain.get("local." + slot) ?? "";
    }
    if (action === "write") keychain.set(slot, data);
    if (action === "writeLocal") {
      await net.saving?.();
      keychain.set("local." + slot, data);
    }
    if (action === "public") return user.key.toString("base64");
    if (action === "sign") return sign(null, Buffer.from(data, "base64"), user.privateKey).toString("base64");
    if (action === "writeImage") {
      if (net.full) throw new Error("storage-error");
      files.set(message.image, data);
    }
    if (action === "pasteImages") {
      await net.converting?.promise;
      return JSON.stringify(net.clipboard.length > Number(message.given) ? net.clipboard : []);
    }
    if (action === "pickPhotos") return JSON.stringify(await net.photos(Number(message.limit)));
    if (action === "readImage") {
      if (net.locked) throw new Error("protected-data-unavailable");
      return files.get(message.image) ?? "";
    }
    if (action === "sweepImages") {
      const keep = new Set(JSON.parse(data));
      for (const name of files.keys()) if (!keep.has(name)) files.delete(name);
    }
    return "";
  }
  window.webkit = { messageHandlers: { phone: { postMessage: native } } };
  await import("../apps/ios/client");
  const $ = selector => window.document.querySelector(selector);
  const $$ = selector => [...window.document.querySelectorAll(selector)];
  const page = {
    $, $$, posted, urls, blobs, window,
    dials: () => sockets.size,
    drop,
    refresh: () => { for (const socket of sockets.values()) socket.session.refresh(); },
    /** What WebKit dispatches: one file per clipboard item, then its text. */
    paste(target, { files = [], text = "", uri = "" }) {
      const types = [...(files.length ? ["Files"] : []), ...(text ? ["text/plain"] : []), ...(uri ? ["text/uri-list"] : [])];
      const event = Object.assign(new window.Event("paste", { bubbles: true, cancelable: true }), { clipboardData: {
        files, types, items: files.map(file => ({ kind: "file", type: file.type, getAsFile: () => file })),
        getData: type => type === "text/plain" ? text : type === "text/uri-list" ? uri : "" } });
      target.dispatchEvent(event);
      return event;
    },
    type(target, text) {
      target.value = text;
      target.dispatchEvent(new window.Event("input", { bubbles: true }));
    },
    menu: name => $(`#new-thread-sheet select[aria-label="${name}"]`),
    /** The words on the sheet, or nothing for a choice it does not show. */
    shown(name) {
      if (name === "Model") return $(".model-pill .name").textContent;
      if (name === "Reasoning") return $(".model-pill .level > :last-child")?.textContent;
      if (name === "Speed") return { 1: "Fast", 2: "Ultrafast" }[$$(".model-pill .bolt").length];
      return page.menu(name).parentElement.hidden ? undefined : page.menu(name).parentElement.querySelector("span").textContent;
    },
    /** The model picker, opened as a person does. */
    async picker() {
      await vi.waitFor(() => expect($(".model-pill").disabled).toBe(false), 3000);
      if (!$(".model-sheet").open) $(".model-pill").click();
      return $(".model-sheet");
    },
    tab(name) { $$(".model-tabs button").find(tab => tab.textContent === name)?.click(); },
    rows: () => $$(".model-row").map(row => row.getAttribute("aria-label") ?? row.querySelector(".name").textContent),
    async pick(name, value) {
      if (name === "Model") {
        await page.picker();
        const [backend] = JSON.parse(value);
        const row = await vi.waitFor(() => {
          $$(".model-tabs button").find(tab => tab.dataset.tab === backend)?.click();
          const row = $$(".model-row").find(row => row.dataset.model === value);
          expect(row).toBeTruthy();
          return row;
        }, 3000);
        row.click();
        if ($(".model-sheet").open) $(".model-sheet .sheet-done").click();
        return;
      }
      if (name === "Reasoning" || name === "Speed") {
        await page.picker();
        $(`.model-foot .${name === "Speed" ? "speed" : "effort"} input[value="${value}"]`).click();
        $(".model-sheet .sheet-done").click();
        return;
      }
      const select = await vi.waitFor(() => {
        expect([...page.menu(name).options].map(option => option.value)).toContain(value);
        return page.menu(name);
      }, 3000);
      select.value = value;
      select.dispatchEvent(new window.Event("change"));
    },
    shots: box => $$(box + " .shot"),
    ready: (box, count) => vi.waitFor(() => {
      expect($$(box + " .shot").length).toBe(count);
      expect($$(box + " .shot.waiting").length).toBe(0);
    }, 3000),
    async thread(text) {
      const row = await vi.waitFor(() => {
        const row = $$("#main button.thread").find(row => row.textContent.includes(text));
        expect(row).toBeTruthy();
        return row;
      }, 5000);
      row.click();
      await vi.waitFor(() => expect($("footer").hidden).toBe(false), 5000);
      return $("#composer textarea");
    },
    async newThread(computer) {
      await vi.waitFor(() => {
        expect($("#new-thread").hidden).toBe(false);
        if (computer) expect($("#main").textContent).toContain(computer);
      }, 5000);
      $("#new-thread").click();
      if (computer) await page.pick("Computer", computer);
      await vi.waitFor(() => expect($(".model-pill .name").textContent).not.toMatch(/^(Loading models…|—)?$/), 3000);
      return $("#new-thread-form textarea");
    },
  };
  return page;
}

const modelValue = (backend, model) => JSON.stringify([backend, model]);
const form = "#new-thread-form", composer = "#composer";
// Encryption and files take real time, which a busy machine stretches. The
// phone's clock waits for them, or a minute passes before one answer arrives.
let encrypting = 0;
const cipher = Object.getPrototypeOf(crypto.subtle), { constructor: _, ...ciphers } = Object.getOwnPropertyDescriptors(cipher);
beforeAll(() => {
  for (const [name, { value }] of Object.entries(ciphers)) {
    if (typeof value !== "function") continue;
    cipher[name] = async function(...args) {
      encrypting++;
      try { return await value.apply(this, args); } finally { encrypting--; }
    };
  }
});
afterAll(() => { Object.defineProperties(cipher, ciphers); });
async function settled() {
  for (let quiet = 0; quiet < 2; quiet++) {
    await new Promise(resolve => setImmediate(resolve));
    if (encrypting || process.getActiveResourcesInfo().some(name => name.startsWith("FSReq"))) quiet = -1;
  }
}
/** Let `ms` go by on this iPhone and its computers, far faster than on a clock. */
async function pass(ms) {
  for (let passed = 0; passed < ms; passed += 100) {
    await settled();
    await vi.advanceTimersByTimeAsync(100);
  }
  await settled();
}
/** Let up to `ms` go by until `check` holds. */
async function soon(check, ms = 60_000) {
  for (let passed = 0; ; passed += 100) {
    await settled();
    try { return check(); } catch (error) { if (passed >= ms) throw error; }
    await vi.advanceTimersByTimeAsync(100);
  }
}
const start = page => page.$(form + " .start");

it("starts a new thread with the pasted images and the text, once and in order", async () => {
  const net = await network();
  const page = await launch(net);
  const message = await page.newThread();
  page.paste(message, { files: [png(1), jpeg(2)] });
  await page.ready(form, 2);
  page.paste(message, { files: [png(3)] });
  await page.ready(form, 3);
  page.type(message, "Match these screens.");
  expect(net.studio.turns).toEqual([]);
  start(page).click();
  start(page).click();
  await vi.waitFor(() => expect(net.studio.turns).toHaveLength(1), 5000);
  await vi.waitFor(() => expect(page.$("#receipt").textContent).toBe("Sent"), 3000);
  expect(net.studio.turns).toEqual([{ thread: "new-1", text: "Match these screens.", images: [1, 2, 3] }]);
  expect(net.studio.created).toHaveLength(1);
  await vi.waitFor(() => expect(page.$("#detail-main article.user")?.querySelectorAll(".picture img").length).toBe(3), 3000);
});

it("adds every image of one paste, and of the next paste, to an existing thread’s reply", async () => {
  const net = await network();
  const page = await launch(net);
  const editor = await page.thread("same on " + gatewayId);
  page.paste(editor, { files: [png(1), png(2)] });
  await page.ready(composer, 2);
  page.paste(editor, { files: [jpeg(3)] });
  await page.ready(composer, 3);
  page.type(editor, "What changed?");
  page.$("#send").click();
  page.$("#send").click();
  await vi.waitFor(() => expect(net.studio.turns).toHaveLength(1), 5000);
  await vi.waitFor(() => expect(page.$("#receipt").textContent).toBe("Sent"), 3000);
  expect(net.studio.turns).toEqual([{ thread: "same", text: "What changed?", images: [1, 2, 3] }]);
  expect(page.shots(composer)).toEqual([]);
  expect(editor.value).toBe("");
});

it("delivers the images to a computer behind the gateway, in a new thread and in a reply", async () => {
  const net = await network();
  let page = await launch(net);
  let message = await page.newThread(boxId);
  page.paste(message, { files: [png(1), jpeg(2)] });
  await page.ready(form, 2);
  start(page).click();
  await vi.waitFor(() => expect(net.box.turns).toHaveLength(1), 5000);
  page = await launch(net);
  message = await page.thread("same on " + boxId);
  page.paste(message, { files: [png(4), png(5)] });
  await page.ready(composer, 2);
  page.$("#send").click();
  await vi.waitFor(() => expect(net.box.turns).toHaveLength(2), 5000);
  expect(net.box.turns).toEqual([{ thread: "new-1", text: "", images: [1, 2] }, { thread: "same", text: "", images: [4, 5] }]);
  expect(net.studio.turns).toEqual([]);
});

const puts = () => uploads.mock.calls.filter(([params]) => params.get(1) === "put").length;
const note = (page, box) => page.$(box + " .shots-note").textContent;
const names = (page, box) => page.$$(box + " .shot img").map(image => image.alt);
const said = (page, text) => vi.waitFor(() => expect(page.$("#receipt").textContent).toContain(text), 8000);

it("sends nothing until Send, and says what it left out", async () => {
  const net = await network();
  const page = await launch(net);
  const editor = await page.thread("same on " + gatewayId);
  page.paste(editor, { files: [png(255), file("notes.pdf", "application/pdf", Buffer.from("%PDF")), png(1)] });
  await page.ready(composer, 1);
  expect(note(page, composer)).toBe("1 image · An image couldn’t be read and was left out");
  page.paste(editor, { files: [file("notes.pdf", "application/pdf", Buffer.from("%PDF"))] });
  await vi.waitFor(() => expect(note(page, composer)).toBe("1 image · That file isn’t an image"));
  page.paste(editor, { files: [2, 3, 4, 5, 6, 7, 8, 9].map(seed => png(seed)) });
  await page.ready(composer, 8);
  expect(note(page, composer)).toBe("8 images · 1 not added. 8 is the most.");
  expect(names(page, composer)[7]).toBe("Image 8 of 8");
  expect(puts()).toBe(0);
  expect(net.studio.turns).toEqual([]);
  page.$("#send").click();
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "same", text: "", images: [1, 2, 3, 4, 5, 6, 7, 8] }]);
});

it("leaves text pastes to WebKit and never types an image’s address or name", async () => {
  const net = await network();
  const page = await launch(net);
  const editor = await page.thread("same on " + gatewayId);
  page.type(editor, "Look: ");
  editor.setSelectionRange(6, 6);
  expect(page.paste(editor, { text: "plain" }).defaultPrevented).toBe(false);
  expect(page.shots(composer)).toEqual([]);
  expect(page.paste(editor, { files: [png(1)], text: "https://example.com/a.png", uri: "https://example.com/a.png" }).defaultPrevented).toBe(true);
  page.paste(editor, { files: [png(2)], text: "image.png" });
  expect(editor.value).toBe("Look: ");
  page.paste(editor, { files: [jpeg(3)], text: "the header" });
  expect(editor.value).toBe("Look: the header");
  await page.ready(composer, 3);
});

it("removes one image, keeps the others in order, and moves focus to the next", async () => {
  const net = await network();
  const page = await launch(net);
  const editor = await page.thread("same on " + gatewayId);
  page.paste(editor, { files: [png(1), png(2), png(3)] });
  await page.ready(composer, 3);
  const remove = () => page.$$(composer + " .shot button");
  expect(remove().map(button => button.getAttribute("aria-label"))).toEqual(["Remove image 1 of 3", "Remove image 2 of 3", "Remove image 3 of 3"]);
  remove()[1].click();
  expect(page.window.document.activeElement).toBe(remove()[1]);
  expect(names(page, composer)).toEqual(["Image 1 of 2", "Image 2 of 2"]);
  await vi.waitFor(() => expect(net.files.size).toBe(2));
  page.$("#send").click();
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "same", text: "", images: [1, 3] }]);
  await vi.waitFor(() => expect(net.files.size).toBe(0));
  expect(page.urls.size).toBe(0);
});

it("keeps a closed new-thread draft, and clears it only when asked", async () => {
  const net = await network();
  const page = await launch(net);
  let message = await page.newThread();
  page.paste(message, { files: [png(1), png(2)] });
  await page.ready(form, 2);
  page.type(message, "Compare");
  page.$("#close-new-thread").click();
  message = await page.newThread();
  await page.ready(form, 2);
  expect(message.value).toBe("Compare");
  const clear = page.$$(form + " button").find(button => button.getAttribute("aria-label") === "Clear draft");
  clear.click();
  expect(message.value).toBe("");
  expect(page.shots(form)).toEqual([]);
  expect(clear.hidden).toBe(true);
  expect(page.urls.size).toBe(0);
  expect(puts()).toBe(0);
});

it("refuses a provider that cannot see images before any thread exists", async () => {
  const net = await network();
  net.studio.blind.add("claude");
  const page = await launch(net);
  const message = await page.newThread();
  page.paste(message, { files: [png(1)] });
  await page.ready(form, 1);
  await page.pick("Model", modelValue("claude", "blind"));
  await vi.waitFor(() => expect(note(page, form)).toBe("This model can’t read images. Remove them or pick another model."));
  expect(start(page).disabled).toBe(true);
  start(page).click();
  await page.pick("Model", modelValue("codex", "sees"));
  await vi.waitFor(() => expect(start(page).disabled).toBe(false));
  expect(note(page, form)).toBe("1 image");
  expect(net.studio.created).toEqual([]);
  // It can also change between the paste and Start.
  net.studio.blind.add("sees");
  start(page).click();
  await vi.waitFor(() => expect(note(page, form)).toContain("can’t read images"));
  expect(net.studio.created).toEqual([]);
  expect(page.shots(form)).toHaveLength(1);
  expect(puts()).toBe(0);
  // The computer drops the chosen model. Nothing takes its place by itself.
  net.studio.backends = net.studio.backends.map(backend => ({ ...backend, defaultModel: "newer" }));
  page.$("#close-new-thread").click();
  await page.newThread();
  // The sheet opens with the list it had, and then reads the current one.
  await vi.waitFor(() => expect(page.shown("Model")).toBe("Choose a model"), 5000);
  expect(start(page).disabled).toBe(true);
  await page.pick("Model", modelValue("codex", "newer"));
  await vi.waitFor(() => {
    expect(net.studio.asked).toContain("newer");
    expect(start(page).disabled).toBe(false);
  }, 5000);
  start(page).click();
  await said(page, "Sent");
  expect(net.studio.created).toMatchObject([{ model: "newer" }]);
  expect(net.studio.turns).toMatchObject([{ images: [1] }]);
});

it("keeps the whole draft when the model stops reading images", async () => {
  const net = await network();
  const page = await launch(net);
  const editor = await page.thread("same on " + gatewayId);
  page.paste(editor, { files: [png(1)] });
  await page.ready(composer, 1);
  page.type(editor, "Why?");
  net.studio.blind.add("sees");
  page.$("#send").click();
  await vi.waitFor(() => expect(note(page, composer)).toBe("This model can’t read images. Remove them to send."));
  expect(puts()).toBe(0);
  expect(editor.value).toBe("Why?");
  expect(page.shots(composer)).toHaveLength(1);
  net.studio.blind.clear();
  page.$("#send").click();
  await vi.waitFor(() => expect(note(page, composer)).toBe("1 image"));
  page.$("#send").click();
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "same", text: "Why?", images: [1] }]);
});

it.each([gatewayId, boxId])("recovers an upload the connection cut, and sends one turn to %s", async owner => {
  const net = await network();
  let cut = false;
  const page = await launch(net, { frame: () => { if (cut && puts() >= 3) { cut = false; page.drop(); } } });
  const editor = await page.thread("same on " + owner);
  page.paste(editor, { files: [png(1, 300, 200, 200_000), png(2, 300, 200, 200_000)] });
  await page.ready(composer, 2);
  page.type(editor, "Both");
  cut = true;
  page.$("#send").click();
  await said(page, "Nothing was sent, and your draft is still here.");
  expect(editor.value).toBe("Both");
  expect(page.shots(composer)).toHaveLength(2);
  expect([...net.studio.turns, ...net.box.turns]).toEqual([]);
  await vi.waitFor(() => expect(page.$("#send").getAttribute("aria-disabled")).toBe("false"), 5000);
  page.$("#send").click();
  await said(page, "Sent");
  expect((owner === boxId ? net.box : net.studio).turns).toEqual([{ thread: "same", text: "Both", images: [1, 2] }]);
});

it("does not repeat a turn whose answer was lost, and then deletes its files", async () => {
  const net = await network();
  const page = await launch(net);
  const { submit } = net.studio.port.replies;
  net.studio.port.replies.submit = async (...args) => {
    const receipt = await submit(...args);
    page.drop();
    return receipt;
  };
  const editor = await page.thread("same on " + gatewayId);
  page.paste(editor, { files: [png(1), jpeg(2)] });
  await page.ready(composer, 2);
  page.$("#send").click();
  await vi.waitFor(() => expect(net.studio.turns).toHaveLength(1), 5000);
  // Unconfirmed: the pictures are still on this iPhone.
  expect(net.files.size).toBe(2);
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "same", text: "", images: [1, 2] }]);
  expect(page.shots(composer)).toEqual([]);
  await vi.waitFor(() => expect(net.files.size).toBe(0));
});

/** Make Studio queue every reply. Returns what became of each, by its text. */
function queueing(net) {
  const { replies } = net.studio.port, { submit, get } = replies;
  const states = new Map(), texts = new Map();
  const shape = receipt => {
    const state = states.get(texts.get(receipt.id)) ?? "queued";
    if (state === "queued") return { ...receipt, state: "accepted", queueEntryId: "entry-" + receipt.id, result: { queueStatus: "queued" } };
    return state === "failed" ? { ...receipt, state: "completed", outcome: "failed" } : receipt;
  };
  replies.submit = async (caller, request, ...rest) => {
    const receipt = await submit(caller, request, ...rest);
    texts.set(receipt.id, request.request.input.find(part => part.type === "text").text);
    return shape(receipt);
  };
  replies.get = async (...args) => {
    const receipt = await get(...args);
    return receipt && shape(receipt);
  };
  return states;
}

it("keeps the images of two queued replies apart through a restart, a failure and a delivery", async () => {
  const net = await network();
  const states = queueing(net);
  let page = await launch(net), editor = await page.thread("same on " + gatewayId);
  for (const [n, text] of [[1, "First"], [2, "Second"]]) {
    page.paste(editor, { files: [png(n)] });
    await page.ready(composer, 1);
    page.type(editor, text);
    page.$("#send").click();
    await said(page, n === 1 ? "Queued on Studio · First" : "2 replies queued on Studio · First");
  }
  const held = () => [JSON.parse(net.keychain.get(gatewayId) || "[]")].flat();
  const [first, second] = held().map(item => item.images[0].id);
  expect(held().map(({ text }) => text)).toEqual(["First", "Second"]);
  expect([...net.files.keys()].sort()).toEqual([first, second].sort());
  states.set("First", "failed");
  page = await launch(net);
  editor = await page.thread("same on " + gatewayId);
  await said(page, "Turn failed. Draft restored.");
  await page.ready(composer, 1);
  expect(editor.value).toBe("First");
  expect(held().map(({ text }) => text)).toEqual(["Second"]);
  expect([...net.files.keys()].sort()).toEqual([first, second].sort());
  states.set("Second", "sent");
  page = await launch(net);
  // The list settles it before its thread opens.
  await soon(() => expect(held()).toEqual([]));
  editor = await page.thread("same on " + gatewayId);
  await soon(() => expect([...net.files.keys()]).toEqual([first]));
  await page.ready(composer, 1);
  expect(held()).toEqual([]);
  expect(net.studio.turns.map(({ text, images }) => ({ text, images }))).toEqual([{ text: "First", images: [1] }, { text: "Second", images: [2] }]);
});

it.each(["put", "stage"])("never shows an instance ID from a refusal by %s", async step => {
  const net = await network();
  const page = await launch(net);
  const editor = await page.thread("same on " + gatewayId);
  page.paste(editor, { files: [png(1)] });
  await page.ready(composer, 1);
  const refuse = vi.spyOn(ConnectImages.prototype, step).mockImplementation(() => {
    throw new ImageRefusal(WireErrorCode.ERR_INVALID_REQUEST, "pwr_00000000-0000-4000-8000-0000000000ff is full.");
  });
  onTestFinished(() => { refuse.mockRestore(); });
  page.$("#send").click();
  await said(page, "Unknown computer is full. Nothing was sent");
  expect(page.$("#receipt").textContent).not.toContain("pwr_");
  expect(net.studio.turns).toEqual([]);
  await page.ready(composer, 1);
});

it("restores the draft when the computer refuses the turn itself", async () => {
  const net = await network();
  const { stage } = net.studio.port.images;
  net.studio.port.images.stage = async () => { throw new Error("/private/path is full"); };
  const page = await launch(net);
  const editor = await page.thread("same on " + gatewayId);
  page.paste(editor, { files: [png(1), png(2)] });
  await page.ready(composer, 2);
  page.type(editor, "Again");
  page.$("#send").click();
  await said(page, "An image could not be read on that computer. Remove it and send again. Nothing was sent.");
  expect(page.$("#receipt").textContent).not.toContain("private");
  await page.ready(composer, 2);
  expect(editor.value).toBe("Again");
  expect(net.studio.turns).toEqual([]);
  net.studio.port.images.stage = stage;
  page.$("#send").click();
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "same", text: "Again", images: [1, 2] }]);
});

it.each([false, true])("redials after losing a socket only if the app still runs (ended %s)", async ended => {
  const net = await network();
  const page = await launch(net);
  await page.thread("same on " + gatewayId);
  const dials = page.dials();
  page.drop();
  await settled();
  if (ended) net.ended();
  // Cover the whole first retry window, including a timer already armed at exit.
  await pass(1000);
  expect(page.dials() > dials).toBe(!ended);
});

it("keeps a draft’s images across a restart of the app, for its own thread only", async () => {
  const net = await network();
  net.studio.threads.push("other");
  let page = await launch(net);
  let editor = await page.thread("same on " + gatewayId);
  page.paste(editor, { files: [png(1), jpeg(2)] });
  await page.ready(composer, 2);
  page.type(editor, "Later");
  page.$("#back").click();
  editor = await page.thread("other on " + gatewayId);
  expect(page.shots(composer)).toEqual([]);
  expect(editor.value).toBe("");
  page.paste(editor, { files: [png(3)] });
  await page.ready(composer, 1);
  await vi.waitFor(() => expect(net.files.size).toBe(3));
  page = await launch(net);
  editor = await page.thread("same on " + gatewayId);
  await page.ready(composer, 2);
  expect(editor.value).toBe("Later");
  page.$("#send").click();
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "same", text: "Later", images: [1, 2] }]);
  await vi.waitFor(() => expect(net.files.size).toBe(1));
});

/** The app ends in a thread with text and two images unsent, and starts there again. */
async function reopened(net, before) {
  net.studio.threads.push("other");
  net.saved = savedStore();
  let page = await launch(net);
  let editor = await page.thread("other on " + gatewayId);
  page.paste(editor, { files: [png(3)] });
  await page.ready(composer, 1);
  page.$("#back").click();
  editor = await page.thread("same on " + gatewayId);
  page.paste(editor, { files: [png(1), jpeg(2)] });
  await page.ready(composer, 2);
  page.type(editor, "Later");
  before?.(page);
  Object.defineProperty(page.window.document, "hidden", { configurable: true, value: true });
  page.window.document.dispatchEvent(new page.window.Event("visibilitychange"));
  await vi.waitFor(() => expect(net.keychain.get("local." + gatewayId)).toContain("Later"));
  await vi.waitFor(() => expect(net.saved.handle({ saved: "read", pairing: "app", key: "app" })).toContain("same"));
  return () => launch(net);
}

it("keeps a draft’s images when the app starts again in its thread", async () => {
  const net = await network(), start = await reopened(net);
  const stored = net.keychain.get("local." + gatewayId);
  const page = await start(), editor = page.$("footer textarea");
  await vi.waitFor(() => expect(editor.value).toBe("Later"));
  // The text is never there without them, or Send would leave them behind.
  expect(page.shots(composer)).toHaveLength(2);
  await page.ready(composer, 2);
  // Reading them is no change, and must not save while the rest is still being read.
  expect(net.keychain.get("local." + gatewayId)).toBe(stored);
  await vi.waitFor(() => expect(page.$("#send").getAttribute("aria-disabled")).toBe("false"));
  page.$("#send").click();
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "same", text: "Later", images: [1, 2] }]);
  await vi.waitFor(() => expect(net.files.size).toBe(1));
});

it("keeps an image-only draft offline when the thread has no saved transcript copy", async () => {
  const net = await network();
  net.saved = savedStore();
  let page = await launch(net);
  await page.thread("same on " + gatewayId);
  page.paste(page.$("footer textarea"), { files: [png(1)] });
  await page.ready(composer, 1);
  Object.defineProperty(page.window.document, "hidden", { configurable: true, value: true });
  page.window.document.dispatchEvent(new page.window.Event("visibilitychange"));
  await vi.waitFor(() => expect(net.keychain.get("local." + gatewayId)).toContain("images"));
  await vi.waitFor(() => expect(net.saved.handle({ saved: "read", pairing: "app", key: "app" })).toContain("same"));
  // Remove the thread's saved transcript copy (as when cleared, evicted, or killed before history arrived).
  for (const [key, copy] of [...net.saved.copies]) if (copy.pairing !== "app" && copy.key !== "list") net.saved.copies.delete(key);
  net.unreachable = true;
  page = await launch(net);
  await vi.waitFor(() => expect(page.$("#detail-title").textContent).toBe("same on " + gatewayId));
  await vi.waitFor(() => expect(page.$("footer").hidden).toBe(false));
  expect(page.$("footer").classList.contains("read-only")).toBe(false);
  expect(page.shots(composer)).toHaveLength(1);
  await page.ready(composer, 1);
  expect(page.$("#receipt").textContent).toBe("Not connected. Your draft stays on this iPhone.");
  // Reconnecting sends the image cleanly.
  net.unreachable = false;
  await vi.waitFor(() => expect(page.$("#send").getAttribute("aria-disabled")).toBe("false"), 5000);
  page.$("#send").click();
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "same", text: "", images: [1] }]);
});

it("does not open a composer over drafts that it could not read", async () => {
  const net = await network(), start = await reopened(net);
  net.unreachable = true;
  net.refuses = action => action === "readLocal";
  const page = await start();
  await vi.waitFor(() => expect(page.$("#detail-title").textContent).toBe("same on " + gatewayId));
  await vi.advanceTimersByTimeAsync(1000);
  expect(page.$("footer").hidden).toBe(true);
  // Its star would save over them as well.
  expect(page.$("#watch").disabled).toBe(true);
  // Storage opens again. The computer is still out of reach.
  net.refuses = undefined;
  await vi.waitFor(() => expect(page.$("footer").hidden).toBe(false), 5000);
  expect(page.$("footer textarea").value).toBe("Later");
  await page.ready(composer, 2);
  expect(page.$("#watch").disabled).toBe(false);
});

it("shows a thread’s star when the app starts again in it", async () => {
  const net = await network(), start = await reopened(net, page => page.$("#watch").click());
  const page = await start(), star = page.$("#watch");
  await vi.waitFor(() => expect(star.getAttribute("aria-pressed")).toBe("true"));
  star.click();
  await vi.waitFor(() => expect(JSON.parse(net.keychain.get("local." + gatewayId)).watched).toEqual([]));
  expect(star.getAttribute("aria-pressed")).toBe("false");
  // The drafts are still there.
  expect(JSON.parse(net.keychain.get("local." + gatewayId)).images).toHaveLength(2);
});

it.each([
  ["an older computer behind the gateway", { box: 7 }, {}, boxId],
  ["an older gateway", {}, { version: 8 }, gatewayId],
])("asks to update %s and still sends text", async (_, links, options, owner) => {
  const net = await network(links);
  const page = await launch(net, options);
  const editor = await page.thread("same on " + owner);
  page.paste(editor, { files: [png(1)] });
  await page.ready(composer, 1);
  await vi.waitFor(() => expect(note(page, composer)).toMatch(/^Update PwrAgent on .+ to send images\.$/));
  page.type(editor, "Words");
  page.$("#send").click();
  expect(uploads).not.toHaveBeenCalled();
  page.$(composer + " .shot button").click();
  await vi.waitFor(() => expect(page.$("#send").getAttribute("aria-disabled")).toBe("false"));
  page.$("#send").click();
  await said(page, "Sent");
  expect((owner === boxId ? net.box : net.studio).turns).toEqual([{ thread: "same", text: "Words", images: [] }]);
});

it("notices what became of a queued reply while a stopped upload held the composer", async () => {
  const net = await network(), states = queueing(net);
  let held;
  const page = await launch(net, { frame: () => puts() ? held?.promise : undefined });
  const editor = await page.thread("same on " + gatewayId);
  page.type(editor, "First");
  page.$("#send").click();
  await said(page, "Queued on Studio · First");
  page.paste(editor, { files: [png(1, 300, 200, 400_000)] });
  await page.ready(composer, 1);
  held = Promise.withResolvers();
  page.$("#send").click();
  await vi.waitFor(() => expect(page.$(composer + " .shot progress")).toBeTruthy());
  // The owner's last change of the turn lands while the upload is out.
  states.set("First", "sent");
  net.studio.changed();
  await pass(1000);
  page.$$("#receipt button").find(button => button.textContent === "Stop").click();
  held.resolve();
  await soon(() => expect(net.keychain.get(gatewayId)).toBe(""));
  // "Sent" would read as this message's own.
  expect(page.$("#receipt").textContent).toContain("Stopped. Nothing was sent.");
  await page.ready(composer, 1);
});

it("stops an upload without sending", async () => {
  const net = await network();
  let held;
  const page = await launch(net, { frame: () => puts() ? held?.promise : undefined });
  const editor = await page.thread("same on " + gatewayId);
  page.paste(editor, { files: [png(1, 300, 200, 400_000)] });
  await page.ready(composer, 1);
  held = Promise.withResolvers();
  page.$("#send").click();
  await vi.waitFor(() => expect(page.$(composer + " .shot progress")).toBeTruthy());
  expect(page.$(composer + " .shot button")).toBeNull();
  expect(page.$("#receipt").textContent).toContain("Sending 1 image…");
  page.$$("#receipt button").find(button => button.textContent === "Stop").click();
  held.resolve();
  await said(page, "Stopped. Nothing was sent.");
  expect(page.shots(composer)).toHaveLength(1);
  expect(net.studio.turns).toEqual([]);
});

it("asks the iPhone for a format no web page can read", async () => {
  const net = await network();
  const page = await launch(net);
  const editor = await page.thread("same on " + gatewayId);
  net.clipboard = [picture("image/jpeg", 300, 200, 7), picture("image/jpeg", 300, 200, 8)].map(data => data.toString("base64"));
  page.paste(editor, {});
  await page.ready(composer, 2);
  net.clipboard = [];
  page.paste(editor, {});
  await vi.waitFor(() => expect(note(page, composer)).toBe("2 images · Nothing on the clipboard can be pasted here"));
  page.$("#send").click();
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "same", text: "", images: [7, 8] }]);
  expect(page.posted.filter(({ action }) => action === "pasteImages")).toHaveLength(2);
});

it("takes the whole clipboard from the iPhone when WebKit leaves an image out", async () => {
  const net = await network();
  const page = await launch(net);
  const editor = await page.thread("same on " + gatewayId);
  net.clipboard = [1, 2, 3].map(seed => picture("image/jpeg", 300, 200, seed).toString("base64"));
  page.paste(editor, { files: [png(1), jpeg(3)] });
  await page.ready(composer, 3);
  page.$("#send").click();
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "same", text: "", images: [1, 2, 3] }]);
});

it("uploads nothing for a phone that may only read", async () => {
  const net = await network();
  net.scopes = 3n;
  const page = await launch(net);
  const editor = await page.thread("same on " + gatewayId);
  expect(page.$("footer").classList.contains("read-only")).toBe(true);
  page.paste(editor, { files: [png(1)] });
  await page.ready(composer, 1);
  page.$("#send").click();
  await pass(1000);
  expect(uploads).not.toHaveBeenCalled();
  expect(net.studio.turns).toEqual([]);
});

it("keeps the first message in a thread that was created before the connection fell", async () => {
  const net = await network();
  let cut = true;
  const page = await launch(net, { frame: () => { if (cut && puts()) { cut = false; page.drop(); } } });
  const message = await page.newThread();
  page.paste(message, { files: [png(1, 300, 200, 200_000), png(2)] });
  await page.ready(form, 2);
  page.type(message, "First words");
  start(page).click();
  await said(page, "Nothing was sent, and your draft is still here.");
  expect(net.studio.created).toHaveLength(1);
  expect(page.$(composer + " textarea").value).toBe("First words");
  await page.ready(composer, 2);
  await vi.waitFor(() => expect(page.$("#send").getAttribute("aria-disabled")).toBe("false"), 5000);
  page.$("#send").click();
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "new-1", text: "First words", images: [1, 2] }]);
  expect(net.studio.created).toHaveLength(1);
});

it("starts one thread and sends once when the sheet is closed and opened during Start", async () => {
  const net = await network();
  const { create } = net.studio;
  const held = Promise.withResolvers();
  net.studio.create = async request => { await held.promise; return create(request); };
  const page = await launch(net);
  let message = await page.newThread();
  page.paste(message, { files: [png(1), png(2)] });
  await page.ready(form, 2);
  page.type(message, "Once");
  start(page).click();
  await vi.waitFor(() => expect(start(page).getAttribute("aria-label")).toBe("Starting…"));
  page.$("#close-new-thread").click();
  message = await page.newThread();
  // The same Start is still going. Nothing here can change what it sends.
  expect(start(page).getAttribute("aria-label")).toBe("Starting…");
  expect(start(page).disabled).toBe(true);
  expect(message.readOnly).toBe(true);
  expect(page.$(form + " .shot button")).toBeNull();
  start(page).click();
  page.paste(message, { files: [png(3)] });
  held.resolve();
  await said(page, "Sent");
  await pass(3000);
  expect(net.studio.turns).toEqual([{ thread: "new-1", text: "Once", images: [1, 2] }]);
  expect(net.studio.created).toHaveLength(1);
  expect(page.$("#new-thread-sheet").open).toBe(false);
});

it("says in the open sheet why a Start from the closed one failed", async () => {
  const net = await network();
  const { prepareThread } = net.studio;
  const held = Promise.withResolvers();
  net.studio.prepareThread = async () => { await held.promise; throw new Error("No"); };
  const page = await launch(net);
  const message = await page.newThread();
  page.paste(message, { files: [png(1)] });
  await page.ready(form, 1);
  start(page).click();
  await vi.waitFor(() => expect(start(page).getAttribute("aria-label")).toBe("Starting…"));
  page.$("#close-new-thread").click();
  await page.newThread();
  held.resolve();
  await vi.waitFor(() => expect(page.$(form + " .new-thread-error").hidden).toBe(false), 3000);
  expect(start(page).getAttribute("aria-label")).toBe("Start thread");
  expect(start(page).disabled).toBe(false);
  expect(net.studio.created).toHaveLength(0);
  net.studio.prepareThread = prepareThread;
  start(page).click();
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "new-1", text: "", images: [1] }]);
});

it.each(["the default model", "nothing"])("finds the thread of an unanswered Start after %s changes", async changed => {
  const net = await network();
  const { create } = net.studio;
  let cut = true;
  const page = await launch(net);
  net.studio.create = async request => {
    const created = await create(request);
    if (cut) { cut = false; net.unreachable = true; page.drop(); }
    return created;
  };
  const message = await page.newThread();
  page.paste(message, { files: [png(1)] });
  await page.ready(form, 1);
  page.type(message, "Again");
  start(page).click();
  await vi.waitFor(() => expect(net.studio.created).toHaveLength(1), 3000);
  await soon(() => expect(start(page).getAttribute("aria-label")).toBe("Start thread"));
  net.unreachable = false;
  if (changed !== "nothing") net.studio.backends = net.studio.backends.map(backend => ({ ...backend, defaultModel: "newer" }));
  page.$("#close-new-thread").click();
  // The longer it was away, the longer it waits before it connects again.
  await soon(() => expect(page.$("#status").classList.contains("live")).toBe(true));
  await page.newThread();
  await page.ready(form, 1);
  await vi.waitFor(() => expect(start(page).disabled).toBe(false), 3000);
  start(page).click();
  await said(page, "Sent");
  expect(net.studio.created).toHaveLength(1);
  expect(net.studio.turns).toEqual([{ thread: "new-1", text: "Again", images: [1] }]);
});

it("sends again at once after Stop, while the stopped pieces are still on their way", async () => {
  const net = await network();
  const waiting = [];
  let slow = false;
  // Every piece reaches the owner. Its answers wait, as on a slow network.
  uploads.mockImplementation(async function(params, ...rest) {
    const reply = await call.apply(this, [params, ...rest]);
    if (slow && params.get(1) === "put") await new Promise(resolve => waiting.push(resolve));
    return reply;
  });
  onTestFinished(() => { uploads.mockImplementation(call); });
  const page = await launch(net);
  const editor = await page.thread("same on " + gatewayId);
  page.paste(editor, { files: [png(1, 300, 200, 700_000)] });
  await page.ready(composer, 1);
  slow = true;
  page.$("#send").click();
  await vi.waitFor(() => expect(waiting).toHaveLength(1));
  waiting.shift()();
  await vi.waitFor(() => expect(waiting).toHaveLength(3));
  page.$$("#receipt button").find(button => button.textContent === "Stop").click();
  waiting.shift()();
  await said(page, "Stopped. Nothing was sent.");
  slow = false;
  page.$("#send").click();
  await vi.waitFor(() => expect(puts()).toBeGreaterThan(5), 2000);
  await pass(500);
  for (const resolve of waiting.splice(0)) resolve();
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "same", text: "", images: [1] }]);
});

it("keeps an image the locked iPhone would not open, and tries again on Send", async () => {
  const net = await network();
  let page = await launch(net);
  let editor = await page.thread("same on " + gatewayId);
  page.paste(editor, { files: [png(1), png(2)] });
  await page.ready(composer, 2);
  await vi.waitFor(() => expect(net.files.size).toBe(2));
  net.locked = true;
  page = await launch(net);
  editor = await page.thread("same on " + gatewayId);
  await vi.waitFor(() => expect(note(page, composer)).toBe("2 images · An image couldn’t be opened. Tap Send to try again."));
  net.locked = false;
  page.$("#send").click();
  await page.ready(composer, 2);
  expect(note(page, composer)).toBe("2 images");
  page.$("#send").click();
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "same", text: "", images: [1, 2] }]);
});

it.each(["a reply", "a new thread"])("waits for the iPhone to convert a paste before it sends %s", async where => {
  const net = await network();
  const page = await launch(net);
  const sheet = where === "a new thread", box = sheet ? form : composer;
  const field = sheet ? await page.newThread() : await page.thread("same on " + gatewayId);
  page.type(field, "Look");
  net.clipboard = [picture("image/jpeg", 300, 200, 7).toString("base64")];
  net.converting = Promise.withResolvers();
  page.paste(field, {});
  await vi.waitFor(() => expect(note(page, box)).toBe("Pasting…"));
  const go = () => (sheet ? start(page) : page.$("#send")).click();
  go();
  await pass(1000);
  expect(net.studio.created).toEqual([]);
  expect(net.studio.turns).toEqual([]);
  net.converting.resolve();
  await page.ready(box, 1);
  go();
  await said(page, "Sent");
  expect(net.studio.turns).toMatchObject([{ text: "Look", images: [7] }]);
});

it("keeps a converted paste in its own draft after the person leaves the thread", async () => {
  const net = await network();
  net.studio.threads.push("other");
  const page = await launch(net);
  let editor = await page.thread("same on " + gatewayId);
  net.clipboard = [picture("image/jpeg", 300, 200, 7).toString("base64")];
  net.converting = Promise.withResolvers();
  page.paste(editor, {});
  page.$("#back").click();
  editor = await page.thread("other on " + gatewayId);
  net.converting.resolve();
  await vi.waitFor(() => expect(net.files.size).toBe(1));
  expect(page.shots(composer)).toEqual([]);
  page.$("#back").click();
  await page.thread("same on " + gatewayId);
  await page.ready(composer, 1);
});

it("sends a first message of photos alone after its thread was left", async () => {
  const net = await network();
  const page = await launch(net);
  const message = await page.newThread();
  page.paste(message, { files: [png(1), png(2)] });
  await page.ready(form, 2);
  start(page).click();
  await vi.waitFor(() => expect(page.$("#detail").hidden).toBe(false), { timeout: 5000, interval: 1 });
  expect(net.studio.turns).toEqual([]);
  page.$("#back").click();
  await vi.waitFor(() => expect(page.$("#toast")?.textContent).toContain("Sent · New thread"), 5000);
  expect(page.$("#detail").hidden).toBe(true);
  expect(net.studio.turns).toEqual([{ thread: "new-1", text: "", images: [1, 2] }]);
});

it("sends a new thread’s images only once this iPhone can give them back", async () => {
  const net = await network();
  const { stage } = net.studio.port.images;
  const page = await launch(net);
  const message = await page.newThread();
  page.paste(message, { files: [png(1), jpeg(2)] });
  await page.ready(form, 2);
  page.type(message, "First");
  net.full = true;
  start(page).click();
  await said(page, "The images couldn’t be saved on this iPhone. Nothing was sent, and your draft is still here.");
  expect(puts()).toBe(0);
  expect(net.studio.turns).toEqual([]);
  expect(page.shots(composer)).toHaveLength(2);
  // Send writes the missing files. The computer then refuses the turn, so the
  // images come back from those files.
  net.full = false;
  net.studio.port.images.stage = async () => { throw new Error("No space"); };
  page.$("#send").click();
  await said(page, "Nothing was sent.");
  await said(page, "Remove it and send again.");
  await page.ready(composer, 2);
  net.studio.port.images.stage = stage;
  page.$("#send").click();
  await said(page, "Sent");
  expect(net.studio.turns).toEqual([{ thread: "new-1", text: "First", images: [1, 2] }]);
  expect(net.studio.created).toHaveLength(1);
});

it("takes the next message’s image while the last one is still going out", async () => {
  const net = await network();
  const held = Promise.withResolvers();
  const { submit } = net.studio.port.replies;
  net.studio.port.replies.submit = async (...args) => { await held.promise; return submit(...args); };
  const page = await launch(net);
  const editor = await page.thread("same on " + gatewayId);
  page.paste(editor, { files: [png(1)] });
  await page.ready(composer, 1);
  page.$("#send").click();
  await vi.waitFor(() => expect(page.shots(composer)).toEqual([]), 5000);
  expect(page.$("#receipt").textContent).toContain("Sending…");
  expect(editor.readOnly).toBe(false);
  page.paste(editor, { files: [png(2)] });
  await page.ready(composer, 1);
  held.resolve();
  await said(page, "Sent");
  expect(page.shots(composer)).toHaveLength(1);
  page.$("#send").click();
  await vi.waitFor(() => expect(net.studio.turns.map(({ images }) => images)).toEqual([[1], [2]]), 8000);
});

// What a new thread runs with. Every choice crosses the shipped wire client,
// the gateway where there is one, and the shipped owner port.
const catalog = [
  { id: "codex", label: "Codex", defaultModel: "fast", models: [
    { id: "fast", label: "Fast one", supportsReasoning: true, reasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium", supportsFast: true },
    { id: "plain", label: "Plain one", supportsReasoning: true, reasoningEfforts: ["low", "high"], defaultReasoningEffort: "low" }] },
  { id: "claude", label: "Claude", defaultModel: "calm", models: [{ id: "calm", label: "Calm one" }] },
];
const sheetShows = page => Object.fromEntries(["Model", "Reasoning", "Speed", "Access", "Workspace"].map(name => [name, page.shown(name)]));
async function launchSheet(net, { computer, version, now } = {}) {
  for (const desk of [net.studio, net.box]) desk.backends = catalog;
  const page = await launch(net, { version, now });
  await page.newThread(computer);
  await page.pick("Project", [...page.menu("Project").options].find(option => option.text === "App").value);
  return { page, desk: computer ? net.box : net.studio };
}
const ran = ({ model, reasoningEffort, serviceTier, fastMode, executionMode, workMode, requiredWorkMode, rejectExecutionModePromotion }) =>
  ({ model, reasoningEffort, serviceTier, fastMode, executionMode, workMode, requiredWorkMode, rejectExecutionModePromotion });

it.each([["this computer", undefined], ["a computer behind the gateway", boxId]])(
  "starts a thread on %s with exactly what the sheet shows, and remembers it there", async (_name, computer) => {
    const net = await network();
    const { page, desk } = await launchSheet(net, { computer });
    expect(sheetShows(page)).toEqual({ Model: "Fast one", Reasoning: "Medium", Speed: undefined, Access: "Default Access", Workspace: "Local" });
    await page.pick("Reasoning", "high");
    await page.pick("Speed", "fast");
    await page.pick("Access", "auto");
    await page.pick("Workspace", "worktree");
    expect(sheetShows(page)).toEqual({ Model: "Fast one", Reasoning: "High", Speed: "Fast", Access: "Auto", Workspace: "Worktree" });
    start(page).click();
    await vi.waitFor(() => expect(page.$("#new-thread-sheet").open).toBe(false), 5000);
    expect(desk.created.map(ran)).toEqual([{ model: "fast", reasoningEffort: "high", serviceTier: undefined, fastMode: true,
      executionMode: "auto", workMode: "worktree", requiredWorkMode: "worktree", rejectExecutionModePromotion: true }]);
    expect(desk.remembered).toEqual([{ backend: "codex", executionMode: "auto", model: "fast", reasoningEffort: "high", serviceTier: undefined, fastMode: true, workMode: "worktree" }]);
  });

it("starts with what it opened on when nothing is touched", async () => {
  const net = await network();
  net.studio.defaults = { workMode: "worktree", model: "plain", reasoningEffort: "high", executionMode: "full-access" };
  const { page } = await launchSheet(net);
  // The computer last started a thread with Full Access. The phone opens on it too.
  expect(sheetShows(page)).toEqual({ Model: "Plain one", Reasoning: "High", Speed: undefined, Access: "Full Access", Workspace: "Worktree" });
  start(page).click();
  await vi.waitFor(() => expect(net.studio.created).toHaveLength(1), 5000);
  expect(net.studio.created.map(ran)).toMatchObject([{ model: "plain", reasoningEffort: "high", executionMode: "full-access", workMode: "worktree" }]);
});

it("keeps each provider’s choices to itself, and opens another model on its own level", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  await page.pick("Reasoning", "high");
  await page.pick("Speed", "fast");
  await page.pick("Access", "auto");
  await page.pick("Model", modelValue("claude", "calm"));
  expect(sheetShows(page)).toMatchObject({ Model: "Calm one", Reasoning: undefined, Speed: undefined, Access: "Default Access" });
  await page.pick("Model", modelValue("codex", "plain"));
  // Speed goes, as this model has only one. Access belongs to the provider.
  expect(sheetShows(page)).toMatchObject({ Model: "Plain one", Reasoning: "Low", Speed: undefined, Access: "Auto" });
  start(page).click();
  await vi.waitFor(() => expect(net.studio.created).toHaveLength(1), 5000);
  expect(net.studio.created.map(ran)).toMatchObject([{ model: "plain", reasoningEffort: "low", fastMode: undefined, executionMode: "auto" }]);
});

it("names the actual computer and project after each switch", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  await page.pick("Computer", boxId);
  await soon(() => expect(page.menu("Project").options.length).toBeGreaterThan(1));
  expect(page.shown("Computer")).toBe(page.menu("Computer").selectedOptions[0].text);
  const app = [...page.menu("Project").options].find(option => option.text === "App");
  await page.pick("Project", app.value);
  expect(page.shown("Project")).toBe("App");
});

it.each([
  ["codex", "fast", "Fast one"],
  ["claude", "calm", "Calm one"],
])("leaves implicit Full Access behind after a failed Start when the destination opens on %s", async (backend, model, label) => {
  const net = await network();
  net.studio.defaults = { model: "plain", executionMode: "full-access" };
  net.box.defaults = { backend, model, executionMode: "auto" };
  const { page } = await launchSheet(net);
  if (backend === "claude") net.box.backends = [...catalog].reverse();
  expect(sheetShows(page)).toMatchObject({ Model: "Plain one", Access: "Full Access" });
  net.studio.create = async () => { throw new Error("Setup refused"); };
  page.type(page.$(form + " textarea"), "Run here");
  start(page).click();
  await soon(() => expect(page.$(form + " .new-thread-error").hidden).toBe(false));
  await page.pick("Computer", boxId);
  await soon(() => expect(start(page).disabled).toBe(false));
  expect(sheetShows(page)).toMatchObject({ Model: label, Access: "Auto" });
  start(page).click();
  await soon(() => expect(net.box.created).toHaveLength(1));
  expect(net.box.created[0]).toMatchObject({ backend, model, executionMode: "auto" });
});

it("requires a new choice when the original computer refuses its implicit model", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  net.studio.backends = [{ ...catalog[0], defaultModel: "plain", models: catalog[0].models.slice(1) }];
  start(page).click();
  await soon(() => expect(page.$(form + " .new-thread-error").hidden).toBe(false));
  await soon(() => expect(page.shown("Model")).toBe("Choose a model"));
  await page.pick("Access", "auto");
  expect(page.shown("Model")).toBe("Choose a model");
  expect(start(page).disabled).toBe(true);
  expect(net.studio.created).toEqual([]);
  await page.pick("Model", modelValue("codex", "plain"));
  start(page).click();
  await soon(() => expect(net.studio.created.map(ran)).toMatchObject([{ model: "plain" }]));
});

it("reads no recents while the picker is closed, as on every keystroke in the message", async () => {
  await launch(await network());
  const { ModelPicker } = await import("../apps/ios/model-picker");
  const picker = new ModelPicker({ model() {}, recent() {}, setting() {} }, new window.AbortController().signal);
  let reads = 0;
  const recents = [{ get backend() { reads++; return "codex"; }, at: 1 }];
  const view = { backends: [{ id: "codex", label: "Codex" }], backend: "codex", recents, computer: "Studio" };
  for (let i = 0; i < 10; i++) picker.show(view);
  expect(reads).toBe(0);
  picker.node.click();
  expect(reads).toBeGreaterThan(0);
  expect(picker.sheet.querySelector(".model-row .name").textContent).toBe("Codex");
});

// The computer refuses Fast one on High, and by now opens on Plain one and Default Access.
it.each([
  ["a level", page => page.pick("Reasoning", "low"), { Model: "Fast one", Reasoning: "Low", Speed: "Fast", Access: "Auto" }],
  ["a speed", page => page.pick("Speed", "standard"), { Model: "Choose reasoning", Speed: undefined, Access: "Auto" }],
  ["the model on show", page => page.pick("Model", modelValue("codex", "fast")), { Model: "Choose reasoning", Access: "Auto" }],
  ["another model", page => page.pick("Model", modelValue("codex", "plain")), { Model: "Plain one", Reasoning: "Low", Speed: undefined, Access: "Auto" }],
])("changes nothing but %s after a refused Start", async (_name, pick, shows) => {
  const net = await network();
  net.studio.defaults = { model: "fast", reasoningEffort: "high", fastMode: true, executionMode: "auto" };
  const { page } = await launchSheet(net);
  expect(sheetShows(page)).toMatchObject({ Model: "Fast one", Reasoning: "High", Speed: "Fast", Access: "Auto" });
  const [fast, plain] = catalog[0].models;
  net.studio.backends = [{ ...catalog[0], defaultModel: "plain", models: [{ ...fast, reasoningEfforts: ["low", "medium"] }, plain] }];
  net.studio.defaults = undefined;
  start(page).click();
  await soon(() => expect(page.shown("Model")).toBe("Choose reasoning"));
  await pick(page);
  expect(sheetShows(page)).toMatchObject(shows);
});

it("keeps the level a chosen model started on when its Start is refused for the speed", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  await page.pick("Speed", "fast");
  const [fast, plain] = catalog[0].models;
  net.studio.backends = [{ ...catalog[0], models: [{ ...fast, supportsFast: false, defaultReasoningEffort: "low" }, plain] }];
  start(page).click();
  const reset = await soon(() => {
    const reset = page.$$(form + " button").find(node => node.textContent === "Reset unavailable settings");
    expect(reset.hidden).toBe(false);
    return reset;
  });
  reset.click();
  expect(sheetShows(page)).toMatchObject({ Model: "Fast one", Reasoning: "Medium", Speed: undefined });
});

it("offers no models of the last computer for one whose connection is gone", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  net.unreachable = true;
  page.drop();
  await pass(200);
  await page.pick("Computer", boxId);
  await pass(200);
  expect(page.$(".model-pill").disabled).toBe(true);
  expect(page.shown("Model")).toBe("—");
  expect(page.$(form + " .new-thread-away").textContent).toContain("isn’t connected. Your draft is kept");
  expect(start(page).disabled).toBe(true);
});

it("offers a reset when the destination model has no reasoning or speed controls", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  net.box.backends = [{ ...catalog[0], models: [{ id: "fast", label: "Same model" }] }];
  await page.pick("Reasoning", "high");
  await page.pick("Speed", "fast");
  await page.pick("Access", "auto");
  await page.pick("Computer", boxId);
  await soon(() => expect(page.shown("Model")).toBe("Same model"));
  expect(start(page).disabled).toBe(true);
  const reset = page.$$(form + " button").find(node => node.textContent === "Reset unavailable settings");
  expect(reset?.hidden).toBe(false);
  reset.click();
  expect(reset.hidden).toBe(true);
  expect(start(page).disabled).toBe(false);
  start(page).click();
  await soon(() => expect(net.box.created).toHaveLength(1));
  expect(net.box.created.map(ran)).toMatchObject([{ model: "fast", executionMode: "auto",
    reasoningEffort: undefined, fastMode: undefined }]);
});

it("cancels the automatic first turn while a photo picker is still open", async () => {
  const net = await network();
  const history = Promise.withResolvers(), chosen = Promise.withResolvers();
  net.studio.history = history.promise;
  net.photos = vi.fn(() => chosen.promise);
  const page = await launch(net);
  page.type(await page.newThread(), "Include this photo");
  start(page).click();
  await soon(() => expect(page.$("footer").hidden).toBe(false));
  expect(page.$(".empty-transcript")).toBeNull();
  expect(net.studio.turns).toEqual([]);
  page.$("#photos").click();
  await soon(() => expect(net.photos).toHaveBeenCalledOnce());
  history.resolve();
  await soon(() => expect(page.$(".empty-transcript")).toBeTruthy());
  await settled();
  chosen.resolve([photo(8)]);
  await page.ready(composer, 1);
  expect(net.studio.turns).toEqual([]);
  expect(page.$("#composer textarea").value).toBe("Include this photo");
  page.$("#send").click();
  await soon(() => expect(net.studio.turns).toEqual([{ thread: "new-1", text: "Include this photo", images: [8] }]));
});

it("offers what threads started with as recents, on every computer that has it and after a restart", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  // Nothing has started from this iPhone, so there is no Recent to open on.
  await page.picker();
  expect(page.$$(".model-tabs button").map(tab => tab.textContent)).toEqual(["Codex", "Claude"]);
  page.$(".model-sheet .sheet-done").click();
  await page.pick("Reasoning", "high");
  await page.pick("Speed", "fast");
  start(page).click();
  await vi.waitFor(() => expect(net.studio.created).toHaveLength(1), 5000);
  await vi.waitFor(() => expect(JSON.parse(net.keychain.get("local." + gatewayId)).recents).toMatchObject([{ backend: "codex", model: "fast", effort: "high", speed: "fast" }]), 5000);

  const again = await launch(net);
  await again.newThread(boxId);
  await again.pick("Model", modelValue("claude", "calm"));
  await again.pick("Access", "auto");
  const sheet = await again.picker();
  expect(again.rows()).toEqual(["Codex, Fast one, High reasoning, Fast"]);
  // One tap takes the whole setting, and there is nothing left to choose.
  again.$(".model-row").click();
  expect(sheet.open).toBe(false);
  expect(sheetShows(again)).toMatchObject({ Model: "Fast one", Reasoning: "High", Speed: "Fast", Access: "Default Access" });
  start(again).click();
  await vi.waitFor(() => expect(net.box.created).toHaveLength(1), 5000);
  expect(net.box.created.map(ran)).toMatchObject([{ model: "fast", reasoningEffort: "high", fastMode: true, executionMode: "default" }]);
});

it.each(["recent", "model", "level"])("carries a tapped %s to another computer although it was already on show", async kind => {
  const net = await network();
  const { page: first } = await launchSheet(net);
  start(first).click();
  await vi.waitFor(() => expect(net.keychain.get("local." + gatewayId)).toContain('"recents"'), 5000);
  // The other computer opens on something else. Only a choice moves there.
  net.box.defaults = { model: "plain", reasoningEffort: "high" };
  const page = await launch(net);
  await page.newThread();
  await page.picker();
  if (kind !== "recent") page.tab("Codex");
  const row = page.$(".model-row");
  expect([row.querySelector(".name").textContent, row.getAttribute("aria-pressed")]).toEqual(["Fast one", "true"]);
  (kind === "level" ? page.$('.model-foot input[value="medium"]') : row).click();
  expect(sheetShows(page)).toMatchObject({ Model: "Fast one", Reasoning: "Medium", Speed: undefined });
  if (page.$(".model-sheet").open) page.$(".model-sheet .sheet-done").click();
  await page.pick("Computer", boxId);
  await soon(() => expect(start(page).disabled).toBe(false));
  expect(sheetShows(page)).toMatchObject({ Model: "Fast one", Reasoning: "Medium", Speed: undefined });
});

it("lets a person choose Persistent where it is the only level left", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  net.box.backends = [{ ...catalog[0], models: [{ ...catalog[0].models[0], reasoningEfforts: ["persistent"], defaultReasoningEffort: undefined }] }];
  await page.pick("Reasoning", "high");
  await page.pick("Computer", boxId);
  await soon(() => expect(page.shown("Model")).toBe("Choose reasoning"));
  expect(start(page).disabled).toBe(true);
  await page.picker();
  const toggle = page.$(".persistent input");
  expect([toggle.checked, toggle.disabled]).toEqual([false, false]);
  toggle.click();
  // There is no other level to go back to.
  expect([toggle.checked, toggle.disabled]).toEqual([true, true]);
  expect(page.shown("Reasoning")).toBe("Persistent");
  page.$(".model-sheet .sheet-done").click();
  start(page).click();
  await soon(() => expect(net.box.created.map(ran)).toMatchObject([{ model: "fast", reasoningEffort: "persistent" }]));
});

it("records no recent for a Start that made no thread", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  net.studio.backends = [{ ...catalog[0], models: catalog[0].models.slice(1), defaultModel: "plain" }, catalog[1]];
  await page.pick("Reasoning", "high");
  start(page).click();
  await vi.waitFor(() => expect(page.shown("Model")).toBe("Choose a model"), 5000);
  await page.picker();
  expect(page.$$(".model-tabs button").map(tab => tab.textContent)).toEqual(["Codex", "Claude"]);
});

it("keeps the picker open on a new model while its level is left to choose", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  const sheet = await page.picker(), row = name => page.$$(".model-row").find(row => row.textContent === name);
  row("Plain one").click();
  expect(sheet.open).toBe(true);
  expect(page.$$(".model-foot .effort input").map(({ value, checked }) => [value, checked])).toEqual([["low", true], ["high", false]]);
  expect(sheet.querySelector(".model-foot .speed")).toBe(null);
  // The same model again is no change. It would put its level back.
  page.$('.model-foot input[value="high"]').click();
  row("Plain one").click();
  expect(page.shown("Reasoning")).toBe("High");
  page.tab("Claude");
  row("Calm one").click();
  expect(sheet.open).toBe(false);
  expect(page.shown("Model")).toBe("Calm one");
});

it("keeps compatible model choices across computers but leaves the workspace on its computer", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  await page.pick("Model", modelValue("codex", "plain"));
  await page.pick("Reasoning", "high");
  await page.pick("Access", "auto");
  await page.pick("Workspace", "worktree");
  await page.pick("Computer", boxId);
  await vi.waitFor(() => expect([...page.menu("Project").options].some(option => option.text === "App")).toBe(true));
  await page.pick("Project", [...page.menu("Project").options].find(option => option.text === "App").value);
  await vi.waitFor(() => expect(sheetShows(page)).toMatchObject({
    Model: "Plain one", Reasoning: "High", Access: "Auto", Workspace: "Local",
  }), 5000);
  start(page).click();
  await vi.waitFor(() => expect(net.box.created).toHaveLength(1), 5000);
  expect(net.box.created.map(ran)).toMatchObject([{ model: "plain", reasoningEffort: "high", executionMode: "auto", workMode: undefined }]);
  expect(net.studio.created).toEqual([]);
});

it("keeps the chosen provider when switching away and back before launch targets arrive", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  await page.pick("Model", modelValue("claude", "calm"));
  for (const id of [boxId, gatewayId, boxId]) await page.pick("Computer", id);
  await soon(() => expect(page.shown("Model")).toBe("Calm one"));
  start(page).click();
  await soon(() => expect(net.box.created).toHaveLength(1));
  expect(net.box.created).toMatchObject([{ backend: "claude", model: "calm" }]);
  expect(net.studio.created).toEqual([]);
});

it("requires a new model choice instead of silently using another machine’s default", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  net.box.backends = [catalog[0], { ...catalog[1], defaultModel: "other", models: [{ id: "other" }] }];
  await page.pick("Model", modelValue("claude", "calm"));
  await page.pick("Computer", boxId);
  await soon(() => expect(page.shown("Model")).toBe("Choose a model"));
  expect(start(page).disabled).toBe(true);
  expect(net.box.created).toEqual([]);
});

it("admits a first turn with its image once despite an unresolved reply behind the same gateway", async () => {
  const net = await network();
  const page = await launch(net);
  const { submit, get } = net.box.port.replies;
  const unsettled = call => async (...args) => {
    const receipt = await call(...args);
    return receipt && { ...receipt, state: "accepted", result: undefined };
  };
  Object.assign(net.box.port.replies, { submit: unsettled(submit), get: unsettled(get) });
  const editor = await page.thread("same on " + boxId);
  page.paste(editor, { files: [png(7)] });
  await page.ready(composer, 1);
  page.type(editor, "Older reply");
  page.$("#send").click();
  await said(page, "Reply not confirmed");
  const original = JSON.parse(net.keychain.get(gatewayId));
  page.$("#back").click();
  const message = await page.newThread();
  page.paste(message, { files: [png(9)] });
  await page.ready(form, 1);
  page.type(message, "Picker\nFull prompt");
  start(page).click();
  start(page).click();
  await soon(() => expect(page.$("#receipt").textContent).toBe("Sent"));
  expect(net.studio.created).toHaveLength(1);
  expect(net.studio.turns).toEqual([{ thread: "new-1", text: "Picker\nFull prompt", images: [9] }]);
  expect(JSON.parse(net.keychain.get(gatewayId))).toEqual(original);
  expect([...net.files.keys()]).toEqual([original.images[0].id]);
  net.box.port.replies.get = get;
  const again = await launch(net);
  // The list settles it. Nobody has to open the thread.
  await soon(() => expect(net.keychain.get(gatewayId)).toBe(""));
  await soon(() => expect(net.files.size).toBe(0));
  await again.thread("same on " + boxId);
  expect(again.$("#receipt").textContent).toBe("");
  expect(net.box.turns).toEqual([{ thread: "same", text: "Older reply", images: [7] }]);
  expect(net.studio.turns).toHaveLength(1);
});

it.each([
  ["model", b => ({ ...b, models: b.models.slice(1) }), "Model", "Choose a model", modelValue("codex", "plain"), "fast is no longer available"],
  ["reasoning level", b => ({ ...b, models: b.models.map(m => ({ ...m, reasoningEfforts: ["low"] })) }), "Reasoning", "Choose reasoning", "low", "doesn’t offer high reasoning"],
])("refuses a %s that went away after the sheet opened, and puts nothing in its place", async (_name, change, field, asks, next, says) => {
  const net = await network();
  const { page } = await launchSheet(net);
  await page.pick("Reasoning", "high");
  net.studio.backends = catalog.map((b, i) => i ? b : change(b));
  start(page).click();
  const error = page.$(form + " .new-thread-error");
  await vi.waitFor(() => expect(error.textContent).toContain(says), 5000);
  await vi.waitFor(() => expect(page.shown("Model")).toBe(asks), 5000);
  // The reason stays while the list is read again.
  expect(error.hidden).toBe(false);
  expect(start(page).disabled).toBe(true);
  expect(net.studio.created).toEqual([]);
  await page.pick(field, next);
  start(page).click();
  await vi.waitFor(() => expect(net.studio.created).toHaveLength(1), 5000);
});

it("asks for a project and a provider again when they are gone, however often the list is read", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  await page.pick("Model", modelValue("codex", "plain"));
  net.studio.directories = [];
  net.studio.backends = [catalog[1]];
  for (let i = 0; i < 2; i++) {
    page.type(page.$(form + " textarea"), "Keep me");
    page.$("#close-new-thread").click();
    page.$("#new-thread").click();
    await vi.waitFor(() => expect([page.shown("Project"), page.shown("Model")]).toEqual(["Choose a project", "Choose a model"]), 5000);
    expect(start(page).disabled).toBe(true);
  }
  await page.pick("Project", "scratch");
  await page.pick("Model", modelValue("claude", "calm"));
  start(page).click();
  await vi.waitFor(() => expect(net.studio.created).toMatchObject([{ backend: "claude", model: "calm", directoryKey: undefined }]), 5000);
});

it("refuses a worktree the project can no longer have, and does not start in the checkout", async () => {
  const net = await network();
  const { page } = await launchSheet(net);
  await page.pick("Workspace", "worktree");
  net.studio.git = { worktreeCreationAvailable: false };
  start(page).click();
  await vi.waitFor(() => expect(page.shown("Workspace")).toBe("Choose where"), 5000);
  expect(page.$(form + " .new-thread-error").textContent).toContain("can’t start a worktree");
  expect(start(page).disabled).toBe(true);
  expect(net.studio.created).toEqual([]);
  await page.pick("Workspace", "local");
  start(page).click();
  await vi.waitFor(() => expect(net.studio.created).toHaveLength(1), 5000);
  expect(net.studio.created.map(ran)).toMatchObject([{ workMode: undefined }]);
});

it.each([["this computer", undefined], ["a computer behind the gateway", boxId]])("starts Full Access on %s when a person picks it", async (_name, computer) => {
  const net = await network();
  const { page, desk } = await launchSheet(net, { computer });
  await page.pick("Access", "full-access");
  expect(page.shown("Access")).toBe("Full Access");
  start(page).click();
  await vi.waitFor(() => expect(desk.created).toHaveLength(1), 5000);
  expect(desk.created.map(ran)).toMatchObject([{ executionMode: "full-access", rejectExecutionModePromotion: true }]);
});

// Metadata had 4 KiB of a page, so a few dozen models refused the whole sheet.
it.each([["this computer", undefined], ["a computer behind the gateway", boxId]])("opens the sheet for %s with a long list of models", async (_name, computer) => {
  const net = await network();
  const models = Array.from({ length: 300 }, (_, i) => ({ id: "vendor/some-long-model-name-" + i, label: "Some long model name " + i,
    supportsReasoning: true, reasoningEfforts: ["low", "medium", "high"] }));
  for (const desk of [net.studio, net.box]) desk.backends = [{ id: "codex", label: "Codex", defaultModel: models[250].id, models }, { ...catalog[1], models }];
  const page = await launch(net);
  await page.newThread(computer);
  await vi.waitFor(() => expect(page.shown("Model")).toBe("Some long model name 250"), 5000);
  // The rest are on the computer, and the sheet says so.
  const sheet = await page.picker();
  for (const provider of ["Codex", "Claude"]) {
    page.tab(provider);
    expect(page.rows()).toHaveLength(100);
    expect(sheet.querySelector(".model-note").textContent).toMatch(/^200 more on /);
  }
  page.type(sheet.querySelector(".model-search"), "claude 97");
  expect(page.rows()).toEqual(["Some long model name 97"]);
  expect(sheet.querySelector(".model-note").textContent).toMatch(/^400 more on .* can’t be searched here$/);
});

/** A project whose `.codex/environments` holds real files. */
async function withEnvironments(net, { remembered, setup = "pnpm install" } = {}) {
  const path = await mkdtemp(join(tmpdir(), "phone-environments-"));
  onTestFinished(() => rm(path, { recursive: true, force: true }));
  const folder = join(path, ".codex", "environments");
  await mkdir(folder, { recursive: true });
  const write = (id, name) => writeFile(join(folder, id + ".toml"), `version = 1\nname = "${name}"\n\n[setup]\nscript = "${setup}"\n`);
  await write("web", "Web app");
  await write("ios", "iPhone app");
  net.studio.environment = net.box.environment = remembered;
  for (const desk of [net.studio, net.box]) desk.directories = [{ key: "/work", label: "App", path, kind: "directory", gitStatus: desk.git }];
  return { drop: id => rm(join(folder, id + ".toml")) };
}
const setUp = ({ workMode, codexEnvironment, codexEnvironmentRuntime, rerunCodexEnvironmentSetup }) =>
  ({ workMode, script: codexEnvironment?.setupScript, runtime: codexEnvironmentRuntime, rerun: rerunCodexEnvironmentSetup });
const ready = (id, name) => ({ script: "pnpm install", runtime: { environmentId: id, environmentName: name, executionTarget: "local" }, rerun: true });

it.each([["this computer", undefined], ["a computer behind the gateway", boxId]])("sets up a worktree on %s as New Chat there would", async (_name, computer) => {
  const net = await network();
  await withEnvironments(net, { remembered: "web" });
  const { page, desk } = await launchSheet(net, { computer });
  expect(page.shown("Environment")).toBe("Web app");
  expect([...page.menu("Environment").options].map(({ text }) => text)).toEqual(["No environment", "iPhone app", "Web app"]);
  await page.pick("Workspace", "worktree");
  start(page).click();
  await vi.waitFor(() => expect(desk.created).toHaveLength(1), 5000);
  expect(desk.created.map(setUp)).toEqual([{ workMode: "worktree", ...ready("web", "Web app") }]);
  await vi.waitFor(() => expect(desk.remembered).toMatchObject([{ environment: "web" }]), 5000);
});

it("runs the environment a person picks, or none, whatever the computer remembers", async () => {
  const net = await network();
  await withEnvironments(net, { remembered: "web" });
  const { page } = await launchSheet(net);
  await page.pick("Environment", "=ios");
  start(page).click();
  await vi.waitFor(() => expect(net.studio.created).toHaveLength(1), 5000);
  expect(net.studio.created.map(setUp)).toEqual([{ workMode: "local", ...ready("ios", "iPhone app") }]);
  await vi.waitFor(() => expect(page.$("#new-thread-sheet").open).toBe(false), 5000);
  const other = await launchSheet(net);
  await other.page.pick("Environment", "=");
  start(other.page).click();
  await vi.waitFor(() => expect(net.studio.created).toHaveLength(2), 5000);
  expect(setUp(net.studio.created[1])).toEqual({ workMode: undefined, script: undefined, runtime: undefined, rerun: undefined });
  expect(net.studio.remembered.map(({ environment }) => environment)).toEqual(["ios", undefined]);
});

it("refuses an environment that went away, and runs no other in its place", async () => {
  const net = await network();
  const { drop } = await withEnvironments(net, { remembered: "web" });
  const { page } = await launchSheet(net);
  await page.pick("Environment", "=ios");
  await drop("ios");
  start(page).click();
  await vi.waitFor(() => expect(page.$(form + " .new-thread-error").textContent).toContain("ios is no longer in this project"), 5000);
  await vi.waitFor(() => expect(page.shown("Environment")).toBe("Choose an environment"), 5000);
  expect(start(page).disabled).toBe(true);
  expect(net.studio.created).toEqual([]);
});

/** Hold every start on `desk` until it is told how that went. */
function slowly(desk) {
  const { create } = desk;
  let settle;
  const done = new Promise((resolve, reject) => { settle = { finish: extra => resolve(extra), fail: message => reject(new Error(message)) }; });
  const report = { start: {}, stages: [] };
  /** What its computer says of the steps: [id, seconds ago it began, seconds ago it ended, outcome]. */
  settle.steps = (...steps) => {
    report.stages = steps.map(([id, began, ended, outcome]) => ({ id, startedAt: Date.now() - began * 1000,
      ...(ended !== undefined && { endedAt: Date.now() - ended * 1000 }), ...(outcome && { outcome }) }));
  };
  desk.create = async request => {
    report.start = request.pendingStart ?? {};
    desk.pending.push(report);
    try { return { ...await create(request), ...await done }; } finally { desk.pending.splice(desk.pending.indexOf(report), 1); }
  };
  return settle;
}
const starting = page => page.$$("#main [data-key^='start:']");
const state = page => page.$("#turn-state").hidden ? "" : page.$("#turn-state strong").textContent;
const steps = page => page.$$("#detail .startup li").map(step => [step.className, step.querySelector("span").textContent]);
/** Start "Fix the build" on a computer that takes its time, up to where its page is open. */
async function slowStart(net, { text = "Fix the build", files, ...options } = {}) {
  await withEnvironments(net, { remembered: "web" });
  const { page, desk } = await launchSheet(net, options);
  const setup = slowly(desk);
  await page.pick("Workspace", "worktree");
  page.type(page.$("#first-message"), text);
  if (files) {
    page.paste(page.$("#first-message"), { files });
    await page.ready(form, files.length);
  }
  start(page).click();
  await soon(() => expect(state(page)).toContain("Setting up on"));
  return { page, desk, setup };
}

it.each([["this computer", undefined, "Studio"], ["a computer behind the gateway", boxId, "Other computer"]])(
  "shows the thread at once while %s sets it up, and becomes it", async (_name, computer, name) => {
    const net = await network({ box: 18 });
    const { page, desk, setup } = await slowStart(net, { computer });
    expect(page.$("#new-thread-sheet").open).toBe(false);
    expect(page.$("#detail").hidden).toBe(false);
    expect(page.$("#detail-title").textContent).toBe("Fix the build");
    expect(state(page)).toBe("Setting up on " + name);
    expect(page.$("#detail .user").textContent).toContain("Fix the build");
    setup.steps(["worktree", 5]);
    await soon(() => expect(steps(page)).toEqual([["now", "Create worktree"], ["later", "Run Web app setup"], ["later", "Start Fast one"]]));
    setup.steps(["worktree", 9, 4], ["setup", 4]);
    await soon(() => expect(steps(page)).toEqual([["done", "Create worktree"], ["now", "Run Web app setup"], ["later", "Start Fast one"]]));
    expect(page.$("#detail .startup time").textContent).toBe("0:05");
    // A long setup is not a lost one.
    await pass(120_000);
    expect(state(page)).toBe("Setting up on " + name);
    expect(starting(page)).toHaveLength(1);
    setup.finish();
    await soon(() => expect(desk.turns).toEqual([{ thread: "new-1", text: "Fix the build", images: [] }]));
    expect(page.$("#detail").hidden).toBe(false);
    expect(page.$("#detail .startup")).toBeNull();
    expect(page.$$("#detail .user")).toHaveLength(1);
    expect(page.$("#composer textarea").value).toBe("");
    expect(starting(page)).toEqual([]);
    expect(desk.created).toHaveLength(1);
  });

it("shows a clock but no steps for a computer that cannot report them", async () => {
  const net = await network({ box: 17 });
  const { page, desk, setup } = await slowStart(net, { computer: boxId });
  setup.steps(["worktree", 5]);
  await pass(6000);
  expect(steps(page)).toEqual([]);
  expect(page.$("#turn-state span").textContent).toMatch(/^0:\d\d$/);
  setup.finish();
  await soon(() => expect(desk.turns).toHaveLength(1));
});

it("leaves a person where they are when a thread they left starts", async () => {
  const net = await network();
  const { page, desk, setup } = await slowStart(net);
  page.$("#back").click();
  const [row] = starting(page);
  expect(page.$("#main .thread")).toBe(row);
  expect(row.querySelector(".row-title").textContent).toBe("Fix the build");
  expect(row.querySelector(".row-meta").textContent).toBe("Setting up · App · Studio");
  // Its row leads back to it.
  row.click();
  expect(state(page)).toBe("Setting up on Studio");
  expect(page.$("#starting").hidden).toBe(true);
  page.$("#back").click();
  await page.thread("same on " + gatewayId);
  expect(page.$("#starting").hidden).toBe(false);
  expect(page.$("#starting").getAttribute("aria-label")).toBe("A thread is starting. Show it");
  const reading = page.$("#detail-title").textContent;
  setup.finish();
  await soon(() => expect(page.$("#toast")?.textContent).toContain("Started · Fix the build"));
  expect(page.$("#detail-title").textContent).toBe(reading);
  expect(page.$("#starting").hidden).toBe(true);
  expect(desk.turns).toEqual([{ thread: "new-1", text: "Fix the build", images: [] }]);
  page.$("#toast button").click();
  expect(page.$("#detail-title").textContent).toBe("Fix the build");
  await pass(5000);
  expect(desk.turns).toHaveLength(1);
});

it("goes from the ring over another thread to the one that is starting", async () => {
  const net = await network();
  const { page, setup } = await slowStart(net);
  page.$("#back").click();
  await page.thread("same on " + gatewayId);
  page.$("#starting").click();
  expect(state(page)).toBe("Setting up on Studio");
  setup.finish();
  await soon(() => expect(net.studio.turns).toHaveLength(1));
  expect(page.$("#detail").hidden).toBe(false);
});

it.each(["on its page", "in another thread"])("sends photos with the first message when the thread starts %s", async place => {
  const net = await network();
  const { page, desk, setup } = await slowStart(net, { files: [png(1), png(2)] });
  expect(page.$$("#detail .user img")).toHaveLength(2);
  if (place !== "on its page") {
    page.$("#back").click();
    await page.thread("same on " + gatewayId);
  }
  setup.finish();
  await soon(() => expect(desk.turns).toEqual([{ thread: "new-1", text: "Fix the build", images: [1, 2] }]));
  await pass(5000);
  expect(desk.turns).toHaveLength(1);
});

it.each(["on its page", "in the list"])("keeps what was written during the setup as the next draft when it starts %s", async place => {
  const net = await network();
  const { page, desk, setup } = await slowStart(net);
  page.type(page.$("#composer textarea"), "And then lint");
  page.$("#send").click();
  expect(page.$("#receipt").textContent).toContain("You can send this once the thread has started.");
  if (place !== "on its page") page.$("#back").click();
  setup.finish();
  await soon(() => expect(desk.turns).toEqual([{ thread: "new-1", text: "Fix the build", images: [] }]));
  if (place !== "on its page") {
    await soon(() => expect(page.$("#toast button")).toBeTruthy());
    page.$("#toast button").click();
  }
  await soon(() => expect(page.$("#composer textarea").value).toBe("And then lint"));
  await pass(5000);
  expect(desk.turns).toHaveLength(1);
});

it("never offers to resolve a first message that is held and still to be sent", async () => {
  const net = await network(), stored = Promise.withResolvers();
  const { page, desk, setup } = await slowStart(net);
  page.$("#back").click();
  // Its computer has no record of it yet, and this iPhone's storage is slow.
  net.saving = () => net.keychain.get(gatewayId) ? stored.promise : undefined;
  setup.finish();
  await soon(() => expect(net.keychain.get(gatewayId)).toContain("Fix the build"));
  await pass(10_000);
  expect(page.$$("#main .notice.unconfirmed").map(node => node.textContent)).toEqual([]);
  await page.thread("new-1 on " + gatewayId);
  await pass(5000);
  expect(desk.turns).toEqual([]);
  expect(page.$("#receipt").textContent).toBe("Sending…");
  stored.resolve();
  await soon(() => expect(desk.turns).toEqual([{ thread: "new-1", text: "Fix the build", images: [] }]));
  await pass(5000);
  expect(page.$("#receipt").textContent).not.toMatch(/Resolve|Sending/);
  expect(desk.turns).toHaveLength(1);
});

it("shows images pasted into the first reply of a thread that began with images", async () => {
  const net = await network();
  const page = await launch(net);
  const message = await page.newThread();
  page.paste(message, { files: [png(1)] });
  await page.ready(form, 1);
  start(page).click();
  await vi.waitFor(() => expect(net.studio.turns).toHaveLength(1), 5000);
  await said(page, "Sent");
  page.paste(page.$("#composer textarea"), { files: [png(2)] });
  // Before any time passes. A new message in the thread would draw them as well.
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  expect(page.shots(composer)).toHaveLength(1);
});

it("finds a thread whose answer was lost, and sends its message once", async () => {
  const net = await network();
  const { create } = net.studio;
  const { page } = await launchSheet(net);
  net.studio.create = async request => {
    page.drop();
    return create(request);
  };
  page.type(page.$("#first-message"), "Fix the build");
  start(page).click();
  await soon(() => expect(net.studio.turns).toEqual([{ thread: "new-1", text: "Fix the build", images: [] }]));
  expect(net.studio.created).toHaveLength(1);
});

it("lets a person start another thread while one is being set up, and gives back both messages", async () => {
  const net = await network();
  const { create } = net.studio;
  const { page, desk, setup } = await slowStart(net);
  page.$("#back").click();
  desk.create = create;
  await page.newThread();
  expect(page.$("#first-message").value).toBe("");
  expect(start(page).disabled).toBe(false);
  page.type(page.$("#first-message"), "Write the notes");
  setup.fail("The disk is full.");
  await soon(() => expect(page.$("#toast")?.textContent).toContain("Couldn’t start · Fix the build"));
  // What is being written stays on the screen.
  expect(page.$("#first-message").value).toBe("Write the notes");
  page.$("#close-new-thread").click();
  const [row] = starting(page);
  expect(row.querySelector(".row-meta").textContent).toBe("Couldn’t start · App · Studio");
  row.click();
  expect(page.$("#detail .start-problem").textContent).toContain("couldn’t confirm the outcome");
  page.$("#detail .start-again .primary").click();
  expect(page.$("#first-message").value).toBe("Fix the build");
  expect(page.$(form + " .new-thread-error").textContent).toContain("couldn’t confirm the outcome");
  expect(starting(page)).toEqual([]);
  page.$(form + " [aria-label='Clear draft']").click();
  page.$("#close-new-thread").click();
  await page.newThread();
  expect(page.$("#first-message").value).toBe("Write the notes");
});

const failedSetup = { codexEnvironmentStartupFailure: { message: "pnpm install exited with 1", phase: "setup", worktreeCleanupAvailable: true } };
it("becomes the thread but sends nothing when its setup failed", async () => {
  const net = await network();
  const { page, desk, setup } = await slowStart(net);
  setup.finish(failedSetup);
  await soon(() => expect(page.$("#receipt").textContent).toContain("Setup failed on Studio. Your message wasn’t sent. pnpm install exited with 1"));
  expect(page.$("#composer textarea").value).toBe("Fix the build");
  expect(page.$$("#detail .user")).toEqual([]);
  expect(starting(page)).toEqual([]);
  expect(desk.turns).toEqual([]);
});

it.each(["its row", "the thread’s own row"])("keeps a failed setup in the list until it is opened from %s", async from => {
  const net = await network();
  const { page, desk, setup } = await slowStart(net);
  page.$("#back").click();
  setup.finish(failedSetup);
  await soon(() => expect(page.$("#toast")?.textContent).toContain("Setup failed · Fix the build"));
  await pass(20_000);
  expect(starting(page).map(row => row.querySelector(".row-meta strong").textContent)).toEqual(["Setup failed"]);
  if (from === "its row") starting(page)[0].click();
  else await page.thread("new-1 on " + gatewayId);
  await soon(() => expect(page.$("#receipt").textContent).toContain("Your message wasn’t sent. pnpm install exited with 1"));
  expect(page.$("#composer textarea").value).toBe("Fix the build");
  page.$("#back").click();
  expect(starting(page)).toEqual([]);
  expect(desk.turns).toEqual([]);
});

it("says on its page why a slow start failed, and asks the same request again", async () => {
  const net = await network();
  const { page, desk, setup } = await slowStart(net);
  setup.fail("The disk is full.");
  // This error came after the provider created a thread. Nothing proves
  // that the start failed. A repeat must recover the same uncertainty.
  const problem = () => page.$("#detail .start-problem").textContent;
  await soon(() => expect(problem()).toContain("couldn’t confirm the outcome"));
  expect(problem()).not.toContain("The disk is full.");
  page.$("#detail .start-again .primary").click();
  expect(page.$("#detail").hidden).toBe(true);
  expect(page.$("#first-message").value).toBe("Fix the build");
  await soon(() => expect(start(page).disabled).toBe(false));
  start(page).click();
  await soon(() => expect(page.$(form + " .new-thread-error").textContent).toContain("couldn’t confirm the outcome"));
  await pass(5000);
  expect(desk.created).toHaveLength(1);
  expect(desk.turns).toEqual([]);
});

it("discards a start that failed", async () => {
  const net = await network();
  const { page, setup } = await slowStart(net, { files: [png(1)] });
  setup.fail("No");
  await soon(() => expect(page.$("#detail .start-again").hidden).toBe(false));
  page.$("#detail .start-again button:last-child").click();
  expect(starting(page)).toEqual([]);
  await soon(() => expect(net.files.size).toBe(0));
  await page.newThread();
  expect(page.$("#first-message").value).toBe("");
});

it.each(["still going", "over"])("comes back to a start that is %s after iOS ended the app, and sends once", async when => {
  const net = await network();
  net.saved = savedStore();
  const { desk, setup, ...first } = await slowStart(net, { files: [png(7)] });
  first.page.type(first.page.$("#composer textarea"), "And then lint");
  await pass(1000);
  Object.defineProperty(first.page.window.document, "hidden", { configurable: true, value: true });
  first.page.window.document.dispatchEvent(new first.page.window.Event("visibilitychange"));
  await vi.waitFor(() => expect(net.saved.handle({ saved: "read", pairing: "app", key: "app" })).toContain("starting"));
  if (when === "over") setup.finish();
  const page = await launch(net);
  if (when !== "over") {
    await soon(() => expect(state(page)).toBe("Setting up on Studio"));
    expect(page.$("#composer textarea").value).toBe("And then lint");
    setup.finish();
  }
  await soon(() => expect(desk.turns).toEqual([{ thread: "new-1", text: "Fix the build", images: [7] }]));
  expect(desk.created).toHaveLength(1);
  await pass(5000);
  const again = await launch(net);
  await pass(10_000);
  expect(starting(again)).toEqual([]);
  expect(desk.created).toHaveLength(1);
  expect(desk.turns).toHaveLength(1);
});

it("closes the previous phone's connection when switching networks and before restoring real timers", async () => {
  const closed = [];
  const connect = async phone => {
    let link;
    const page = await launch(await network(), { frame: socket => { link = socket; } });
    await soon(() => expect(page.$("#main").textContent).toContain("same on " + gatewayId));
    expect(link.closed).toBe(false);
    link.session.signal.addEventListener("abort", () => closed.push({ phone, simulated: vi.isFakeTimers() }));
  };
  await connect(1);
  await connect(2);
  expect(closed).toEqual([{ phone: 1, simulated: true }]);
  await quit();
  expect(closed).toEqual([{ phone: 1, simulated: true }, { phone: 2, simulated: true }]);
});

it("reuses the filters when a computer goes offline during startup", async () => {
  const { page } = await slowStart(await network());
  page.$("#back").click();
  const filters = page.$$("#filters button");
  expect(filters.length).toBeGreaterThan(0);
  const drawn = vi.spyOn(page.window.document, "createElement");
  page.drop();
  await soon(() => expect(page.$("#main .thread.offline")).toBeTruthy());
  const retained = page.$$("#filters button");
  expect(retained).toHaveLength(filters.length);
  filters.forEach((button, i) => expect(retained[i]).toBe(button));
  expect(drawn).not.toHaveBeenCalledWith("button");
});

it.each(["as they began", "after a restart"])("does the same small work for each slow start while it runs, %s", async when => {
  const work = [];
  for (const count of [1, 2, 4]) {
    const net = await network();
    // Advance the row clocks along with the polling timers, including across a restart.
    let { page, desk, setup } = await slowStart(net, { now: Date.UTC(2026, 11, 30, 12) });
    for (let i = 1; i < count; i++) {
      page.$("#back").click();
      page.type(await page.newThread(), "Fix " + i);
      start(page).click();
      await soon(() => expect(state(page)).toContain("Setting up on"));
    }
    page.$("#back").click();
    if (when !== "as they began") page = await launch(net, { now: Date.now() });
    await soon(() => expect(starting(page).filter(row => row.textContent.includes("Setting up"))).toHaveLength(count));
    // Past the first seconds, in which it asks more often.
    await pass(20_000);
    const ages = () => starting(page).map(row => row.querySelector(".row-age").textContent);
    const beforeTick = ages();
    expect(beforeTick).toEqual(Array(count).fill(expect.stringMatching(/^0:\d\d$/)));
    const { posted } = page, looked = desk.looked, before = posted.length;
    let rebuilt = 0;
    const observer = new page.window.MutationObserver(changes => { for (const { addedNodes } of changes) rebuilt += [...addedNodes].filter(node => node.nodeType === 1).length; });
    observer.observe(page.$("#main"), { childList: true, subtree: true });
    const drawn = vi.spyOn(page.window.document, "createElement");
    setup.steps(["worktree", 9, 4], ["setup", 4]);
    await pass(60_000);
    observer.disconnect();
    expect(ages()).toEqual(beforeTick.map(age => "1:" + age.slice(2)));
    work.push({ asks: desk.looked - looked, rebuilt, drawn: drawn.mock.calls.length, writes: posted.slice(before).filter(({ action }) => action === "writeLocal").length });
  }
  for (const [i, { asks, drawn, ...rest }] of work.entries()) {
    expect(asks / 2 ** i).toBeLessThanOrEqual(21);
    // A clock that ticks and an answer draw no list and save nothing. The list
    // can draw itself once in a while. Drawing it for each answer made 80 nodes.
    expect(drawn).toBeLessThan(30);
    expect(rest).toEqual({ rebuilt: 0, writes: 0 });
  }
});

// The promises of a slow start, whatever the person does meanwhile: one thread,
// its message sent once or given back, no word lost, and nobody taken away from
// where they went. `settle` is the step at which the computer is done.
async function live({ ops, settle, end, photo = false, reconnect = false }) {
  const net = await network();
  net.saved = savedStore();
  const first = photo ? "" : "Fix the build";
  let { page, desk, setup } = await slowStart(net, { text: first, files: photo ? [png(7)] : undefined });
  let where = "start", later = "", reading;
  const over = () => !page.$("#detail").hidden;
  const waits = () => over() && /^(Setting up on|Waiting for) /.test(state(page));
  const done = () => end === "ok" ? setup.finish() : end === "setup" ? setup.finish(failedSetup) : setup.fail("No");
  const went = place => { where = place; reading = page.$("#detail-title").textContent; };
  for (const [i, op] of [...ops, "wait"].entries()) {
    if (i === Math.min(settle, ops.length)) done();
    if (op === "back" && over()) { page.$("#back").click(); went("list"); }
    if (op === "row" && !over()) { const [row] = starting(page); row?.click(); if (row) went("start"); }
    if (op === "ring" && over() && !page.$("#starting").hidden) { page.$("#starting").click(); went(over() ? "start" : "list"); }
    if (op === "other" && !over()) {
      const row = page.$$("#main button.thread").find(row => row.textContent.includes("same on " + gatewayId));
      row?.click();
      if (row) went("other");
    }
    if (op === "type" && waits()) page.type(page.$("#composer textarea"), later = "Then " + i);
    if (op === "steps") setup.steps(["worktree", 9, 4], ["setup", 4]);
    if (op === "drop") page.drop();
    if (op === "short") await pass(200);
    if (op === "wait") await pass(5000);
    if (op === "restart") {
      await pass(500);
      page = await launch(net);
      await soon(() => expect(page.$$("#main button.thread").length).toBeGreaterThan(0));
      went(waits() ? "start" : over() ? "thread" : "list");
    }
    // Only the person leaves a list or a thread.
    if (where === "list") expect(over()).toBe(false);
    if (where === "other") expect([over(), page.$("#detail-title").textContent]).toEqual([true, reading]);
  }
  await soon(() => expect([waits(), ...starting(page).map(row => row.querySelector(".row-age").textContent + row.textContent)].join())
    .not.toMatch(/true|Setting up|Waiting/), 120_000);
  if (end === "ok") await soon(() => expect(desk.turns).toHaveLength(1), 120_000);
  await pass(10_000);
  expect(desk.created).toHaveLength(1);
  expect(desk.turns).toEqual(end === "ok" ? [{ thread: "new-1", text: first, images: photo ? [7] : [] }] : []);
  const words = (end === "ok" ? [later] : [first, later]).filter(Boolean).join("\n\n");
  if (end === "lost") {
    if (!page.$("#detail .start-problem")) {
      if (over()) page.$("#back").click();
      starting(page)[0].click();
    }
    page.$("#detail .start-again .primary").click();
    expect(page.$("#first-message").value).toBe(words);
  } else {
    if (over()) page.$("#back").click();
    const [row] = starting(page);
    if (reconnect) {
      expect(row?.textContent).toContain("Setup failed");
      page.drop();
      net.unreachable = true;
      setTimeout(() => { net.unreachable = false; }, 1400);
    }
    if (row) {
      row.click();
      // As in page.thread, the hidden composer is empty until this phone
      // opens its draft. A reconnect can outlast a fixed clock advance.
      await soon(() => expect(page.$("footer").hidden).toBe(false));
    } else await page.thread("new-1 on " + gatewayId);
    expect(page.$("#composer textarea").value).toBe(words);
    page.$("#back").click();
  }
  expect(starting(page)).toEqual([]);
}
const doing = fc.record({
  ops: fc.array(fc.constantFrom("back", "back", "row", "ring", "other", "type", "type", "steps", "drop", "short", "wait", "restart"), { maxLength: 10, size: "max" }),
  settle: fc.nat(10), end: fc.constantFrom("ok", "ok", "setup", "lost"), photo: fc.boolean(),
});
it("keeps a failed setup draft through recovery, typing and another reconnect", () => live({
  ops: ["steps", "drop", "restart", "type", "other", "back", "wait", "steps", "drop", "back"],
  settle: 0, end: "setup", reconnect: true,
}));
it("keeps the words written before a person left and the thread started", () => live({ ops: ["type", "back"], settle: 0, end: "ok" }));
it.each([["its page", ["type"]], ["the list", ["type", "back"]]])("sends photos alone before the words written on %s after them", (_place, ops) =>
  live({ ops, settle: 9, end: "ok", photo: true }));
it.each(["iOS ends the app", "its thread is opened"])("keeps the words written during a setup when %s as the photos go out", async how => {
  const net = await network();
  const { desk, setup, ...first } = await slowStart(net, { text: "", files: [png(7)] });
  first.page.type(first.page.$("#composer textarea"), "And then lint");
  await pass(1000);
  // The photo never arrives.
  const held = Promise.withResolvers();
  uploads.mockImplementation(async function(...args) { await held.promise; return call.apply(this, args); });
  onTestFinished(() => { uploads.mockImplementation(call); });
  first.page.$("#back").click();
  setup.finish();
  await soon(() => expect(uploads).toHaveBeenCalled());
  await pass(1000);
  const page = how === "iOS ends the app" ? await launch(net) : first.page;
  await page.thread("new-1 on " + gatewayId);
  await soon(() => expect(page.$("#composer textarea").value).toBe("And then lint"));
  expect(page.shots(composer)).toHaveLength(1);
  held.resolve();
  await pass(5000);
  expect(page.$("#composer textarea").value).toBe("And then lint");
  expect(desk.turns).toEqual([]);
});
it("property: a slow start sends its message once and loses no word, wherever the person goes", async () => {
  // Locally, MBT_RUNS repeats it with other seeds.
  for (let left = Number(process.env.MBT_RUNS ?? 1); left > 0; left--) await fc.assert(fc.asyncProperty(doing, live), { numRuns: 3 });
}, process.env.MBT_RUNS ? 600_000 : 20_000);

it.each([["an older computer behind the gateway", { box: 9 }, {}, boxId, "Other computer"], ["an older paired computer", {}, { version: 9 }, undefined, "Studio"]])(
  "starts on the defaults of %s, and says why there is no choice", async (_name, wire, phone, computer, name) => {
    const net = await network(wire);
    const { page, desk } = await launchSheet(net, { computer, ...phone });
    expect(page.$(form + " .launch-old").textContent).toBe("Update PwrAgent on " + name + " to choose a model and settings here.");
    expect(sheetShows(page)).toEqual({ Model: "Codex", Reasoning: undefined, Speed: undefined, Access: undefined, Workspace: undefined });
    start(page).click();
    await vi.waitFor(() => expect(desk.created).toHaveLength(1), 5000);
    expect(desk.created.map(ran)).toEqual([{ model: "fast", reasoningEffort: undefined, serviceTier: undefined, fastMode: undefined,
      executionMode: "default", workMode: undefined, requiredWorkMode: undefined, rejectExecutionModePromotion: true }]);
    expect(desk.remembered).toEqual([]);
  });

it("repeats an unanswered Start exactly, though the computer has dropped its model and settings", async () => {
  const net = await network();
  const { create } = net.studio;
  const { page } = await launchSheet(net);
  let cut = true;
  net.studio.create = async request => {
    const created = await create(request);
    if (cut) { cut = false; net.unreachable = true; page.drop(); }
    return created;
  };
  await page.pick("Reasoning", "high");
  await page.pick("Workspace", "worktree");
  page.type(page.$(form + " textarea"), "Again");
  start(page).click();
  await soon(() => expect(net.studio.created).toHaveLength(1), 3000);
  const live = () => page.$("#status").classList.contains("live");
  await soon(() => {
    expect(live()).toBe(false);
    expect(start(page).getAttribute("aria-label")).toBe("Start thread");
  });
  net.studio.backends = [{ ...catalog[0], defaultModel: "plain", models: [{ id: "other" }] }, catalog[1]];
  net.studio.git = { worktreeCreationAvailable: false };
  page.$("#close-new-thread").click();
  // Tell the phone the network returned. Require a fresh dial before advancing
  // the retry clock so a random backoff cannot decide when Start is replayed.
  const before = page.dials();
  net.unreachable = false;
  page.window.dispatchEvent(new page.window.Event("pwragent-network-change"));
  await settled();
  expect(page.dials()).toBeGreaterThan(before);
  await soon(() => expect(live()).toBe(true));
  await page.newThread();
  await page.picker();
  page.tab("Codex");
  await vi.waitFor(() => expect(page.rows()).toContain("other"), 5000);
  page.$(".model-sheet .sheet-done").click();
  expect(start(page).disabled).toBe(false);
  start(page).click();
  await said(page, "Sent");
  expect(net.studio.created).toHaveLength(1);
  expect(net.studio.turns).toEqual([{ thread: "new-1", text: "Again", images: [] }]);
});

// The iPhone's own photo picker. Swift hands over what was chosen, in order.
const photo = (seed, type = "image/jpeg") => ({ type, data: picture(type, 300, 200, seed).toString("base64") });
const composers = [["a reply", false], ["a new thread", true]];
async function open(page, sheet) {
  const field = sheet ? await page.newThread() : await page.thread("same on " + gatewayId);
  const box = sheet ? form : composer;
  return { field, box, photos: page.$(box + " .add-photos"), go: () => (sheet ? start(page) : page.$("#send")).click() };
}

it.each(composers)("adds chosen photos to %s in order, up to the limit, and sends them once", async (_name, sheet) => {
  const net = await network();
  const page = await launch(net);
  const { field, box, photos, go } = await open(page, sheet);
  page.paste(field, { files: [png(1), png(2)] });
  await page.ready(box, 2);
  net.photos = vi.fn(async limit => [6, 5, 4, 3, 7, 8].slice(0, limit).map(seed => photo(seed, seed === 5 ? "image/png" : undefined)));
  photos.click();
  await page.ready(box, 8);
  expect(net.photos).toHaveBeenCalledExactlyOnceWith(6);
  // A ninth has no place, so there is nothing to choose.
  photos.click();
  await vi.waitFor(() => expect(note(page, box)).toBe("8 images · 8 is the most."));
  expect(net.photos).toHaveBeenCalledTimes(1);
  expect(puts()).toBe(0);
  page.type(field, "Look");
  go();
  await said(page, "Sent");
  expect(net.studio.turns).toMatchObject([{ text: "Look", images: [1, 2, 6, 5, 4, 3, 7, 8] }]);
});

it.each(composers)("holds %s until the photos are there, and says nothing when the picker is cancelled", async (_name, sheet) => {
  const net = await network();
  const page = await launch(net);
  const { field, box, photos, go } = await open(page, sheet);
  page.type(field, "Look");
  let chosen = Promise.withResolvers();
  net.photos = vi.fn(() => chosen.promise);
  photos.click();
  await vi.waitFor(() => expect(note(page, box)).toBe("Adding photos…"));
  photos.click();
  go();
  await pass(1000);
  expect(net.photos).toHaveBeenCalledTimes(1);
  expect(net.studio.created).toEqual([]);
  expect(net.studio.turns).toEqual([]);
  chosen.resolve([]);
  await vi.waitFor(() => expect(note(page, box)).toBe(""));
  expect(photos.disabled).toBe(false);
  // One photo that could not be read does not take the others with it.
  net.photos = async () => [photo(4), { type: "image/jpeg", data: "" }, photo(5)];
  photos.click();
  await vi.waitFor(() => expect(note(page, box)).toBe("2 images · An image couldn’t be read and was left out"), 3000);
  net.photos = async () => { throw new Error("No picker"); };
  photos.click();
  await vi.waitFor(() => expect(note(page, box)).toBe("2 images · Photos couldn’t be opened. Try again."), 3000);
  go();
  await said(page, "Sent");
  expect(net.studio.turns).toMatchObject([{ text: "Look", images: [4, 5] }]);
});

it("gives chosen photos to the thread they were chosen for, and to none once its draft is cleared", async () => {
  const net = await network();
  net.studio.threads.push("other");
  const page = await launch(net);
  await page.thread("same on " + gatewayId);
  let chosen = Promise.withResolvers();
  net.photos = () => chosen.promise;
  page.$("#photos").click();
  page.$("#back").click();
  await page.thread("other on " + gatewayId);
  chosen.resolve([photo(7)]);
  await vi.waitFor(() => expect(net.files.size).toBe(1));
  expect(page.shots(composer)).toEqual([]);
  page.$("#back").click();
  await page.thread("same on " + gatewayId);
  await page.ready(composer, 1);
  page.$("#back").click();
  const message = await page.newThread();
  page.type(message, "Never mind");
  chosen = Promise.withResolvers();
  page.$(form + " .add-photos").click();
  page.$(form + ' [aria-label="Clear draft"]').click();
  chosen.resolve([photo(8)]);
  await pass(1000);
  expect(page.shots(form)).toEqual([]);
});

it.each(composers)("does not open the picker for %s on a computer that takes no images", async (_name, sheet) => {
  const net = await network();
  const page = await launch(net, { version: 8 });
  const { box, photos } = await open(page, sheet);
  net.photos = vi.fn(async () => [photo(1)]);
  photos.click();
  await vi.waitFor(() => expect(note(page, box)).toBe("Update PwrAgent on Studio to send images."));
  expect(net.photos).not.toHaveBeenCalled();
});

const noise = (length, seed) => Buffer.from(Array.from({ length }, (_, i) => (i * 31 + seed * 7 + (i >> 8)) & 255));
const pictured = async (page, count) => vi.waitFor(() => {
  const images = page.$$("#detail-main .picture[data-state=ready] img");
  expect(images).toHaveLength(count);
  return images;
}, 5000);
const bytesOf = async (page, image) => Buffer.from(await page.blobs.get(image.getAttribute("src")).arrayBuffer());
/** Two pictures in one thread: one a person sent, one an answer embeds. */
function illustrate(desk) {
  const sent = { mediaType: "image/jpeg", bytes: noise(200_000, 1), small: noise(70_000, 2) };
  const embedded = { mediaType: "image/png", bytes: noise(900, 3) };
  desk.pictures.set("image:sent", sent).set("image:embedded", embedded);
  desk.messages.set("same", [
    { id: "ask", role: "user", text: "Why is this empty?", parts: [{ type: "image", url: "image:sent", width: 1206, height: 2622 }] },
    { id: "answer", role: "assistant", text: "Here it is now:\n\n![The new page](</work/shots/after one.png>)\n\nAnything else?",
      parts: [{ type: "image", url: "image:embedded", width: 400, height: 300, sourceUrl: "file:///work/shots/after%20one.png" }] },
  ]);
  return { sent, embedded };
}

it.each([["the paired computer", gatewayId], ["a computer behind it", boxId]])("shows the pictures of a thread on %s where they belong", async (_name, id) => {
  const net = await network(), desk = id === boxId ? net.box : net.studio;
  const { sent, embedded } = illustrate(desk);
  // Reading a message is enough to see its pictures.
  net.scopes = 3n;
  if (id === boxId) net.owners[0].grants.set(gatewayId, 3);
  const page = await launch(net);
  (await vi.waitFor(() => {
    const row = page.$$("#main button.thread").find(row => row.textContent.includes("same on " + id));
    expect(row).toBeTruthy();
    return row;
  }, 5000)).click();
  const [first, second] = await pictured(page, 2);
  expect((await bytesOf(page, first)).equals(sent.small)).toBe(true);
  expect((await bytesOf(page, second)).equals(embedded.bytes)).toBe(true);
  expect(first.closest("article.user")).toBeTruthy();
  // The embedded one stands between the words around it, under its own name.
  const answer = second.closest(".message-body");
  expect([...answer.children].map(node => node.querySelector(".picture") ? "picture" : node.textContent)).toEqual(["Here it is now:", "picture", "Anything else?"]);
  expect(second.alt).toBe("The new page");
  expect(page.$("#detail-main").textContent).not.toMatch(/Preview unavailable|1 image/);
  // Its place is kept before the bytes arrive. A tall one is cropped, not a sliver.
  expect(first.parentElement.style.getPropertyValue("--ratio")).toBe("0.5");

  // A tap opens the original, which only then crosses the network.
  expect(desk.shown.filter(([, preview]) => !preview)).toEqual([]);
  first.parentElement.click();
  const large = page.$(".picture-viewer img");
  expect(large.getAttribute("src")).toBe(first.getAttribute("src"));
  await vi.waitFor(() => expect(large.getAttribute("src")).not.toBe(first.getAttribute("src")), 5000);
  expect((await bytesOf(page, large)).equals(sent.bytes)).toBe(true);
  const full = large.getAttribute("src");
  // A pinch reaches the page as WebKit's own events. It never zooms the page.
  const pinch = (type, scale) => {
    const event = Object.assign(new page.window.Event(type, { bubbles: true, cancelable: true }), { scale, clientX: 10, clientY: 10 });
    large.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    return large.style.getPropertyValue("--zoom");
  };
  pinch("gesturestart", 1);
  expect([pinch("gesturechange", 3), pinch("gesturechange", 40), pinch("gesturechange", 0.2)]).toEqual(["3", "8", "1"]);
  page.$(".picture-viewer > button").click();
  await vi.waitFor(() => expect(page.$(".picture-viewer")).toBeNull());
  expect(page.urls.has(full)).toBe(false);
  // The preview of a small picture is the picture. Nothing more is read.
  second.parentElement.click();
  await settled();
  expect(page.$(".picture-viewer p").textContent).toBe("");
  expect(desk.shown.filter(([, preview]) => !preview)).toEqual([["image:sent", false]]);
  page.$(".picture-viewer > button").click();

  page.$("#detail nav button").click();
  await vi.waitFor(() => expect(page.urls.size).toBe(0), 3000);
}, 20_000);

it("reads a picture again after a failure, and never shows the reason’s details", async () => {
  const net = await network(), page = await launch(net);
  illustrate(net.studio);
  net.studio.pictures.set("image:sent", { mediaType: "image/png", bytes: Buffer.alloc(0) });
  await page.thread("same on " + gatewayId);
  const failed = await vi.waitFor(() => {
    const tile = page.$(".picture[data-state=failed]");
    expect(tile).toBeTruthy();
    return tile;
  }, 5000);
  expect(failed.textContent).toBe("Couldn’t load · Try again");
  net.studio.pictures.set("image:sent", { mediaType: "image/png", bytes: noise(500, 4) });
  failed.click();
  await pictured(page, 2);
  expect(page.$(".picture-viewer")).toBeNull();
}, 20_000);

it("keeps its pictures through a lost connection, and reads the missing one when it is back", async () => {
  const net = await network(), page = await launch(net);
  illustrate(net.studio);
  net.studio.pictures.set("image:sent", { mediaType: "image/png", bytes: Buffer.alloc(0) });
  await page.thread("same on " + gatewayId);
  await vi.waitFor(() => expect(page.$(".picture[data-state=failed]")).toBeTruthy(), 5000);
  const [shown] = await pictured(page, 1);
  net.studio.pictures.set("image:sent", { mediaType: "image/png", bytes: noise(500, 4) });
  net.unreachable = true;
  page.drop();
  await vi.waitFor(() => expect(page.$("#detail-status").textContent).toMatch(/^Offline/), 5000);
  expect(await pictured(page, 1)).toEqual([shown]);
  expect(page.$(".picture[data-state=failed]")).toBeTruthy();
  net.unreachable = false;
  // Nobody taps it.
  await vi.waitFor(() => expect(page.$$("#detail-main .picture[data-state=ready] img")).toHaveLength(2), 15_000);
  expect(page.$$("#detail-main .picture[data-state=ready] img")).toContain(shown);
}, 25_000);

it("keeps a picture and its place when the thread changes around it", async () => {
  const net = await network(), page = await launch(net);
  illustrate(net.studio);
  await page.thread("same on " + gatewayId);
  const [first] = await pictured(page, 2);
  const reads = net.studio.shown.length;
  net.studio.messages.get("same").push({ id: "more", role: "assistant", text: "One more thing." });
  net.studio.changed();
  await vi.waitFor(() => expect(page.$("#detail-main").textContent).toContain("One more thing."), 8000);
  expect(await pictured(page, 2)).toContain(first);
  // The former latest answer is drawn again, from the bytes this view holds.
  expect(net.studio.shown).toHaveLength(reads);
}, 20_000);

// One read asks for both, and neither may cost the other.
it.each([["the paired computer", gatewayId], ["a computer behind it", boxId]])("shows the pictures of a running thread on %s, and offers to steer it", async (_name, id) => {
  const net = await network(), desk = id === boxId ? net.box : net.studio;
  illustrate(desk);
  desk.running = true;
  const page = await launch(net);
  await page.thread("same on " + id);
  await pictured(page, 2);
  await vi.waitFor(() => expect(page.$("#delivery").hidden).toBe(false), 5000);
}, 20_000);

it.each([["an older computer behind the gateway", { box: 12 }, {}, boxId], ["an older paired computer", {}, { version: 12 }, gatewayId]])(
  "still counts the images of a message on %s", async (_name, versions, options, id) => {
    const net = await network(versions);
    const desk = id === boxId ? net.box : net.studio;
    illustrate(desk);
    desk.running = true;
    const page = await launch(net, options);
    await page.thread("same on " + id);
    await vi.waitFor(() => expect(page.$("article.user")?.textContent).toContain("1 image"), 5000);
    expect(page.$(".picture")).toBeNull();
    expect(page.$("#detail-main").textContent).toContain("The new page · Preview unavailable");
    // It can still take a steer, which it learned to do one version earlier.
    await vi.waitFor(() => expect(page.$("#delivery").hidden).toBe(false), 5000);
  }, 20_000);

/** A turn that has thought, run two tools and answered, and now goes on. */
function atWork(desk, now = Date.now()) {
  const at = now - 90_000;
  desk.running = true;
  desk.messages.set("same", [
    { id: "old", role: "user", text: "Morning", createdAt: at - 26 * 3600_000 },
    { id: "ask", role: "user", text: "Fix the build", createdAt: at },
    { id: "answer", role: "assistant", text: "The lock file is stale.", createdAt: at + 60_000, completedAtMs: at + 60_000, turn: { id: "turn", status: "in_progress", startedAt: at } },
  ]);
  desk.before.set("answer", [
    { type: "reasoning", id: "why", summary: ["Look at the log first"], content: [], startedAtMs: at, completedAtMs: at + 5000 },
    { type: "activity", id: "did", summary: "Ran", details: [
      { id: "one", kind: "command", label: "pnpm build", status: "failed", startedAtMs: at + 5000, completedAtMs: at + 50_000, command: { displayCommand: "pnpm build", output: "ERR_PNPM_OUTDATED_LOCKFILE" } },
      { id: "two", kind: "read", label: "Read pnpm-lock.yaml", status: "completed", startedAtMs: at + 50_000, completedAtMs: at + 51_000 },
    ] },
  ]);
}

// The answer arrives a minute after the question. Exercise both sides of local midnight.
it.each([
  ["the paired computer", gatewayId, new Date(2026, 11, 30, 12).getTime(), ["Yesterday", "Today", undefined]],
  ["a computer behind it", boxId, new Date(2026, 11, 30, 0, 1).getTime(), ["Monday", "Yesterday", "Today"]],
])("shows when a thread on %s was written to, what its turn did, and its text as it is written", async (_name, id, now, days) => {
  const net = await network(), desk = id === boxId ? net.box : net.studio;
  atWork(desk, now);
  const page = await launch(net, { now });
  await page.thread("same on " + id);
  await vi.waitFor(() => expect(page.$("#detail-main .worked button")).toBeTruthy(), 5000);
  const articles = () => page.$$("#detail-main article");
  expect(articles().map(node => node.querySelector(".day")?.textContent.split(" ")[0])).toEqual(days);
  expect(articles().every(node => node.querySelector("time"))).toBe(true);
  // One line until a person asks, and then what each step was.
  const worked = page.$("#detail-main .worked button");
  expect(worked.closest("article")).toBe(articles()[2]);
  expect(worked.textContent).toBe("Worked 51s · 3 steps · 1 failed");
  expect(page.$("#detail-main").textContent).not.toContain("OUTDATED");
  worked.click();
  await vi.waitFor(() => expect(page.$$("#detail-main .worked .steps > li")).toHaveLength(3), 5000);
  expect(page.$("#detail-main .worked").textContent).toContain("ERR_PNPM_OUTDATED_LOCKFILE");
  expect(page.$("#detail-main .worked").textContent).toContain("Look at the log first");
  // Pushed text arrives without reading the thread again.
  const reads = desk.reads;
  desk.emit("turn/started", { turn: { id: "turn" } });
  desk.emit("item/started", { turnId: "turn", item: { id: "hm", type: "reasoning", summary: [], content: [] } });
  desk.emit("item/reasoning/textDelta", { turnId: "turn", itemId: "hm", delta: "Maybe the lock", contentIndex: 0 });
  await vi.waitFor(() => expect(page.$("article.thinking")?.textContent).toContain("Maybe the lock"), 5000);
  desk.emit("item/reasoning/textDelta", { turnId: "turn", itemId: "hm", delta: " is old", contentIndex: 0 });
  await vi.waitFor(() => expect(page.$("article.thinking").textContent).toContain("Maybe the lock is old"), 5000);
  desk.emit("item/completed", { turnId: "turn", item: { id: "hm", type: "reasoning" } });
  for (const delta of ["I will ", "write ", "it again."]) {
    desk.emit("item/agentMessage/delta", { turnId: "turn", itemId: "next", delta });
    await vi.waitFor(() => expect(articles().at(-1).textContent).toContain(delta.trim()), 5000);
  }
  expect(articles().at(-1).textContent).toContain("I will write it again.");
  expect(page.$("article.thinking")).toBeNull();
  expect(desk.reads).toBe(reads);
  // A tool call that starts shows on its own, before history lists the message.
  desk.emit("item/completed", { turnId: "turn", item: { id: "next", type: "agentMessage" } });
  desk.emit("item/started", { turnId: "turn", item: { id: "run", type: "commandExecution", command: "pnpm install" } });
  await vi.waitFor(() => expect(page.$("#detail-main .recent")?.textContent).toContain("pnpm install"), 8000);
  expect(page.$("#detail-main .recent").textContent).toContain("Running");
  expect(articles().filter(node => node.textContent.includes("I will write it again."))).toHaveLength(1);
}, 30_000);

it("lets an answer grow in its place when a steer joins the thread after it", async () => {
  const net = await network();
  atWork(net.studio);
  net.studio.emit("turn/started", { turn: { id: "turn" } });
  net.studio.emit("item/agentMessage/delta", { turnId: "turn", itemId: "next", delta: "I will" });
  net.studio.messages.get("same").push({ id: "next", role: "assistant", text: "I" }, { id: "steer", role: "user", text: "Use pnpm" });
  const page = await launch(net);
  await page.thread("same on " + gatewayId);
  const shown = () => page.$$("#detail-main article").slice(-2).map(node => (node.querySelector(".message-body") ?? node).textContent);
  await vi.waitFor(() => expect(shown()).toEqual(["I will", expect.stringContaining("Use pnpm")]), 5000);
  const reads = net.studio.reads;
  for (const [delta, text] of [[" write", "I will write"], [" it again", "I will write it again"]]) {
    net.studio.emit("item/agentMessage/delta", { turnId: "turn", itemId: "next", delta });
    await vi.waitFor(() => expect(shown()).toEqual([text, expect.stringContaining("Use pnpm")]), 5000);
  }
  // Each push used to read the whole page again.
  await pass(600);
  expect(net.studio.reads).toBe(reads);
}, 20_000);

it("follows a message that began before this phone opened its thread", async () => {
  const net = await network();
  atWork(net.studio);
  // The phone is on another thread while the turn starts to answer.
  net.studio.emit("turn/started", { turn: { id: "turn" } });
  // Without a turn ID the owner still witnessed this item's beginning.
  net.studio.emit("item/started", { item: { id: "next", type: "agentMessage" } });
  net.studio.emit("item/agentMessage/delta", { itemId: "next", delta: "The first half" });
  const page = await launch(net);
  await page.thread("same on " + gatewayId);
  await vi.waitFor(() => expect(page.$("#detail-main").textContent).toContain("The first half"), 5000);
  // Text keeps coming while the page loads again. It may neither stop nor repeat.
  let sent = "The first half";
  const reads = net.studio.reads;
  for (let i = 0; i < 25; i++) {
    const delta = " " + i;
    sent += delta;
    net.studio.emit("item/agentMessage/delta", { itemId: "next", delta });
    // The provider answers slowly, and pushes arrive before it does.
    if (i === 5) {
      net.studio.history = new Promise(done => { setTimeout(done, 700); });
      net.studio.changed();
    }
    // So does a person who refreshes, and there the old feed stays open.
    if (i === 15) {
      net.studio.history = new Promise(done => { setTimeout(done, 700); });
      page.$("#refresh").click();
    }
    await pass(60);
  }
  await vi.waitFor(() => expect(page.$$("#detail-main article").at(-1).querySelector(".message-body").textContent).toBe(sent), 5000);
  expect(net.studio.reads - reads).toBe(2);
}, 30_000);

it.each([gatewayId, boxId])("waits for history for an unannounced answer on %s while another answer grows", async id => {
  const net = await network(), desk = id === boxId ? net.box : net.studio;
  atWork(desk);
  desk.emit("turn/started", { turn: { id: "turn" } });
  const page = await launch(net);
  await page.thread("same on " + id);
  const answers = () => page.$$("#detail-main .message-body").map(node => node.textContent);
  await soon(() => expect(answers()).toContain("The lock file is stale."));
  const before = answers(), reads = desk.reads;
  // The other writer began before the owner attached. Neither fragment proves its prefix.
  const tail = delta => desk.emit("item/agentMessage/delta", { itemId: "other", delta });
  const write = delta => desk.emit("item/agentMessage/delta", { turnId: "turn", itemId: "next", delta });
  tail("ta");
  await pass(600);
  expect(answers()).toEqual(before);
  write("Alpha 🎯 ");
  await pass(600);
  expect(answers()).toEqual([...before, "Alpha 🎯 "]);
  tail("il");
  await pass(600);
  expect(answers()).toEqual([...before, "Alpha 🎯 "]);
  write("Omega");
  await pass(600);
  expect(answers()).toEqual([...before, "Alpha 🎯 Omega"]);
  expect(desk.reads).toBe(reads);
  // Connect invalidates the thread on item completion. Only history supplies the missing prefix.
  desk.emit("item/completed", { item: { id: "other", type: "agentMessage" } });
  desk.messages.get("same").push({ id: "other", role: "assistant", text: "Unseen. tail" });
  desk.changed();
  await soon(() => expect(answers()).toEqual([...before, "Unseen. tail", "Alpha 🎯 Omega"]));
  write("!");
  await pass(600);
  expect(answers()).toEqual([...before, "Unseen. tail", "Alpha 🎯 Omega!"]);
  expect(desk.reads).toBe(reads + 1);
});

it.each([["an older computer behind the gateway", { box: 13 }, {}, boxId], ["an older paired computer", {}, { version: 13 }, gatewayId]])(
  "shows the messages of %s without times or steps", async (_name, versions, options, id) => {
    const net = await network(versions), desk = id === boxId ? net.box : net.studio;
    atWork(desk);
    const page = await launch(net, options);
    await page.thread("same on " + id);
    await vi.waitFor(() => expect(page.$("#detail-main").textContent).toContain("The lock file is stale."), 5000);
    expect(page.$("#detail-main :is(.day, time, .worked, .recent)")).toBeNull();
  }, 20_000);

function chooseFiles(page, box, files) {
  const button = page.$(box + " button.add-files");
  expect(button.hidden).toBe(false);
  expect(button.disabled).toBe(false);
  button.click();
  const picker = page.$(box + ' input[type="file"]');
  Object.defineProperty(picker, "files", { configurable: true, value: files });
  picker.dispatchEvent(new window.Event("change"));
}

it.each([false, true])("stages a restored photo, a file and a second photo through Send (routed=%s)", async routed => {
  const root = await mkdtemp(join(tmpdir(), "phone-file-spec-"));
  vi.stubEnv("PWRAGENT_HOME", root);
  vi.stubEnv("PWRAGENT_PROFILE", "compose");
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(root, { force: true, recursive: true });
  });
  const net = await network({ attachments: true, box: 17 });
  net.scopes = 527n;
  const destination = routed ? net.box : net.studio;
  let page = await launch(net);
  const row = "same on " + destination.id;
  page.paste(await page.thread(row), { files: [png(1)] });
  await page.ready(composer, 1);
  await settled();
  page = await launch(net);
  const editor = await page.thread(row);
  await page.ready(composer, 1);
  const contents = Buffer.alloc(98305, 73);
  chooseFiles(page, composer, [file("proof.txt", "text/plain", contents), png(3)]);
  await page.ready(composer, 3);
  expect(page.shots(composer)[1].textContent).toContain("proof.txt");
  expect(note(page, composer)).toBe("3 attachments");
  expect(destination.stored).toEqual([]);
  page.type(editor, "Please read all three");
  page.$("#send").click();
  page.$("#send").click();
  await vi.waitFor(() => expect(destination.turns).toHaveLength(1), 5000);
  await said(page, "Sent");
  expect(destination.turns[0].images).toEqual([1, 3]);
  expect(destination.input.map(item => item.type)).toEqual(["text", "localImage", "localFile", "localImage"]);
  expect(destination.input[2].path.startsWith(root)).toBe(true);
  expect(readFileSync(destination.input[2].path).equals(contents)).toBe(true);
  expect(page.shots(composer)).toHaveLength(0);
  expect(puts()).toBe(0);
  expect((routed ? net.studio : net.box).turns).toHaveLength(0);
});

it.each([[16, 527n], [17, 15n]])("hides the file picker if owner v%s or phone grant %s cannot stage files", async (version, scopes) => {
  const net = await network({ box: version, attachments: true });
  net.scopes = scopes;
  const page = await launch(net);
  await page.thread("same on " + boxId);
  expect(page.$("#composer button.add-files").hidden).toBe(true);
  expect(page.$("#photos").hidden).toBe(false);
});

it.each([false, true])("phone terminal belongs to one foreground attachment through a real route (routed %s)", async routed => {
  const net = await network({ box: 17, shells: true });
  net.scopes = 79n;
  const page = await launch(net);
  const { $, window } = page;
  const command = net.terminals[Number(routed)];
  const untouched = net.terminals[Number(!routed)];
  const composer = await page.thread("same on " + (routed ? boxId : gatewayId));
  page.type(composer, "draft stays here");
  expect($("#thread-terminal").hidden).toBe(false);
  $("#thread-terminal").click();
  await vi.waitFor(() => expect($(".shell-new")?.disabled).toBe(false), 4000);
  expect(command.processes).toHaveLength(0);
  $(".shell-new").click();
  await vi.waitFor(() => expect($(".shell-keyboard")?.disabled).toBe(false), 4000);
  const child = command.processes[0];
  const input = $(".shell-keyboard");
  const key = value => input.dispatchEvent(new window.KeyboardEvent("keydown", { key: value, cancelable: true }));
  input.focus();
  input.value += "pwd";
  input.dispatchEvent(new window.InputEvent("input", { inputType: "insertText" }));
  key("Enter");
  $(".shell-keys [aria-label=Ctrl-C]").click();
  await vi.waitFor(() => expect(child.pty.write.mock.calls).toEqual([["pwd"], ["\r"], ["\x03"]]));
  child.output("\x1b[31mhello\x1b[0m 💡\x1b[6n");
  await vi.waitFor(() => expect($(".shell-output").textContent).toContain("hello 💡"), 4000);
  expect($(".shell-output span[style*='color']")).toBeTruthy();
  expect(child.pty.write).toHaveBeenCalledTimes(3);
  const display = $(".shell-output");
  Object.defineProperties(display, { clientWidth: { value: 640 }, clientHeight: { value: 540 } });
  window.dispatchEvent(new window.Event("resize"));
  await vi.waitFor(() => expect(child.pty.resize).toHaveBeenCalledWith(80, 30));
  const hide = hidden => {
    Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
    document.dispatchEvent(new window.Event("visibilitychange"));
  };
  hide(true);
  await pass(300);
  expect($(".shell-output")).toBeNull();
  child.output("background");
  key("Enter");
  hide(false);
  await vi.waitFor(() => expect($(".shell-output")?.textContent).toContain("background"), 4000);
  await vi.waitFor(() => expect($(".shell-keyboard")?.disabled).toBe(false));
  expect(child.pty.write).toHaveBeenCalledTimes(3);
  expect(command.processes).toHaveLength(1);
  $(".shell-end").click();
  expect(child.pty.kill).not.toHaveBeenCalled();
  expect($(".shell-live").hasAttribute("inert")).toBe(true);
  $(".shell-cancel").click();
  expect($(".shell-live").hasAttribute("inert")).toBe(false);
  $(".shell-done").click();
  await vi.waitFor(() => expect($(".shell-sheet")).toBeNull());
  expect(composer.value).toBe("draft stays here");
  expect(command.history.save).not.toHaveBeenCalled();
  expect(untouched.processes).toHaveLength(0);
  expect(command.notifications).not.toHaveBeenCalled();
});

it.each([[17, 15n, gatewayId], [17, 15n, boxId], [16, 79n, boxId]])(
  "phone terminal requires owner support and a separate pairing grant (%i, %s, %s)", async (version, scopes, owner) => {
    const net = await network({ box: version, shells: true });
    net.scopes = scopes;
    const page = await launch(net);
    await page.thread("same on " + owner);
    expect(page.$("#thread-terminal").hidden).toBe(true);
    expect(net.terminals.flatMap(host => host.processes)).toEqual([]);
  },
);

it.each([false, true])("phone terminal reclaims only the chosen process and clears the pane on revocation (routed %s)", async routed => {
  const net = await network({ box: 17, shells: true });
  net.scopes = 79n;
  const page = await launch(net);
  const { $, window } = page;
  await page.thread("same on " + (routed ? boxId : gatewayId));
  $("#thread-terminal").click();
  const host = net.terminals[Number(routed)];
  await vi.waitFor(() => expect($(".shell-new")).toBeTruthy());
  const start = $(".shell-new");
  start.click();
  start.click();
  await vi.waitFor(() => expect($(".shell-keyboard")?.disabled).toBe(false), 5000);
  const child = host.processes[0];
  const stale = $(".shell-keyboard");
  child.output("retained once");
  await vi.waitFor(() => expect($(".shell-output").textContent).toContain("retained once"));
  page.drop();
  await pass(2000);
  await vi.waitFor(() => expect($(".shell-keyboard")?.disabled).toBe(false), 5000);
  expect($(".shell-keyboard")).not.toBe(stale);
  await vi.waitFor(() => expect($(".shell-output").textContent.split("retained once")).toHaveLength(2));
  expect(host.processes).toHaveLength(1);
  const active = $(".shell-keyboard");
  page.type(stale, "stale");
  page.paste(active, { text: "command 1\ncommand 2" });
  page.type(active, "valid");
  await vi.waitFor(() => expect(child.pty.write.mock.calls).toEqual([["valid"]]));
  net.scopes = 15n;
  page.refresh();
  await vi.waitFor(() => expect($(".shell-sheet")).toBeNull());
  expect($("#thread-terminal").hidden).toBe(true);
  active.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter" }));
  await pass(500);
  expect(child.pty.write.mock.calls).toEqual([["valid"]]);
  expect($("footer").hidden).toBe(false);
});

it("phone terminal closes a live shell only after confirmation and never resubmits that close", async () => {
  const net = await network({ box: 17, shells: true });
  net.scopes = 79n;
  const page = await launch(net);
  const { $ } = page;
  await page.thread("same on " + boxId);
  $("#thread-terminal").click();
  await vi.waitFor(() => expect($(".shell-new")).toBeTruthy());
  $(".shell-new").click();
  await vi.waitFor(() => expect($(".shell-keyboard")?.disabled).toBe(false), 4000);
  const host = net.terminals[1];
  const close = vi.spyOn(host.service, "close");
  $(".shell-end").click();
  expect($(".shell-confirm").hidden).toBe(false);
  expect($(".shell-live").hasAttribute("inert")).toBe(true);
  expect(close).not.toHaveBeenCalled();
  const end = $(".shell-terminate");
  end.click();
  expect($(".shell-confirm").hidden).toBe(true);
  end.click();
  await vi.waitFor(() => expect($(".shell-new")).toBeTruthy(), 4000);
  expect(close).toHaveBeenCalledTimes(1);
  expect(close.mock.calls[0][1].retainHistory).toBe(false);
  expect($(".shell-session")).toBeNull();
  expect(host.history.save).not.toHaveBeenCalled();
});

async function workspacePage(routed, options = {}) {
  const net = await network({ box: 17, git: true, ...options });
  net.scopes = 23n;
  const [owner, other] = routed ? [net.owners[0], net.gateway] : [net.gateway, net.owners[0]];
  const root = owner.profile.root;
  const path = join(root, "checkout");
  const file = join(path, "readme");
  const cmd = (...args) => runIsolatedGit(path, args);
  await runIsolatedGit(root, ["init", "--template=", "-b", "work", path]);
  await cmd("config", "user.name", "Test owner");
  await cmd("config", "user.email", "owner@example.invalid");
  await writeFile(file, "base\n");
  await cmd("add", "readme");
  await cmd("commit", "-m", "base");
  await writeFile(file, "private-change <script> me\n");
  const pr = { url: "https://github.com/demo/repo/pull/9", title: "Fix navigation" };
  const inspect = vi.fn(async () => ({ path, prs: [pr], morePulls: false }));
  const unrelated = vi.fn();
  Object.assign(owner.registry, { readViewerWorkspace: inspect });
  Object.assign(other.registry, { readViewerWorkspace: unrelated });
  const run = vi.spyOn(gitRunner, "runGitCommand");
  onTestFinished(() => run.mockRestore());
  const page = await launch(net);
  const composer = await page.thread("same on " + (routed ? boxId : gatewayId));
  const starts = () => run.mock.calls.filter(([cwd, args]) => cwd === path && args.includes("status")).length;
  const patches = () => run.mock.calls.filter(([cwd, args]) => cwd === path && args.includes("diff")).length;
  return { net, page, composer, starts, patches, owner, other, path, file, inspect, unrelated };
}

it.each([false, true])("phone Git paints only a selected workspace and explicitly requested diff (routed %s)", async routed => {
  const { page, composer, owner, other, file, path, unrelated, net, starts, patches } = await workspacePage(routed);
  const { $, window } = page;
  page.type(composer, "my local draft");
  expect($("#thread-git")?.hidden).toBe(false);
  expect($("#thread-terminal").hidden).toBe(true);
  expect(starts()).toBe(0);
  $("#thread-git").click();
  await vi.waitFor(() => expect($(".git-branch")?.textContent).toBe("work"), 4000);
  expect($(".git-counts").textContent).toContain("Unstaged1");
  expect($(".git-review").textContent).toContain("#9 Fix navigation");
  expect([starts(), patches()]).toEqual([1, 0]);
  $(".git-show").click();
  await vi.waitFor(() => expect($(".git-patch")?.textContent).toContain("+private-change <script> me"), 4000);
  expect($(".git-patch script")).toBeNull();
  expect($(".git-sheet").textContent).not.toContain(path);
  other.changedWorkspace(path);
  owner.changedWorkspace(path + "-outside");
  await pass(200);
  expect([starts(), patches()]).toEqual([2, 1]);
  await writeFile(file, "edited again\n");
  for (let n = 0; n < 8; n++) owner.changedWorkspace(path);
  await vi.waitFor(() => expect($(".git-patch")).toBeNull());
  await vi.waitFor(() => expect($(".git-branch")?.textContent).toBe("work"), 4000);
  expect([starts(), patches()]).toEqual([3, 1]);
  $(".git-show").click();
  await vi.waitFor(() => expect($(".git-patch")?.textContent).toContain("+edited again"), 4000);
  const hide = hidden => {
    Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
    document.dispatchEvent(new window.Event("visibilitychange"));
  };
  hide(true);
  await pass(250);
  expect($(".git-patch")).toBeNull();
  expect($(".git-review")).toBeNull();
  owner.changedWorkspace(path);
  await pass(250);
  expect([starts(), patches()]).toEqual([4, 2]);
  hide(false);
  await vi.waitFor(() => expect($(".git-branch")?.textContent).toBe("work"), 4000);
  expect($(".git-patch")).toBeNull();
  $(".git-done").click();
  await pass(250);
  expect($(".git-sheet")).toBeNull();
  expect(document.activeElement).toBe($("#thread-git"));
  owner.changedWorkspace(path);
  await pass(250);
  expect([starts(), patches()]).toEqual([5, 2]);
  expect(unrelated).not.toHaveBeenCalled();
  expect(composer.value).toBe("my local draft");
  expect([...net.keychain.values()].join(" ")).not.toContain("private-change");
});

it.each([false, true])("phone Git drops a lost link and erases all rows at grant removal (routed %s)", async routed => {
  const { page, net, patches, owner, path, starts } = await workspacePage(routed);
  const { $ } = page;
  $("#thread-git").click();
  await vi.waitFor(() => expect($(".git-branch")).toBeTruthy(), 4000);
  $(".git-show").click();
  await vi.waitFor(() => expect($(".git-patch")).toBeTruthy(), 4000);
  page.drop();
  await pass(2000);
  await vi.waitFor(() => expect($(".git-branch")?.textContent).toBe("work"), 4000);
  expect($(".git-patch")).toBeNull();
  const stale = $(".git-show");
  net.scopes = 7n;
  page.refresh();
  await vi.waitFor(() => expect($(".git-sheet")).toBeNull());
  expect($("#thread-git").hidden).toBe(true);
  const count = starts();
  stale.click();
  owner.changedWorkspace(path);
  await pass(500);
  expect(starts()).toBe(count);
  expect(patches()).toBe(1);
});

it.each([[16, 23n, true], [17, 7n, true], [17, 23n, false]])(
  "phone Git requires version, device and owner coverage (%i, %s, %s)", async (box, scopes, git) => {
    const net = await network({ box, git });
    net.scopes = scopes;
    const page = await launch(net);
    await page.thread("same on " + boxId);
    expect(page.$("#thread-git")?.hidden).toBe(true);
  },
);

it("uses one gateway connection across A–B–A, including identical thread ids and a hidden edit", async () => {
  const net = await network();
  const write = (desk, text) => desk.messages.set("same", [{ id: "answer", role: "assistant", text }]);
  write(net.studio, "Studio before");
  write(net.box, "Other desk");
  const page = await launch(net);
  const open = async (owner, message) => {
    await page.thread("same on " + owner);
    await vi.waitFor(() => expect(page.$$("#detail-main .message-body").map(el => el.textContent)).toEqual([message]), 5000);
  };
  await open(gatewayId, "Studio before");
  page.$("#back").click();
  await open(boxId, "Other desk");
  write(net.studio, "Changed off screen");
  page.$("#back").click();
  await open(gatewayId, "Changed off screen");
  expect(page.dials()).toBe(1);
}, 20000);
