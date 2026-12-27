import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { refused, review, workflowFleet } from "./ios-workflow-fixture.mjs";

const { openViewer } = vi.hoisted(() => ({ openViewer: vi.fn() }));
vi.mock("../packages/federation/relay/viewer", async load => ({ ...await load(), openViewer }));

let dom;
afterEach(() => {
  dom?.window.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const start = Date.UTC(2026, 11, 26, 12), minutes = n => start - n * 60_000;
const key = "A".repeat(43);
const studio = "00000000-0000-4000-8000-000000000001", mini = "00000000-0000-4000-8000-000000000002";

const turns = n => Array.from({ length: n }, (_, i) => ({ id: "t" + i, items: [{ id: "u" + i, role: "user", text: "Question " + i }, { id: "a" + i, text: "Answer " + i }] }));
const merge = { id: "merge", thread: "a", title: "Merge the checkout fix", result: "Merged #412 into main.",
  action: ["merge_pull_request", "Squash & merge", "https://github.com/acme/storefront/pull/412", "squash"] };
const follow = { id: "follow", thread: "a", title: "Start the follow-up", updatedAt: 1100,
  action: ["start_thread", "Start thread", undefined, undefined, "Round refunds once.", new Uint8Array(32).fill(9), "codex", "Round refunds once", "default", "none"] };
const approval = { title: "Codex wants to run a command", fields: [], sections: [{ kind: "code", label: "Command", text: "pnpm db:migrate" }],
  choices: [{ id: "accept", label: "Approve once", effect: "allow", role: "primary" }, { id: "decline", label: "Decline", effect: "decline", role: "decline" }] };
const questions = { title: "Codex has 2 questions", sections: [],
  choices: [{ id: "submit", label: "Send answers", effect: "allow", role: "primary" }, { id: "dismiss", label: "Dismiss", effect: "decline", role: "decline" }],
  fields: [{ id: "r", label: "Which region?", kind: "single", required: true, options: [{ value: "us", label: "us-east-1" }, { value: "eu", label: "eu-west-1" }] },
    { id: "t", label: "What must the release note say?", kind: "text", required: true }] };

/** Two computers with the same work: one paired, and one that is reached through it. */
function computers(options) {
  const machine = (id, name) => ({ id, name, todos: [{ ...merge }, { ...follow }],
    items: [
      { item: { key: "ask-" + name, kind: "approval", label: "Approval", title: "Codex wants to run a command", openedAtMs: minutes(4), backend: "codex", threadId: "a", threadTitle: "Checkout on " + name, blocking: true }, request: approval },
      { item: { key: "questions-" + name, kind: "questionnaire", label: "Questions", title: "Which region?", openedAtMs: minutes(9), backend: "codex", threadId: "b", threadTitle: "Queue on " + name, blocking: true }, request: questions },
    ],
    threads: [
      { id: "a", title: "Checkout on " + name, updatedAt: minutes(4), attention: "approval", project: "storefront", turns: turns(3), reviews: [review({ number: 412, title: "Round cart totals once" })] },
      { id: "b", title: "Queue on " + name, updatedAt: minutes(20), project: "orders", turns: turns(2) },
    ] });
  return workflowFleet([machine(studio, "Studio"), machine(mini, "Mini")], options);
}
const places = [["the paired computer", "Studio", 0], ["a computer behind it", "Mini", 1]];

async function phone(fleet = computers()) {
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) => Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
  dom = new JSDOM(readFileSync(new URL("../apps/ios/Web/index.html", import.meta.url), "utf8"), { pretendToBeVisual: true });
  const { window } = dom;
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  vi.stubGlobal("CSS", { escape: value => value.replace(/["\\]/g, "\\$&") });
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() { this.open = false; this.dispatchEvent(new window.Event("close")); };
  vi.useFakeTimers({ now: start, toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const host = { id: studio, hostname: "studio.example.com", label: "Studio", key, team: "team.cloudflareaccess.com", device: key, protocol: 3, provisioned: true };
  const saved = new Map([["read:hosts", JSON.stringify([host])]]);
  window.webkit = { messageHandlers: { phone: { postMessage: vi.fn(async ({ action, slot, data }) => {
    if (action === "write" || action === "writeLocal") saved.set((action === "write" ? "read:" : "readLocal:") + slot, data);
    return action === "public" ? key : action === "open" ? "ready" : saved.get(action + ":" + slot) ?? "";
  }) } } };
  openViewer.mockImplementation((...args) => fleet.openViewer(...args));
  await import("../apps/ios/client");
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const $ = selector => document.querySelector(selector);
  const main = $("#main"), detail = $("#detail"), body = $("#detail-main");
  const named = (root, text) => [...root.querySelectorAll("button")].find(button => button.textContent === text);
  await tick();
  await tick(50);
  return {
    fleet, tick, $, main, detail, body, saved, named,
    title: () => detail.hidden ? $("#title").textContent : $("#detail-title").textContent,
    /** What the app says about something whose own control is gone. */
    said: () => $("#toast")?.textContent ?? "",
    async tab(name) { $(`[data-tab=${name}]`).click(); await tick(50); },
    async press(text, root = document) { named(root, text).click(); await tick(50); },
    async open(text, rows = ".thread") {
      [...main.querySelectorAll(rows)].find(row => row.textContent.includes(text)).click();
      await tick(50);
    },
    async back() { $("#back").click(); await tick(50); },
    async away(ms = 1000) {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new window.Event("visibilitychange"));
      await tick(ms);
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      document.dispatchEvent(new window.Event("visibilitychange"));
      await tick(50);
    },
    card: (title, computer) => [...document.querySelectorAll(".todo-card")].find(node => node.textContent.includes(title) && (!computer || node.textContent.includes(computer))),
    type(node, text) { node.value = text; node.dispatchEvent(new window.Event("input", { bubbles: true })); },
  };
}
const ran = (fleet, at, tag) => fleet.machines[at].commands.filter(command => command.tag === tag);

// --- To-dos and merges

it.each(places)("asks before a merge on %s, merges once and says what came of it", async (_, name, at) => {
  const { fleet, tick, tab, card, press, main, said } = await phone();
  await tab("Attention");
  await press("Squash & merge", card("Merge the checkout fix", name));
  const asked = card("Merge the checkout fix", name);
  expect(asked.querySelector(".todo-confirm").textContent).toContain("Squash & merge acme/storefront#412?");
  expect(ran(fleet, at, "todo.action")).toEqual([]);
  // The question takes the place of the button that asked, so its own second tap answers nothing.
  expect([...asked.querySelectorAll("button")].filter(node => node.textContent === "Squash & merge")).toHaveLength(1);
  fleet.machines[at].slow = { "todo.action": 500 };
  const confirm = [...asked.querySelectorAll(".todo-confirm button")].at(-1);
  confirm.click();
  confirm.click();
  await tick(100);
  expect(card("Merge the checkout fix", name).textContent).toContain("Working on " + name);
  await tick(1500);
  expect(ran(fleet, at, "todo.action")).toHaveLength(1);
  expect(said()).toContain("Merged #412 into main.");
  expect(main.querySelectorAll(".todo-card")).toHaveLength(3);
});

it("shows how the pull request stands on its merge card, and what is against the merge", async () => {
  const fleet = computers();
  fleet.machines[0].threads[0].reviews = [review({ number: 412, title: "Round cart totals once", checks: "failing", merge: "conflicting" })];
  const { tab, card, press } = await phone(fleet);
  await tab("Attention");
  expect(card("Merge the checkout fix", "Studio").querySelector(".todo-review").textContent).toContain("Merge conflicts · Checks failing");
  expect(card("Merge the checkout fix", "Mini").querySelector(".todo-review").textContent).toContain("Checks passing · Approved");
  await press("Squash & merge", card("Merge the checkout fix", "Studio"));
  expect(card("Merge the checkout fix", "Studio").querySelector(".todo-confirm").textContent).toContain("Merge conflicts · Checks failing.");
});

it("keeps a merge question open while another card changes", async () => {
  const { fleet, tick, tab, card, press } = await phone();
  await tab("Attention");
  await press("Squash & merge", card("Merge the checkout fix", "Studio"));
  const [, box] = fleet.machines;
  Object.assign(box.todos[1], { updatedAt: 1200, title: "Start another follow-up" });
  fleet.touch(box, box.threads[0]);
  await tick(6000);
  expect(card("Start another follow-up")).toBeDefined();
  expect(card("Merge the checkout fix", "Studio").querySelector(".todo-confirm:not([hidden])")).not.toBeNull();
});

it("does not take a card away from under a finger when another one changes", async () => {
  const { fleet, tick, tab, card } = await phone();
  await tab("Attention");
  const [box] = fleet.machines, dismiss = [...card("Merge the checkout fix", "Studio").querySelectorAll("button")].find(node => node.textContent === "Dismiss");
  Object.assign(box.todos[1], { title: "Start another follow-up", updatedAt: 5000 });
  fleet.touch(box, box.threads[0]);
  await tick(6000);
  expect(card("Start another follow-up")).toBeDefined();
  expect(dismiss.isConnected).toBe(true);
  dismiss.click();
  await tick(1000);
  expect(ran(fleet, 0, "todo.resolve")).toHaveLength(1);
});

it("shows a thread's new name on its to-do, which did not change itself", async () => {
  const { fleet, tick, tab, card } = await phone();
  await tab("Attention");
  const [box] = fleet.machines;
  box.todos[0].threadTitle = "Round the totals once";
  fleet.touch(box, box.threads[0]);
  await tick(6000);
  expect(card("Merge the checkout fix", "Studio").textContent).toContain("Round the totals once");
});

it("does not leave a card stuck when its list cannot be read again", async () => {
  const { fleet, tick, tab, card, press } = await phone();
  await tab("Attention");
  fleet.machines[0].fail = { "collection.read/11": { before: refused("ERR_OVERLOADED_BUSY"), times: 99 } };
  await press("Dismiss", card("Start the follow-up", "Studio"));
  await tick(500);
  const left = card("Start the follow-up", "Studio");
  expect(left.textContent).toContain("Dismissed");
  expect(left.textContent).not.toContain("Dismissing");
});

it("reads a card again after a step whose answer was lost, so the next tap is not refused", async () => {
  const fleet = computers();
  fleet.machines[0].todos[0].steps = [{ id: "s1", text: "Check the preview", required: true }, { id: "s2", text: "Tell support" }];
  const { tick, tab, card } = await phone(fleet);
  await tab("Attention");
  expect(card("Merge the checkout fix", "Studio").textContent).toContain("Check the required steps first.");
  fleet.machines[0].fail = { "todo.check": { after: refused("ERR_PEER_DISCONNECTED") } };
  const step = text => [...card("Merge the checkout fix", "Studio").querySelectorAll(".todo-step")].find(node => node.textContent.includes(text));
  step("Check the preview").click();
  await tick(3000);
  expect(step("Check the preview").getAttribute("aria-pressed")).toBe("true");
  step("Tell support").click();
  await tick(500);
  expect(fleet.machines[0].todos[0].steps.map(({ checked }) => checked)).toEqual([true, true]);
});

it("does not pull a person out of a thread when a slow Start finishes", async () => {
  const { fleet, tick, tab, card, press, open, title, said, $ } = await phone();
  fleet.machines[0].slow = { "todo.action": 3000 };
  await tab("Attention");
  await press("Start thread", card("Start the follow-up", "Studio"));
  await tab("Threads");
  await open("Queue on Studio");
  await tick(4000);
  expect(title()).toBe("Queue on Studio");
  expect(said()).toContain("Started · Round refunds once");
  await press("Open", $("#toast"));
  await tick(500);
  expect(title()).toBe("Round refunds once");
});

it("opens the thread it started when the person waited for it", async () => {
  const { tick, tab, card, press, title } = await phone();
  await tab("Attention");
  await press("Start thread", card("Start the follow-up", "Mini"));
  await tick(500);
  expect(title()).toBe("Round refunds once");
});

// --- What a thread waits for

it.each(places)("answers an approval on %s from its thread, and comes back to it", async (_, name, at) => {
  const { fleet, tick, open, press, title, detail, said, back, $ } = await phone();
  await open("Checkout on " + name);
  await tick(200);
  const ask = detail.querySelector(".thread-ask");
  expect(ask.textContent).toContain("Codex wants to run a command");
  ask.click();
  await tick(100);
  expect($("#back").textContent).toBe("‹ Checkout on " + name);
  await press("Approve once", detail);
  await tick(300);
  expect(title()).toBe("Checkout on " + name);
  expect(said()).toContain("Approve once. Sent to " + name);
  expect(fleet.calls.filter(({ tag }) => tag === "decide").map(({ machine }) => machine)).toEqual([[studio, mini][at]]);
  await back();
  expect(title()).toBe("Threads");
});

it("keeps to-dos to one line in a thread until they are opened", async () => {
  const { tick, open, detail } = await phone();
  await open("Checkout on Studio");
  await tick(200);
  const summary = detail.querySelector(".thread-todos");
  expect(summary.textContent).toContain("2 to-dos");
  expect(summary.getAttribute("aria-expanded")).toBe("false");
  expect(detail.querySelector(".thread-todo-cards").hidden).toBe(true);
  summary.click();
  expect(detail.querySelector(".thread-todo-cards").hidden).toBe(false);
});

it("puts threads that wait for the person before their to-dos", async () => {
  const { tab, main } = await phone();
  await tab("Attention");
  expect([...main.querySelectorAll("h2")].map(node => node.textContent)).toEqual(["Needs you · 2", "To-dos · 4"]);
});

// --- Answers

it.each(places)("keeps answers for %s across the item's thread, Back and the lock screen", async (_, name) => {
  const { tick, tab, open, body, type, back, title, away, press, $ } = await phone();
  await tab("Inbox");
  await open("Queue on " + name, ".inbox-row");
  expect(body.textContent).toContain("Answer 2 more questions to send.");
  body.querySelector("input[value=eu]").click();
  type(body.querySelector("textarea"), "Mention the drain window");
  const kept = () => [body.querySelector("input[value=eu]")?.checked, body.querySelector("textarea")?.value];
  const all = [true, "Mention the drain window"];
  body.querySelector(".todo-thread-link").click();
  await tick(200);
  expect($("#back").textContent).toBe("‹ Questions");
  await back();
  expect([title(), ...kept()]).toEqual(["Questions", ...all]);
  await back();
  expect(title()).toBe("Inbox");
  await open("Queue on " + name, ".inbox-row");
  expect(kept()).toEqual(all);
  await away();
  await tick(1000);
  expect(kept()).toEqual(all);
  await press("Send answers", body);
  await tick(200);
  expect(title()).toBe("Inbox");
});

it("says that an answer is on its way, and that it failed after its screen was left", async () => {
  const { fleet, tick, tab, open, press, body, back, said } = await phone();
  await tab("Inbox");
  await open("Checkout on Studio", ".inbox-row");
  const release = fleet.hold();
  await press("Approve once", body);
  expect(body.textContent).toContain("Sending to Studio…");
  await back();
  fleet.machines[0].items[0].version = 7;
  release();
  await tick(200);
  expect(said()).toContain("Codex wants to run a command · ");
});

// --- Reviews

it.each(places)("keeps a review on %s open when its checks change, the link drops and the iPhone was locked", async (_, name, at) => {
  const { fleet, tick, tab, main, detail, body, title, away, $ } = await phone();
  const [box] = fleet.machines.slice(at);
  if (at) fleet.machines[0].threads[0].reviews = [];
  fleet.change();
  await tab("Reviews");
  main.querySelector(".review").click();
  await tick(200);
  box.threads[0].reviews = [review({ number: 412, title: "Round cart totals once", checks: "failing" })];
  fleet.touch(box, box.threads[0]);
  await tick(1000);
  expect([title(), detail.hidden]).toEqual(["Review", false]);
  expect(body.textContent).toContain("failing");
  fleet.disconnect();
  await tick(10);
  expect([title(), detail.hidden]).toEqual(["Review", false]);
  expect($("#detail-status").textContent).toContain("Not connected");
  fleet.down = false;
  await tick(5000);
  expect($("#detail-status").textContent).toContain("open on GitHub");
  await away();
  await tick(1000);
  expect([title(), detail.hidden]).toEqual(["Review", false]);
  expect($("#back").textContent).toBe("‹ Reviews");
});

it("closes a review when its computer takes this iPhone's access away", async () => {
  const { fleet, tick, tab, detail, main, said } = await phone();
  fleet.machines[0].threads[0].reviews = [];
  fleet.change();
  await tab("Reviews");
  main.querySelector(".review").click();
  await tick(200);
  expect(detail.hidden).toBe(false);
  Object.assign(fleet.machines[1], { access: 0, threads: [] });
  fleet.change();
  await tick(1000);
  expect(detail.hidden).toBe(true);
  expect(said()).toContain("no longer available here");
});

it("draws the merge on a review anew each time the review opens", async () => {
  const { fleet, tick, tab, main, card, body, press, back } = await phone();
  await tab("Reviews");
  const review = [...main.querySelectorAll(".review")][0];
  review.click();
  await tick(200);
  await back();
  await tab("Attention");
  fleet.machines[0].fail = { "todo.action": { before: refused("ERR_INVALID_REQUEST", "Main is protected.") } };
  await press("Squash & merge", card("Merge the checkout fix", "Studio"));
  await press("Squash & merge", card("Merge the checkout fix", "Studio").querySelector(".todo-confirm"));
  await tick(500);
  await tab("Reviews");
  main.querySelector(".review").click();
  await tick(200);
  expect(body.textContent).toContain("Main is protected.");
  await press("Squash & merge", body);
  expect(body.querySelector(".todo-confirm")).not.toBeNull();
});

it("merges from the review that a to-do waits on", async () => {
  const { fleet, tick, tab, main, body, press, said } = await phone();
  await tab("Reviews");
  main.querySelector(".review").click();
  await tick(200);
  await press("Squash & merge", body);
  await press("Squash & merge", body.querySelector(".todo-confirm"));
  await tick(500);
  expect(fleet.machines.flatMap(({ commands }) => commands).filter(({ tag }) => tag === "todo.action")).toHaveLength(1);
  expect(said()).toContain("Merged #412 into main.");
});

// --- New threads

it("offers to load projects again, and starts there", async () => {
  const { fleet, tick, $, press } = await phone();
  fleet.machines[0].fail = { "collection.read/2": { before: refused("ERR_OVERLOADED_BUSY") } };
  $("#new-thread").click();
  await tick(100);
  await press("Try again", $("#new-thread-sheet"));
  await tick(100);
  expect($(".new-thread-error").hidden).toBe(true);
  expect($("#new-thread-sheet .start").disabled).toBe(false);
});

it("says why Start waits while its computer is away, and takes it up again", async () => {
  const { fleet, tick, $, type } = await phone();
  $("#new-thread").click();
  await tick(100);
  type($("#first-message"), "Fix the totals");
  fleet.disconnect();
  await tick(10);
  expect($("#new-thread-sheet .start").disabled).toBe(true);
  expect($("#new-thread-form").textContent).toContain("Studio isn’t connected. Your draft is kept");
  fleet.down = false;
  await tick(5000);
  expect($("#new-thread-form .new-thread-away").hidden).toBe(true);
  $("#new-thread-sheet .start").click();
  await tick(1000);
  expect(fleet.machines[0].sent).toEqual([{ thread: "new-1", text: "Fix the totals" }]);
});

it("keeps New in its place without a connection, and says why it cannot start", async () => {
  const { fleet, tick, $, said } = await phone();
  fleet.disconnect();
  await tick(10);
  expect($("#new-thread").hidden).toBe(false);
  $("#new-thread").click();
  expect($("#new-thread-sheet").open).toBe(false);
  expect(said()).not.toBe("");
});

it.each([["Back", async page => page.back()], ["the lock screen", async page => page.away()]])(
  "sends a new thread's first message once when %s comes before it", async (_, leave) => {
    const page = await phone(), { fleet, tick, $, type } = page;
    fleet.machines[0].slow = { "thread.history": 900 };
    $("#new-thread").click();
    await tick(100);
    type($("#first-message"), "Fix the totals");
    $("#new-thread-sheet .start").click();
    await tick(200);
    expect(page.title()).toBe("Fix the totals");
    expect(fleet.machines[0].sent).toEqual([]);
    await leave(page);
    await tick(5000);
    expect(fleet.machines[0].sent).toEqual([{ thread: "new-1", text: "Fix the totals" }]);
  });

it("comes back to a new thread that was being written when the iPhone was locked", async () => {
  const { tick, $, type, away } = await phone();
  $("#new-thread").click();
  await tick(100);
  type($("#first-message"), "Fix the totals");
  await away(20 * 60_000);
  await tick(2000);
  expect($("#new-thread-sheet").open).toBe(true);
  expect($("#first-message").value).toBe("Fix the totals");
});

it("comes back to it after iOS stopped the page, timers and all", async () => {
  const { tick, $, type } = await phone();
  $("#new-thread").click();
  await tick(100);
  type($("#first-message"), "Fix the totals");
  const show = hidden => {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    document.dispatchEvent(new window.Event("visibilitychange"));
  };
  show(true);
  vi.setSystemTime(Date.now() + 20 * 60_000);
  show(false);
  await tick(2000);
  expect($("#new-thread-sheet").open).toBe(true);
  expect($("#first-message").value).toBe("Fix the totals");
});

it("sends a reply once when its thread is left at once, and the open thread knows", async () => {
  const { fleet, tick, open, type, back, $ } = await phone();
  await open("Queue on Mini");
  await tick(100);
  fleet.machines[1].slow = { "turn.start": 1500 };
  type($("footer textarea"), "Go on");
  $("#send").click();
  $("#back").click();
  await tick(300);
  await open("Queue on Mini");
  await tick(6000);
  expect(fleet.machines[1].sent).toEqual([{ thread: "b", text: "Go on" }]);
  expect($("#receipt").textContent).not.toMatch(/not confirmed|Sending|Checking/);
  type($("footer textarea"), "And then");
  expect($("#send").getAttribute("aria-disabled")).toBe("false");
  await back();
});

it.each(places)("acts on a to-do in a thread on %s after the link came back, and says why it cannot before", async (_, name, at) => {
  const { fleet, tick, open, press, card, $ } = await phone();
  await open("Checkout on " + name);
  await tick(100);
  $(".thread-todos").click();
  expect(card("Merge the checkout fix").textContent).toContain("Dismiss");
  for (const disconnect of fleet.links) disconnect();
  await tick(100);
  expect(card("Merge the checkout fix").textContent).toContain("isn’t connected");
  expect(card("Merge the checkout fix").querySelector(".todo-act")).toBeNull();
  fleet.down = false;
  await tick(20_000);
  // Nothing about the card changed while the link was away.
  await press("Dismiss", card("Merge the checkout fix"));
  await tick(1000);
  expect(ran(fleet, at, "todo.resolve")).toHaveLength(1);
  expect($("#toast").textContent).toContain("Dismissed");
});

it("reads a thread's to-dos again when its link was replaced during a read", async () => {
  const { fleet, tick, open, card, detail } = await phone();
  fleet.machines[0].slow = { "collection.read/11": 4000 };
  await open("Checkout on Studio");
  await tick(500);
  for (const disconnect of fleet.links) disconnect();
  fleet.down = false;
  await tick(3400);
  fleet.machines[0].slow = undefined;
  await tick(30_000);
  detail.querySelector(".thread-todos").click();
  expect(card("Merge the checkout fix")).toBeDefined();
});

it("sends a first message once when it went from the thread before the offer to send it was taken", async () => {
  const { fleet, tick, $, type, open, back, said } = await phone();
  fleet.machines[0].slow = { "thread.history": 900 };
  $("#new-thread").click();
  await tick(100);
  type($("#first-message"), "Fix the totals");
  $("#new-thread-sheet .start").click();
  await tick(200);
  for (const disconnect of fleet.links) disconnect();
  await back();
  expect(said()).toContain("wasn’t sent yet");
  const offer = $("#toast button");
  fleet.down = false;
  await tick(4000);
  fleet.machines[0].slow = undefined;
  await open("Fix the totals");
  await tick(500);
  $("#send").click();
  await tick(500);
  expect(fleet.machines[0].sent).toHaveLength(1);
  // The next reply is being written when the old offer is tapped.
  type($("footer textarea"), "And then");
  expect(offer.isConnected).toBe(true);
  offer.click();
  await tick(5000);
  expect(fleet.machines[0].sent).toEqual([{ thread: "new-1", text: "Fix the totals" }]);
  expect($("footer textarea").value).toBe("And then");
});

// --- Taking back a dismissal

const undo = $ => [...$("#toast")?.querySelectorAll("button") ?? []].find(({ textContent }) => /Undo|Try again/.test(textContent));

it.each(places)("takes back a dismissal on %s from another screen than the card was on", async (_, name, at) => {
  const { fleet, tick, tab, card, press, open, $, said, main, back } = await phone();
  await tab("Attention");
  await press("Dismiss", card("Merge the checkout fix", name));
  expect(card("Merge the checkout fix", name)).toBeUndefined();
  await tab("Threads");
  await open("Checkout on " + name);
  await tick(100);
  $(".thread-todos").click();
  expect(card("Merge the checkout fix")).toBeUndefined();
  expect(said()).toContain("Dismissed · Merge the checkout fix");
  undo($).click();
  await tick(100);
  expect(said()).toContain("Back in your to-dos · Merge the checkout fix");
  expect(ran(fleet, at, "todo.resolve")).toHaveLength(2);
  expect(ran(fleet, 1 - at, "todo.resolve")).toHaveLength(0);
  // It is back where the person is, and where they came from, and can be used.
  expect(card("Merge the checkout fix").textContent).toContain("Dismiss");
  await back();
  await tab("Attention");
  await tick(6000);
  await press("Dismiss", card("Merge the checkout fix", name));
  expect(ran(fleet, at, "todo.resolve")).toHaveLength(3);
  expect(main.textContent).not.toContain("couldn’t do this");
});

it.each(places)("opens a to-do on %s again on the inbox screen that it was closed on", async (_, name, at) => {
  const fleet = computers();
  const listed = { id: "merge", backend: "codex", threadId: "a", title: merge.title, kind: "note", updatedAtMs: 1000n };
  fleet.machines[at].items.push({ item: { key: "todo:merge", kind: "todo", label: "To-do", title: merge.title, openedAtMs: minutes(1), backend: "codex", threadId: "a", threadTitle: "Checkout on " + name },
    todo: { todo: listed, sections: [] } });
  const { tick, tab, open, press, detail, said, $ } = await phone(fleet);
  await tab("Inbox");
  await tick(500);
  await open(merge.title, "button");
  await press("Dismiss", detail);
  await tick(100);
  expect(detail.textContent).toContain("This to-do is closed.");
  undo($).click();
  await tick(200);
  expect(said()).toContain("Back in your to-dos");
  expect(detail.textContent).not.toContain("This to-do is closed.");
  expect([...detail.querySelectorAll("button")].filter(({ disabled }) => !disabled).map(({ textContent }) => textContent)).toContain("Dismiss");
});

it("leaves the inbox screen of a closed to-do alone when its Undo is refused for good", async () => {
  const fleet = computers();
  const listed = { id: "merge", backend: "codex", threadId: "a", title: merge.title, kind: "note", updatedAtMs: 1000n };
  fleet.machines[0].items.push({ item: { key: "todo:merge", kind: "todo", label: "To-do", title: merge.title, openedAtMs: minutes(1), backend: "codex", threadId: "a", threadTitle: "Checkout" },
    todo: { todo: listed, sections: [] } });
  const { tick, tab, open, press, detail, said, $ } = await phone(fleet);
  await tab("Inbox");
  await tick(500);
  await open(merge.title, "button");
  await press("Dismiss", detail);
  await tick(100);
  const closed = [...detail.querySelectorAll("p")].find(({ textContent }) => textContent.includes("This to-do is closed."));
  fleet.machines[0].fail = { "todo.resolve": { before: refused("ERR_SCOPE_DENIED") } };
  undo($).click();
  await tick(200);
  expect(said()).toContain("Not undone");
  expect(closed.isConnected).toBe(true);
});

it("takes the Undo of a computer away with the computer", async () => {
  const { tick, tab, card, press, $, said } = await phone();
  await tab("Attention");
  await press("Dismiss", card("Merge the checkout fix", "Studio"));
  $("#settings").click();
  await tick(50);
  for (const label of ["Studio", "Forget this computer…", "Forget Studio"]) {
    expect(said()).toContain("Dismissed");
    [...document.querySelectorAll("#detail-main .set-row")].find(row => (row.querySelector(".set-label") ?? row).textContent === label).click();
    await tick(50);
  }
  await tick(50);
  expect(said()).not.toContain("Dismissed");
});

it("offers no Undo that an older computer or gateway would refuse", async () => {
  const older = computers();
  older.machines[1].version = 15;
  const { fleet, tab, press, card, $, said, tick } = await phone(older);
  await tab("Attention");
  await press("Dismiss", card("Merge the checkout fix", "Mini"));
  expect(said()).toBe("Dismissed · Merge the checkout fix");
  expect(undo($)).toBeUndefined();
  await press("Dismiss", card("Merge the checkout fix", "Studio"));
  expect(undo($)).toBeDefined();
  await tick(20_000);
  expect(ran(fleet, 1, "todo.resolve")).toHaveLength(1);
});

it("offers no Undo through a gateway on CONNECT v15", async () => {
  const older = computers({ version: 15 });
  older.machines[1].version = 16;
  const { tab, press, card, $, said } = await phone(older);
  await tab("Attention");
  for (const name of ["Studio", "Mini"]) {
    await press("Dismiss", card("Merge the checkout fix", name));
    expect(said()).toBe("Dismissed · Merge the checkout fix");
    expect(undo($)).toBeUndefined();
  }
});

it.each(places)("says why %s does not take a dismissal back, and does not ask again", async (_, name, at) => {
  const { fleet, tick, tab, card, press, $, said } = await phone();
  const why = "This pull request is already merged and cannot be reopened as a merge to-do.";
  await tab("Attention");
  await press("Dismiss", card("Merge the checkout fix", name));
  fleet.machines[at].dismissed[0].todo.refusal = why;
  undo($).click();
  await tick(100);
  expect(said()).toBe("Not undone · Merge the checkout fix" + why);
  expect($("#toast").classList.contains("warn")).toBe(true);
  expect(undo($)).toBeUndefined();
});

it.each(places)("asks %s with the same request again when the answer to an Undo is lost", async (_, name, at) => {
  const { fleet, tick, tab, card, press, $, said } = await phone();
  await tab("Attention");
  await press("Dismiss", card("Merge the checkout fix", name));
  fleet.machines[at].fail = { "todo.resolve": { after: refused("ERR_PEER_DISCONNECTED") } };
  undo($).click();
  await tick(100);
  expect(said()).toContain("didn’t confirm this. It is safe to try again. It won’t run twice.");
  // The desktop dismisses it again. The Undo that already ran must not take that back.
  const back = fleet.machines[at].todos.find(({ id }) => id === "merge");
  back.updatedAt += 5;
  fleet.machines[at].todos = fleet.machines[at].todos.filter(todo => todo !== back);
  undo($).click();
  await tick(100);
  const [, first, again] = ran(fleet, at, "todo.resolve");
  expect(again.id).toBe(first.id);
  expect(fleet.machines[at].todos.map(({ id }) => id)).toEqual(["follow"]);
});

it("keeps an Undo that could not be sent until its computer is back", async () => {
  const { fleet, tick, tab, card, press, $, said } = await phone();
  await tab("Attention");
  await press("Dismiss", card("Merge the checkout fix", "Mini"));
  for (const disconnect of fleet.links) disconnect();
  await tick(50);
  undo($).click();
  await tick(50);
  expect(said()).toContain("Mini isn’t connected. Try again when it reconnects.");
  fleet.down = false;
  await tick(8000);
  undo($).click();
  await tick(100);
  expect(said()).toContain("Back in your to-dos");
  expect(fleet.machines[1].todos.map(({ id }) => id)).toEqual(["merge", "follow"]);
});

it("keeps the first Undo while a second card is dismissed, and says that it waits", async () => {
  const { fleet, tick, tab, card, press, $, said } = await phone();
  await tab("Attention");
  await press("Dismiss", card("Merge the checkout fix", "Studio"));
  await tick(3000);
  await press("Dismiss", card("Start the follow-up", "Mini"));
  expect(said()).toContain("Dismissed · Start the follow-up1 more after this");
  // Its time is up. The first one comes back, with time to reach it.
  await tick(6000);
  expect(said()).toContain("Dismissed · Merge the checkout fix");
  expect(said()).not.toContain("more after this");
  await tick(3500);
  undo($).click();
  await tick(100);
  expect(fleet.machines[0].todos.map(({ id }) => id)).toEqual(["merge", "follow"]);
  expect(fleet.machines[1].todos.map(({ id }) => id)).toEqual(["merge"]);
});

it("stops the time of an Undo behind a sheet and while the app is away", async () => {
  const { tick, tab, card, press, $, said, away } = await phone();
  await tab("Attention");
  await press("Dismiss", card("Merge the checkout fix", "Studio"));
  $("#new-thread").click();
  await tick(30_000);
  expect($("#new-thread-sheet").open).toBe(true);
  expect(said()).toContain("Dismissed");
  $("#close-new-thread").click();
  await tick(1000);
  await away(60_000);
  expect(undo($)).toBeDefined();
  await tick(8000);
  expect(said()).toBe("");
});

// --- Finding threads

it("marks a thread whose reply was written and never sent", async () => {
  const { tick, open, type, back, main, $ } = await phone();
  await open("Queue on Mini");
  type($("footer textarea"), "Half a thought");
  await tick(1000);
  await back();
  const row = [...main.querySelectorAll(".thread")].find(node => node.textContent.includes("Queue on Mini"));
  expect(row.querySelector(".row-meta").textContent).toMatch(/^Draft · /);
});
