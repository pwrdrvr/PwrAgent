import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { type ComponentProps } from "react";
import { afterEach, expect, it } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { Composer } from "../Composer";
import {
  buildThreadComposerScopeKey,
  useComposerDraftStore,
  type ComposerDraftStore,
} from "../useComposerDraftStore";

// Promise: when the operator opens a thread and the composer takes the
// keyboard, the caret sits at the END of that thread's draft, so the next
// keystroke continues the draft instead of prefixing it. Each thread switch
// mounts a fresh editor, and ProseMirror starts a new document's selection at
// its start, which put every returning draft's caret before its first word.
//
// Scope: entering a thread. Re-opening the thread already on screen keeps the
// editor and the caret the operator left in it, so that step only checks
// focus. Draft contents come from the operator's own edits in this composer;
// the property does not model another window editing the same draft.

afterEach(cleanup);

const codexBackend: BackendSummary = {
  kind: "codex",
  label: "OpenAI",
  available: true,
  methods: ["thread/start", "turn/start"],
  capabilities: {
    listThreads: true,
    createThread: true,
    resumeThread: true,
    archiveThread: true,
    restoreThread: true,
    archiveWorktree: true,
    restoreWorktree: true,
    renameThread: true,
    readThread: true,
    startTurn: true,
    interruptTurn: true,
    steerTurn: true,
    transcriptPagination: false,
    toolUse: false,
    approvalRequests: true,
    multiDirectoryThreads: true,
  },
  executionModes: [
    { mode: "default", label: "Default Access", available: true, isDefault: true },
  ],
};

const THREAD_IDS = ["thread-a", "thread-b", "thread-c"] as const;
type ThreadId = (typeof THREAD_IDS)[number];

function threadSummary(id: ThreadId): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title: id,
    titleSource: "explicit",
    linkedDirectories: [],
    inbox: { inInbox: false },
  };
}

type FocusRequest = ComponentProps<typeof Composer>["focusRequest"];

type Command =
  /** Open a thread the way a sidebar click or a ⌘K jump does. */
  | { kind: "open"; thread: ThreadId }
  /** Replace the draft, as typing or a paste would. */
  | { kind: "edit"; text: string }
  /** Move the caret to the draft's start (Home / ⌘↑). */
  | { kind: "caretHome" }
  /** Click somewhere else so the composer loses focus. */
  | { kind: "blur" };

const draftText = fc.constantFrom(
  "",
  "Continue the refactor",
  "First line\nSecond line",
  "Para one\n\nPara two",
);

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("open" as const), thread: fc.constantFrom(...THREAD_IDS) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("edit" as const), text: draftText }) },
  { weight: 1, arbitrary: fc.constant({ kind: "caretHome" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "blur" as const }) },
);

/** Seeded drafts per thread, then the operator's commands. */
type Scenario = [seeds: [string, string, string], commands: Command[]];

const scenario: fc.Arbitrary<Scenario> = fc.tuple(
  fc.tuple(draftText, draftText, draftText),
  fc.array(command, { minLength: 1, maxLength: 12 }),
);

async function settle(): Promise<void> {
  // Composer effects, then the editor's queued frame, then any timer the
  // scope transition scheduled.
  for (let index = 0; index < 2; index++) {
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }
}

function reply(): HTMLElement & { selectionStart: number; selectionEnd: number; value: string } {
  return screen.getByLabelText("Reply") as HTMLElement & {
    selectionStart: number;
    selectionEnd: number;
    value: string;
  };
}

