import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { openViewer, tuple } from "../packages/federation/relay/viewer";
import { savedStore } from "./ios-saved-fixture.mjs";
import { turnReceipt } from "./ios-turn-fixture.mjs";

vi.mock("../packages/federation/relay/viewer", async importOriginal => ({
  ...await importOriginal(), openViewer: vi.fn(),
}));

// The whole page, its two ways to a computer and its receipts, with a network
// that fails like a phone's. Real: client.ts, PhoneSocket, the carrier race and
// the retry timers. Stand-ins: Swift, the encryption, and the computer.
//
// The rules, for any order of lost routes, dead zones, suspension, revocation
// and lost answers:
// - the computer never gets one reply twice;
// - a revoked iPhone gets nothing, says so, and stops asking;
// - once a way works again, the page is live within a bound, over that way;
// - then each reply that the computer has is settled from its receipt.
const hostId = "00000000-0000-4000-8000-000000000001", phoneKey = "A".repeat(43);
const page = readFileSync(new URL("../apps/ios/Web/index.html", import.meta.url), "utf8");
let dom;

function reset() {
  dom?.window.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.clearAllMocks();
  vi.restoreAllMocks();
}
afterEach(reset);

const to64 = value => Buffer.from(JSON.stringify(value)).toString("base64");
const from64 = data => JSON.parse(Buffer.from(data, "base64").toString());
const later = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The computer, and the network between it and Swift. */
class World {
  up = true;
  /** Without a network iOS mostly says so at once. In a dead zone it waits. */
  quick = false;
  cloudflare = "ok";
  relay = "ok";
  revoked = false;
  /** Every link that Swift has. A silent one is dead, and nobody was told. */
  links = new Map();
  opens = [];
  /** What the computer accepted, by request. */
  accepted = [];
  /** Frames that left the computer for a phone it had removed. */
  leaked = 0;
  latency = 40;
  /** How many offers Swift may still make, where a test limits them. One comes back every 72 seconds. */
  offers = Infinity;
  offerAt = 0;

  async open(name, carrier) {
    this.opens.push({ at: Date.now(), carrier });
    const state = () => !this.up ? this.quick ? "offline" : "dead" : carrier === "connect" ? this.relay : this.cloudflare;
    // A dead address says nothing. URLSession then gives up by itself.
    const patience = carrier === "connect" ? 15000 : 20000;
    const link = { carrier, silent: false, open: false, sessions: 0, inbox: [], waiting: undefined, end(error) {
      this.closed ??= error;
      this.open = false;
      this.waiting?.reject(new Error(error));
      this.waiting = undefined;
    } };
    this.links.set(name, link);
    await later(this.latency * 3);
    const now = state();
    if (carrier === "connect" && this.offers !== Infinity) {
      this.offers = Math.min(60, this.offers + (Date.now() - this.offerAt) / 72000);
      this.offerAt = Date.now();
      if (this.offers < 1) throw new Error("access:connect-waiting");
      if (now !== "offline") this.offers--;
    }
    if (now === "expired") return "sign-in";
    if (now === "declined") throw new Error("access:connect-declined");
    if (now === "refused") throw new Error(carrier === "connect" ? "access:connect-failed" : "access:http-530");
    if (now === "offline") throw new Error("access:no-internet");
    if (now === "dead") {
      await later(patience);
      throw new Error("access:timeout");
    }
    if (link.closed) throw new Error("access:cancelled");
    link.open = true;
    return "ready";
  }

  lose(silent) {
    for (const link of this.links.values()) if (link.open) silent ? link.silent = true : link.end("access:unreachable");
  }

  /** One frame from the phone. Swift says "sent" as soon as the system took it. */
  send(link, frame) {
    if (!link?.open) throw new Error("access:unreachable");
    void later(this.latency).then(() => {
      if (link.open && !link.silent && this.up) this.receive(link, frame);
    });
    return "";
  }

  answer(link, frame) {
    if (this.revoked && !frame.challenge) this.leaked++;
    void later(this.latency).then(() => {
      if (!link.open || link.silent || !this.up) return;
      if (link.waiting) {
        link.waiting.resolve(to64(frame));
        link.waiting = undefined;
      } else link.inbox.push(to64(frame));
    });
  }

