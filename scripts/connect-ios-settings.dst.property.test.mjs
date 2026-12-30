import { readFileSync } from "node:fs";
import fc from "fast-check";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dstRunCount } from "../apps/desktop/src/main/__tests__/helpers/dst-kit";
import { tuple } from "../packages/federation/relay/viewer";
import { savedStore } from "./ios-saved-fixture.mjs";

// The real page over an iPhone and a network that answer in any order. Every
// bridge call, sign-in, socket and handshake waits for the scheduler.
const openViewer = vi.hoisted(() => vi.fn());
vi.mock("../packages/federation/relay/viewer", async load => ({ ...await load(), openViewer }));

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const computers = ["Studio", "Mini"].map((label, i) => ({ id: id(i + 1), label, hostname: label.toLowerCase() + ".example.com", team: "example.cloudflareaccess.com",
  key: "Key".padEnd(43, "K"), device: ("Phone" + i).padEnd(43, "P"), protocol: 3, provisioned: true }));
const [studio, mini] = computers;

let dom;
function teardown() {
  dom?.window.close();
  dom = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
}
beforeEach(() => { vi.resetModules(); });
afterEach(teardown);

/** The Keychain and the sockets by the rules of PwrAgent.swift and Access.swift. */
function iphone(scheduler) {
  const items = new Map([["hosts", JSON.stringify(computers)]]);
  for (const { id: slot, device } of computers) {
    items.set("sign." + slot, device);
    items.set("access." + slot, "grant");
    items.set("local." + slot, JSON.stringify({ device, watched: [], drafts: [[JSON.stringify([slot, "codex", "1"]), "A draft"]] }));
  }
  // Two threads read on Studio itself, one through it, and one on Mini.
  const store = savedStore();
  for (const [host, through, key] of [[studio, "", "1"], [studio, "", "2"], [studio, "." + id(30), "3"], [mini, "", "4"]]) {
    store.handle({ saved: "put", pairing: host.id + "." + host.device + through, key,
      data: JSON.stringify({ meta: "{}", at: Date.now(), replace: true, remove: [], rows: [[0, "m", "{}"]] }) });
  }
  const threads = slot => [...store.copies.values()].filter(({ pairing, key }) => pairing.startsWith(slot) && key !== "list" && pairing !== "app").length;
  const world = { store, threads, items, sockets: new Map(), generation: new Map(), sessions: new Map(), ended: new Set(), up: true, signIn: "ready", name: "Studio", preferences: "{}", busy: 0 };
  const wait = label => scheduler.schedule(Promise.resolve(), label);
  const kill = slot => {
    world.generation.set(slot, (world.generation.get(slot) ?? 0) + 1);
    for (const socket of [...world.sockets.values()]) if (socket.slot === slot) end(socket);
  };
  const end = socket => {
    world.sockets.delete(socket.id);
    socket.dead = true;
    socket.lost?.();
  };
  async function open({ slot, id: socketId, interactive }) {
    const version = world.generation.get(slot) ?? 0;
    const current = () => { if ((world.generation.get(slot) ?? 0) !== version) throw new Error("access:cancelled"); };
    const socket = { id: socketId, slot };
    world.sockets.set(socketId, socket);
    try {
      // Cloudflare ended the sign-in. Swift learns that when it asks for a new token.
      if (items.has("access." + slot) && world.ended.has(slot)) {
        await wait("refresh token");
        current();
        items.delete("access." + slot);
      }
      if (!items.has("access." + slot)) {
        if (interactive !== "yes") { world.sockets.delete(socketId); return "sign-in"; }
        const answer = world.signIn;
        await wait("sign-in page");
        current();
        if (answer !== "ready") throw new Error(answer);
        items.set("access." + slot, "grant");
        world.ended.delete(slot);
      }
      await wait("open socket");
      current();
      if (!world.up) throw new Error("access:http-530");
      if (socket.dead) throw new Error("access:unreachable");
      return "ready";
    } catch (error) { world.sockets.delete(socketId); throw error; }
  }
  function run(message) {
    const { action, slot, data } = message;
    if (message.saved) return store.handle(message);
    switch (action) {
      case "read": return items.get(slot) ?? "";
      case "write": items.set(slot, data); return "";
      case "readLocal": return items.get("local." + slot) ?? "";
      case "writeLocal": items.set("local." + slot, data); return "";
      case "public":
        if (!items.has("sign." + slot)) items.set("sign." + slot, "Another".padEnd(43, "Z"));
        return items.get("sign." + slot);
      case "accessStatus": return JSON.stringify({ saved: items.has("access." + slot) });
      case "signOut": kill(slot); items.delete("access." + slot); return "";
      case "forget": kill(slot); store.handle({ saved: "forget", slot }); for (const key of ["local.", "access.", "sign.", ""]) items.delete(key + slot); return "";
      case "writePreferences": world.preferences = data; return "";
      case "close": { const socket = world.sockets.get(message.id); if (socket) end(socket); return ""; }
      case "open": return open(message);
      default: return "";
    }
  }
  // WebKit delivers messages in order. Only a socket's own work overtakes another call.
  let line = Promise.resolve();
  world.native = message => {
    world.busy++;
    const turn = line.then(() => wait(message.action));
    line = turn;
    return turn.then(() => run(message)).finally(() => { world.busy--; });
  };
  world.lose = slot => { for (const socket of [...world.sockets.values()]) if (socket.slot === slot) end(socket); };
  world.wait = wait;
  return world;
}

