import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { openViewer, tuple } from "../packages/federation/relay/viewer";
import { buildOperatorWaits } from "../packages/shared/src/operator-waits";
import { decisions, inboxFleet, waiting } from "./ios-inbox-fixture.mjs";

vi.mock("../packages/federation/relay/viewer", async importOriginal => ({ ...await importOriginal(), openViewer: vi.fn() }));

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
const studio = "00000000-0000-4000-8000-000000000001", mini = "00000000-0000-4000-8000-000000000002", travel = "00000000-0000-4000-8000-000000000003";

/** The shipped page over a paired computer that carries the others. */
async function phone(fleet, ...others) {
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) => Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
  dom = new JSDOM(readFileSync(new URL("../apps/ios/Web/index.html", import.meta.url), "utf8"), { pretendToBeVisual: true });
  const { window } = dom;
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() { this.open = false; this.dispatchEvent(new window.Event("close")); };
  vi.useFakeTimers({ now: start, toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const host = { id: studio, hostname: "studio.example.com", label: "Studio", key, team: "team.cloudflareaccess.com", device: key, protocol: 3, provisioned: true };
  window.webkit = { messageHandlers: { phone: { postMessage: vi.fn(async ({ action, slot }) =>
    action === "read" && slot === "hosts" ? JSON.stringify([host, ...others.map(({ machines: [{ id, name: label }] }) => ({ ...host, id, label }))]) : action === "public" ? key : action === "open" ? "ready" : "") } } };
  openViewer.mockImplementation((host, ...rest) => (others.find(({ machines }) => machines[0].id === host.id) ?? fleet).openViewer(host, ...rest));
  await import("../apps/ios/client");
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  await tick();
  await tick();
  const main = document.getElementById("main"), detail = document.getElementById("detail-main"), tab = document.getElementById("inbox");
  const named = (root, text) => [...root.querySelectorAll("button")].find(button => button.textContent === text);
  return {
    tick, main, detail, tab,
    titles: () => [...main.querySelectorAll(".inbox-row .row-title")].map(node => node.textContent),
    gaps: () => [...main.querySelectorAll(".inbox-gaps p")].map(node => node.textContent),
    async show() { tab.click(); await tick(); },
    async open(title) {
      [...main.querySelectorAll(".inbox-row")].find(row => row.textContent.includes(title)).click();
      await tick();
    },
    async press(text, root = detail) { named(root, text).click(); await tick(); },
    button: (text, root = detail) => named(root, text),
    async pick(value) {
      const select = main.querySelector(".inbox-bar select");
      select.value = [...select.options].find(({ textContent }) => textContent.startsWith(value)).value;
      select.dispatchEvent(new window.Event("change"));
      await tick();
    },
  };
}

const command = (title = "Codex wants to run a command", extra = {}) => ({
  request: { title, sections: [{ kind: "code", label: "Command", text: "pnpm publish --tag next" }, { kind: "fact", label: "Folder", text: "~/work/app" }],
    fields: [], choices: decisions, ...extra },
});
const pair = () => inboxFleet([
  { id: studio, name: "Studio", items: [waiting("s1", "approval", "Publish the package", minutes(30), command())] },
  { id: mini, name: "Mini", items: [waiting("m1", "approval", "Delete the branch", minutes(5), command())] },
]);
const decided = fleet => fleet.calls.filter(({ tag }) => tag === "decide");

it("shows a request that blocks other threads, with its thread to reply in and nothing to press here", async () => {
  const fleet = inboxFleet([{ id: studio, name: "Studio", items: [waiting("d1", "dependency", "Start the release review", minutes(5), {
    blocking: false, detail: "blocks 2 threads", request: { title: "Start the release review", fields: [], choices: [],
      sections: [{ kind: "text", text: "Start the release review. Only you can." }, { kind: "fact", label: "Blocks", text: "2 threads" }],
      note: "Reply in its thread. To release the wait instead, open the thread on a computer." } })] }]);
  const page = await phone(fleet);
  await page.show();
  expect(page.main.textContent).not.toContain("Nothing waits");
  expect(page.main.textContent).toContain("Waiting on you");
  await page.open("Start the release review");
  expect(page.detail.textContent).toContain("Only you can.");
  expect(page.detail.textContent).toContain("Reply in its thread.");
  expect(page.detail.querySelector(".todo-thread-link")).not.toBeNull();
  expect(page.detail.querySelector(".inbox-actions").childElementCount).toBe(0);
  expect(decided(fleet)).toEqual([]);
});

it("lists what waits on every computer by when it opened, and reads nothing until the inbox is on screen", async () => {
  const fleet = pair();
  const { tick, show, titles, tab, main, press } = await phone(fleet);
  expect(tab.dataset.count).toBe("2");
  expect(fleet.calls).toEqual([]);
  await show();
  expect(titles()).toEqual(["Delete the branch", "Publish the package"]);
  expect([...main.querySelectorAll(".inbox-row time")].map(node => node.textContent)).toEqual(["5m", "30m"]);
  await press("Newest first", main);
  await tick();
  expect(titles()).toEqual(["Publish the package", "Delete the branch"]);

  // Only the computer whose inbox moved is read again.
  await tick(1000);
  fleet.calls.length = 0;
  const [, box] = fleet.machines;
  box.items.push(waiting("m2", "question", "Which region?", minutes(0)));
  fleet.change(box);
  await tick(1000);
  expect(fleet.calls.map(({ machine }) => machine)).toEqual([mini]);
  expect(titles()).toEqual(["Publish the package", "Delete the branch", "Which region?"]);
  expect(tab.dataset.count).toBe("3");
});

it("filters by repository across computers and keeps same-named projects of other repositories apart", async () => {
  const repositories = key => ({ [key]: { label: "app", repositories: ["github.com/" + key + "/app"] } });
  const item = (key, title, time, project) => waiting(key, "approval", title, minutes(time), { project, ...command() });
  const { show, pick, titles, main } = await phone(inboxFleet([
    { id: studio, name: "Studio", projects: repositories("acme"), items: [item("s1", "Acme here", 3, "acme")] },
    { id: mini, name: "Mini", projects: { ...repositories("acme"), ...repositories("other") }, items: [item("m1", "Acme there", 2, "acme"), item("m2", "Someone else’s", 1, "other")] },
  ]));
  await show();
  expect(titles()).toEqual(["Someone else’s", "Acme there", "Acme here"]);
  const options = [...main.querySelector(".inbox-bar select").options].map(({ textContent }) => textContent);
  expect(options).toHaveLength(3);
  expect(options[1]).toMatch(/^app · .*\(2\)$/);
  await pick(options[1]);
  expect(titles()).toEqual(["Acme there", "Acme here"]);
});

it("keeps a chosen project chosen when only another computer still has it", async () => {
  const project = { app: { label: "app", repositories: ["github.com/acme/app"] } };
  const item = key => waiting(key, "approval", "From " + key, minutes(1), { project: "app", ...command() });
  const none = key => waiting(key, "approval", "From " + key, minutes(2), { project: "none", ...command() });
  const fleet = inboxFleet([{ id: studio, name: "Studio", projects: project, items: [item("s1")] }, { id: mini, name: "Mini", projects: project }]);
  const { show, pick, titles, main, tick } = await phone(fleet);
  const [here, there] = fleet.machines, picked = () => main.querySelector(".inbox-bar select").selectedOptions[0].textContent;
  const move = async (from, to) => {
    here.items = from;
    there.items = to;
    fleet.change(here);
    fleet.change(there);
    for (let i = 0; i < 6; i++) await tick(1000);
  };
  await show();
  await pick("app");
  await move([], [item("m1")]);
  expect(titles()).toEqual(["From m1"]);
  expect(picked()).toBe("app (1)");
  // Items without a project are one choice too, whichever computer has them.
  await move([none("s2")], []);
  await pick("none");
  await move([], [none("m2")]);
  expect(titles()).toEqual(["From m2"]);
  expect(picked()).toBe("none (1)");
});

it.each([
  ["offline", { state: "not-responding" }, "Mini is offline. Anything waiting there isn’t shown."],
  ["not letting this phone in", { access: undefined }, "This iPhone can’t read the inbox on Mini."],
  ["too old", { version: 10 }, "Update PwrAgent on Mini to see what waits there. Its to-dos are in Attention."],
  ["refusing the read", { fails: "denied" }, "This iPhone can’t read the inbox on Mini."],
  ["failing", { fails: true }, "Mini didn’t answer. Anything new there isn’t shown."],
  ["keeping its approvals to itself", { withheld: true }, "Approvals are waiting on Mini. Only that computer may answer them."],
  ["keeping approvals to itself and items in closed threads", { withheld: true, hidden: 3 },
    "Approvals are waiting on Mini. Only that computer may answer them. 3 more items on Mini belong to threads this iPhone can’t open."],
])("names a computer that is %s instead of saying nothing waits", async (_, state, sentence) => {
  const { show, gaps, main, tick } = await phone(inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini", ...state }]));
  await show();
  await tick(1000);
  expect(gaps()).toEqual([sentence]);
  expect(main.textContent).not.toContain("Nothing waits on you");
  expect(main.textContent).toContain("Nothing else to show.");
});

it("limits an empty Inbox to the computers checked, even when an offline laptop was never listed", async () => {
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini" }]);
  const { show, main, tick } = await phone(fleet);
  const release = fleet.hold();
  await show();
  expect(main.textContent).not.toContain("Nothing waits on you");
  expect(main.textContent).toContain("Checking Mini…");
  release();
  await tick();
  expect(main.textContent).toContain("Nothing waiting on the computers checked.");
  expect(main.textContent).toContain("Other computers may be offline or not shared.");
  expect(main.textContent).not.toContain("Nothing waits on you.");
  expect(main.querySelector(".inbox-gaps")).toBeNull();
});

it("keeps the list when a filtered computer without a name leaves", async () => {
  const fleet = pair();
  delete fleet.machines[1].name;
  const { main, tick } = await phone(fleet, inboxFleet([{ id: travel, name: "Office" }]));
  const picker = document.querySelector("select[aria-label='Filter by computer']");
  picker.value = mini;
  picker.dispatchEvent(new window.Event("change"));
  await tick();
  fleet.machines.pop();
  fleet.change();
  await tick();
  expect(picker.selectedOptions[0].textContent).toBe("Unknown computer");
  expect(main.isConnected).toBe(true);
});

it("shows the whole request before it takes an answer, and sends the one that was read", async () => {
  const fleet = pair();
  const { show, open, press, detail, titles } = await phone(fleet);
  await show();
  await open("Delete the branch");
  expect(detail.querySelector("h1").textContent).toBe("Codex wants to run a command");
  expect(detail.querySelector(".inbox-code").textContent).toBe("pnpm publish --tag next");
  expect([...detail.querySelectorAll(".inbox-answers button")].map(node => node.textContent)).toEqual(["Decline", "Approve once"]);
  // A wider approval is there, and is not next to the usual one.
  expect(detail.querySelector(".inbox-more").open).toBe(false);
  await press("Approve once");
  const [{ machine, call }] = decided(fleet);
  expect(machine).toBe(mini);
  expect(call.get(3)).toBe("m1");
  expect(call.get(5)).toBe("accept");
  expect(document.getElementById("detail").hidden).toBe(true);
  expect(titles()).toEqual(["Publish the package"]);
});

it("marks every changed line of a diff, also one that looks like a file header", async () => {
  const text = ["--- a/query.sql", "+++ b/query.sql", "@@ -1,3 +1,3 @@", " select 1;", "--- guard: never drop this table", "+++ counter;"].join("\n");
  const fleet = inboxFleet([{ id: studio, name: "Studio", items: [waiting("s1", "approval", "Edit a file", minutes(1),
    command("Codex wants to edit a file", { sections: [{ kind: "diff", label: "query.sql", text }] }))] }]);
  const { show, open, detail } = await phone(fleet);
  await show();
  await open("Edit a file");
  expect([...detail.querySelectorAll(".inbox-diff span[class]")].map(node => [node.className, node.textContent.trim()]))
    .toEqual([["removed", "--- guard: never drop this table"], ["added", "+++ counter;"]]);
  expect(detail.querySelector(".inbox-diff summary small").textContent).toBe("+1 −1");
});

it("says why an open item does not load when its computer goes away first", async () => {
  const fleet = pair();
  const { show, open, detail, tick } = await phone(fleet);
  await show();
  await open("Delete the branch");
  const away = async hidden => {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    document.dispatchEvent(new window.Event("visibilitychange"));
    await tick(1000);
  };
  await away(true);
  fleet.down = true;
  await tick(5000);
  await away(false);
  expect(detail.textContent).not.toContain("Loading…");
  expect(detail.textContent).toContain("Mini is offline. Try again when it reconnects.");
  // It loads as soon as its computer is back.
  fleet.down = false;
  await tick(120_000);
  expect(detail.textContent).toContain("pnpm publish --tag next");
  expect(detail.querySelector(".todo-error").hidden).toBe(true);
});

it("repeats a lost answer under the same ID, and sends one answer for two taps", async () => {
  const fleet = pair();
  fleet.machines[1].loses = 1;
  const { show, open, press, button, detail, tick } = await phone(fleet);
  await show();
  await open("Delete the branch");
  const approve = button("Approve once");
  approve.click();
  approve.click();
  await tick();
  expect(decided(fleet)).toHaveLength(1);
  expect(detail.textContent).toContain("Mini didn’t confirm your answer. It is safe to send it again.");
  await press("Approve once");
  const ids = decided(fleet).map(({ call }) => call.get(2));
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(1);
});

it("holds the buttons for a moment when the request changes under the reader", async () => {
  const fleet = pair();
  const { show, open, button, detail, tick } = await phone(fleet);
  await show();
  await open("Delete the branch");
  const [, box] = fleet.machines, [entry] = box.items;
  entry.version = 2;
  entry.request = { ...entry.request, sections: [{ kind: "code", label: "Command", text: "rm -rf build" }] };
  fleet.change(box);
  await tick();
  expect(detail.textContent).toContain("rm -rf build");
  expect(detail.textContent).toContain("This changed while it was open.");
  expect(button("Approve once").disabled).toBe(true);
  button("Approve once").click();
  await tick(1000);
  expect(decided(fleet)).toEqual([]);
  button("Approve once").click();
  await tick();
  expect(decided(fleet)[0].call.get(4)[0]).toBe(2);
});

it("leaves the request on screen and takes no answer once someone else has answered it", async () => {
  const fleet = pair();
  const { show, open, press, detail, tick, titles } = await phone(fleet);
  await show();
  await open("Delete the branch");
  const [, box] = fleet.machines;
  box.items = [];
  fleet.change(box);
  await tick(1000);
  expect(detail.textContent).toContain("pnpm publish --tag next");
  expect(detail.textContent).toContain("This was already answered, or its thread stopped waiting.");
  expect(detail.querySelector(".inbox-answers")).toBeNull();
  await press("Back to Inbox");
  expect(titles()).toEqual(["Publish the package"]);
});

it.each([
  ["its computer goes away", fleet => { fleet.machines[1].state = "not-responding"; }, "Mini isn’t connected. You can answer when it reconnects."],
  ["its computer stops taking answers", fleet => { fleet.machines[1].access = 3; }, "This iPhone can’t answer requests on Mini."],
])("keeps an open request readable without its buttons when %s", async (_, change, sentence) => {
  const fleet = pair();
  const { show, open, detail, tick } = await phone(fleet);
  await show();
  await open("Delete the branch");
  change(fleet);
  fleet.change();
  await tick();
  expect(detail.textContent).toContain("pnpm publish --tag next");
  expect(detail.textContent).toContain(sentence);
  expect(detail.querySelector("button[data-effect]")).toBeNull();
});

it("says that an answer is too long instead of blaming the computer, and sends it once it is shorter", async () => {
  const fleet = inboxFleet([{ id: studio, name: "Studio", items: [waiting("q", "question", "What failed?", minutes(1), { outcome: "replied",
    request: { title: "What failed?", sections: [], fields: [{ id: "0", label: "What failed?", kind: "text", required: true }],
      choices: [{ id: "submit", label: "Send answer", effect: "allow", role: "primary" }] } })] }]);
  const { show, open, press, detail } = await phone(fleet);
  await show();
  await open("What failed?");
  const type = text => { const input = detail.querySelector("textarea"); input.value = text; input.dispatchEvent(new window.Event("input")); };
  // Three bytes a character: short enough to count, too long to carry.
  type("日".repeat(2731));
  await press("Send answer");
  expect(detail.querySelector(".todo-error").textContent).toBe("This answer is too long to send from here. Shorten it, or answer in its thread on a computer.");
  expect(decided(fleet)).toEqual([]);
  type("日".repeat(2730));
  await press("Send answer");
  expect(decided(fleet)).toHaveLength(1);
});

it("waits for every required answer, and one typed answer takes the choice back", async () => {
  const fleet = inboxFleet([{ id: studio, name: "Studio", items: [waiting("q", "questionnaire", "Two questions", minutes(1), {
    outcome: "replied",
    request: { title: "Two questions", sections: [], choices: [{ id: "submit", label: "Send answers", effect: "allow", role: "primary" }], fields: [
      { id: "region", label: "Which region?", kind: "single", required: true, other: true, options: [{ value: "us", label: "US" }, { value: "eu", label: "EU", description: "Slower" }] },
      { id: "extras", label: "Extras", kind: "multi", options: [{ value: "logs", label: "Logs" }, { value: "traces", label: "Traces" }] },
    ] } })] }]);
  const { show, open, press, button, detail, tick } = await phone(fleet);
  await show();
  await open("Two questions");
  expect(button("Send answers").disabled).toBe(true);
  detail.querySelector("input[value=eu]").click();
  expect(button("Send answers").disabled).toBe(false);
  const typed = detail.querySelector("textarea");
  typed.value = "Canada";
  typed.dispatchEvent(new window.Event("input"));
  expect(detail.querySelector("input[value=eu]").checked).toBe(false);
  for (const box of detail.querySelectorAll("input[type=checkbox]")) box.click();
  await press("Send answers");
  await tick();
  expect(decided(fleet)[0].call.get(6).map(answer => [answer.get(1), answer.get(2), answer.get(3)]))
    .toEqual([["region", [], "Canada"], ["extras", ["logs", "traces"], undefined]]);
});

it("comes back to the open request with what was filled in, after the app was away", async () => {
  const request = { title: "Name it", sections: [], choices: [{ id: "submit", label: "Send answer", effect: "allow", role: "primary" }],
    fields: [{ id: "name", label: "What should it be called?", kind: "single", required: true, other: true, options: [{ value: "a", label: "Atlas" }] }] };
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini", items: [waiting("q", "question", "Name it", minutes(1), { request })] }]);
  const { show, open, detail, tick, press } = await phone(fleet);
  const away = async hidden => {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    document.dispatchEvent(new window.Event("visibilitychange"));
    await tick(1000);
  };
  await show();
  await open("Name it");
  const typed = detail.querySelector("textarea");
  typed.value = "Borealis";
  typed.dispatchEvent(new window.Event("input"));
  await away(true);
  await away(false);
  expect(detail.querySelector("textarea").value).toBe("Borealis");
  await away(true);
  await away(false);
  await press("Send answer");
  expect(decided(fleet).map(({ call }) => call.get(6)[0].get(3))).toEqual(["Borealis"]);
  expect(document.getElementById("detail").hidden).toBe(true);
});

it("keeps an answer to the same question when its request changed while the app was away, and says so", async () => {
  const fleet = pair();
  const [, box] = fleet.machines, [entry] = box.items;
  entry.request = { ...entry.request, fields: [{ id: "why", label: "Why?", kind: "text" }] };
  const { show, open, detail, tick } = await phone(fleet);
  await show();
  await open("Delete the branch");
  detail.querySelector("textarea").value = "Old reason";
  detail.querySelector("textarea").dispatchEvent(new window.Event("input"));
  Object.defineProperty(document, "hidden", { configurable: true, value: true });
  document.dispatchEvent(new window.Event("visibilitychange"));
  entry.version = 2;
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  document.dispatchEvent(new window.Event("visibilitychange"));
  await tick(1000);
  // The words are the person's own, and only they can send them.
  expect(detail.querySelector("textarea").value).toBe("Old reason");
  expect(detail.textContent).toContain("This changed while you were away. Read it again before you answer.");
  // Another question under the same name takes no answer that was given to this one.
  entry.version = 3;
  entry.request = { ...entry.request, fields: [{ id: "why", label: "Why not?", kind: "text" }] };
  fleet.change(box);
  await tick(1000);
  expect(detail.querySelector("textarea").value).toBe("");
});

it("requires matching inbox sections before a new Attention revision can start", async () => {
  const make = (version, prompt, model) => {
    const promptHash = Uint8Array.from(createHash("sha256").update(prompt).digest());
    const todo = { id: "card", backend: "codex", threadId: "thread-t", title: "Start a test", kind: "action", updatedAtMs: BigInt(version),
      action: { type: "start_thread", label: "Start thread", prompt: prompt.slice(0, 100), promptHash, executionMode: "default" } };
    return { todo, sections: [{ kind: "fact", label: "Model", text: model }], prompt, promptHash };
  };
  const entry = waiting("todo:card", "todo", "Start a test", minutes(9), { todo: make(1, "A long prompt ".repeat(100), "Old model") });
  const fleet = inboxFleet([{ id: studio, name: "Studio", items: [entry] }]);
  const { show, open, detail, button, press } = await phone(fleet);
  await show();
  await open("Start a test");
  expect(detail.textContent).toContain("Old model");
  const old = button("Start thread");
  const next = make(2, "New prompt", "New model");
  const { renderTodoCard } = await import("../apps/ios/todo-card");
  document.body.append(renderTodoCard({ ...next.todo, host: { id: studio, device: key }, updatedAt: 2, running: false, items: [] },
    { hostLabel: "Studio", showThreadLink: false, here: () => true, onOpenThread() {}, onRefresh() {} }));
  expect(button("Start thread")).toBeUndefined();
  old.click();
  expect(fleet.calls.filter(call => call.tag === "command")).toHaveLength(0);
  Object.assign(entry, { version: 2, todo: next });
  await press("Refresh to-do");
  expect(detail.textContent).toContain("New model");
  expect(detail.querySelector(".todo-prompt").textContent).toBe("New prompt");
  await press("Start thread");
  expect(fleet.calls.filter(call => call.tag === "command")).toHaveLength(1);
});

it("starts a to-do with the whole prompt its computer will run", async () => {
  const prompt = "Fix the flaky test. ".repeat(200), promptHash = Uint8Array.from(createHash("sha256").update(prompt).digest());
  const card = { id: "card", backend: "codex", threadId: "thread-t", title: "Fix the flaky test", kind: "action", updatedAtMs: 5n,
    action: { type: "start_thread", label: "Start thread", prompt: prompt.slice(0, 100), promptHash, executionMode: "default" } };
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini", items: [waiting("todo:card", "todo", "Fix the flaky test", minutes(9), {
    todo: { todo: card, sections: [{ kind: "fact", label: "Model", text: "Opus 5.6 · High" }], prompt, promptHash } })] }]);
  const { show, open, press, detail, tick } = await phone(fleet);
  await show();
  await open("Fix the flaky test");
  expect(detail.querySelector(".todo-prompt").textContent).toBe(prompt);
  expect(detail.textContent).toContain("Opus 5.6 · High");
  await press("Start thread");
  await tick();
  const sent = fleet.calls.filter(({ tag }) => tag === "command");
  expect(sent).toHaveLength(1);
  expect(sent[0].machine).toBe(mini);
});

