import { readFileSync } from "node:fs";
import { WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { projectValue, decodeValue } from "../packages/shared/src/contracts/pwf3-schema";
import { threadSettingsRequest, threadSettingsSnapshot } from "../packages/shared/src/contracts/pwf3-thread-settings";

let dom, lifetime;
afterEach(() => { lifetime?.abort(); dom?.window.close(); vi.unstubAllGlobals(); vi.resetModules(); });

import { settingsFixture } from "./fixtures/ios-thread-settings.mjs";

async function phone(options = {}) {
  dom = new JSDOM(readFileSync(new URL("../apps/ios/Web/index.html", import.meta.url), "utf8"), { pretendToBeVisual: true });
  const { window } = dom;
  vi.stubGlobal("window", window); vi.stubGlobal("document", window.document);
  window.HTMLDialogElement.prototype.showModal = function() { this.open = true; };
  window.HTMLDialogElement.prototype.close = function() { this.open = false; this.dispatchEvent(new window.Event("close")); };
  lifetime = new window.AbortController();
  let snapshot = settingsFixture(options), unanswered = false, ended = false, stale = false, drop = false, lookupError, commandError, dispatching = false, failed = false, online = true, last;
  const { ReadError } = await import("../packages/federation/relay/viewer");
  const writes = [], reads = [];
  const receipt = input => ({ ...input, state: "completed", outcome: "completed", payloadHash: new Uint8Array(32), snapshot: {} });
  const client = {
    peer: "owner",
    async command(input) {
      writes.push(structuredClone(input)); last = input;
      if (commandError) { const error = commandError; commandError = undefined; throw error; }
      if (drop) { drop = false; throw { uncertain: true }; }
      lookupError = undefined;
      if (input.tag === "execution.set") snapshot.access = { ...snapshot.access, applied: input.typedInput.mode, revision: "access-after" };
      else snapshot.model = { ...snapshot.model, revision: "model-after",
        saved: { model: input.typedInput.model, effort: input.typedInput.modelOptions.reasoningEffort } };
      if (unanswered) throw { uncertain: true };
      return receipt(input);
    },
    async receipt(key) {
      expect(key.phoneSettings).toBe(true);
      if (lookupError) throw lookupError;
      const input = writes.find(item => item.requestId === key.requestId) ?? last;
      if (dispatching) return { ...receipt(input), state: "dispatching" };
      return ended || stale ? { ...receipt(input), state: "uncertain", acceptedAtMs: 1n, updatedAtMs: stale ? 300001n : 2n }
        : { ...receipt(input), outcome: failed ? "failed" : "completed" };
    },
  };
  const viewer = {
    connect: options.connect ?? 30, scopes: 15, operations: () => client,
    async read(method, params) {
      expect(method).toBe("connect.settings");
      reads.push(decodeValue(threadSettingsRequest, params));
      return projectValue(threadSettingsSnapshot, snapshot).wire;
    },
  };
  const { threadSettings } = await import("../apps/ios/thread-settings");
  const controls = threadSettings({ id: "fixture", backend: "codex", title: "Synthetic task" }, () => "Studio", lifetime.signal,
    () => ({ session: online ? viewer : undefined, denied: false }));
  controls.update();
  const trigger = document.getElementById("thread-settings");
  trigger.click();
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain(options.connect < 30 ? "Update PwrAgent" : "Fixture A"));
  const click = (text, scope = document.querySelector(".thread-settings-sheet")) => {
    const item = [...scope.querySelectorAll("button")].find(item => item.textContent === text);
    expect(item, text).toBeTruthy(); item.click(); return item;
  };
  return { controls, writes, reads, trigger, click, viewer,
    replace(value) { snapshot = value; controls.changed(); }, get snapshot() { return snapshot; },
    lose(value = true) { unanswered = value; },
    finishUncertain() { ended = true; },
    stale() { stale = true; dispatching = false; },
    dispatching() { dispatching = true; },
    failLookup() { failed = true; },
    refuseNext() { commandError = Object.assign(new ReadError(WireErrorCode.ERR_SCOPE_DENIED), { uncertain: false }); },
    dropBeforeAdmission() { drop = true; },
    lookupError(code) { lookupError = new ReadError(code); },
    disconnect() { online = false; controls.update(); },
    reconnect() { online = true; controls.update(); },
    async pick() {
      document.querySelector(".thread-settings-sheet .model-pill").click();
      click("Fixture B", document.querySelector(".model-sheet"));
      click("Done", document.querySelector(".model-sheet"));
    },
  };
}