async function replay(steps, scheduler) {
  vi.resetModules();
  dom = new JSDOM(readFileSync(new URL("../apps/ios/Web/index.html", import.meta.url), "utf8"), { pretendToBeVisual: true });
  const { window } = dom;
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() { this.open = false; this.dispatchEvent(new window.Event("close")); };
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], now: new Date(2026, 11, 26, 14, 0) });
  const world = iphone(scheduler), { items, sessions } = world, problems = [];
  window.webkit = { messageHandlers: { phone: { postMessage: message => world.native(message) } } };
  window.phoneApp = { version: "0.1.0", build: "7", system: "26.2", preferences: "{}" };
  openViewer.mockImplementation(async (host, { socket }, signal, _changed, disconnected) => {
    const mine = [...world.sockets.values()].findLast(({ slot }) => slot === host.id);
    world.busy++;
    try { await world.wait("handshake"); } finally { world.busy--; }
    if (!mine || mine.dead || signal.aborted) throw new Error("Could not authenticate computer");
    if (sessions.has(host.id)) problems.push("two sessions with " + host.label);
    const session = {}, finish = () => {
      if (sessions.get(host.id) !== session) return;
      sessions.delete(host.id);
      if (!signal.aborted) disconnected();
    };
    sessions.set(host.id, session);
    mine.lost = finish;
    socket.addEventListener("close", finish);
    signal.addEventListener("abort", finish);
    return { navigation: 5, todos: 0, scopes: 15, connect: 12, dashboard: true, actions: true, routing: true, images: true, launch: true, inbox: false, steer: true,
      checkLiveness() {}, closeDashboard() {}, focusThread() {}, followThread() {}, followText() {}, close: () => socket.close(), followDashboard: (_cursor, listener) => listener.ready(),
      async read() {
        world.busy++;
        try { await world.wait("read"); } finally { world.busy--; }
        if (sessions.get(host.id) !== session) throw new Error("Disconnected");
        const local = id(9 + Number(host.id.at(-1)));
        return new Map([[2, new Uint8Array(32)], [3, tuple(1, 1)], [6, []],
          [10, tuple([tuple(local, "included")], 90, local, host === mini || host.label === "Mini" ? "Mini" : world.name)]]);
      } };
  });
  const flush = async () => { for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(0); };
  const $ = selector => document.querySelector(selector), rows = () => [...document.querySelectorAll("#detail-main .set-row")];
  const row = label => rows().find(node => (node.querySelector(".set-label") ?? node).textContent === label);
  const value = label => row(label)?.querySelector(".set-value")?.textContent;
  // A computer can have been renamed since.
  const listing = label => rows().find(node => node.querySelector(".set-label")?.textContent.startsWith(label));
  const shown = () => $("#detail").hidden ? undefined : $("#detail-title").textContent;
  /** What may never be on the screen, however briefly. */
  const honest = label => {
    const state = $(".set-state")?.textContent, host = computers.find(({ label }) => shown()?.startsWith(label));
    if (!host || !state) return;
    if (state === "Connected" && !sessions.has(host.id)) problems.push(label + ": Connected without a session");
    if (state === "Connected" && value("Sign-in") === "Not signed in") problems.push(label + ": Connected and Not signed in");
    if (row("Sign in") && row("Sign out")) problems.push(label + ": both ways");
  };
  async function drain(label) {
    for (let quiet = 0, i = 0; quiet < 3; i++) {
      if (i > 800) throw new Error("Never quiet after " + label);
      quiet = scheduler.count() ? 0 : quiet + 1;
      if (scheduler.count()) await scheduler.waitOne();
      await flush();
      honest(label);
    }
  }
  /** Nothing is on its way, so the page and the iPhone must agree. */
  function agree(label) {
    const hosts = JSON.parse(items.get("hosts")).map(({ id }) => id), found = [...problems];
    const left = [...items.keys()].filter(key => key !== "hosts" && !hosts.some(host => key.endsWith(host)));
    if (left.length) found.push("left in the Keychain: " + left);
    const host = computers.find(({ label }) => shown()?.startsWith(label));
    if (host && $(".set-state")) {
      const saved = items.has("access." + host.id), says = value("Sign-in");
      if (saved !== ["Signed in", "Saved"].includes(says)) found.push("sign-in is " + saved + " and the page says " + says);
      if (($(".set-state").textContent === "Connected") !== sessions.has(host.id)) found.push("page says " + $(".set-state").textContent);
    }
    if (shown() === "Settings") {
      const listed = computers.filter(({ label }) => listing(label)).map(({ id }) => id);
      if (String(listed) !== String(hosts)) found.push("lists " + listed.length + " of " + hosts.length);
      const count = world.threads(""), says = value("On this iPhone");
      if (says !== undefined && Number(/^(No|\d+) threads? · /.exec(says)?.[1].replace("No", "0")) !== count) found.push("keeps " + count + " threads and says " + says);
    }
    for (const { id, label } of computers) if (!hosts.includes(id) && world.threads(id)) found.push("still keeps threads of " + label);
    expect({ label, found }).toEqual({ label, found: [] });
  }

  await import("../apps/ios/client");
  await drain("start");
  const settings = async () => { if ($("#detail").hidden) { $("#settings")?.click(); await flush(); } };
  const page = async () => { await settings(); if (shown() === "Settings") { listing("Studio")?.click(); await flush(); } };
  await page();
  for (const [index, { kind, n = 1 }] of steps.entries()) {
    const label = index + ": " + kind;
    // Nobody taps in an app that is not on the screen.
    if (document.hidden && ["Sign in", "Sign out", "reconnect", "forget", "back", "page", "list", "text", "clear"].includes(kind)) continue;
    if (kind === "answer") for (let i = 0; i < n && scheduler.count(); i++) { await scheduler.waitOne(); await flush(); honest(label); }
    if (kind === "wait") await vi.advanceTimersByTimeAsync(n);
    if (kind === "settle") { await drain(label); agree(label); }
    if (kind === "drop") world.lose(studio.id);
    if (kind === "expire") { world.ended.add(studio.id); world.lose(studio.id); }
    if (kind === "rename") { world.name = "Studio " + index; }
    if (kind === "down") { world.up = false; world.lose(studio.id); }
    if (kind === "up") world.up = true;
    if (kind === "cancelled") world.signIn = "access:cancelled";
    if (kind === "allowed") world.signIn = "ready";
    if (kind === "Sign in" || kind === "Sign out") row(kind)?.click();
    if (kind === "reconnect") (row("Reconnect") ?? row("Try now"))?.click();
    if (kind === "forget") { row("Forget this computer…")?.click(); rows().find(node => node.textContent.startsWith("Forget Studio"))?.click(); }
    if (kind === "back") $("#back").click();
    if (kind === "page") await page();
    if (kind === "list") { if (![undefined, "Settings"].includes(shown())) $("#back").click(); await settings(); }
    if (kind === "clear" && shown() === "Settings") { row("Delete saved threads…")?.click(); row("Delete saved threads")?.click(); }
    if (kind === "text" && shown() === "Settings") {
      const select = row("Text size").querySelector("select");
      select.value = ["small", "large", "largest"][index % 3];
      select.dispatchEvent(new window.Event("change"));
    }
    if (kind === "hide" || kind === "show") {
      Object.defineProperty(document, "hidden", { configurable: true, value: kind === "hide" });
      document.dispatchEvent(new window.Event("visibilitychange"));
    }
    await flush();
    honest(label);
  }
  // Everything works again. A person comes back and waits.
  world.up = true;
  if (document.hidden) {
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    document.dispatchEvent(new window.Event("visibilitychange"));
  }
  for (let i = 0; i < 4; i++) { await drain("end"); await vi.advanceTimersByTimeAsync(40000); }
  await drain("end");
  agree("end");
  await settings();
  await drain("end");
  for (const { id, label } of JSON.parse(items.get("hosts"))) {
    expect([label, sessions.has(id)]).toEqual([label, items.has("access." + id)]);
  }
  if (shown() !== "Settings") { $("#back").click(); await vi.advanceTimersByTimeAsync(400); await settings(); }
  await drain("end");
  agree("end list");
  const size = row("Text size").querySelector("select").value;
  expect(JSON.parse(world.preferences).text ?? "system").toBe(size);
  teardown();
}

