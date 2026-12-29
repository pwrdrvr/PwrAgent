import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { WireErrorCode as E } from "../packages/shared/src/contracts/pwf3";
import { gitOperations } from "../packages/federation/src/pwf3-client/git";
import { review, workflowFleet } from "./ios-workflow-fixture.mjs";

const { openViewer } = vi.hoisted(() => ({ openViewer: vi.fn() }));
vi.mock("../packages/federation/relay/viewer", async load => ({ ...await load(), openViewer }));

const host = "00000000-0000-4000-8000-000000000001", remote = "00000000-0000-4000-8000-000000000002";
let dom;
afterEach(() => {
  dom?.window.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.restoreAllMocks();
});

async function phone(lab = false, services = 48, version = 19) {
  const key = "A".repeat(43);
  const selected = review({ number: 7, title: "Fix rounding" });
  if (lab) selected.set(1, "gitlab.com").set(2, "acme/group").set(13, "gitlab");
  else selected.set(22, "b".repeat(40));
  const owner = lab ? remote : host;
  const thread = { id: "same", title: "Checkout", updatedAt: Date.now(), reviews: [selected] };
  const fleet = workflowFleet([{ id: host, name: "Desk", threads: lab ? [] : [thread] },
    { id: remote, name: "Mini", threads: lab ? [thread] : [] }], { version, scopes: 63 });
  const state = { services, auth: "approved", lost: false, expected: {
    // A GitLab comparison base is not necessarily the target branch tip.
    head: selected.get(12), base: (lab ? "c" : "b").repeat(40), sourceBranch: "fix/7", targetBranch: "main", queue: false,
  } };
  const saved = new Map([["read:hosts", JSON.stringify([{ id: host, hostname: "desk.example.com", label: "Desk",
    key, team: "team.cloudflareaccess.com", device: key, protocol: 3, provisioned: true }])]]);
  dom = new JSDOM(readFileSync(new URL("../apps/ios/Web/index.html", import.meta.url), "utf8"), { pretendToBeVisual: true });
  const { window } = dom;
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  vi.stubGlobal("CSS", { escape: value => value });
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() { this.open = false; this.dispatchEvent(new window.Event("close")); };
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) => Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
  const bridge = vi.fn(async ({ action, slot, data }) => {
    if (action === "confirmMerge") return state.auth;
    if (action === "writeMerges") saved.set("readMerges:" + slot, data);
    return action === "public" ? key : action === "open" ? "ready" : saved.get(action + ":" + slot) ?? "";
  });
  window.webkit = { messageHandlers: { phone: { postMessage: bridge } } };
  let outcome;
  const command = vi.fn(async request => {
    expect(saved.get("readMerges:" + host)).toContain(request.requestId);
    const { tag, requestId, owner, target, payloadHash } = request;
    outcome = { tag, requestId, owner, target, payloadHash, state: "completed", outcome: "completed", result: { ok: true } };
    if (state.lost) throw Error("Disconnected");
    return outcome;
  });
  const receipt = vi.fn(async () => outcome);
  const read = vi.fn(async ({ tag, selector }) => {
    if (tag === "git.preflight") return { gitPolicy: { fallback: "squash" }, proposal: {
      expected: state.expected, methods: lab ? ["merge", "squash"] : ["merge", "squash", "rebase"],
    } };
    if (tag !== "git.review" || selector.target.owner !== owner) throw Error("Wrong route");
    const { target, section, cursor } = selector;
    return { section, target: { ...target, base: "b".repeat(40) }, fetchedAt: Date.now(),
      rows: [{ label: section, text: cursor ? "Second page" : "<img src=x>First page" }],
      ...(section === "comments" && !cursor && { next: { page: 2 } }) };
  });
  openViewer.mockImplementation(async (...args) => {
    const viewer = await fleet.openViewer(...args);
    return { ...viewer, connect: version, gitVersion: 3, get services() { return state.services; },
      git: remote => gitOperations({ peer: remote ?? host, read, command, receipt }, code => Error(String(code))),
      async read(...args) {
        const answer = await viewer.read(...args);
        if (args[0] === "collection.read" && args[1].get(2)?.get(1) === "gateway") {
          answer.get(10).get(1)[1].set(8, state.services);
        }
        return answer;
      },
    };
  });
  await import("../apps/ios/client");
  const tick = (ms = 50) => vi.advanceTimersByTimeAsync(ms);
  const body = document.querySelector("#detail-main");
  const find = name => [...body.querySelectorAll("button")].find(control => control.textContent === name);
  const tap = async name => {
    const control = find(name);
    expect(control, body.textContent).toBeDefined();
    control.click();
    await tick();
  };
  await tick();
  document.querySelector("[data-tab=Reviews]").click();
  await tick();
  document.querySelector("#main .review").click();
  await tick();
  const back = async () => { document.querySelector("#back").click(); await tick(); };
  const reopen = async () => { document.querySelector("#main .review").click(); await tick(); };
  return { tap, tick, body, find, fleet, read, bridge, command, receipt, state, saved, back, reopen, selected };
}

