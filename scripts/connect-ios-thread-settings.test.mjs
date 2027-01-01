import { readFileSync } from "node:fs";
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
  let snapshot = settingsFixture(options), unanswered = false, last;
  const writes = [], reads = [];
  const receipt = input => ({ ...input, state: "completed", outcome: "completed", payloadHash: new Uint8Array(32), snapshot: {} });
  const client = {
    peer: "owner",
    async command(input) {
      writes.push(structuredClone(input)); last = input;
      if (input.tag === "execution.set") snapshot.access = { ...snapshot.access, applied: input.typedInput.mode, revision: "access-after" };
      else snapshot.model = { ...snapshot.model, revision: "model-after",
        saved: { model: input.typedInput.model, effort: input.typedInput.modelOptions.reasoningEffort } };
      if (unanswered) throw { uncertain: true };
      return receipt(input);
    },
    async receipt() { return receipt(last); },
  };
  const viewer = {
    connect: options.connect ?? 29, scopes: 15, operations: () => client,
    async read(method, params) {
      expect(method).toBe("connect.settings");
      reads.push(decodeValue(threadSettingsRequest, params));
      return projectValue(threadSettingsSnapshot, snapshot).wire;
    },
  };
  const { threadSettings } = await import("../apps/ios/thread-settings");
  const controls = threadSettings({ id: "fixture", backend: "codex", title: "Synthetic task" }, () => "Studio", lifetime.signal,
    () => ({ session: viewer, denied: false }));
  controls.update();
  const trigger = document.getElementById("thread-settings");
  trigger.click();
  await vi.waitFor(() => expect(document.querySelector(".thread-settings-sheet").textContent).toContain(options.connect < 29 ? "Update PwrAgent" : "Fixture A"));
  const click = (text, scope = document.querySelector(".thread-settings-sheet")) => {
    const item = [...scope.querySelectorAll("button")].find(item => item.textContent === text);
    expect(item, text).toBeTruthy(); item.click(); return item;
  };
  return { controls, writes, reads, trigger, click, viewer,
    replace(value) { snapshot = value; controls.changed(); }, get snapshot() { return snapshot; },
    lose() { unanswered = true; },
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

it.each([{ writable: false }, { connect: 28 }])("shows a read-only or update explanation without settings commands: %j", async options => {
  const p = await phone(options);
  expect(document.querySelector(".thread-settings-sheet .model-pill")).toBeNull();
  expect(document.querySelector(".settings-access-options")).toBeNull();
  expect(p.writes).toEqual([]);
  if (options.connect === 28) expect(p.reads).toEqual([]);
});