/** Answers come in the order they were asked for. */
function inOrder() {
  const waiting = [];
  return {
    schedule: () => new Promise(done => { waiting.push(done); }),
    count: () => waiting.length,
    waitOne: async () => { waiting.shift()?.(); },
  };
}
const steps = (...kinds) => kinds.map(kind => typeof kind === "string" ? { kind } : kind);
const answer = n => ({ kind: "answer", n }), wait = n => ({ kind: "wait", n });
// The link dropped, and the first retry has found the sign-in gone.
const signedOut = steps("settle", "expire", wait(6000), "settle");

// Found by the property below. Each needs a pause between two answers.
it.each([
  ["locks the iPhone before the shorter list is saved, and does not get the computer back", steps("settle", "forget", "hide", "show", "settle")],
  ["loses the link while its keys are being deleted, and does not get a new key", steps("settle", "forget", "drop", answer(1), wait(6000), "settle")],
  ["signs in, and never reads Not signed in beside Connected", [...signedOut, ...steps("Sign in", "settle")]],
  ["signs in while the computer is out of reach", [...signedOut, ...steps("down", "Sign in", "settle", "up", wait(40000), "settle")]],
  ["deletes the saved threads while their size is still being read", steps("settle", "list", "clear", "settle")],
  ["counts what is left after a computer was forgotten", steps("settle", "forget", "settle")],
  ["signs out while it connects", steps("settle", "drop", "reconnect", answer(2), "Sign out", "settle")],
])("%s", (_name, given) => replay(given, inOrder()));