it("derives review access from both ends and never reports merge without read", async () => {
  const { reviewAccess } = await import("../apps/ios/review-actions");
  const permissions = [0, 16, 32, 48];
  const mismatches = [];
  for (const connect of [18, 19]) for (const gitVersion of [2, 3]) for (const scopes of [3, 7, 15]) {
    for (const services of permissions) {
      const viewer = { connect, gitVersion, scopes, services };
      const canRead = connect >= 19 && gitVersion >= 3 && scopes >= 7 && [16, 48].includes(services);
      const local = reviewAccess(viewer, {});
      if (local !== (canRead ? services : 0)) mismatches.push({ viewer, local });
      for (const state of ["included", "offline"]) for (const version of [18, 19]) for (const access of [3, 7]) {
        for (const granted of permissions) {
          const owner = { state, version, access, services: granted };
          const read = canRead && state === "included" && version >= 19 && access === 7 && [16, 48].includes(granted);
          const expected = !read ? 0 : services === 48 && granted === 48 ? 48 : 16;
          const actual = reviewAccess(viewer, { remote }, owner);
          if (expected !== actual) mismatches.push({ viewer, owner, expected, actual });
        }
      }
    }
  }
  expect(mismatches).toEqual([]);
});

it.each([false, true])("inspects only the selected PR/MR and recovers the exact lost merge after reconnect (GitLab routed %s)", async lab => {
  const { tap, tick, body, find, fleet, read, bridge, command, receipt, state, saved } = await phone(lab);
  expect(read).not.toHaveBeenCalled();
  await tap("Comments");
  expect(body.textContent).toContain("<img src=x>First page");
  expect(body.querySelector("img")).toBeNull();
  await tap("Next page");
  expect(body.textContent).toContain("Second page");
  expect(body.textContent).not.toContain("First page");
  for (const label of ["Check runs", "Reviews", "Discussion", "Diff"]) await tap(label);
  expect(read).toHaveBeenCalledTimes(6);
  await tap("Check merge options");
  expect(!!find("Rebase")).toBe(!lab);
  const method = lab ? "Merge" : "Rebase";
  await tap(method);
  const url = lab ? "https://gitlab.com/acme/group/storefront/-/merge_requests/7" : "https://github.com/acme/storefront/pull/7";
  for (const token of [url, state.expected.head, state.expected.base, "fix/7", "main", lab ? remote : host]) {
    expect(body.querySelector(".review-actions").textContent).toContain(token);
  }
  expect(command).not.toHaveBeenCalled();
  state.lost = true;
  const confirm = find("Confirm " + method.toLowerCase());
  confirm.click();
  confirm.click();
  await tick();
  expect(bridge.mock.calls.filter(([request]) => request.action === "confirmMerge")).toHaveLength(1);
  expect(command).toHaveBeenCalledTimes(1);
  const sent = command.mock.calls[0][0];
  expect(sent.typedInput).toEqual({ expected: state.expected, method: method.toLowerCase() });
  expect(sent.target).toEqual({ gitThread: { backend: "codex", threadId: "same" }, url });
  expect(saved.get("readMerges:" + host)).not.toContain("typedInput");
  expect(find("Check merge receipt")).toBeDefined();
  fleet.disconnect();
  await tick();
  fleet.down = false;
  await tick(5000);
  expect(body.textContent).toContain("Merge confirmed.");
  expect(receipt).toHaveBeenCalledTimes(1);
  expect(receipt.mock.calls[0][0]).toEqual({ owner: sent.owner, requestId: sent.requestId, tag: sent.tag, target: sent.target });
  expect(command).toHaveBeenCalledTimes(1);
  expect(saved.get("readMerges:" + host)).toBe("[]");
});

it.each([4, 8, 16])("bounds concurrent reads and preflights during %i rapid taps", async count => {
  const { find, read, tick, command } = await phone();
  for (const name of ["Check runs", "Check merge options"]) {
    const control = find(name);
    for (let i = 0; i < count; i++) control.click();
    await tick();
  }
  expect(read.mock.calls.map(([request]) => request.tag)).toEqual(["git.review", "git.review", "git.preflight"]);
  expect(command).not.toHaveBeenCalled();
});

it.each(["changed", "queue", "cancel", "revoked", "auth denied"])("never sends after %s", async fault => {
  const { tap, tick, state, find, command, body } = await phone();
  if (fault === "changed") state.expected.head = "c".repeat(40);
  if (fault === "queue") state.expected.queue = true;
  await tap("Check merge options");
  if (fault === "changed" || fault === "queue") {
    expect(find("Squash")).toBeUndefined();
    expect(body.textContent).toContain(fault === "changed" ? "changed" : "queue");
  } else {
    await tap("Squash");
    if (fault === "cancel") await tap("Cancel");
    else {
      const auth = Promise.withResolvers();
      state.auth = auth.promise;
      await tap("Confirm squash");
      if (fault === "revoked") state.services = 16;
      auth.resolve(fault === "revoked" ? "approved" : "");
      await tick();
    }
  }
  expect(command).not.toHaveBeenCalled();
});

