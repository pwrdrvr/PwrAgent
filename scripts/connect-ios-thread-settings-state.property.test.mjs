import fc from "fast-check";
import { expect, it } from "vitest";
import { ThreadSettingsDraft } from "../apps/ios/thread-settings-state";

function snapshot(revision, writable = true) {
  return { owner: "owner", thread: { backend: "codex", threadId: "fixture" }, writable,
    model: { revision }, access: { revision, editable: true } };
}

// The owner is the oracle for revisions and authorization. Local edits are
// separate from owner state and cannot make a late read or reply authoritative.
it("property: late snapshots and wrong receipts cannot overwrite edits or release another request", () => {
  fc.assert(fc.property(fc.array(fc.constantFrom("read", "edit", "begin", "late", "wrong", "revoke"), {
    minLength: 1, maxLength: 24, size: "max",
  }), steps => {
    const draft = new ThreadSettingsDraft("owner", "codex", "fixture");
    let revision = 0, sequence = 0, edit, pending, writable = true;
    draft.apply(snapshot("0"), ++sequence);
    for (const step of steps) {
      if (step === "read") {
        revision++;
        draft.apply(snapshot(String(revision), writable), ++sequence);
      } else if (step === "edit" && writable && !pending) {
        edit = { model: "fixture-b", effort: "high" };
        draft.stageModel(edit);
      } else if (step === "begin" && edit && !pending && !draft.model?.conflict && writable) {
        expect(draft.begin("model", "original")).toBe(true); pending = "original";
      } else if (step === "late") {
        const before = draft.snapshot;
        expect(draft.apply(snapshot("stale"), 0)).toBe(false);
        expect(draft.snapshot).toBe(before);
      } else if (step === "wrong") {
        expect(draft.settle("model", "other", true)).toBe(false);
      } else if (step === "revoke") {
        writable = false; edit = undefined;
        draft.apply(snapshot(String(++revision), false), ++sequence);
      }
      expect(draft.model?.value).toEqual(edit);
      expect(draft.pending.get("model")).toBe(pending);
      expect(draft.snapshot?.model.revision).toBe(String(revision));
    }
  }));
});

it("refuses a colliding backend or owner without adopting any of its settings", () => {
  const draft = new ThreadSettingsDraft("owner", "codex", "fixture");
  draft.apply(snapshot("before"), 1);
  for (const value of [
    { ...snapshot("wrong"), owner: "gateway" },
    { ...snapshot("wrong"), thread: { backend: "claude", threadId: "fixture" } },
    { ...snapshot("wrong"), thread: { backend: "codex", threadId: "another" } },
  ]) expect(() => draft.apply(value, 2)).toThrow(/different thread/);
  expect(draft.snapshot.model.revision).toBe("before");
});

it("requires an explicit conflict decision while keeping model and access edits independent", () => {
  const draft = new ThreadSettingsDraft("owner", "codex", "fixture");
  draft.apply(snapshot("before"), 1);
  draft.stageModel({ model: "fixture-b" });
  draft.stageAccess("full-access");
  draft.apply({ ...snapshot("before"), access: { revision: "desktop", editable: true } }, 2);
  expect(draft.model.conflict).toBe(false);
  expect(draft.access.conflict).toBe(true);
  expect(draft.begin("access", "request")).toBe(false);
  draft.resolve("access", true);
  expect(draft.access.revision).toBe("desktop");
  expect(draft.begin("access", "request")).toBe(true);
  expect(draft.begin("access", "duplicate")).toBe(false);
  expect(draft.settle("access", "request", true)).toBe(true);
  expect(draft.model.value).toEqual({ model: "fixture-b" });
});
