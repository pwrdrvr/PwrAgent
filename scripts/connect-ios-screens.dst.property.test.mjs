// Every screen of the iPhone app, on two computers that change as they like,
// while iOS hides, stops, locks and ends the app and the network comes and goes.
// The computers, the network and iOS are models. The page is the real client.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { savedStore } from "./ios-saved-fixture.mjs";
import { review, workflowFleet } from "./ios-workflow-fixture.mjs";

const { openViewer } = vi.hoisted(() => ({ openViewer: vi.fn() }));
vi.mock("../packages/federation/relay/viewer", async load => ({ ...await load(), openViewer }));

const html = readFileSync(new URL("../apps/ios/Web/index.html", import.meta.url), "utf8");
const start = Date.UTC(2026, 11, 26, 12), minutes = n => start - n * 60_000, key = "A".repeat(43);
const studio = "00000000-0000-4000-8000-000000000001", mini = "00000000-0000-4000-8000-000000000002";
const approval = { title: "Codex wants to run a command", fields: [], sections: [{ kind: "code", label: "Command", text: "pnpm db:migrate" }],
  choices: [{ id: "accept", label: "Approve once", effect: "allow", role: "primary" }, { id: "decline", label: "Decline", effect: "decline", role: "decline" }] };

let dom, world;
function endPage() {
  vi.clearAllTimers();
  if (world?.page) world.page.dead = true;
  world?.fleet.end?.();
  dom?.window.close();
  vi.resetModules();
  vi.clearAllMocks();
}
afterEach(() => {
  endPage();
  world = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function newWorld() {
  const machine = (id, name) => ({ id, name,
    items: [{ item: { key: "ask-" + name, kind: "approval", label: "Approval", title: "Codex wants to run a command", openedAtMs: minutes(4),
      backend: "codex", threadId: "a", threadTitle: "Checkout on " + name, blocking: true }, request: approval }],
    threads: ["Checkout", "Queue", "Search"].map((title, i) => ({ id: "abc"[i], title: title + " on " + name, updatedAt: minutes(4 + i * 9), project: "storefront",
      turns: Array.from({ length: 3 }, (_, n) => ({ id: "t" + n, items: [{ id: "q" + n, role: "user", text: "Question " + n }, { id: "a" + n, text: "Answer " + n }] })),
      ...(!i && { attention: "approval", reviews: [review({ number: 412, title: "Round cart totals once" })] }) })) });
  const fleet = workflowFleet([machine(studio, "Studio"), machine(mini, "Mini")]);
  return { fleet, store: savedStore(), vault: new Map([["hosts", JSON.stringify([{ id: studio, hostname: "studio.example.com", label: "Studio", key,
    team: "team.cloudflareaccess.com", device: key, protocol: 3, provisioned: true }])]]), local: new Map(), locked: false, sent: [], made: 0 };
}

async function openPage(hidden = false) {
  const page = world.page = { dead: false };
  dom = new JSDOM(html, { pretendToBeVisual: true });
  const { window } = dom;
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  vi.stubGlobal("CSS", { escape: value => value.replace(/["\\]/g, "\\$&") });
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() { this.open = false; this.dispatchEvent(new window.Event("close")); };
  window.webkit = { messageHandlers: { phone: { postMessage: async message => {
    const { action, slot, data, saved } = message, { vault, local } = world;
    // A locked iPhone reads and writes nothing.
    if (world.locked && (saved || /read|write|public/i.test(action))) throw new Error("Locked");
    let answer = "";
    if (saved) answer = world.store.handle(message);
    else if (action === "read") answer = vault.get(slot) ?? "";
    else if (action === "write") vault.set(slot, data);
    else if (action === "readLocal") answer = local.get(slot) ?? "";
    else if (action === "writeLocal") local.set(slot, data);
    else if (action === "public") answer = key;
    else if (action === "open") {
      if (world.fleet.down) throw new Error("Offline");
      answer = "ready";
    }
    await new Promise(done => setTimeout(() => { if (!page.dead) done(); }, 0));
    return answer;
  } } } };
  const ended = new AbortController();
  world.fleet.end = () => ended.abort();
  openViewer.mockImplementation((host, identity, signal, ...rest) => world.fleet.openViewer(host, identity, AbortSignal.any([signal, ended.signal]), ...rest));
  await import("../apps/ios/client");
}

const tick = ms => vi.advanceTimersByTimeAsync(ms);
const $ = selector => document.querySelector(selector);
const detail = () => !$("#detail").hidden;
const editor = () => $("footer textarea");
const rows = () => [...document.querySelectorAll("#main .thread .row-title, #main .thread strong")].map(node => node.textContent).filter(text => / on (Studio|Mini)$/.test(text));
const named = (text, among = "button") => [...document.querySelectorAll(among)].filter(node => !node.closest("[hidden]") && node.textContent.includes(text));
const place = () => ({ tab: $("[role=tab][aria-selected=true], [data-tab][aria-current]")?.dataset.tab, screen: detail() ? $("#detail-title").textContent : "list" });
const inThread = () => detail() && / on (Studio|Mini)$/.test($("#detail-title").textContent) && !$("footer").hidden;
const machineOf = title => world.fleet.machines[/Mini$/.test(title) ? 1 : 0];
function visible(shown) {
  Object.defineProperty(document, "hidden", { configurable: true, value: !shown });
  document.dispatchEvent(new window.Event("visibilitychange"));
}

/** To one of the four lists, from wherever the person is. */
async function list(name) {
  for (let i = 0; detail() && i < 3; i++) {
    $("#back").click();
    await tick(1);
  }
  $(`[data-tab=${name}]`).click();
  await tick(1);
}

const step = fc.oneof(
  { weight: 4, arbitrary: fc.record({ op: fc.constant("tab"), name: fc.constantFrom("Threads", "Attention", "Inbox", "Reviews") }) },
  { weight: 6, arbitrary: fc.record({ op: fc.constant("open"), at: fc.nat(6) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("back") }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant("type"), at: fc.nat(5) }) },
  { weight: 7, arbitrary: fc.record({ op: fc.constant("send"), at: fc.nat(5), leave: fc.boolean(), slow: fc.constantFrom(0, 40, 3000) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("answer"), machine: fc.nat(1), slow: fc.constantFrom(0, 40, 3000) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constantFrom("touch", "arrive", "settle"), machine: fc.nat(1), at: fc.nat(3), times: fc.constantFrom(1, 4) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constantFrom("drop", "online") }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant("away"), ms: fc.constantFrom(20, 4000, 200_000), runs: fc.boolean(), locks: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("kill"), ms: fc.constantFrom(20, 6000), locks: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("clock"), by: fc.constantFrom(-3_600_000, 3_600_000) }) },
  { weight: 6, arbitrary: fc.record({ op: fc.constant("tick"), ms: fc.constantFrom(1, 20, 200, 3000, 40_000) }) },
);

async function replay(steps) {
  endPage();
  vi.restoreAllMocks();
  vi.useFakeTimers({ now: start, toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) => Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
  world = newWorld();
  const { fleet } = world;
  // A long absence can miss more than the computer keeps to send again.
  fleet.keeps = 2;
  const listed = () => fleet.machines.flatMap(({ threads }) => threads.map(({ title }) => title));
  await openPage();
  await tick(200);
  expect(rows().sort()).toEqual(listed().sort());
  /** Every reply the person sent: the computer has it once, or the phone still shows it. */
  const replies = () => world.sent.map(({ text, machine }) => ({ text, arrived: machine.sent.filter(sent => sent.text.includes(text)).length,
    kept: [...world.vault.values(), ...world.local.values(), detail() ? editor().value : ""].some(data => data.includes(text)) }));
  const check = name => {
    for (const { text, arrived } of replies()) expect(arrived, name + ": " + text + " is sent once at most").toBeLessThanOrEqual(1);
    if (!detail()) expect(new Set(rows()).size, name + ": each thread is listed once").toBe(rows().length);
  };

  for (const now of steps) {
    const name = JSON.stringify(now);
    if (now.op === "tab") await list(now.name);
    else if (now.op === "open" && !detail()) {
      const found = [...document.querySelectorAll("#main .thread, #main .review, #main .inbox-row")];
      found[now.at % (found.length || 1)]?.click();
    } else if (now.op === "back" && detail()) $("#back").click();
    else if (now.op === "answer") {
      await list("Inbox");
      named("Checkout on " + fleet.machines[now.machine].name, ".inbox-row")[0]?.click();
      await tick(60);
      fleet.machines[now.machine].slow = { "connect.inbox": now.slow };
      const approve = named("Approve once")[0];
      if (approve && !approve.disabled && approve.getAttribute("aria-disabled") !== "true") {
        approve.click();
        world.answered = (world.answered ?? 0) + 1;
      }
    } else if (now.op === "type" || now.op === "send") {
      if (!inThread()) {
        await list("Threads");
        const found = [...document.querySelectorAll("#main .thread")];
        found[now.at % (found.length || 1)]?.click();
        await tick(60);
      }
      if (!inThread()) continue;
      const text = "reply-" + ++world.made + ";", machine = machineOf($("#detail-title").textContent), field = editor();
      if (!field.readOnly) {
        // A reply that did not go is back in the field. The person adds to it.
        field.value += text;
        field.dispatchEvent(new window.Event("input", { bubbles: true }));
        if (now.op === "send" && $("#send").getAttribute("aria-disabled") === "false") {
          machine.slow = { "turn.start": now.slow };
          world.sent.push({ text: field.value, machine });
          $("#send").click();
          if (now.leave) $("#back").click();
        }
      }
    } else if (now.op === "touch") for (let i = 0; i < now.times; i++) {
      const machine = fleet.machines[now.machine], thread = machine.threads[now.at % machine.threads.length];
      thread.turns.push({ id: "w" + ++world.made, items: [{ id: "x" + world.made, text: "News " + world.made }] });
      fleet.touch(machine, thread);
    }
    else if (now.op === "arrive") {
      const machine = fleet.machines[now.machine];
      for (let i = 0; i < now.times; i++) {
        machine.threads.push({ id: "n" + ++world.made, title: "New " + world.made + " on " + machine.name, updatedAt: Date.now(), turns: [] });
        fleet.change(machine);
      }
    } else if (now.op === "settle") {
      const machine = fleet.machines[now.machine], open = detail() ? $("#detail-title").textContent : "";
      // Something else can close a screen whose thread is gone. That is not about iOS.
      const gone = machine.threads.filter(thread => thread.title !== open && !thread.reviews)[now.at];
      if (gone) machine.threads = machine.threads.filter(thread => thread !== gone);
      fleet.change(machine);
    } else if (now.op === "drop") fleet.disconnect?.();
    else if (now.op === "online") fleet.down = false;
    else if (now.op === "clock") vi.setSystemTime(Date.now() + now.by);
    else if (now.op === "tick") await tick(now.ms);
    else if (now.op === "away" || now.op === "kill") {
      const before = { ...place(), rows: rows().sort(), draft: inThread() ? editor().value : undefined };
      const { down } = fleet;
      visible(false);
      await tick(10);
      world.locked = now.locks;
      if (now.op === "away") {
        if (now.runs) await tick(now.ms);
        else vi.setSystemTime(Date.now() + now.ms);
      } else {
        await tick(now.ms);
        endPage();
        // Nothing but storage can bring it back.
        fleet.down = true;
      }
      world.locked = false;
      if (now.op === "away") visible(true);
      else await openPage();
      await tick(30);
      const after = place();
      // An open request is read again. It is not a place that a start of the app returns to.
      const inbox = /^(Approval|To-do)$/.test(before.screen);
      if (now.op === "away" || !inbox) expect(after, name + " keeps the screen").toEqual({ tab: before.tab, screen: before.screen });
      if (now.op === "kill") expect(rows().sort(), name + " keeps the list").toEqual(expect.arrayContaining(before.rows.filter(title => listed().includes(title))));
      // A reply that did not go returns to an empty field, and never over a draft.
      const returned = before.draft === "" && world.sent.some(({ text }) => text === editor().value);
      if (before.draft !== undefined && inThread() && !returned) expect(editor().value, name + " keeps the draft").toBe(before.draft);
      fleet.down = down;
    }
    await tick(0);
    check(name);
  }

  fleet.down = false;
  await tick(120_000);
  check("at the end");
  const open = inThread() && machineOf($("#detail-title").textContent).threads.find(({ title }) => title === $("#detail-title").textContent);
  if (open) {
    expect($("#detail").textContent, "the open thread is live again").toContain("Up to date");
    for (const { items } of open.turns.slice(-3)) for (const { text } of items) expect($("#detail").textContent, "the open thread has everything").toContain(text);
  }
  await list("Inbox");
  await tick(5000);
  for (const { name, items } of fleet.machines) expect(named("Checkout on " + name, ".inbox-row").length, "the inbox ends as " + name + " has it").toBe(items.length);
  await list("Threads");
  await tick(5000);
  expect(rows().sort(), "the list ends as the computers have it").toEqual(listed().sort());
  for (const { text, arrived, kept } of replies()) expect(arrived || kept, text + " is not lost").toBeTruthy();
}

// Rare in a small random run, so each always runs.
it.each([
  ["more changes than the computer keeps to send again", [{ op: "drop" }, { op: "arrive", machine: 0, at: 0, times: 4 }]],
  ["a long time in another app, with a thread open", [{ op: "open", at: 0 }, { op: "tick", ms: 200 },
    { op: "touch", machine: 0, at: 0, times: 1 }, { op: "away", ms: 200_000, runs: true, locks: true }]],
  ["the end of the app while a reply is on its way", [{ op: "send", at: 0, leave: false, slow: 3000 }, { op: "kill", ms: 20, locks: false }]],
  ["the end of the app while a draft is seconds old", [{ op: "type", at: 1 }, { op: "kill", ms: 20, locks: true }]],
])("ends right after %s", (_, steps) => replay(steps));

it("keeps every screen, list, draft and reply through whatever iOS and the network do", async () => {
  const numRuns = Number(process.env.MBT_RUNS) || 5;
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 5, maxLength: 22, size: "max" }), replay), { numRuns });
});