// These requests go through the owner's own rules, so the phone cannot send
// an answer that no owner takes.
const pending = (method, params) => buildOperatorWaits({ questions: [], seenKeys: [], serverRequests: [{ backend: "codex", createdAt: 1,
  notification: { method, params: { threadId: "t", requestId: "r", ...params } } }] })[0];
const asked = (...questions) => buildOperatorWaits({ serverRequests: [], seenKeys: [],
  questions: [{ backend: "codex", threadId: "t", messageId: "m", createdAt: 1, questions }] })[0];
const input = questions => pending("item/tool/requestUserInput", { questions: questions.map(question =>
  ({ header: question.id, question: question.id + "?", isOther: true, isSecret: false, options: [], ...question })) });
const only = (wait, kind = "question") => inboxFleet([{ id: studio, name: "Studio", items: [waiting("w", kind, "Waiting", minutes(1), { wait })] }]);
const write = (node, text) => { node.value = text; node.dispatchEvent(new window.Event("input")); };

it.each([
  ["question", asked({ title: "Why?", options: null }), decision => decision.text, "Because"],
  ["questionnaire", input([{ id: "why" }]), decision => decision.response.answers.why.answers.join(), "Because"],
])("sends a typed answer to a %s that lists no options", async (kind, wait, answerOf, text) => {
  const fleet = only(wait, kind);
  const { show, open, press, detail } = await phone(fleet);
  await show();
  await open("Waiting");
  write(detail.querySelector("textarea"), text);
  await press("Send answer");
  expect(detail.textContent).not.toContain("Choose one of the listed answers");
  expect(fleet.decisions).toHaveLength(1);
  expect(answerOf(fleet.decisions[0])).toContain(text);
});