it("refuses a diff continuation that silently skips or duplicates text", async () => {
  const { read, tap, find, body } = await phone();
  for (const start of [11998, 12000]) {
    read.mockImplementationOnce(async ({ selector: { target } }) => ({
      target, section: "diff", fetchedAt: Date.now(), rows: [{ label: "Changes", text: "a".repeat(11999) }],
      next: { page: 2, start, snapshot: "c".repeat(64) },
    }));
    await tap("Diff");
    expect(find("Next page")).toBeUndefined();
    expect(body.textContent).toContain("Couldn’t verify this review");
  }
});

it("keeps inspection read-only and does not offer actions on an earlier negotiated link", async () => {
  const { tap, find } = await phone(false, 16);
  await tap("Reviews");
  expect(find("Check merge options")).toBeUndefined();
});
it("leaves only the existing summary on CONNECT 18", async () => {
  const { find, body } = await phone(false, 48, 18);
  expect(body.textContent).toContain("Fix rounding");
  expect(find("Check runs")).toBeUndefined();
  expect(find("Check merge options")).toBeUndefined();
});

it.each(["Diff", "checks", "git.preflight"])("cancels %s on dismissal or replacement", async stage => {
  const { tap, read, back, find, body } = await phone();
  const slow = Promise.withResolvers();
  const original = read.getMockImplementation();
  let signal;
  read.mockImplementation((request, life) => {
    if (stage === "git.preflight" && request.tag !== stage) return original(request, life);
    signal = life;
    return slow.promise;
  });
  await tap(stage === "Diff" ? "Diff" : "Check merge options");
  expect(signal?.aborted).toBe(false);
  if (stage === "checks") await tap("Check now");
  else await back();
  expect(signal.aborted).toBe(true);
  slow.reject(Error("aborted"));
  expect(find("Rebase")).toBeUndefined();
  expect(body.textContent).not.toContain("Couldn’t verify");
});

it("preserves a completed refusal until a visible panel can show it", async () => {
  const { tap, tick, command, receipt, saved, body, back, reopen } = await phone(true);
  const slow = Promise.withResolvers();
  let result;
  command.mockImplementation(async ({ tag, requestId, owner, target, payloadHash }) => {
    result = { tag, requestId, owner, target, payloadHash, state: "completed", outcome: "failed" };
    return slow.promise;
  });
  receipt.mockImplementation(async () => result);
  await tap("Check merge options");
  await tap("Squash");
  await tap("Confirm squash");
  await back();
  slow.resolve(result);
  await tick();
  expect(saved.get("readMerges:" + host)).toContain(result.requestId);
  await reopen();
  expect(body.textContent).toContain("Merge refused or failed");
  expect(saved.get("readMerges:" + host)).toBe("[]");
  expect(command).toHaveBeenCalledTimes(1);
  expect(receipt).toHaveBeenCalledTimes(1);
});

it.each([false, true])("retires a missing receipt only after live verification and explicit dismissal (routed %s)", async lab => {
  const { tap, state, body, saved, command, receipt, find, selected, back, reopen } = await phone(lab);
  const pending = () => JSON.parse(saved.get("readMerges:" + host));
  state.lost = true;
  await tap("Check merge options");
  await tap("Squash");
  await tap("Confirm squash");
  const missing = Object.assign(Error(), { code: E.ERR_RESOURCE_NOT_FOUND });
  receipt.mockRejectedValueOnce(Error("offline")).mockRejectedValueOnce(Object.assign(Error(),
    { code: E.ERR_RESOURCE_NOT_FOUND, retryable: true })).mockRejectedValue(missing);
  for (let i = 0; i < 2; i++) {
    await tap("Check merge receipt");
    expect(find("Verify current review")).toBeUndefined();
    expect(pending()).toHaveLength(1);
  }
  await tap("Check merge receipt");
  expect(find("Forget missing receipt")).toBeUndefined();
  selected.set(12, "");
  await tap("Verify current review");
  expect(find("Forget missing receipt")).toBeUndefined();
  expect(pending()).toHaveLength(1);
  await tap("Check merge receipt");
  const head = "c".repeat(40);
  selected.set(12, head);
  await tap("Verify current review");
  expect(body.querySelector(".review-actions").textContent).toContain(head);
  expect(pending()).toHaveLength(1);
  await tap("Keep receipt");
  expect(pending()).toHaveLength(1);
  await tap("Check merge receipt");
  await tap("Verify current review");
  await tap("Forget missing receipt");
  expect(pending()).toHaveLength(0);
  expect(find("Check merge options")).toBeUndefined();
  await back();
  await reopen();
  expect(find("Check merge options")).toBeDefined();
  expect(command).toHaveBeenCalledTimes(1);
});