it("opening and cancelling settings preserves the composer, attachments and transcript without a command", async () => {
  const p = await phone();
  const composer = document.querySelector("textarea"); composer.value = "Unsent synthetic draft";
  const transcript = document.getElementById("detail-main");
  transcript.textContent = "Synthetic message"; transcript.scrollTop = 47;
  const attachments = document.createElement("span"); attachments.dataset.fixtureAttachment = "kept"; transcript.append(attachments);
  await p.pick();
  expect(document.querySelector(".thread-settings-sheet").textContent).toContain("Not saved: Fixture B");
  p.click("Done");
  expect(p.writes).toEqual([]);
  expect(composer.value).toBe("Unsent synthetic draft");
  expect(transcript.textContent).toBe("Synthetic message");
  expect(transcript.scrollTop).toBe(47);
  expect(attachments.isConnected).toBe(true);
});

it("requires informed Full Access confirmation and sends the exact selected thread once", async () => {
  const p = await phone();
  p.click("Full Access"); p.click("Save access");
  expect(p.writes).toEqual([]);
  expect(document.querySelector(".thread-settings-sheet").textContent).toContain("change almost any file on Studio without asking");
  p.click("Allow Full Access");
  await vi.waitFor(() => expect(p.writes).toHaveLength(1));
  expect(p.writes[0]).toMatchObject({ owner: "owner", target: { backend: "codex", threadId: "fixture" },
    typedInput: { mode: "full-access", phoneSettings: { expectedRevision: "access-before", confirmFullAccess: true } } });
});

it("retains an unconfirmed request for lookup and never resubmits it", async () => {
  const p = await phone({ running: true });
  await p.pick(); p.lose(); p.click("Save for next turn");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("didn’t confirm"));
  expect(p.writes).toHaveLength(1);
  p.click("Check again");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("Saved on Studio"));
  expect(p.writes).toHaveLength(1);
});

it("keeps the staged model in its picker after an independent access save", async () => {
  const p = await phone();
  await p.pick();
  p.click("Auto"); p.click("Save access");
  await vi.waitFor(() => expect(document.querySelector(".settings-status").textContent).toContain("Saved on Studio"));
  expect(document.querySelector(".thread-settings-sheet .model-pill").textContent).toContain("Fixture B");
  expect(document.querySelector(".thread-settings-sheet").textContent).toContain("Not saved: Fixture B");
  p.click("Save model");
  await vi.waitFor(() => expect(p.writes).toHaveLength(2));
  expect(p.writes[1].typedInput.model).toBe("b");
});

it("requires a decision on a concurrent desktop edit, keeping the phone's pick until then", async () => {
  const p = await phone();
  await p.pick();
  p.replace({ ...p.snapshot, model: { ...p.snapshot.model, revision: "desktop-change", saved: { model: "a", effort: "high" } } });
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("Changed on Studio"));
  expect(p.click("Save model").disabled).toBe(true);
  expect(p.writes).toEqual([]);
  p.click("Keep mine"); p.click("Save model");
  await vi.waitFor(() => expect(p.writes).toHaveLength(1));
  expect(p.writes[0].typedInput.phoneSettings.expectedRevision).toBe("desktop-change");
});

it.each([{ writable: false }, { connect: 28 }, { connect: 29 }])("shows a read-only or update explanation without settings commands: %j", async options => {
  const p = await phone(options);
  expect(document.querySelector(".thread-settings-sheet .model-pill")).toBeNull();
  expect(document.querySelector(".settings-access-options")).toBeNull();
  expect(p.writes).toEqual([]);
  if (options.connect < 30) expect(p.reads).toEqual([]);
});