  receive(link, frame) {
    // It proves who it is before it says anything about this iPhone.
    if (frame.hello) return this.answer(link, { challenge: 1 });
    if (this.revoked) return void later(this.latency).then(() => link.end("access-removed"));
    if (frame.finish) {
      link.sessions++;
      return this.answer(link, { welcome: 1 });
    }
    if (frame.ping) return this.answer(link, { pong: 1 });
    if (frame.dispatch) this.accepted.push({ id: frame.dispatch, text: frame.text, carrier: link.carrier });
    if (frame.dispatch || frame.receipt) {
      const id = frame.dispatch ?? frame.receipt;
      return this.answer(link, { id: frame.id, state: this.accepted.some(one => one.id === id) ? "dispatched" : "none" });
    }
    this.answer(link, { id: frame.id });
  }

  revoke() {
    this.revoked = true;
    for (const link of this.links.values()) if (link.open && !link.silent && this.up) link.end("access-removed");
  }

  next(link) {
    if (!link?.open) throw new Error(link?.closed ?? "access:unreachable");
    if (link.inbox.length) return link.inbox.shift();
    link.waiting = Promise.withResolvers();
    return link.waiting.promise;
  }
}

/** The viewer's promises, without its encryption: deadlines, and a question after silence. */
function viewerOver(world) {
  // A different connection can recover the receipt after the first reply was lost.
  const dispatches = new Map();
  return async (_host, identity, signal, _changed, disconnected) => {
    const { socket } = identity, calls = new Map();
    let count = 0, established = false, stopped = false, probe, quiet, refused;
    const welcome = Promise.withResolvers();
    const stop = () => {
      if (stopped) return;
      stopped = true;
      for (const timer of [opening, probe, quiet]) clearTimeout(timer);
      socket.close();
      for (const call of calls.values()) call.reject(new Error("Computer disconnected"));
      if (!established) welcome.reject(new Error("Could not authenticate computer"));
      else if (!signal.aborted) disconnected(refused);
    };
    const opening = setTimeout(stop, 15000);
    const send = frame => socket.send(Buffer.from(JSON.stringify(frame)));
    const checkLiveness = (ms = 3000) => {
      if (stopped || probe) return;
      probe = setTimeout(stop, ms);
      send({ ping: 1 });
    };
    const listen = () => {
      clearTimeout(quiet);
      quiet = setTimeout(() => checkLiveness(5000), 30000);
    };
    signal.addEventListener("abort", stop, { once: true });
    socket.addEventListener("close", stop);
    socket.addEventListener("message", ({ data }) => {
      const frame = JSON.parse(Buffer.from(data).toString());
      if (stopped) return;
      clearTimeout(probe);
      probe = undefined;
      if (frame.challenge) return send({ finish: 1 });
      if (frame.welcome) {
        established = true;
        clearTimeout(opening);
        welcome.resolve();
      }
      listen();
      calls.get(frame.id)?.resolve(frame);
      calls.delete(frame.id);
    });
    send({ hello: 1 });
    await welcome.promise;
    const call = async (frame, ms) => {
      if (stopped) throw new Error("Computer disconnected");
      const id = ++count, reply = Promise.withResolvers();
      calls.set(id, reply);
      send({ id, ...frame });
      const timer = setTimeout(() => {
        reply.reject(new Error("Computer did not answer"));
        checkLiveness(20000);
      }, ms);
      return reply.promise.finally(() => clearTimeout(timer));
    };
    return {
      scopes: 7, navigation: 5, dashboard: false, checkLiveness, close: stop,
      followThread() {}, followText() {}, closeDashboard() {},
      async read(method, args) {
        if (method === "command.dispatch") {
          const id = args.get(3);
          dispatches.set(id, args);
          const { state } = await call({ dispatch: id, text: world.texts(id) }, 35000);
          return turnReceipt(args, hostId, state);
        }
        if (method === "command.receipt") {
          const id = args.get(3), { state } = await call({ receipt: id }, 35000);
          if (state === "none") throw new Error("Unknown receipt");
          return turnReceipt(dispatches.get(id), hostId, state, id);
        }
        await call({ read: method }, 15000);
        if (method === "thread.history") return tuple([tuple("m", [tuple("m", "assistant", "Hello", "message", 0)])], undefined, undefined, tuple(1, 0));
        if (method !== "collection.read") throw new Error("Not needed here");
        const row = tuple("thread", undefined, undefined, "Thread");
        row.set(17, "codex");
        return new Map([[6, [row]]]);
      },
    };
  };
}

