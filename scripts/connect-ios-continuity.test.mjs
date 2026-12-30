import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { openViewer } from "../packages/federation/relay/viewer";
import { encodeInboxReply } from "../packages/shared/src/contracts/pwf3-registry";
import { waiting } from "./ios-inbox-fixture.mjs";
import { phoneSound, voiceFleet } from "./ios-voice-fixture.mjs";

vi.mock("../packages/federation/relay/viewer", async original => ({ ...await original(), openViewer: vi.fn() }));

const now = Date.UTC(2026, 11, 30, 12);
const machine = n => ({ id: "00000000-0000-4000-8000-" + String(n).padStart(12, "0"), name: "M" + n });
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
let dom;

afterEach(async () => {
  dom?.window.dispatchEvent(new dom.window.Event("pagehide"));
  if (vi.isFakeTimers()) await tick();
  dom?.window.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  openViewer.mockReset();
});

// One WebKit page, independent pairings and voice services. A new call on a
// different computer cannot answer for the original, even with the same phone.
async function phone(...pairings) {
  const sound = phoneSound();
  vi.stubGlobal("RTCPeerConnection", function() { return sound.platform.peer(); });
  vi.stubGlobal("Audio", function() { return sound.platform.audio(); });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: sound.platform.microphone } });
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) =>
    Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
  dom = new JSDOM(readFileSync(new URL("../apps/ios/Web/index.html", import.meta.url), "utf8"), { pretendToBeVisual: true });
  const { window } = dom;
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() { this.open = false; this.dispatchEvent(new window.Event("close")); };
  vi.useFakeTimers({ now, toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const key = "A".repeat(43);
  const hosts = pairings.map(({ machines: [{ name }] }, index) => ({
    id: machine(100 + index).id, label: name, hostname: name.toLowerCase() + ".example.com", protocol: 3, team: "team.cloudflareaccess.com", key, device: key, provisioned: true,
  }));
  window.webkit = { messageHandlers: { phone: { postMessage: async ({ action, slot, voice }) => {
    if (voice) return sound.platform.native(voice);
    if (action === "read" && slot === "hosts") return JSON.stringify(hosts);
    if (action === "public") return key;
    return action === "open" ? "ready" : "";
  } } } };
  openViewer.mockImplementation((host, ...args) =>
    pairings[hosts.findIndex(saved => saved.id === host.id)].openViewer(host, ...args));
  await import("../apps/ios/client");
  await tick();
  await tick();
  const click = async selector => {
    document.querySelector(selector).click();
    await tick();
  };
  return {
    sound, click,
    async start({ line }) {
      await click("#talk");
      expect(line.call, document.getElementById("voice").textContent).toBeDefined();
      line.tell({ kind: "answer", sdp: "v=0\r\n" }, { kind: "live" });
      await tick();
      expect(sound.live).toBe(1);
      return line.call;
    },
  };
}

it.each(["absent", "lost mid-answer"])("keeps the M4 call and fresh M2 work when paired M5 is %s", async phase => {
  const m2 = machine(2);
  const members = [machine(4), m2];
  if (phase !== "absent") members.push(machine(5));
  const home = voiceFleet(members);
  // The two gateways read the same owner's work, even after a route change.
  const away = voiceFleet([machine(5), m2]);
  away.down = phase === "absent";
  // M5 is paired first. M4 is either the only live host or carries more peers.
  const page = await phone(away, home);
  const call = await page.start(home);
  home.line.tell({ kind: "said", role: "assistant", text: "Still " });
  await tick();
  expect(document.getElementById("voice").textContent).toContain("Still");
  if (!away.down) {
    away.disconnect();
    members.pop();
  }
  await tick();
  await page.click('#voice [data-part="hide"]');
  m2.threads = [{ id: "incoming", title: "New M2 thread", updatedAt: now }];
  m2.items = [waiting("pending", "approval", "M2 needs you", now)];
  home.change(m2);
  await page.click('[data-tab="Threads"]');
  expect(document.getElementById("main").textContent).toContain("New M2 thread");
  await page.click("#inbox");
  expect(document.getElementById("main").textContent).toContain("M2 needs you");
  expect(home.calls).toContainEqual(expect.objectContaining({ machine: m2.id, tag: "list" }));
  away.machines[0].items.push(waiting("back", "approval", "M5 is back", now));
  away.down = false;
  window.dispatchEvent(new window.Event("online"));
  await tick(2_000);
  expect(away.calls).toContainEqual(expect.objectContaining({ machine: m2.id, tag: "list" }));
  expect([...document.querySelectorAll(".inbox-row .row-title")].map(node => node.textContent).sort())
    .toEqual(["M2 needs you", "M5 is back"]);
  home.line.tell({ kind: "said", role: "assistant", text: "here." });
  await tick();
  expect(document.getElementById("voice").textContent).toContain("Still here.");
  expect(home.line).toMatchObject({ call, open: 1, opened: 1, ended: false });
  expect(away.line.tags).toEqual([]);
  expect(page.sound).toMatchObject({ live: 1, opened: 1 });
});

it("never moves a lost M5 call to live M4, even when M4 can reach the same threads", async () => {
  const m2 = machine(2);
  const away = voiceFleet([machine(5), m2]);
  const home = voiceFleet([machine(4), m2]);
  const page = await phone(away, home);
  await page.start(away);
  away.links[0]();
  away.line.cut();
  await tick(21_000);
  expect(page.sound.live).toBe(0);
  expect(document.getElementById("voice").textContent).toContain("connection to your computer was lost");
  expect(home.line.tags).toEqual([]);
});

it("cannot start voice with just an offline M5 pairing", async () => {
  const away = voiceFleet([machine(5), machine(4), machine(2)]);
  away.down = true;
  const page = await phone(away);
  await page.click("#talk");
  expect(away.line.tags).toEqual([]);
  expect(page.sound.live).toBe(0);
  expect(document.querySelector("#voice [data-part=state]").textContent).toBe("Call ended");
});

it("shows M4 and M2 while the only pairing still waits for a stale M5 inbox reply", async () => {
  const m5 = machine(5), m2 = machine(2), m4 = machine(4);
  for (const owner of [m4, m2, m5]) owner.items = [waiting(owner.name, "approval", owner.name + " task", now)];
  const pending = Promise.withResolvers();
  const blocked = vi.fn(() => pending.promise);
  const home = voiceFleet([m4, m5, m2], {
    answer: (owner, method) => owner === m5 && method === "connect.inbox" ? blocked() : undefined,
  });
  const page = await phone(home);
  await page.click("#inbox");
  const tasks = () => [...document.querySelectorAll(".inbox-row .row-title")].map(node => node.textContent).sort();
  expect(tasks()).toEqual(["M2 task", "M4 task"]);
  expect(blocked).toHaveBeenCalledOnce();
  home.machines.splice(1, 1);
  home.change();
  await tick();
  // Deliver the old owner's completed read after its route disappeared.
  pending.resolve(encodeInboxReply("list", { items: [m5.items[0].item], total: 1, projects: [], revision: new Uint8Array(8).fill(1) }));
  await tick();
  expect(tasks()).toEqual(["M2 task", "M4 task"]);
  expect(blocked).toHaveBeenCalledOnce();
  await page.start(home);
});

it("replaces failed audio on M4 alone even after the first pairing comes back", async () => {
  const m2 = machine(2);
  const away = voiceFleet([machine(5), m2]);
  away.machines[0].items.push(waiting("back", "approval", "M5 returned", now));
  away.down = true;
  const home = voiceFleet([machine(4), m2]);
  const page = await phone(away, home);
  const call = await page.start(home);
  away.down = false;
  window.dispatchEvent(new window.Event("online"));
  await tick(2_000);
  await page.click('#voice [data-part="hide"]');
  await page.click("#inbox");
  expect(document.getElementById("main").textContent).toContain("M5 returned");
  page.sound.peers[0].become("disconnected");
  await tick(14_999);
  expect(home.line.call).toBe(call);
  await tick(1);
  expect(home.line.call).not.toBe(call);
  home.line.tell({ kind: "answer", sdp: "v=0\r\n" }, { kind: "live" });
  await tick();
  expect(page.sound).toMatchObject({ live: 1, opened: 2 });
  expect(page.sound.peers.map(peer => peer.connectionState)).toEqual(["closed", "connected"]);
  expect(page.sound.track).toMatchObject({ readyState: "live", enabled: true, muted: false });
  expect(page.sound.peers[1].sent).toBe(page.sound.track);
  expect(home.line.opened).toBe(2);
  expect(away.line.tags).toEqual([]);
});