it("keeps the unconfirmed group and its lookup visible while offline", async () => {
  const p = await phone({ running: true });
  await p.pick(); p.lose(); p.click("Save for next turn");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("didn’t confirm"));
  p.disconnect();
  expect(document.querySelector(".thread-settings-sheet").textContent).toContain("didn’t confirm");
  expect(p.click("Check again").disabled).toBe(true);
  expect(p.writes).toHaveLength(1);
});

it("keeps an unconfirmed model message separate from a successful access save", async () => {
  const p = await phone();
  await p.pick(); p.lose(); p.click("Save model");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("didn’t confirm"));
  p.lose(false); p.click("Auto"); p.click("Save access");
  await vi.waitFor(() => expect(document.querySelector(".settings-status").textContent).toContain("Saved on Studio"));
  expect(document.querySelector(".thread-settings-sheet section").textContent).toContain("didn’t confirm");
  expect(document.querySelector(".thread-settings-sheet section").textContent).not.toContain("Saved on Studio");
});

it("reconciles a final uncertain receipt with the owner's current saved settings", async () => {
  const p = await phone();
  await p.pick(); p.lose(); p.click("Save model");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("didn’t confirm"));
  p.finishUncertain(); p.click("Check again");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("previous request ended"));
  expect(document.querySelector(".thread-settings-sheet").textContent).toContain("Saved: Fixture B");
  expect([...document.querySelectorAll(".thread-settings-sheet button")].some(item => item.textContent === "Check again")).toBe(false);
  expect(p.writes).toHaveLength(1);
});

it("preserves a focused control on refresh and focuses the Full Access confirmation", async () => {
  const p = await phone();
  p.click("Auto"); document.querySelector('.settings-access-options [aria-pressed="true"]').focus();
  p.replace({ ...p.snapshot, queuedMessages: true });
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("Messages already queued"));
  expect(document.activeElement.textContent).toBe("Auto");
  p.click("Full Access"); p.click("Save access");
  expect(document.activeElement.dataset.confirmation).toBe("");
  p.replace({ ...p.snapshot, queuedMessages: false });
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).not.toContain("Messages already queued"));
  expect(document.activeElement.dataset.confirmation).toBe("");
});

it.each([100, 200, 400])("coalesces %i settings invalidations during an owner read to one follow-up", async count => {
  const p = await phone();
  const original = p.viewer.read.bind(p.viewer), held = Promise.withResolvers();
  let reads = 0;
  p.viewer.read = async (...args) => {
    if (++reads === 1) await held.promise;
    return original(...args);
  };
  p.controls.changed();
  for (let index = 0; index < count; index++) p.controls.changed();
  expect(reads).toBe(1);
  held.resolve();
  await vi.waitFor(() => expect(reads).toBe(2));
  expect(p.writes).toHaveLength(0);
});

it("offers a missing request retry with the exact original identity and payload", async () => {
  const p = await phone();
  await p.pick(); p.dropBeforeAdmission(); p.click("Save model");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("didn’t confirm"));
  p.lookupError(WireErrorCode.ERR_RESOURCE_NOT_FOUND); p.click("Check again");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("Send again"));
  p.click("Send again");
  await vi.waitFor(() => expect(p.writes).toHaveLength(2));
  expect(p.writes[1]).toEqual(p.writes[0]);
  expect(p.snapshot.model.saved.model).toBe("b");
});

it("resolving an access conflict keeps the independent staged model", async () => {
  const p = await phone();
  await p.pick(); p.click("Full Access");
  p.replace({ ...p.snapshot, access: { ...p.snapshot.access, revision: "desktop", applied: "auto" } });
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("Changed on Studio"));
  p.click("Use Studio’s");
  expect(document.querySelector(".model-pill").textContent).toContain("Fixture B");
  p.click("Save model");
  await vi.waitFor(() => expect(p.writes).toHaveLength(1));
  expect(p.writes[0].typedInput.model).toBe("b");
});