async function start(jitter) {
  reset();
  vi.spyOn(Math, "random").mockReturnValue(jitter);
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) => Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
  dom = new JSDOM(page, { pretendToBeVisual: true });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  // jsdom has no modal top layer.
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() { this.open = false; };
  let hidden = false;
  Object.defineProperty(document, "hidden", { get: () => hidden });
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const world = new World(), store = savedStore(), local = new Map();
  let keychain = "";
  const receipts = () => keychain ? [JSON.parse(keychain)].flat() : [];
  const texts = new Map();
  world.texts = id => texts.get(id);
  const host = { id: hostId, hostname: "test.example.com", label: "Studio", key: phoneKey, team: "team.cloudflareaccess.com", device: phoneKey, protocol: 3, provisioned: true };
  window.webkit = { messageHandlers: { phone: { postMessage: async message => {
    const { action, slot, data, id, connect } = message;
    if (message.saved) return store.handle(message);
    const name = id + (connect ?? "");
    if (id && action === "open") return world.open(name, connect ? "connect" : "cloudflare");
    if (id && action === "send") return world.send(world.links.get(name), from64(data));
    if (id && action === "next") return world.next(world.links.get(name));
    if (id && action === "close") {
      world.links.get(name)?.end("access:cancelled");
      return "";
    }
    if (action === "read") return slot === "hosts" ? JSON.stringify([host]) : keychain;
    if (action === "write" && slot === hostId) {
      keychain = data;
      for (const one of receipts()) texts.set(one.id, one.text);
    }
    if (action === "readLocal") return local.get(slot) ?? "";
    if (action === "writeLocal") local.set(slot, data);
    if (action === "public") return phoneKey;
    return "";
  } } } };
  openViewer.mockImplementation(viewerOver(world));
  await import("../apps/ios/client");
  const tick = ms => vi.advanceTimersByTimeAsync(ms);
  await tick(3000);
  document.querySelector("#main .thread").click();
  await tick(3000);
  const show = async value => {
    if (hidden === !value) return;
    hidden = !value;
    // iOS ends the app's connections soon after it leaves the screen.
    if (hidden) world.lose(false);
    document.dispatchEvent(new window.Event("visibilitychange"));
  };
  return { world, tick, show, receipts, changed: () => window.dispatchEvent(new window.Event("pwragent-network-change")) };
}

const editor = () => document.querySelector("footer textarea");
const sendButton = () => document.getElementById("send");
/** Live, by what the person sees: a reply could leave now, or waits only for an earlier one. */
const link = () => document.getElementById("detail-status").textContent;

const command = fc.oneof(
  { weight: 5, arbitrary: fc.constant({ op: "send" }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("network"), up: fc.boolean(), quick: fc.boolean(), silent: fc.boolean(), told: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("cloudflare"), state: fc.constantFrom("ok", "expired", "dead", "refused"), lose: fc.constantFrom("no", "silent", "closed") }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("relay"), state: fc.constantFrom("ok", "dead", "refused", "declined"), lose: fc.constantFrom("no", "silent", "closed") }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("show"), show: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant("wait"), ms: fc.constantFrom(20, 60, 100, 700, 3000, 12000, 45000) }) },
);

