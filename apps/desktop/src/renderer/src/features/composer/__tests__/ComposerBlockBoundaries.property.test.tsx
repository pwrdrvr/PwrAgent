import { createRef } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/react";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { Composer } from "../Composer";
import {
  ComposerTiptapInput,
  getPositionAtDocumentDraftIndex,
} from "../ComposerTiptapInput";
import type { ComposerInputHandle } from "../ComposerInputTypes";
import type { ComposerDraftRecoveryCandidate } from "@pwragent/shared/contracts/composer-drafts";
import {
  buildThreadComposerScopeKey,
  type ComposerDraftSnapshot,
  type ComposerDraftStore,
  type ComposerPendingSteerSnapshot,
  type ComposerQueuedTurnSnapshot,
} from "../useComposerDraftStore";

function createTestDraftStore(): ComposerDraftStore {
  const drafts = new Map<string, ComposerDraftSnapshot>();
  const draftStacks = new Map<string, ComposerDraftSnapshot[]>();
  const pendingSteers = new Map<string, ComposerPendingSteerSnapshot>();
  const queuedTurns = new Map<string, ComposerQueuedTurnSnapshot[]>();
  return {
    hydrationStatus: "memory-only",
    getDraftScopeKeys: () => [...new Set([...drafts.keys(), ...draftStacks.keys()])],
    getQueuedScopeKeys: () => [...queuedTurns.keys()],
    delete: (scopeKey) => { drafts.delete(scopeKey); },
    get: (scopeKey) => drafts.get(scopeKey),
    popDraft: (scopeKey) => {
      const current = draftStacks.get(scopeKey) ?? [];
      const restored = current.at(-1);
      const next = current.slice(0, -1);
      if (next.length > 0) draftStacks.set(scopeKey, next);
      else draftStacks.delete(scopeKey);
      return restored;
    },
    pushDraft: (scopeKey, snapshot) => {
      draftStacks.set(scopeKey, [...(draftStacks.get(scopeKey) ?? []), snapshot]);
    },
    deletePendingSteer: (scopeKey) => { pendingSteers.delete(scopeKey); },
    deleteQueuedTurn: (scopeKey) => { queuedTurns.delete(scopeKey); },
    getPendingSteer: (scopeKey) => pendingSteers.get(scopeKey),
    getQueuedTurn: (scopeKey) => queuedTurns.get(scopeKey)?.[0],
    getQueuedTurns: (scopeKey) => queuedTurns.get(scopeKey) ?? [],
    getQueuedTurnVersion: () => 0,
    subscribeQueuedTurns: () => () => {},
    hasDraftContent: () => false,
    getDraftPresenceVersion: () => 0,
    subscribeDraftPresence: () => () => {},
    removeQueuedTurnAt: (scopeKey, index) => {
      const current = queuedTurns.get(scopeKey) ?? [];
      const next = [...current];
      const [removed] = next.splice(index, 1);
      if (next.length > 0) queuedTurns.set(scopeKey, next);
      else queuedTurns.delete(scopeKey);
      return removed;
    },
    removeQueuedTurnById: (scopeKey, id) => {
      const current = queuedTurns.get(scopeKey) ?? [];
      const index = current.findIndex((entry) => entry.id === id);
      if (index === -1) return undefined;
      const next = [...current];
      const [removed] = next.splice(index, 1);
      if (next.length > 0) queuedTurns.set(scopeKey, next);
      else queuedTurns.delete(scopeKey);
      return removed;
    },
    shiftQueuedTurn: (scopeKey) => {
      const current = queuedTurns.get(scopeKey) ?? [];
      const [first, ...rest] = current;
      if (rest.length > 0) queuedTurns.set(scopeKey, rest);
      else queuedTurns.delete(scopeKey);
      return first;
    },
    setPendingSteer: (scopeKey, snapshot) => { pendingSteers.set(scopeKey, snapshot); },
    setQueuedTurn: (scopeKey, snapshot) => { queuedTurns.set(scopeKey, [snapshot]); },
    setQueuedTurns: (scopeKey, snapshots) => {
      if (snapshots.length > 0) queuedTurns.set(scopeKey, snapshots);
      else queuedTurns.delete(scopeKey);
    },
    set: (scopeKey, snapshot) => { drafts.set(scopeKey, snapshot); },
  };
}

type SpecialBlockKind =
  | "codeBlock"
  | "blockquote"
  | "bulletList"
  | "orderedList"
  | "heading"
  | "horizontalRule"
  | "nestedQuoteList"
  | "nestedQuoteRule";