const step = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("answer"), n: fc.integer({ min: 1, max: 6 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("wait"), n: fc.constantFrom(10, 700, 1500, 6000, 40000) }) },
  { weight: 9, arbitrary: fc.record({ kind: fc.constantFrom("drop", "expire", "rename", "down", "up", "cancelled", "allowed", "Sign in", "Sign out", "reconnect", "back", "page", "list", "text", "clear", "hide", "show", "settle") }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("forget") }) },
).map(one => [one]);
// What rarely lines up by chance: a sign-in that ended, seen and acted on.
const run = fc.constantFrom(signedOut, steps("down", "Sign in"), steps("cancelled", "Sign in"), steps("allowed", "Sign in"), steps("drop", "forget"),
  steps("list", "clear"), steps("list", answer(1), "clear", answer(1), "back", "list"));

it("DST: Settings and the iPhone agree in any order of answers", async () => {
  const story = fc.array(fc.oneof({ weight: 5, arbitrary: step }, { weight: 1, arbitrary: run }), { minLength: 2, maxLength: 18, size: "max" });
  await fc.assert(fc.asyncProperty(story, fc.scheduler(), async (given, scheduler) => {
    try { await replay(given.flat(), scheduler); } finally { teardown(); }
  }), { numRuns: dstRunCount(3), ...(process.env.MBT_SEED && { seed: Number(process.env.MBT_SEED) }) });
}, process.env.MBT_RUNS ? 300_000 : undefined);