async function replay({ commands, revoke, heal, jitter = 0.5 }) {
  const { world, tick, show, receipts, changed } = await start(jitter);
  let typed = 0;
  const once = step => {
    const ids = world.accepted.map(({ id }) => id), texts = world.accepted.map(({ text }) => text);
    expect({ step, ids: new Set(ids).size, texts: new Set(texts).size }).toEqual({ step, ids: ids.length, texts: texts.length });
  };
  const lose = (carrier, how) => {
    for (const one of world.links.values()) if (one.open && one.carrier === carrier && how !== "no") how === "silent" ? one.silent = true : one.end("access:unreachable");
  };
  for (const [index, step] of commands.entries()) {
    if (revoke === index) world.revoke();
    if (step.op === "send") {
      const field = editor();
      if (field) {
        if (!field.value) field.value = "Reply " + ++typed;
        field.dispatchEvent(new window.Event("input"));
        if (!sendButton().disabled) sendButton().click();
      }
    } else if (step.op === "network") {
      if (!step.up || !world.up) world.lose(step.silent);
      world.up = step.up;
      world.quick = step.quick;
      if (step.told) changed();
    } else if (step.op === "show") await show(step.show);
    else if (step.op === "wait") await tick(step.ms);
    else {
      world[step.op] = step.state;
      lose(step.op === "relay" ? "connect" : "cloudflare", step.lose);
    }
    await tick(0);
    once(step);
  }

  // One way works again, and maybe nobody says so.
  world.up = true;
  [world.cloudflare, world.relay] = { cloudflare: ["ok", "dead"], relay: ["expired", "ok"], "relay, dead address": ["dead", "ok"], both: ["ok", "ok"] }[heal.way];
  world.lose(heal.silent);
  await show(true);
  // iOS can report a network a moment before it carries anything.
  if (heal.early) {
    world.up = false;
    world.quick = true;
    changed();
    await tick(1500);
    world.up = true;
  } else if (heal.told) changed();
  // Without a word from iOS: the silence, one failed race, and the longest rest.
  const asked = world.opens.length;
  // Only a computer that said no is left alone for longer, up to five minutes.
  const declined = commands.some(({ op, state }) => op === "relay" && state === "declined");
  await tick(declined ? 330000 : heal.told || heal.early ? 15000 : 200000);
  once("healed");
  if (revoke !== undefined && revoke < commands.length) {
    expect(world.leaked).toBe(0);
    if (!document.body.textContent.includes("removed this iPhone")) expect(document.body.textContent).toContain("Access removed");
    const before = world.opens.length;
    await tick(600000);
    expect(world.opens.length).toBe(before);
    return;
  }
  const now = [...world.links.values()].filter(one => one.open && !one.silent && one.sessions);
  const expected = heal.way === "cloudflare" ? "cloudflare" : heal.way === "both" ? undefined : "connect";
  expect({ heal, status: link(), live: now.length >= 2, carriers: [...new Set(now.map(one => one.carrier))].every(one => !expected || one === expected), asked: world.opens.length - asked > 60 })
    .toEqual({ heal, status: link(), live: true, carriers: true, asked: false });
  // What the computer has is settled. What it never got waits for the person.
  const held = receipts().map(({ id }) => id);
  expect(held.filter(id => world.accepted.some(one => one.id === id))).toEqual([]);
  // The next reply can go as soon as nothing is in doubt.
  if (!held.length) {
    const count = world.accepted.length;
    editor().value = "After";
    editor().dispatchEvent(new window.Event("input"));
    sendButton().click();
    await tick(1000);
    expect(world.accepted.length).toBe(count + 1);
    expect(receipts()).toEqual([]);
  }
}

const walk = fc.record({
  commands: fc.array(command, { minLength: 3, maxLength: 14, size: "max" }),
  jitter: fc.constantFrom(0, 0.1, 0.5, 0.99),
  revoke: fc.option(fc.nat({ max: 13 }), { nil: undefined, freq: 3 }),
  heal: fc.record({ way: fc.constantFrom("cloudflare", "relay", "relay, dead address", "both"), silent: fc.boolean(), told: fc.boolean(), early: fc.boolean() }),
});