const every = {
  text: { type: "string", default: "Bug" }, count: { type: "integer", default: 3 }, urgent: { type: "boolean", default: true },
  one: { type: "string", enum: ["a", "b"], default: "a" }, many: { type: "array", items: { type: "string", enum: ["x", "y"] }, default: ["x"] },
};
it.each([
  ["keeps", () => {}, { text: "Bug", count: 3, urgent: true, one: "a", many: ["x"] }],
  ["clears", detail => {
    const [text, count] = detail.querySelectorAll("textarea");
    write(text, "");
    write(count, "");
    detail.querySelector("input[value=x]").click();
    detail.querySelector("input[value=false]").click();
    [...detail.querySelectorAll("label")].find(({ textContent }) => textContent === "No answer").click();
  }, { text: "", count: null, urgent: false, one: "", many: [] }],
  ["changes", detail => {
    const [text, count] = detail.querySelectorAll("textarea");
    write(text, "Task");
    write(count, "5");
    for (const value of ["false", "b", "y"]) detail.querySelector("input[value=" + value + "]").click();
  }, { text: "Task", count: 5, urgent: false, one: "b", many: ["x", "y"] }],
])("sends what an app's form shows when the person %s its defaults", async (_, edit, content) => {
  const fleet = only(pending("mcpServer/elicitation/request", { serverName: "linear", message: "File it?", mode: "form",
    requestedSchema: { type: "object", properties: every } }), "mcp-input");
  const { show, open, press, detail } = await phone(fleet);
  await show();
  await open("Waiting");
  edit(detail);
  await press("Send");
  expect(fleet.decisions).toMatchObject([{ response: { action: "accept", content } }]);
});