const SPECIAL_BLOCK_SAMPLES: Record<SpecialBlockKind, { markdown: string; topNodeType: string }> = {
  codeBlock: { markdown: "```ts\nconst answer = 42;\n```", topNodeType: "codeBlock" },
  blockquote: { markdown: "> Quoted line", topNodeType: "blockquote" },
  bulletList: { markdown: "- Bullet item", topNodeType: "bulletList" },
  orderedList: { markdown: "1. Ordered item", topNodeType: "orderedList" },
  heading: { markdown: "## Section title", topNodeType: "heading" },
  horizontalRule: { markdown: "---", topNodeType: "horizontalRule" },
  nestedQuoteList: { markdown: "> - Nested quoted bullet", topNodeType: "blockquote" },
  nestedQuoteRule: { markdown: "> ---", topNodeType: "blockquote" },
};

const ALL_SPECIAL_BLOCKS: readonly SpecialBlockKind[] = [
  "codeBlock",
  "blockquote",
  "bulletList",
  "orderedList",
  "heading",
  "horizontalRule",
  "nestedQuoteList",
  "nestedQuoteRule",
];

const TEXT_CONTAINING_SPECIAL_BLOCKS: readonly SpecialBlockKind[] = [
  "codeBlock",
  "blockquote",
  "bulletList",
  "orderedList",
  "heading",
  "nestedQuoteList",
];

function mountEditor(initialValue: string) {
  let latestValue = initialValue;
  const onChange = vi.fn((next: string) => {
    latestValue = next;
  });
  const view = render(
    <ComposerTiptapInput
      id="boundary-test-editor"
      label="Reply"
      markdownConversion
      onChange={onChange}
      placeholder="Reply"
      skillTokens={[]}
      value={initialValue}
    />,
  );
  const textbox = view.getByRole("textbox", { name: "Reply" });
  const editor = (textbox as HTMLElement & { editor: Editor }).editor;
  return {
    view,
    textbox,
    editor,
    onChange,
    getLatestValue: () => latestValue,
  };
}

function triggerBackspace(_editor: Editor, textbox: HTMLElement): void {
  fireEvent.keyDown(textbox, { key: "Backspace" });
}

