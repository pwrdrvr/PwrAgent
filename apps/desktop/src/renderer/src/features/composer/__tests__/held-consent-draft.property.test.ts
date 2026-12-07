import fc from "fast-check";
import { expect, it } from "vitest";
import { reconcileComposerTokenMiserSend, type ComposerDraftSnapshot } from "../useComposerDraftStore";

it("carries consent only with the unchanged draft and never restores it after an edit or release", () => {
  const operation = fc.constantFrom("save", "edit", "copy-and-edit", "file", "keep");
  fc.assert(fc.property(fc.array(operation, { minLength: 1, maxLength: 20 }), (operations) => {
    const send = { kind: "turn" } as const;
    let draft: ComposerDraftSnapshot = { draft: "Original", skillTokens: [], imageAttachments: [], tokenMiserSend: send };
    let held = true;
    for (const op of operations) {
      const { tokenMiserSend: _previousSend, ...content } = draft;
      const next = op === "save" ? structuredClone(content)
        : op === "edit" ? { ...content, draft: `${content.draft} edited` }
        : op === "copy-and-edit" ? { ...draft, draft: `${content.draft} edited` }
        : op === "file" ? { ...content, fileAttachments: [{ id: "fixture-file", path: "/fixture/new.txt", label: "new.txt" }] }
        : { ...content, tokenMiserSend: null };
      held = held && (op === "save" || (op === "file" && content.fileAttachments?.[0]?.path === "/fixture/new.txt"));
      draft = reconcileComposerTokenMiserSend(draft, next);
      expect(draft.tokenMiserSend).toBe(held ? send : undefined);
      expect(draft.draft).toBe(next.draft);
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