it("forgets a secret when the app is left, and keeps the other answers", async () => {
  const fleet = only(input([{ id: "token", isSecret: true }, { id: "region" }]), "questionnaire");
  const { show, open, press, detail, tick } = await phone(fleet);
  await show();
  await open("Waiting");
  write(detail.querySelector("input[type=password]"), "hunter2");
  write(detail.querySelector("textarea"), "EU");
  for (const hidden of [true, false]) {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    document.dispatchEvent(new window.Event("visibilitychange"));
    await tick(1000);
  }
  expect(detail.querySelector("input[type=password]").value).toBe("");
  expect(detail.querySelector("textarea").value).toBe("EU");
  write(detail.querySelector("input[type=password]"), "again");
  await press("Send answers");
  expect(fleet.decisions).toMatchObject([{ response: { answers: { token: { answers: ["again"] }, region: { answers: ["EU"] } } } }]);
});

it.each([0, 1])("checks an unconfirmed answer on the original owner without a second submission (owner %i)", async index => {
  const fleet = pair();
  const openLine = fleet.openViewer;
  const owner = fleet.machines[index];
  owner.version = 17;
  const calls = [];
  let original;
  fleet.openViewer = async (...args) => Object.assign(await openLine(...args), {
    decisions: true, decisionOrigin: "paired", operations(remote) {
      const peer = remote ?? studio;
      return {
        peer,
        async command(command) {
          calls.push(["submit", peer]);
          original = command;
          throw new Error("lost after commit");
        },
        async receipt(key) {
          calls.push(["lookup", peer]);
          return { ...key, payloadHash: original.payloadHash, state: "completed", outcome: "completed",
            result: { kind: "decide", value: { outcome: "answered" } } };
        },
      };
    },
  });
  const { show, open, press, button, detail, tick } = await phone(fleet);
  await show();
  await open(owner.items[0].item.title);
  const send = button("Approve once");
  send.click();
  send.click();
  await tick();
  expect(calls).toEqual([["submit", owner.id]]);
  expect(decided(fleet)).toEqual([]);
  expect(button("Approve once")).toBeUndefined();
  expect(detail.textContent).not.toContain("safe to send");
  await press("Check answer");
  expect(calls).toEqual([["submit", owner.id], ["lookup", owner.id]]);
  expect(decided(fleet)).toEqual([]);
});

it("starts a fresh decision after the owner confirms a pre-write refusal", async () => {
  const fleet = pair();
  const openLine = fleet.openViewer;
  const owner = fleet.machines[0];
  owner.version = 17;
  const ids = [];
  let original;
  fleet.openViewer = async (...args) => Object.assign(await openLine(...args), {
    decisions: true, decisionOrigin: "paired", operations() {
      return {
        peer: owner.id,
        async command(command) {
          original = command;
          ids.push(command.requestId);
          if (ids.length === 1) throw new Error("lost");
          return { ...command, state: "completed", outcome: "completed", result: { kind: "decide", value: { outcome: "answered" } } };
        },
        async receipt(key) {
          return { ...key, payloadHash: original.payloadHash, state: "completed", outcome: "failed", result: { kind: "decide", value: { refused: "invalid" } } };
        },
      };
    },
  });
  const { show, open, press, button } = await phone(fleet);
  await show();
  await open(owner.items[0].item.title);
  await press("Approve once");
  await press("Check answer");
  expect(button("Check answer")).toBeUndefined();
  await press("Approve once");
  expect(new Set(ids).size).toBe(2);
});