describe("Composer block boundaries", () => {
  it.each(TEXT_CONTAINING_SPECIAL_BLOCKS)(
    "does not inject a phantom trailing empty paragraph after %s",
    (kind) => {
      const sample = SPECIAL_BLOCK_SAMPLES[kind];
      const { view, editor } = mountEditor(sample.markdown);
      try {
        expect(editor.state.doc.childCount).toBe(1);
        expect(editor.state.doc.lastChild?.type.name).toBe(sample.topNodeType);
      } finally {
        view.unmount();
      }
    },
  );

  it.each(ALL_SPECIAL_BLOCKS)(
    "pressing ArrowUp or ArrowLeft at the start of an initial %s inserts a paragraph above it once",
    (kind) => {
      const sample = SPECIAL_BLOCK_SAMPLES[kind];
      for (const key of ["ArrowUp", "ArrowLeft"] as const) {
        const { view, textbox, editor } = mountEditor(sample.markdown);
        try {
          act(() => {
            editor.commands.focus("start");
          });
          act(() => {
            fireEvent.keyDown(textbox, { key });
          });
          expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
          expect(editor.state.doc.firstChild?.textContent).toBe("");
          expect(editor.state.doc.child(1)?.type.name).toBe(sample.topNodeType);
          expect(editor.state.selection.from).toBe(1);

          // Repeating the key in the newly created empty paragraph must not spawn a second one.
          const countAfterFirst = editor.state.doc.childCount;
          act(() => {
            fireEvent.keyDown(textbox, { key });
          });
          expect(editor.state.doc.childCount).toBe(countAfterFirst);
        } finally {
          view.unmount();
        }
      }
    },
  );

  it.each(ALL_SPECIAL_BLOCKS)(
    "pressing ArrowDown at the end of a trailing %s inserts a paragraph below it, and Backspace removes it",
    (kind) => {
      const sample = SPECIAL_BLOCK_SAMPLES[kind];
      const { view, textbox, editor } = mountEditor(sample.markdown);
      try {
        act(() => {
          editor.commands.focus("end");
        });
        act(() => {
          fireEvent.keyDown(textbox, { key: "ArrowDown" });
        });
        expect(editor.state.doc.lastChild?.type.name).toBe("paragraph");
        expect(editor.state.doc.lastChild?.textContent).toBe("");
        expect(editor.state.doc.childCount).toBe(2);

        // Pressing ArrowDown again in the trailing empty paragraph must not spawn another one.
        act(() => {
          fireEvent.keyDown(textbox, { key: "ArrowDown" });
        });
        expect(editor.state.doc.childCount).toBe(2);

        // Pressing Backspace inside the trailing empty paragraph must remove it cleanly.
        act(() => {
          triggerBackspace(editor, textbox);
        });
        expect(editor.state.doc.childCount).toBe(1);
        expect(editor.state.doc.lastChild?.type.name).toBe(sample.topNodeType);
      } finally {
        view.unmount();
      }
    },
  );

  it.each([
    { kind: "orderedList" as const, presses: 2 },
    { kind: "bulletList" as const, presses: 2 },
    { kind: "blockquote" as const, presses: 2 },
    { kind: "codeBlock" as const, presses: 3 },
    { kind: "heading" as const, presses: 1 },
    { kind: "horizontalRule" as const, presses: 1 },
    { kind: "nestedQuoteRule" as const, presses: 1 },
  ])(
    "Shift+Enter exits a trailing $kind to a deletable paragraph below it",
    ({ kind, presses }) => {
      const sample = SPECIAL_BLOCK_SAMPLES[kind];
      const { view, textbox, editor } = mountEditor(sample.markdown);
      try {
        act(() => {
          editor.commands.focus("end");
        });
        for (let i = 0; i < presses; i += 1) {
          act(() => {
            fireEvent.keyDown(textbox, { key: "Enter", shiftKey: true });
          });
        }
        expect(editor.state.doc.childCount).toBe(2);
        expect(editor.state.doc.lastChild?.type.name).toBe("paragraph");
        expect(editor.state.doc.lastChild?.textContent).toBe("");

        // Backspace removes the created trailing paragraph cleanly.
        act(() => {
          triggerBackspace(editor, textbox);
        });
        expect(editor.state.doc.childCount).toBe(1);
        expect(editor.state.doc.lastChild?.type.name).toBe(sample.topNodeType);
      } finally {
        view.unmount();
      }
    },
  );

  it("maps draftIndex 0 on an initial horizontalRule to 0 and preserves isSelectionAtStart on deferred pending selection", () => {
    const inputRef = createRef<ComposerInputHandle>();
    const onChange = vi.fn();
    const { rerender } = render(
      <ComposerTiptapInput
        ref={inputRef}
        id="hr-pending-selection"
        label="Reply"
        markdownConversion
        onChange={onChange}
        placeholder="Reply"
        skillTokens={[]}
        value=""
      />,
    );
    const textbox = screen.getByRole("textbox", { name: "Reply" });
    const editor = (textbox as HTMLElement & { editor: Editor }).editor;

    // Update props to a draft starting with a horizontal rule followed by a
    // paragraph and request selection (0, 0) via setSelectionRange.
    const nextValue = "---\n\nFollow-up";
    rerender(
      <ComposerTiptapInput
        ref={inputRef}
        id="hr-pending-selection"
        label="Reply"
        markdownConversion
        onChange={onChange}
        placeholder="Reply"
        skillTokens={[]}
        value={nextValue}
      />,
    );
    expect(getPositionAtDocumentDraftIndex(editor.state.doc, 0, "markdown")).toBe(0);
    act(() => {
      inputRef.current?.setSelectionRange(0, 0);
    });
    expect(inputRef.current?.isSelectionAtStart).toBe(true);
    expect(editor.state.selection.from).toBe(0);
  });

  it("prior-prompt ArrowUp/ArrowDown recovery cycles cleanly through prompts starting with any special block", async () => {
    const draftStore = createTestDraftStore();
    const prompts = [
      "> Quoted prior prompt",
      "```ts\nconst x = 1;\n```",
      "1. Ordered list prior prompt",
      "- Bullet list prior prompt",
      "## Heading prior prompt",
      "---",
      "---\n\nRule with follow-up",
      "> ---",
      "**Bold** prior prompt",
      "Plain prior prompt",
    ];
    const recoveryCandidates: ComposerDraftRecoveryCandidate[] = prompts.map((text, index) => ({
      id: `rec-${index}`,
      scopeKey: buildThreadComposerScopeKey("codex", "thread-1"),
      scopeKind: "thread",
      text,
      skillTokens: [],
      imageAttachments: [],
      status: "sent",
      createdAt: prompts.length - index,
      updatedAt: prompts.length - index,
      contentHash: `h-${index}`,
      charCount: text.length,
    }));
    draftStore.listRecoveryCandidates = vi.fn(async () => recoveryCandidates);

    render(
      <Composer
        desktopApi={{
          onAgentEvent: () => () => undefined,
          startTurn: vi.fn(),
        }}
        disabled={false}
        draftStore={draftStore}
        skills={[]}
        thread={{
          id: "thread-1",
          title: "Recovery block test",
          titleSource: "explicit",
          source: "codex",
          linkedDirectories: [],
          inbox: { inInbox: false },
        }}
      />,
    );

    const input = screen.getByLabelText("Reply") as HTMLElement & { value?: string; editor?: Editor };

    // Cycle up through every single candidate without inserting blank lines above them.
    for (const expected of prompts) {
      fireEvent.keyDown(input, { key: "ArrowUp" });
      await waitFor(() => {
        expect(input.value).toBe(expected);
      });
    }

    // Cycle back down through every candidate to empty.
    for (let i = prompts.length - 2; i >= 0; i -= 1) {
      fireEvent.keyDown(input, { key: "ArrowDown" });
      await waitFor(() => {
        expect(input.value).toBe(prompts[i]);
      });
    }

    fireEvent.keyDown(input, { key: "ArrowDown" });
    await waitFor(() => {
      expect(input.value).toBe("");
    });

    // After recalling a blockquote prompt and moving the caret (ending recovery
    // cycling), ArrowUp at the start now escapes the blockquote normally.
    fireEvent.keyDown(input, { key: "ArrowUp" });
    await waitFor(() => {
      expect(input.value).toBe("> Quoted prior prompt");
    });
    const editor = input.editor!;
    act(() => {
      editor.commands.focus("end");
    });
    // Pressing a non-arrow key or moving caret away clears active recovery.
    fireEvent.keyDown(input, { key: "ArrowRight" });
    act(() => {
      editor.commands.focus("start");
    });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    await waitFor(() => {
      expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
      expect(editor.state.doc.child(1)?.type.name).toBe("blockquote");
    });
  });

  it("model-based random block boundary editing sequences preserve invariants", () => {
    type Op = "start" | "end" | "arrowUp" | "arrowDown" | "arrowLeft" | "shiftEnter" | "backspace";
    const blockArb = fc.constantFrom<SpecialBlockKind>(...ALL_SPECIAL_BLOCKS);
    const opsArb = fc.array(
      fc.constantFrom<Op>("start", "end", "arrowUp", "arrowDown", "arrowLeft", "shiftEnter", "backspace"),
      { minLength: 1, maxLength: 16, size: "max" },
    );

    fc.assert(
      fc.property(blockArb, opsArb, (kind, ops) => {
        const sample = SPECIAL_BLOCK_SAMPLES[kind];
        const { view, textbox, editor } = mountEditor(sample.markdown);
        try {
          for (const op of ops) {
            const beforeCount = editor.state.doc.childCount;
            const beforeLastEmptyParagraph =
              editor.state.doc.lastChild?.type.name === "paragraph"
              && editor.state.doc.lastChild.content.size === 0;
            const beforeFirstEmptyParagraph =
              editor.state.doc.firstChild?.type.name === "paragraph"
              && editor.state.doc.firstChild.content.size === 0;

            act(() => {
              if (op === "start") {
                editor.commands.focus("start");
              } else if (op === "end") {
                editor.commands.focus("end");
              } else if (op === "arrowUp") {
                fireEvent.keyDown(textbox, { key: "ArrowUp" });
              } else if (op === "arrowDown") {
                fireEvent.keyDown(textbox, { key: "ArrowDown" });
              } else if (op === "arrowLeft") {
                fireEvent.keyDown(textbox, { key: "ArrowLeft" });
              } else if (op === "shiftEnter") {
                fireEvent.keyDown(textbox, { key: "Enter", shiftKey: true });
              } else if (op === "backspace") {
                triggerBackspace(editor, textbox);
              }
            });

            expect(editor.state.doc.childCount).toBeGreaterThanOrEqual(1);
            // Repeating ArrowDown when already ending in an empty paragraph never spawns another block.
            if (op === "arrowDown" && beforeLastEmptyParagraph) {
              expect(editor.state.doc.childCount).toBe(beforeCount);
            }
            // Repeating ArrowUp/ArrowLeft when already starting with an empty paragraph never spawns another block.
            if ((op === "arrowUp" || op === "arrowLeft") && beforeFirstEmptyParagraph) {
              expect(editor.state.doc.childCount).toBe(beforeCount);
            }
          }
        } finally {
          view.unmount();
        }
      }),
      { numRuns: 5 },
    );
  });
});