it("recovers over any working way, delivers each reply once and gives a revoked iPhone nothing", async () => {
  await fc.assert(fc.asyncProperty(walk, replay), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
}, Number(process.env.MBT_TIMEOUT ?? 20000));

// Found by the walk above. A change of network asked only links whose list was
// live, so one that died during its first list waited for its deadlines.
it("starts again when a link dies before its first list has loaded", async () => {
  await replay({ jitter: 0.1, commands: [
    { op: "cloudflare", state: "ok", lose: "closed" }, { op: "wait", ms: 100 }, { op: "wait", ms: 700 }, { op: "wait", ms: 100 },
  ], heal: { way: "cloudflare", silent: true, told: true, early: false } });
});

// Found by the walk above. A try that began in a dead zone waited 20 seconds
// for the old network, whatever iOS said about the new one.
it("starts again on another network, also while a try waits for the last one", async () => {
  await replay({ commands: [
    { op: "network", up: false, quick: false, silent: false, told: false }, { op: "wait", ms: 45000 }, { op: "wait", ms: 45000 },
  ], heal: { way: "cloudflare", silent: false, told: true, early: false } });
});

// The first try after the change is too early. The wait after it must not be
// the long one that an hour in the subway earned.
it("tries again soon when a new network is not ready at once", async () => {
  await replay({ commands: Array(6).fill({ op: "wait", ms: 45000 }).toSpliced(0, 0, { op: "network", up: false, quick: true, silent: false, told: false }),
    heal: { way: "relay", silent: false, told: false, early: true } });
});

// The relay's try ended a moment before the network came. Only the dead
// address was left in that race, and it says nothing for 20 seconds.
it("does not wait for a dead address after the other way had no network", async () => {
  await replay({ jitter: 0.1, commands: [{ op: "send" }], heal: { way: "relay, dead address", silent: false, told: true, early: true } });
});

// A service that refused six times is left alone for two minutes. What it said
// was about the last network.
it("asks the relay at once on another network, whatever it said on the last one", async () => {
  await replay({ commands: [
    { op: "relay", state: "refused", lose: "closed" }, { op: "cloudflare", state: "expired", lose: "closed" },
    ...Array(6).fill({ op: "wait", ms: 45000 }),
  ], heal: { way: "relay", silent: false, told: true, early: false } });
});

// Its Connect presence is back before its phone gateway is, and says no until
// then. The list and the thread both asked for a sign-in, and never tried again.
it("comes back to a computer that refused while it was starting, with nobody touching the app", async () => {
  await replay({ commands: [
    { op: "cloudflare", state: "expired", lose: "closed" }, { op: "relay", state: "declined", lose: "closed" }, { op: "wait", ms: 45000 },
  ], heal: { way: "relay", silent: false, told: false, early: false } });
});

it("opens nothing after the person left the app, and one connection for each view on the return", async () => {
  const { world, tick, show } = await start(0.5);
  world.cloudflare = "expired";
  world.lose(false);
  await tick(5000);
  const before = world.opens.length;
  await show(false);
  await tick(20000);
  expect(world.opens.length).toBe(before);
  await show(true);
  await tick(10000);
  expect(world.opens.slice(before).filter(({ carrier }) => carrier === "connect")).toHaveLength(2);
});

it("does not ask every second while nothing works", async () => {
  const { world, tick } = await start(0.5);
  world.up = false;
  world.quick = true;
  world.lose(false);
  await tick(60000);
  const before = world.opens.length;
  await tick(600000);
  // Two views, two ways, and at most a try and its second one in each half minute.
  expect(world.opens.length - before).toBeLessThan(200);
});

// The service refuses everything for the rest of the hour after 120 offers.
// Swift stops before that, and lets one out now and then.
it("is back within minutes after a ride that used up the offers", async () => {
  const { world, tick, changed } = await start(0.5);
  world.cloudflare = "expired";
  world.offers = 60;
  world.offerAt = Date.now();
  for (let n = 0; n < 60; n++) {
    world.lose(true);
    changed();
    await tick(10000);
  }
  expect(world.offers).toBeLessThan(2);
  await tick(180000);
  expect([...world.links.values()].filter(one => one.open && !one.silent && one.sessions).length).toBeGreaterThanOrEqual(2);
  expect(link()).toContain("Up to date");
});