it("clears a finished result when reopening or staging another choice", async () => {
  const p = await phone(); p.click("Auto"); p.click("Save access");
  await vi.waitFor(() => expect(document.querySelector(".settings-status").textContent).toContain("Saved on Studio"));
  p.click("Full Access");
  expect(document.querySelector(".settings-status").textContent).not.toContain("Saved on Studio");
  p.click("Done"); p.trigger.click();
  expect(document.querySelector(".settings-status").textContent).not.toContain("Saved on Studio");
});

it("names unresolved access offline and lets a stale receipt be reconciled without replay", async () => {
  const p = await phone(); p.click("Full Access"); p.click("Save access"); p.lose(); p.click("Allow Full Access");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("didn’t confirm"));
  p.disconnect();
  expect(document.querySelector(".thread-settings-sheet section:last-child").textContent).toContain("Full Access:");
  p.stale(); p.reconnect();
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("Review current settings"));
  p.click("Review current settings");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("may still finish"));
  expect(p.writes).toHaveLength(1);
});

it("shows stale recovery after an earlier dispatching lookup with the same message", async () => {
  const p = await phone(); await p.pick(); p.dropBeforeAdmission(); p.click("Save model");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("didn’t confirm"));
  p.dispatching(); p.click("Check again");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("hasn’t confirmed"));
  p.stale(); p.click("Check again");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("Review current settings"));
});

it("releases a definite resend refusal while retaining lookup failures", async () => {
  const p = await phone(); await p.pick(); p.dropBeforeAdmission(); p.click("Save model");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("didn’t confirm"));
  p.lookupError(WireErrorCode.ERR_RESOURCE_NOT_FOUND); p.click("Check again");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("Send again"));
  p.refuseNext(); p.click("Send again");
  await vi.waitFor(() => expect([...document.querySelectorAll(".thread-settings-sheet button")].some(item => item.textContent === "Check again")).toBe(false));
  expect(document.querySelector(".settings-status").textContent).toMatch(/refused/i);
});

it("announces the latest settled group when an earlier model lookup is refused", async () => {
  const p = await phone(); await p.pick(); p.dropBeforeAdmission(); p.click("Save model");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("didn’t confirm"));
  p.click("Auto"); p.click("Save access");
  await vi.waitFor(() => expect(document.querySelector(".settings-status").textContent).toContain("Saved on Studio"));
  p.failLookup(); p.click("Check again");
  await vi.waitFor(() => expect(document.querySelector(".settings-status").textContent).toMatch(/Model.*refused/));
});

it("keeps one persistent named live region for unresolved outcomes", async () => {
  const p = await phone(); await p.pick(); p.dropBeforeAdmission(); p.click("Save model");
  const live = document.querySelector(".thread-settings-announcement");
  expect(live).not.toBeNull(); expect(live.getAttribute("role")).toBe("status");
  await vi.waitFor(() => expect(live.textContent).toContain("didn’t confirm"));
  expect(live.textContent).toContain("Fixture B");
  p.lookupError(WireErrorCode.ERR_RESOURCE_NOT_FOUND); p.click("Check again");
  await vi.waitFor(() => expect(live.textContent).toContain("did not find"));
  expect(document.querySelectorAll(".thread-settings-announcement")).toHaveLength(1);
  expect(document.querySelector(".thread-settings-announcement")).toBe(live);
});

it("keeps lookup failures pending when a stale resend control no longer permits dispatch", async () => {
  const p = await phone(); await p.pick(); p.dropBeforeAdmission(); p.click("Save model");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("didn’t confirm"));
  p.lookupError(WireErrorCode.ERR_RESOURCE_NOT_FOUND); p.click("Check again");
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain("Send again"));
  const stale = [...document.querySelectorAll(".thread-settings-sheet button")].find(item => item.textContent === "Send again");
  p.replace({ ...p.snapshot, writable: false });
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet .model-pill")).toBeNull());
  p.lookupError(WireErrorCode.ERR_SCOPE_DENIED); stale.click();
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).not.toContain("Send again"));
  expect([...document.querySelectorAll(".thread-settings-sheet button")].some(item => item.textContent === "Check again")).toBe(true);
  expect(p.writes).toHaveLength(1);
});
