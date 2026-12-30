import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { tuple } from "../packages/federation/relay/viewer";
import { refused, workflowFleet } from "./ios-workflow-fixture.mjs";
import { turnReceipt } from "./ios-turn-fixture.mjs";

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

const key = "A".repeat(43);
const gateway = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000032";
const token = new Uint8Array(16).fill(1);
const next = new Uint8Array(16).fill(2);

async function phone({ version = 25, wait, access = 15, images = true, ownerVersion = 16, picture, queued, linked, working } = {}) {
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) => Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
  dom = new JSDOM(readFileSync(new URL("../apps/ios/Web/index.html", import.meta.url), "utf8"), { pretendToBeVisual: true });
  const { window } = dom;
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  vi.stubGlobal("CSS", { escape: value => value.replace(/["\\]/g, "\\$&") });
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() { this.open = false; this.dispatchEvent(new window.Event("close")); };
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const host = { id: gateway, hostname: "studio.example.com", label: "Studio", key, team: "team.cloudflareaccess.com", device: key, protocol: 3, provisioned: true };
  const writes = [], copies = [];
  let held = "";
  window.webkit = { messageHandlers: { phone: { postMessage: async ({ action, slot, data, saved, pairing }) =>
    saved ? (copies.push({ saved, pairing, data }), "") :
    action === "write" ? (held = data) : action === "read" && slot === gateway ? held :
    action === "writeLocal" ? writes.push(data) :
    action === "public" ? key : action === "open" ? "ready" : action === "read" && slot === "hosts" ? JSON.stringify([host]) : "" } } };
  const local = workflowFleet([{ id: gateway, name: "Studio", threads: linked ? [{ id: "local", title: "Paired", updatedAt: 1, turns: [] }] : [] }], { version });
  const extra = workflowFleet([{ id: other, name: "Studio", threads: [
    { id: "a", title: "Release", updatedAt: 100, working, turns: [{ id: "t", items: [{ id: "answer", text: linked
      ? "[Paired](pwragent://thread/local?backend=codex&instanceId=" + gateway + ")" : "The extra computer" }] }] },
  ] }], { version: 16 });
  const requests = [], routed = [], histories = [];
  openViewer.mockImplementation(async (...args) => {
    const viewer = await local.openViewer(...args), target = await extra.openViewer(...args);
    return { ...viewer, pictures: true, activity: true, async read(method, params, remote) {
      if (remote) {
        routed.push(method);
        expect(remote).toBe(other);
        if (picture && method === "connect.image") return tuple(new Uint8Array(32), "image/png", 3, new Uint8Array([1, 2, 3]));
        const result = await target.read(method, params, remote);
        if (method === "thread.history") {
          histories.push(params);
          if (picture) result.get(1)[0].get(2)[0].set(6, [tuple(new Uint8Array(32), 16, 16)]);
        }
        if (queued && method === "command.dispatch") {
          const receipt = turnReceipt(params, remote, "queued");
          extra.machines[0].receipts.set(params.get(3), receipt);
          return receipt;
        }
        return result;
      }
      if (method !== "connect.computers") return viewer.read(method, params);
      requests.push(params);
      await wait;
      if (params.get(1) === "scan") return params.has(3)
        ? tuple(token, [tuple("same-name", "Studio", 3, 16, "BB123456", true),
          tuple(other, "Studio", access, ownerVersion, "AA654321", images ?? undefined)])
        : tuple(token, [], next);
      expect(params).toEqual(tuple("threads", requests.at(-2)?.get(1) === "scan" ? token : next, other));
      const row = tuple("a", undefined, undefined, "Release", undefined, 1, undefined, 100).set(17, "codex").set(18, "recent").set(19, false).set(20, "Shop");
      return tuple(next, [row]);
    } };
  });
  await import("../apps/ios/client");
  const tick = (ms = 50) => vi.advanceTimersByTimeAsync(ms);
  const $ = selector => document.querySelector(selector);
  const press = async name => {
    const button = [...document.querySelectorAll("#computers-list button")].find(node => node.textContent.startsWith(name));
    expect(button, name).toBeDefined();
    button.click();
    await tick();
  };
  await tick();
  // A compact, fully live dashboard normally clips its status to one pixel.
  // DOM click() alone would still reach that invisible button.
  expect($("#status").classList.contains("has-catalog")).toBe(version >= 25);
  $("#status").click();
  await tick();
  expect(requests).toHaveLength(0);
  return { requests, writes, copies, routed, histories, local, extra, $, press, tick };
}

async function detail(options) {
  const page = await phone(options);
  for (const choice of ["Other computers", "Keep looking", "Studio · AA654321", "Release"]) await page.press(choice);
  return page;
}

it.each([true, false])("shows live working state without saving picker history, images=%s", async images => {
  const { $, copies, histories, local, tick } = await detail({ images, working: true });
  expect($("#turn-state strong").textContent).toBe("Working");
  expect($("#photos").hidden).toBe(!images);
  expect([...histories[0].keys()]).toEqual(images ? [1, 2, 7, 9, 10] : [1, 2, 7]);
  expect($("#detail").textContent).toContain("The extra computer");
  await tick(2000);
  local.disconnect();
  await tick();
  expect($("#detail").textContent).not.toContain("The extra computer");
  expect(copies.some(copy => copy.pairing?.endsWith("." + other))).toBe(false);
  expect(JSON.stringify(copies)).not.toContain("The extra computer");
});

it.each([[null, 16], [true, 8]])("withholds uploads without a verified image route (%s, %i)", async (images, ownerVersion) => {
  const { $, histories } = await detail({ images, ownerVersion });
  expect($("#photos").hidden).toBe(true);
  expect(histories[0].has(9)).toBe(false);
});

it("hides uploads and never requests named pictures on a text-only sibling route", async () => {
  const { $, histories, routed, tick } = await detail({ images: false });
  expect($("#photos").hidden).toBe(true);
  expect([...histories[0].keys()]).toEqual([1, 2, 7]);
  expect(routed).not.toContain("connect.image");
  $("#back").click();
  await tick();
  $("#status").click();
  await tick();
  [...document.querySelectorAll(".computer-choice")].find(row => row.textContent.startsWith("New thread")).click();
  await tick();
  expect($("#new-thread-sheet .add-photos").hidden).toBe(true);
});

it("closes a direct computer's full-screen picture and retires its URL on withdrawal", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const { $, local, tick } = await detail({ picture: true });
  $(".picture").click();
  const url = $(".picture-viewer img").src;
  local.disconnect();
  await tick();
  expect($(".picture-viewer")?.open).not.toBe(true);
  expect(revoke).toHaveBeenCalledWith(url);
});

it("does not restore an expired picker thread through a paired thread's Back link", async () => {
  const { $, routed, tick } = await detail({ linked: true });
  $("#detail-main [data-thread]").click();
  await tick();
  $("dialog[open] .primary").click();
  await tick();
  expect($("#detail-title").textContent).toContain("Paired");
  await tick(900_000);
  const before = routed.length;
  $("#back").click();
  await tick();
  expect($("#detail").hidden).toBe(true);
  expect(routed).toHaveLength(before);
});

it.each([true, false])("keeps held replies reachable after selection loss, queued=%s", async queued => {
  const { $, extra, local, tick, routed, requests, press } = await detail({ queued });
  if (!queued) extra.machines[0].fail = { "turn.start": { after: refused("ERR_PEER_DISCONNECTED") } };
  const prompt = $("footer textarea");
  prompt.value = "Once";
  prompt.dispatchEvent(new window.Event("input"));
  $("#send").click();
  await tick(500);
  $("#back").click();
  await tick(900_000);
  if (queued) {
    expect($(".unconfirmed")?.textContent).toContain("Reply queued");
    expect($(".unconfirmed")?.textContent).toContain("Find computer");
    const before = routed.filter(method => method === "command.receipt").length;
    $(".unconfirmed").click();
    await tick();
    await press("Keep looking");
    await press("Studio · AA654321");
    expect(routed.filter(method => method === "command.receipt").length).toBeGreaterThan(before);
    expect($("#detail").hidden).toBe(false);
  } else {
    local.machines.push({ ...extra.machines[0], threads: [], revision: 1, items: [], state: "included", version: 16, access: 7 });
    local.change();
    await tick();
    const prior = requests.length;
    $(".unconfirmed").click();
    await tick(500);
    expect(requests).toHaveLength(prior);
    expect(routed).toContain("command.receipt");
    expect($("#detail").hidden).toBe(false);
  }
  expect(extra.machines[0].sent).toHaveLength(1);
});

it.each([19, 20, 21, 22, 23, 24])("makes no extra reads and hides the picker at CONNECT %i", async version => {
  const { $, requests, tick } = await phone({ version });
  expect($("#computers-sheet").open).toBe(true);
  expect($("#computers-list").textContent).not.toContain("Other computers");
  await tick(60_000);
  expect(requests).toHaveLength(0);
});

it.each([3, 7])("opens work without offering New at grant %i and clears it on disconnect", async access => {
  const { $, requests, press, local, tick } = await phone({ access });
  await press("Other computers");
  await press("Keep looking");
  expect(requests[1]).toEqual(tuple("scan", token, next));
  await press("Studio · AA654321");
  expect($("#computers-list").textContent).not.toContain("New thread");
  expect($("#computers-list").textContent).toContain("Shop");
  expect($("#main").textContent).not.toContain("Release");
  await press("Release");
  expect($("#detail-main").textContent).toContain("The extra computer");
  expect(requests).toHaveLength(3);
  local.disconnect();
  await tick();
  expect($("#detail-main").textContent).not.toContain("The extra computer");
});

it("pins the project and the confirmed Start to the chosen computer", async () => {
  const { $, press, extra, local, tick } = await phone();
  await press("Other computers");
  await press("Keep looking");
  await press("Studio · AA654321");
  await press("New thread");
  expect($("#new-thread-sheet").textContent).toContain("Studio · AA654321");
  const select = $('#new-thread-sheet select[aria-label="Project"]');
  select.value = "dir:web";
  select.dispatchEvent(new window.Event("change"));
  expect(extra.machines[0].created).toHaveLength(0);
  $("#new-thread-sheet .start").click();
  await tick(200);
  expect(extra.machines[0].created).toMatchObject([{ project: "dir:web" }]);
  expect(local.machines[0].created).toHaveLength(0);
});

it("refreshes after a reply and reopens the same computer with one fresh check", async () => {
  const { $, requests, routed, extra, press, tick } = await phone({ access: 7 });
  await press("Other computers");
  expect($("#computers-list").textContent).toContain("None in this batch");
  await press("Keep looking");
  await press("Studio · AA654321");
  await press("Release");
  const history = () => routed.filter(method => method === "thread.history").length;
  expect(history()).toBe(1);
  const prompt = $("footer textarea");
  prompt.value = "Please continue";
  prompt.dispatchEvent(new window.Event("input"));
  $("#send").click();
  await tick(500);
  expect(extra.machines[0].sent).toEqual([{ thread: "a", text: "Please continue" }]);
  expect(history()).toBe(2);
  await tick(5000);
  expect(history()).toBe(2);
  $("#back").click();
  await tick();
  $("#status").click();
  await tick();
  expect(requests.map(params => params.get(1))).toEqual(["scan", "scan", "threads", "threads"]);
  expect($("#computers-list").textContent).toContain("Release");
});

it("finds an interrupted reply on the exact computer and checks its receipt without resending", async () => {
  const { $, press, extra, routed, tick } = await phone();
  await press("Other computers");
  await press("Keep looking");
  await press("Studio · AA654321");
  await press("Release");
  extra.machines[0].fail = { "turn.start": { after: refused("ERR_PEER_DISCONNECTED") } };
  const prompt = $("footer textarea");
  prompt.value = "Send once";
  prompt.dispatchEvent(new window.Event("input"));
  $("#send").click();
  await tick(500);
  expect(extra.machines[0].sent).toHaveLength(1);
  $("#back").click();
  await tick(4000);
  expect($(".unconfirmed")?.textContent).toContain("Find computer");
  const before = routed.length;
  await tick(65_000);
  expect(routed).toHaveLength(before);
  $(".unconfirmed").click();
  await tick();
  await press("Keep looking");
  const matched = [...document.querySelectorAll(".computer-destination")].filter(button => button.textContent.includes("Check reply"));
  expect(matched.map(button => button.textContent)).toEqual(["Studio · AA654321Check reply"]);
  await press("Studio · AA654321");
  await tick(500);
  expect(routed.slice(before)).toContain("command.receipt");
  expect(extra.machines[0].sent).toHaveLength(1);
  $("#back").click();
  await tick();
  expect($(".unconfirmed")).toBeNull();
});

it("discards late results after the sheet closes", async () => {
  const gate = Promise.withResolvers();
  const { $, press, tick } = await phone({ wait: gate.promise });
  await press("Other computers");
  $("#computers-sheet").close();
  await tick();
  gate.resolve();
  await tick();
  $("#status").click();
  expect($("#computers-list").textContent).not.toContain("Keep looking");
});

it.each(["ERR_PEER_OFFLINE", "ERR_SCOPE_DENIED", "ERR_AUTH_FAILED"])("withdraws the project picker on %s", async code => {
  const { $, press, extra } = await phone();
  await press("Other computers");
  await press("Keep looking");
  await press("Studio · AA654321");
  extra.machines[0].fail = { "collection.read/2": { before: refused(code) } };
  await press("New thread");
  expect($("#new-thread-sheet").open).toBe(false);
  expect($("#new-thread-sheet").textContent).not.toContain("AA654321");
  expect(extra.machines[0].commands).toEqual([]);
});

it("never resumes a late Start on the next connection or writes the selected computer into a saved Start", async () => {
  const { $, press, extra, tick, local, writes } = await phone();
  await press("Other computers");
  await press("Keep looking");
  await press("Studio · AA654321");
  await press("New thread");
  const input = $("#first-message");
  input.value = "Only here";
  input.dispatchEvent(new window.Event("input"));
  extra.machines[0].slow = { "thread.create": 1000 };
  $("#new-thread-sheet .start").click();
  await tick();
  expect(extra.machines[0].commands).toHaveLength(1);
  local.disconnect();
  await tick(2000);
  expect(extra.machines[0].created).toHaveLength(1);
  expect(extra.machines[0].sent).toEqual([]);
  expect($("#new-thread-sheet").open).toBe(false);
  expect($("#new-thread-sheet").textContent).not.toContain("AA654321");
  expect(JSON.stringify(writes)).not.toContain("AA654321");
  expect($("#main").textContent).not.toContain("Only here");
});

it("clears an expired page and refuses a detached choice even on a later visit", async () => {
  const { $, tick, requests, press } = await phone();
  await press("Other computers");
  await press("Keep looking");
  const choice = [...document.querySelectorAll(".computer-choice")].find(button => button.textContent.includes("AA654321"));
  await tick(120_000);
  expect($("#computers-list").textContent).not.toContain("AA654321");
  await press("Other computers");
  choice.click();
  await tick();
  expect(requests.map(params => params.get(1))).toEqual(["scan", "scan", "scan"]);
});

it("leaves an existing New draft on its own computer", async () => {
  const { $, tick, press } = await phone();
  $("#computers-sheet").close();
  $("#new-thread").click();
  await tick();
  const input = $("#first-message");
  input.value = "Only for the paired computer";
  input.dispatchEvent(new window.Event("input"));
  $("#new-thread-sheet").close();
  await tick();
  $("#status").click();
  await press("Other computers");
  await press("Keep looking");
  await press("Studio · AA654321");
  await press("New thread");
  expect($("#first-message").value).toBe("");
  $("#new-thread-sheet").close();
  await tick();
  $("#new-thread").click();
  await tick();
  expect($("#first-message").value).toBe("Only for the paired computer");
});