it("reviews one full repair and confirms its project and owner before dispatch, even on a double tap", async () => {
  const prompt = "Verify in a worktree. ".repeat(90), promptHash = Uint8Array.from(createHash("sha256").update(prompt).digest());
  const card = { id: "card", backend: "codex", threadId: "thread-t", title: "Reuse successful checks", project: "App",
    kind: "action", updatedAtMs: 5n, action: { type: "start_thread", label: "Start thread", executionMode: "inherit" } };
  const entry = waiting("todo:card", "todo", card.title, minutes(9), { todo: { todo: card, sections: [], prompt, promptHash } });
  const seen = [];
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini", items: [entry] }], {
    version: 20, answer(owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get(2) !== "connect-dreaming") return;
      seen.push(owner.id);
      return new Map([[10, tuple(1)], [6, [tuple("repair", card.title, "app", "App", 5, "19 runs · 4 retries", "card", "open")]]]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  expect(seen).toEqual([]);
  await page.press("Dreaming", page.main);
  expect(seen.sort()).toEqual([studio, mini]);
  expect(page.main.textContent).toContain("4 retries");
  await page.pick("App · Mini");
  await page.press("Review repair", page.main);
  expect(page.detail.querySelector(".todo-prompt").textContent).toBe(prompt);
  await page.press("Start thread");
  const confirm = page.detail.querySelector(".todo-confirm");
  expect(confirm.textContent).toMatch(/App.*Mini.*inherit/i);
  const sent = () => fleet.calls.filter(call => call.tag === "command").map(call => call.machine);
  expect(sent()).toEqual([]);
  const button = confirm.querySelector("[data-part=confirm]");
  button.click();
  button.click();
  await page.tick();
  expect(sent()).toEqual([mini]);
});

it("shows read-only, older, held and revoked owners without promoting a failed read to an empty list", async () => {
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini", access: 3 },
    { id: travel, name: "Travel", version: 19 }], {
    version: 20, answer(owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get(2) !== "connect-dreaming") return;
      if (owner.id !== mini) throw Error("unreachable");
      return new Map([[10, tuple(1)], [6, [tuple("workflow", "Release checks", "app", "App", 5, "Review paused", undefined, "held",
        ["Smoke test · passed", "Review · failed"], start + 60000)]]]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Dreaming", page.main);
  expect(page.main.textContent).toContain("Read only");
  expect(page.main.textContent).toContain("Review paused");
  expect(page.main.textContent).toContain("Smoke test");
  expect(page.main.textContent).toMatch(/Update.*Travel/);
  expect(page.main.textContent).toMatch(/Couldn’t.*Studio/);
  fleet.machines[1].access = 0;
  fleet.change(fleet.machines[1]);
  await page.tick();
  expect(page.main.textContent).not.toContain("Review paused");
});

it("keeps an older draft informational and refuses a repair replaced between list and review", async () => {
  const replacement = { id: "repair", backend: "codex", threadId: "thread-t", title: "Changed",
    project: "Different", kind: "handoff", updatedAtMs: 6n, action: { type: "start_thread", executionMode: "default" } };
  const fleet = inboxFleet([{ id: studio, name: "Studio", items: [waiting("todo:repair", "todo", "Changed", minutes(1), {
    todo: { todo: replacement, sections: [], prompt: "Changed", promptHash: new Uint8Array(32) },
  })] }], {
    version: 20, answer(_owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get(2) !== "connect-dreaming") return;
      return new Map([[10, tuple(2)], [6, [
        tuple("draft", "Original", undefined, undefined, 4, "script · 3 sampled runs in 7 days · 0.00 USD · 120 tokens.", "draft", "open"),
        tuple("repair", "First repair", "a", "App", 5, "Four failures", "repair", "open"),
      ]]]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Dreaming", page.main);
  expect(page.main.textContent).toContain("cost unmeasured");
  expect(page.main.textContent).not.toContain("0.00 USD");
  expect(page.main.textContent).toContain("No project recorded");
  await page.press("Review repair", page.main);
  expect(page.detail.textContent).toContain("proposal changed");
  expect(page.button("Start thread")).toBeUndefined();
  expect(fleet.calls.filter(call => call.tag === "command")).toEqual([]);
});

it("keeps a refreshed project selected, permits a reviewed revision and confirms inherited access from Inbox too", async () => {
  const prompt = "Repair ci", promptHash = Uint8Array.from(createHash("sha256").update(prompt).digest());
  const card = { id: "fix", backend: "codex", threadId: "thread-t", title: "Repair ci", project: "Kit",
    kind: "action", updatedAtMs: 5n, action: { type: "start_thread", label: "Start thread", executionMode: "inherit" } };
  const entry = waiting("todo:fix", "todo", card.title, minutes(9), { todo: { todo: card, sections: [], prompt, promptHash } });
  const fleet = inboxFleet([{ id: studio, name: "Studio", items: [entry] }], {
    version: 20, answer(_owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get(2) !== "connect-dreaming") return;
      return new Map([[10, tuple(1)], [6, [tuple("repair", card.title, "kit", "Kit", 5, "7 runs", "fix", "open")]]]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Dreaming", page.main);
  await page.pick("Kit · Studio");
  await page.press("Refresh", page.main);
  expect(page.main.querySelector(".factory-bar select").selectedOptions[0].textContent).toBe("Kit · Studio");
  await page.press("Review repair", page.main);
  entry.version = 2;
  Object.assign(card, { updatedAtMs: 6n, error: "Workspace is unavailable" });
  fleet.change(fleet.machines[0]);
  await page.tick(1000);
  expect(page.detail.textContent).toContain("Workspace is unavailable");
  expect(page.button("Start thread")).toBeDefined();
  document.getElementById("back").click();
  await page.tick();
  await page.show();
  await page.open("Repair ci");
  await page.press("Start thread");
  expect(page.detail.querySelector(".todo-confirm").textContent).toContain("Inherit");
  expect(fleet.calls.filter(call => call.tag === "command")).toEqual([]);
});

it("keeps a missing Factory selection through a failure, empty result and reconnect", async () => {
  let mode = "here";
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini" }], {
    version: 20, answer(owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get(2) !== "connect-dreaming") return;
      if (owner.id === mini && mode === "failed") throw Error("Unavailable");
      const rows = owner.id === mini && mode === "empty" ? []
        : [tuple("workflow", owner.id === mini ? "Chosen run" : "Other run", "same", "Store", 5, undefined, undefined, "running")];
      return new Map([[10, tuple(rows.length)], [6, rows]]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Dreaming", page.main);
  await page.pick("Store · Mini");
  for (mode of ["failed", "empty", "here"]) {
    await page.press("Refresh", page.main);
    expect(page.main.textContent).not.toContain("Other run");
    expect(page.main.textContent.includes("Chosen run")).toBe(mode === "here");
  }
  fleet.machines[1].access = 0;
  fleet.change(fleet.machines[1]);
  await page.tick();
  expect(page.main.textContent).not.toMatch(/Chosen run|Other run|Store · Mini/);
  fleet.machines[1].access = 7;
  fleet.change(fleet.machines[1]);
  await page.tick();
  expect(page.main.textContent).toContain("Chosen run");
  expect(page.main.textContent).not.toContain("Other run");
});

it("separates last scan from refresh, withholds partial counts and orders review before adoption", async () => {
  const fleet = inboxFleet([{ id: studio, name: "Studio" }], {
    version: 20, answer(_owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get(2) !== "connect-dreaming") return;
      const row = (kind, title) => tuple(kind, title, "a", "A", start, undefined, undefined, "open", undefined, undefined, "project", "Build Agent");
      const rows = [row("scan", "Completed").set(8, "recent").set(14, "partial"), row("reflection", "Check guidance"),
        tuple("repair", "Fix ci", "a", "A", start, undefined, "fix", "open"), row("started", "Check adoption"), row("measurement", "Lower failures"), row("schedule", "Weekdays")];
      return new Map([[10, tuple(rows.length)], [6, rows]]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Dreaming", page.main);
  const words = page.main.textContent;
  expect(words).toMatch(/Last scan.*Partial.*To review.*Fix ci.*Check guidance.*In progress.*Check adoption.*Measured change.*Lower failures.*Schedules.*Weekdays/s);
  expect(words).not.toMatch(/0 open|0 to review/i);
  expect(page.main.querySelectorAll(".factory-feed button")).toHaveLength(1);
});

it("does not let a refresh from before a start undo the receipt on Back", async () => {
  const page = await phone(pair());
  const { FactoryScreen } = await import("../apps/ios/factory");
  const link = {};
  const late = Promise.withResolvers();
  const result = kind => ({ total: 1, rows: [{ kind, title: "Repair ci", state: kind === "repair" ? "open" : "running",
    updatedAt: start, project: "Shop", projectKey: "shop", todoId: kind === "repair" ? "task" : undefined }] });
  const factory = vi.fn().mockResolvedValueOnce(result("repair")).mockReturnValueOnce(late.promise).mockResolvedValue(result("started"));
  const routes = [{ id: studio, name: "Studio", state: "live", writable: true, factory }];
  const screen = new FactoryScreen(() => {
    screen.follow(routes, () => link);
    page.main.replaceChildren(...screen.render(routes, ""));
  }, () => {});
  screen.render(routes, "")[0].click();
  await page.tick();
  await page.pick("Shop");
  await page.press("Refresh", page.main);
  await page.press("Review repair", page.main);
  screen.returned();
  await page.tick();
  late.resolve(result("repair"));
  await page.tick();
  expect(page.main.textContent).toContain("Started fix");
  expect(page.main.textContent).not.toContain("Review repair");
  expect(page.main.querySelector(".factory-bar select").selectedOptions[0].textContent).toBe("Shop · Studio");
  expect(factory).toHaveBeenCalledTimes(3);
});

it("shows the project repair counted by its profile scan and limits child navigation to its owner", async () => {
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini" }], {
    version: 20, answer(owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get(2) !== "connect-dreaming") return;
      const rows = [tuple("scan", "Completed", undefined, undefined, start, undefined, undefined, "recent")
        .set(11, "profile").set(13, 1).set(14, "unknown"),
      tuple("repair", "Fix " + owner.name, "project", "App", start, undefined, "fix", "open")
        .set(11, "target").set(16, ["profile"]),
      tuple("started", "Started on " + owner.name, "project", "App", start, "Setup failed", undefined, "failed")
        .set(11, "project").set(15, tuple("new", "codex"))];
      return new Map([[10, tuple(rows.length)], [6, rows]]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Dreaming", page.main);
  await page.pick("Local profile · Mini");
  const feed = page.main.querySelector(".factory-feed");
  expect(feed.textContent).toContain("Fix Mini");
  expect(feed.textContent).not.toContain("Fix Studio");
  await page.pick("App · Mini");
  expect(feed.textContent).toContain("Started on Mini");
  expect(feed.textContent).not.toContain("Started on Studio");
  expect(page.button("Open fix thread", feed)).toBeDefined();
});

it("uses owner freshness despite phone clock skew and distinguishes a last scan zero from withheld results", async () => {
  const fleet = inboxFleet([{ id: studio, name: "Studio" }], {
    version: 20, answer(_owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get(2) !== "connect-dreaming") return;
      const scan = (project, title, count, coverage) => tuple("scan", title, project, project, start - 12 * 86400000,
        undefined, undefined, "recent", undefined, undefined, "project", "Agent", count, coverage);
      const rows = [scan("Fresh", "Complete scan", 1), scan("Stale", "Complete scan", 0, "old"),
        scan("Limited", "Partial scan", undefined, "old"), scan("Legacy", "Completed", 0, "unknown")];
      return new Map([[10, tuple(rows.length)], [6, rows]]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Dreaming", page.main);
  const scans = [...page.main.querySelectorAll(".dream-scan")].map(box => box.textContent);
  expect(scans[0]).toMatch(/Complete scan.*1 still open/);
  expect(scans[0]).not.toMatch(/Old|unknown/);
  expect(scans[1]).toMatch(/Old.*Complete scan.*0 still open from this scan/);
  expect(scans[2]).toMatch(/Old.*Partial scan.*unavailable/);
  expect(scans[3]).toContain("Coverage unavailable");
  for (const scan of scans.slice(2)) expect(scan).not.toMatch(/0 still open|Nothing still open/);
});

it("keeps correction reviews inert even when the full card offers an unexpected action", async () => {
  const todo = { id: "repeat", backend: "codex", threadId: "thread-t", title: "Repeated after adoption",
    project: "App", kind: "handoff", updatedAtMs: 5n, action: { type: "start_thread", executionMode: "default" } };
  const fleet = inboxFleet([{ id: studio, name: "Studio", items: [waiting("todo:repeat", "todo", todo.title, minutes(1), {
    todo: { todo, sections: [], prompt: "private draft", promptHash: new Uint8Array(32) },
  })] }], {
    version: 20, answer(_owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get(2) !== "connect-dreaming") return;
      return new Map([[10, tuple(1)], [6, [tuple("correction", todo.title, "a", "App", 5, "3 corrections in 7 days", todo.id, "open")]]]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Dreaming", page.main);
  await page.press("Review correction", page.main);
  expect(page.detail.textContent).toContain("proposal changed");
  expect(page.detail.textContent).not.toContain("private draft");
  expect(page.button("Start thread")).toBeUndefined();
});

it("keeps a complete scan ahead of a separate legacy run and separates access from coverage", async () => {
  const fleet = inboxFleet([{ id: studio, name: "Studio" }], {
    version: 20, answer(_owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get(2) !== "connect-dreaming") return;
      const rows = [
        tuple("scan", "Failed", "a", "Shop", start, undefined, undefined, "failed", undefined, undefined, "project", "Other"),
        tuple("scan", "Complete scan", "a", "Shop", start - 1000, "Some results are unavailable on this phone",
          undefined, "recent", undefined, undefined, "project", "Build Agent", undefined, "partial"),
      ];
      return new Map([[10, tuple(rows.length)], [6, rows]]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Dreaming", page.main);
  const [scan, run] = page.main.querySelectorAll(".dream-scan");
  expect(scan.textContent).toMatch(/Complete scan.*Open count unavailable.*unavailable on this phone.*Build Agent/);
  expect(scan.textContent).not.toMatch(/Old|0 still open/);
  expect(run.textContent).toContain("This run has no saved scan");
  expect(run.textContent).not.toContain("Open count");
});

it("distinguishes the visible agent whose run failed from the agent who completed the scan", async () => {
  const fleet = inboxFleet([{ id: studio, name: "Studio" }], {
    version: 20, answer(_owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get(2) !== "connect-dreaming") return;
      const row = tuple("scan", "Complete scan", "a", "Shop", start - 1000, "Newer run failed · Release checks",
        undefined, "recent", undefined, start, "project", "Build Agent", 0, "old");
      return new Map([[10, tuple(1)], [6, [row]]]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Dreaming", page.main);
  expect(page.main.querySelectorAll(".dream-scan")).toHaveLength(1);
  expect(page.main.querySelector(".dream-scan").textContent)
    .toMatch(/Old · Complete scan.*0 still open.*Newer run failed · Release checks.*Scan by Build Agent/);
});

const board = "connect-factory-board", boardVersion = 26;
const boardPage = (rows, total = rows.length) => new Map([[6, rows], [10, tuple(total)]]);
const projectStatus = (state, key = "app", ago = 120000) =>
  tuple("project", state, "Store", key, "Store", undefined, minutes(900), undefined, ago);

it("Factory reads exactly one bounded page per live capable owner and keeps colliding project keys separate", async () => {
  const seen = [];
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "M2", access: 3 },
    { id: travel, name: "M5", state: "not-responding" }], {
    version: boardVersion, answer(owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get?.(2) !== board) return;
      seen.push([owner.id, params]);
      return boardPage(owner.id === mini ? [projectStatus("quiet")] : [projectStatus("failed"),
        tuple("workflow", "held", "Build", "app", "Store", "Quota", minutes(8), start + 120000),
        tuple("workflow", "working", "Deploy", "app", "Store").set(12, ["Testing"])]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  expect(seen).toHaveLength(0);
  expect(page.button("Factory", page.main)).toBeDefined();
  await page.press("Factory", page.main);
  fleet.change();
  await page.tick();
  expect(seen).toEqual([mini, studio].map(id => [id, tuple(11, tuple("feed", board), undefined, 200)]));
  const text = page.main.textContent;
  expect(text).toMatch(/M5.*offline/i);
  expect(text).toMatch(/Failed/);
  expect(text).toMatch(/Quiet/);
  expect(text).toMatch(/Checked 2m ago/);
  expect(text).toMatch(/Quota.*Retry/);
  expect(text).toContain("Testing");
  expect(text).toContain("How’s Factory?");
  expect(text).not.toMatch(/all clear|nothing needs/i);
  await page.pick("Store · M2");
  expect(page.main.textContent).toContain("Quiet");
  expect(page.main.textContent).not.toContain("Deploy");
  await page.press("Inbox", page.main);
  expect(page.button("Dreaming", page.main)).toBeDefined();
  expect(seen).toHaveLength(2);
});

it("Factory never promotes missing, partial, contradictory or malformed evidence to Quiet or an action", async () => {
  let response;
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: travel, name: "Legacy", version: 20 }], {
    version: boardVersion, answer(owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get?.(2) !== board) return;
      return owner.id === studio ? response : boardPage([projectStatus("quiet")]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  const quiet = projectStatus("quiet").set(10, tuple("work", "codex"));
  for (const [index, [reply, reason]] of [
    [boardPage([]), /No Factory/],
    [boardPage([quiet], 9), /Partial/],
    [boardPage([quiet]).set(7, new Uint8Array(16)), /Partial/],
    [boardPage([quiet, tuple("notice", "unknown", "Incomplete").set(13, true)]), /Partial/],
    [boardPage([tuple("project", "quiet", "Store", "app")]), /Unknown/],
    [boardPage([quiet, tuple("workflow", "held", "Blocked", "app", "Store")]), /Held/],
    [boardPage([quiet, tuple("bad")]), /Couldn’t/],
    [boardPage([quiet], 0), /Couldn’t/],
  ].entries()) {
    response = reply;
    await page.press(index ? "Refresh" : "Factory", page.main);
    expect(page.main.textContent).toMatch(reason);
    expect(page.main.textContent).toMatch(/Legacy/);
    expect(page.main.textContent).not.toMatch(/\d+ of \d+/);
    expect(page.main.textContent).not.toMatch(/Quiet|all clear|nothing needs/i);
    expect(page.button("Open work thread", page.main)).toBeUndefined();
  }
});

it("Factory drops a revoked link’s late page and invalidates detached controls when the route disappears", async () => {
  const late = Promise.withResolvers();
  let calls = 0;
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "M2" }], {
    version: boardVersion, answer(owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get?.(2) !== board) return;
      if (owner.id === studio) return boardPage([projectStatus("paused")]);
      return ++calls === 1 ? late.promise : boardPage([tuple("workflow", "working", "Current").set(10, tuple("work", "codex"))]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Factory", page.main);
  expect(page.main.textContent).toContain("Paused");
  const change = async access => {
    fleet.machines[1].access = access;
    fleet.change(fleet.machines[1]);
    await page.tick();
  };
  await change(0);
  await change(7);
  late.resolve(boardPage([tuple("workflow", "working", "Obsolete")]));
  await page.tick();
  expect(page.main.textContent).not.toContain("Obsolete");
  const open = page.button("Open work thread", page.main);
  expect(open).toBeDefined();
  await change(0);
  open.click();
  expect(page.main.textContent).not.toContain("Current");
  expect(document.getElementById("detail").hidden).toBe(true);
  fleet.disconnect();
  await page.tick();
  expect(page.main.textContent).not.toContain("Paused");
  expect(page.main.textContent).toMatch(/Studio is offline\. Last seen/);
});

it("Factory hands the actual work thread to its own computer and leaves the approval there until confirmed", async () => {
  const { workflowFleet } = await import("./ios-workflow-fixture.mjs");
  const machine = (id, name) => ({
    id, name, version: boardVersion,
    threads: [{ id: "thread-build", title: "Run checks", updatedAt: start, attention: "approval" }],
    items: [waiting("build", "approval", "Review " + name, minutes(1), command())],
    board: [tuple("workflow", "needs_you", "Run checks", "app", "Store").set(10, tuple("thread-build", "codex"))],
  });
  const fleet = workflowFleet([machine(studio, "Studio"), machine(mini, "Mini")]);
  const page = await phone(fleet);
  await page.show();
  await page.press("Factory", page.main);
  await page.pick("Store · Mini");
  await page.press("Open work thread", page.main);
  expect(document.getElementById("back").textContent).toContain("Factory");
  const approval = document.querySelector(".thread-ask");
  expect(approval.textContent).toContain("Review Mini");
  approval.click();
  await page.tick();
  expect(page.button("Approve once")).toBeDefined();
  expect(fleet.calls.filter(c => c.tag === "item").map(c => c.machine)).toEqual([mini]);
  for (const label of ["Run checks", "Factory"]) {
    const back = document.getElementById("back");
    expect(back.textContent).toContain(label);
    back.click();
    await page.tick(400);
  }
  expect(page.main.querySelector(".factory-bar select").selectedOptions[0].textContent).toBe("Store · Mini");
  expect(fleet.calls.filter(c => c.tag === "command" || c.tag === "decide")).toEqual([]);
});

it("Factory opens only the owner's matching to-do and returns to the board", async () => {
  const card = { id: "build", backend: "codex", threadId: "thread-build", title: "Inspect the queue", project: "Store",
    kind: "note", updatedAtMs: 5n };
  const item = waiting("todo:build", "todo", card.title, minutes(2), { todo: { todo: card, sections: [] } });
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini", items: [item] }], {
    version: boardVersion, answer(owner, method, params) {
      if (method === "collection.read" && params.get(2)?.get?.(2) === board) return boardPage(owner.id === mini
        ? [tuple("backlog", "needs_you", "Waiting for input").set(11, "build")] : []);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Factory", page.main);
  await page.press("Review to-do", page.main);
  expect(page.detail.textContent).toContain(card.title);
  page.detail.querySelector(".todo-thread-link").click();
  await page.tick();
  expect(document.getElementById("detail-title").textContent).toBe("Release checklist");
  document.getElementById("back").click();
  await page.tick(400);
  expect(document.getElementById("back").textContent).toContain("Factory");
  document.getElementById("back").click();
  await page.tick(400);
  expect(page.main.textContent).toContain("Waiting for input");
  expect(fleet.calls.filter(c => c.tag === "command" || c.tag === "decide")).toEqual([]);
});

it("Factory reuses a settled owner's cards and advances check ages without polling", async () => {
  const late = Promise.withResolvers();
  let calls = 0;
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini" }], {
    version: boardVersion, answer(owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get?.(2) !== board) return;
      calls++;
      return owner.id === mini ? late.promise : boardPage([projectStatus("quiet")]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Factory", page.main);
  const card = page.main.querySelector(".board-project");
  expect(card.textContent).toContain("Quiet");
  late.resolve(boardPage([projectStatus("working")]));
  await page.tick();
  expect(card.isConnected).toBe(true);
  await page.tick(120000);
  expect(card.textContent).toContain("Last good check 4m ago");
  expect(card.textContent).not.toContain("Quiet");
  expect(calls).toBe(2);
});

it.each(["kind", "key", "card", "thread", "backend"])("rejects mismatched Factory %s before displaying the returned item's actions", async mismatch => {
  const { encodeInboxReply } = await import("../packages/shared/src/contracts/pwf3-registry");
  const card = { id: mismatch === "card" ? "other" : "wanted", backend: "codex", threadId: "thread-build",
    title: "Not the requested card", kind: "note", updatedAtMs: 5n };
  const result = mismatch === "kind" ? waiting("todo:wanted", "approval", "Different approval", minutes(1), command())
    : waiting(mismatch === "key" ? "todo:other" : "todo:wanted", "todo", card.title, minutes(1), { todo: { todo: card, sections: [] } });
  result.item.threadId = mismatch === "thread" ? "other" : card.threadId;
  if (mismatch === "backend") card.backend = "claude";
  const raw = encodeInboxReply("item", { ...result, digest: new Uint8Array(32) });
  const fleet = inboxFleet([{ id: studio, name: "Studio" }], {
    version: boardVersion, answer(_owner, method, params) {
      if (method === "collection.read" && params.get(2)?.get?.(2) === board) {
        return boardPage([tuple("notice", "needs_you", "Check progress").set(10, tuple("thread-build", "codex")).set(11, "wanted")]);
      }
      if (method === "connect.inbox" && params.get(1) === "item") return raw;
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Factory", page.main);
  await page.press("Review to-do", page.main);
  expect(page.detail.textContent).toContain("Return to Factory");
  expect(page.detail.querySelector(".todo-thread-link, .todo-act")).toBeNull();
  expect([...page.detail.querySelectorAll("button")].map(b => b.textContent)).toEqual(["Back to Factory"]);
  expect(page.detail.textContent).not.toContain(card.title);
});

it("resumes a newly reachable owner once on leaving Settings and keeps the other snapshot", async () => {
  const seen = [];
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini", state: "not-responding" }], {
    version: boardVersion, answer(owner, method, params) {
      if (method === "collection.read" && params.get(2)?.get?.(2) === board) {
        seen.push(owner.id);
        return boardPage([projectStatus(owner.id === mini ? "failed" : "working")]);
      }
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Factory", page.main);
  document.getElementById("settings").click();
  await page.tick();
  expect(document.getElementById("detail").hidden).toBe(false);
  fleet.machines[1].state = "included";
  fleet.change(fleet.machines[1]);
  await page.tick();
  expect(seen).toEqual([studio]);
  document.getElementById("back").click();
  await page.tick(400);
  expect(seen).toEqual([studio, mini]);
  expect(page.main.textContent).toContain("Failed");
  expect(page.main.textContent).toContain("Working");
});

it("keeps the focused owner action through another response and Back, then moves focus on revocation", async () => {
  const late = Promise.withResolvers();
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini" }], {
    version: boardVersion, answer(owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get?.(2) !== board) return;
      return owner.id === studio ? late.promise : boardPage([tuple("workflow", "needs_you", "Build").set(11, "one")]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Factory", page.main);
  const button = page.button("Review to-do", page.main);
  button.focus();
  late.resolve(boardPage([projectStatus("working")]));
  await page.tick();
  expect(document.activeElement).toBe(button);
  button.click();
  await page.tick();
  document.getElementById("back").click();
  await page.tick(400);
  expect(document.activeElement).toBe(page.button("Review to-do", page.main));
  fleet.machines[1].access = 0;
  fleet.change(fleet.machines[1]);
  await page.tick();
  expect(document.activeElement).toBe(page.button("Inbox", page.main));
});

it("drops Factory item detail on a lost grant, even if the same owner comes back", async () => {
  const card = { id: "check", backend: "codex", threadId: "work", title: "Private check", kind: "note", updatedAtMs: 2n };
  const item = waiting("todo:check", "todo", card.title, minutes(1), { todo: { todo: card, sections: [] } });
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini", items: [item] }], {
    version: boardVersion, answer(owner, method, params) {
      if (method === "collection.read" && params.get(2)?.get?.(2) === board) return boardPage(owner.id === mini
        ? [tuple("backlog", "needs_you", "Waiting").set(11, "check")] : []);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Factory", page.main);
  await page.press("Review to-do", page.main);
  expect(page.detail.textContent).toContain(card.title);
  for (const access of [0, 7]) {
    fleet.machines[1].access = access;
    fleet.change(fleet.machines[1]);
    await page.tick();
    expect(page.detail.textContent).not.toContain(card.title);
    expect(page.detail.querySelector(".todo-thread-link")).toBeNull();
  }
  expect(fleet.calls.filter(call => call.tag === "item")).toHaveLength(1);
});

it.each([{ connect: 20 }, { connect: 25 }, { navigation: 4 }, { todos: 0 }, { scopes: 1 }])(
  "does not send a Factory read over an unsupported gateway (%j)", async override => {
    const seen = [];
    const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini" }], {
      version: boardVersion, answer(owner, method, params) {
        if (method === "collection.read" && params.get(2)?.get?.(2) === board) seen.push(owner.id);
      },
    });
    const open = fleet.openViewer;
    fleet.openViewer = async (...args) => ({ ...await open(...args), ...override });
    const page = await phone(fleet);
    await page.show();
    await page.press("Factory", page.main);
    expect(seen).toEqual([]);
    expect(page.main.textContent).toMatch(/Update PwrAgent|can’t read|No access/);
    if (override.connect !== undefined) expect(page.main.querySelector(".board-hint").hidden).toBe(true);
  });

it("keeps exact handoffs separate from uncertain rows, project checks and owner truncation", async () => {
  const { workflowFleet } = await import("./ios-workflow-fixture.mjs");
  const notice = tuple("notice", "needs_you", "Review checkout", "a", "Store").set(10, tuple("work", "codex")).set(11, "card");
  const rows = [projectStatus("quiet", "b"), projectStatus("quiet", "z"), notice,
    tuple("workflow", "unknown", "Unconfirmed", "b", "Store").set(10, tuple("uncertain", "codex")).set(13, true),
    tuple("workflow", "working", "Incomplete", "a", "Store").set(10, tuple("bad", "codex")).set(13, true)];
  const todo = { id: "card", threadId: "work", backend: "codex", title: "Full checkout request", kind: "note", updatedAtMs: 5n };
  const item = waiting("todo:card", "todo", todo.title, minutes(2), { todo: { todo, sections: [] } });
  item.item.threadId = todo.threadId;
  const fleet = workflowFleet([{ id: studio, name: "Studio", version: boardVersion, board: rows, items: [item],
    threads: [{ id: "work", title: "Checkout", updatedAt: start, turns: [] }] }]);
  const page = await phone(fleet);
  await page.show();
  await page.press("Factory", page.main);
  expect(page.main.querySelectorAll('[data-state="quiet"]')).toHaveLength(1);
  expect(page.main.querySelectorAll(".board-feed button")).toHaveLength(2);
  fleet.machines[0].boardTotal = 201;
  await page.press("Refresh", page.main);
  expect(page.main.textContent).toContain("Partial");
  expect(page.main.textContent).not.toContain("Quiet");
  expect(page.main.querySelectorAll(".board-feed button")).toHaveLength(2);
  await page.press("Review to-do", page.main);
  expect(page.detail.textContent).toContain(todo.title);
  document.getElementById("back").click();
  await page.tick(400);
  await page.press("Open work thread", page.main);
  expect(document.getElementById("back").textContent).toContain("Factory");
  expect(fleet.calls.some(call => call.tag === "decide" || call.tag === "command")).toBe(false);
});

it("reports cold-start coverage, names the exact owner's queued work and ages live claims locally", async () => {
  let calls = 0;
  const owner = (id, name) => ({ id, name, threads: [{ id: "same", title: name + " build", updatedAt: start }] });
  const fleet = inboxFleet([owner(studio, "Studio"), owner(mini, "Mini")], {
    version: boardVersion, answer(machine, method, params) {
      if (method !== "collection.read" || params.get(2)?.get?.(2) !== board) return;
      calls++;
      return boardPage(machine.id === mini ? [projectStatus("failed"), projectStatus("paused", "b"),
        tuple("workflow", "queued", "PR Late", "app", "Store").set(10, tuple("same", "codex"))]
        : [projectStatus("working"), projectStatus("quiet", "z"),
          tuple("workflow", "working", "PR Late", "app", "Store").set(10, tuple("same", "codex"))]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.tick(1500);
  await page.press("Factory", page.main);
  const status = page.main.querySelector(".board-status").textContent;
  expect(status).toContain("Studio");
  expect(status).toContain("Mini");
  expect(status).toMatch(/other computers may be offline or not shared/i);
  expect(page.main.textContent).toMatch(/Queued · 1.*Mini build/);
  expect(page.main.textContent).toMatch(/Working · 1.*Studio build/);
  expect(page.main.textContent.match(/Last good check 2m ago/g)).toHaveLength(2);
  await page.tick(59999);
  expect(page.main.querySelectorAll('[data-state="working"], [data-state="quiet"]')).toHaveLength(3);
  await page.tick(1);
  expect(page.main.querySelectorAll('[data-state="working"], [data-state="quiet"]')).toHaveLength(0);
  expect(page.main.textContent).toContain("Refresh to check");
  expect(page.main.textContent).not.toMatch(/Working · 1/);
  expect(calls).toBe(2);
});

it("Dreaming keeps legacy Factory workflows only on computers lacking the board", async () => {
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini", version: 20 }], {
    version: boardVersion, answer(owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get?.(2) !== "connect-dreaming") return;
      return boardPage([tuple("workflow", owner.name + " workflow", "a", "Store", start, undefined, undefined, "held"),
        tuple("notice", owner.name + " notice", "a", "Store", start, undefined, undefined, "open"),
        tuple("scan", owner.name + " scan", "a", "Store", start, undefined, undefined, "recent")]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Dreaming", page.main);
  expect(page.main.textContent).not.toContain("Studio workflow");
  expect(page.main.textContent).toContain("Studio notice");
  expect(page.main.textContent).toContain("Mini workflow");
  expect(page.main.textContent).toContain("Mini notice");
  expect(Array.from(page.main.querySelectorAll(".dream-scan strong"), node => node.textContent))
    .toEqual(expect.arrayContaining(["Store · Studio", "Store · Mini"]));
});

it("follows visible work titles even when the inventory arrives later, without another board read", async () => {
  let reads = 0;
  const fleet = inboxFleet([{ id: studio, name: "Studio", threads: [] }], {
    version: boardVersion, answer(owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get?.(2) !== board) return;
      reads++;
      return boardPage([tuple("workflow", "working", "PR Late").set(10, tuple("work", "codex"))]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Factory", page.main);
  const title = () => page.main.querySelector(".board-feed h3").textContent;
  expect(title()).toBe("PR Late");
  for (const name of ["Checkout tests", "Verify discounts", undefined]) {
    fleet.machines[0].threads = name ? [{ id: "work", title: name, updatedAt: start }] : [];
    fleet.change();
    await page.tick();
    expect(title()).toBe(name ?? "PR Late");
  }
  expect(reads).toBe(1);
});

it("expires each owner's live claims from delivery, including a filtered card and a replacement read", async () => {
  const delayed = Promise.withResolvers();
  const seen = [];
  const fleet = inboxFleet([{ id: studio, name: "Studio" }, { id: mini, name: "Mini" }], {
    version: boardVersion, answer(owner, method, params) {
      if (method !== "collection.read" || params.get(2)?.get?.(2) !== board) return;
      seen.push(owner.id);
      return owner.id === mini && seen.length <= 2 ? delayed.promise : boardPage([projectStatus("working")]);
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Factory", page.main);
  await page.tick(17000);
  delayed.resolve(boardPage([projectStatus("quiet")]));
  await page.tick();
  await page.pick("Store · Mini");
  await page.tick(43000);
  expect(page.main.textContent).toContain("Quiet");
  await page.pick("All projects");
  expect(page.main.textContent).toMatch(/Studio.*Refresh to check/);
  await page.press("Refresh", page.main);
  await page.tick(17000);
  expect(page.main.querySelectorAll('[data-state="working"]')).toHaveLength(2);
  await page.tick(43000);
  expect(page.main.querySelectorAll('[data-state="working"]')).toHaveLength(0);
  expect(seen).toHaveLength(4);
});

it("isolates reused to-do ids and contradictory project ownership even with a continuation", async () => {
  const rows = [
    tuple("notice", "needs_you", "A", "a", "Store").set(11, "reused"),
    tuple("notice", "needs_you", "B", "b", "Store").set(11, "reused"),
    tuple("workflow", "working", "C", "a", "Store").set(10, tuple("conflict", "codex")),
    tuple("workflow", "working", "D", "b", "Store").set(10, tuple("conflict", "codex")),
    tuple("workflow", "working", "E", "c", "Store").set(10, tuple("bad/id", "codex")),
    tuple("notice", "needs_you", "F", "c", "Store").set(10, tuple("conflict", "claude")).set(11, "valid"),
  ];
  const fleet = inboxFleet([{ id: studio, name: "Studio" }], {
    version: boardVersion, answer(owner, method, params) {
      if (method === "collection.read" && params.get(2)?.get?.(2) === board) {
        return boardPage(rows).set(7, new Uint8Array(16));
      }
    },
  });
  const page = await phone(fleet);
  await page.show();
  await page.press("Factory", page.main);
  const controls = Array.from(page.main.querySelectorAll(".board-feed article"),
    node => [node.querySelector("h3").textContent, node.querySelectorAll("button").length]);
  expect(Object.fromEntries(controls)).toEqual({ A: 0, B: 0, C: 0, D: 0, E: 0, F: 2 });
});