export async function replayThreadEntryCaret([seeds, commands]: Scenario): Promise<void> {
  let store: ComposerDraftStore | undefined;
  const seeded = new Map<ThreadId, string>(THREAD_IDS.map((id, index) => [id, seeds[index]!]));
  // The model: each thread's draft as the operator last left it.
  const drafts = new Map(seeded);

  function Harness(props: { thread: ThreadId; focusRequest?: FocusRequest }) {
    const draftStore = useComposerDraftStore();
    if (!store) {
      store = draftStore;
      for (const [id, draft] of seeded) {
        if (!draft) continue;
        draftStore.set(buildThreadComposerScopeKey("codex", id), {
          draft,
          skillTokens: [],
          imageAttachments: [],
        });
      }
    }
    return (
      <>
        <button type="button">Jump origin</button>
        <button type="button">Elsewhere</button>
        <Composer
          backends={[codexBackend]}
          draftStore={draftStore}
          skills={[]}
          thread={threadSummary(props.thread)}
          focusRequest={props.focusRequest}
        />
      </>
    );
  }

  let current: ThreadId = "thread-a";
  let requestId = 0;
  const view = render(<Harness thread={current} />);
  await settle();
  try {
    for (const [step, cmd] of commands.entries()) {
      const label = `${step}: ${JSON.stringify(cmd)}`;
      if (cmd.kind === "open") {
        const origin = screen.getByRole("button", { name: "Jump origin" });
        act(() => origin.focus());
        const entering = cmd.thread !== current;
        current = cmd.thread;
        const request = { threadKey: `codex:${current}`, id: ++requestId, origin };
        view.rerender(<Harness thread={current} focusRequest={request} />);
        await settle();
        const input = reply();
        const draft = drafts.get(current)!;
        const observed = {
          label,
          focused: document.activeElement === input,
          value: input.value,
          ...(entering ? { caret: [input.selectionStart, input.selectionEnd] } : {}),
        };
        expect(observed).toEqual({
          label,
          focused: true,
          value: draft,
          ...(entering ? { caret: [draft.length, draft.length] } : {}),
        });
        view.rerender(<Harness thread={current} />);
      } else if (cmd.kind === "edit") {
        fireEvent.change(reply(), { target: { value: cmd.text } });
        drafts.set(current, cmd.text);
        await settle();
      } else if (cmd.kind === "caretHome") {
        const input = reply() as unknown as HTMLInputElement;
        act(() => {
          input.focus();
          input.setSelectionRange(0, 0);
        });
      } else {
        act(() => screen.getByRole("button", { name: "Elsewhere" }).focus());
      }
    }
  } finally {
    view.unmount();
  }
}

// Shrunk counterexample: returning to a thread whose draft was seeded put the
// caret before the draft's first character.
it("puts the caret at the end of a returning thread's draft", async () => {
  await replayThreadEntryCaret([
    ["", "Continue the refactor", ""],
    [{ kind: "open", thread: "thread-b" }],
  ]);
});

// Shrunk counterexample: a draft typed in this session, left, and come back to.
it("puts the caret at the end of a draft typed before switching away", async () => {
  await replayThreadEntryCaret([
    ["", "", ""],
    [
      { kind: "edit", text: "First line\nSecond line" },
      { kind: "caretHome" },
      { kind: "open", thread: "thread-b" },
      { kind: "open", thread: "thread-a" },
    ],
  ]);
});

// A rendered fixture, so CI keeps five runs (see the property-testing
// budget). A local search raised this to 300 with no new counterexample.
it("opens every thread with the caret at the end of its draft", async () => {
  await fc.assert(fc.asyncProperty(scenario, replayThreadEntryCaret), {
    numRuns: 5,
  });
}, 20_000);

function mountUnfocusedDraft(draft: string) {
  function Harness(props: { focusRequest?: FocusRequest }) {
    const draftStore = useComposerDraftStore();
    if (!draftStore.get(buildThreadComposerScopeKey("codex", "thread-a"))) {
      draftStore.set(buildThreadComposerScopeKey("codex", "thread-a"), {
        draft,
        skillTokens: [],
        imageAttachments: [],
      });
    }
    return (
      <>
        <button type="button">Jump origin</button>
        <Composer
          backends={[codexBackend]}
          draftStore={draftStore}
          skills={[{ name: "skill-one", path: "/skills/skill-one/SKILL.md" } as never]}
          thread={threadSummary("thread-a")}
          focusRequest={props.focusRequest}
        />
      </>
    );
  }
  const view = render(<Harness />);
  return {
    focus: async () => {
      const origin = screen.getByRole("button", { name: "Jump origin" });
      act(() => origin.focus());
      view.rerender(<Harness focusRequest={{ threadKey: "codex:thread-a", id: 1, origin }} />);
      await settle();
    },
  };
}

// The caret used to move to the end when the editor mounted. The skill and
// slash pickers read the caret, so a draft ending in a trigger opened its
// menu on an editor nobody had focused. The caret moves on the focus handoff.
it.each(["Use $sk", "/rev"])("leaves the %s draft's picker closed until the composer takes focus", async (draft) => {
  const { focus } = mountUnfocusedDraft(draft);
  await settle();
  expect({
    focused: document.activeElement === reply(),
    listboxes: screen.queryAllByRole("listbox").length,
  }).toEqual({ focused: false, listboxes: 0 });
  await focus();
  expect(reply()).toHaveFocus();
  expect([reply().selectionStart, reply().selectionEnd]).toEqual([draft.length, draft.length]);
});
