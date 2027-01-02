import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  MoveQueuedTurnResponse,
  SetQueuedTurnPausedRequest,
  SetQueuedTurnPausedResponse,
} from "@pwragent/shared/contracts/agent";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { Composer } from "../Composer";
import {
  buildThreadComposerScopeKey,
  useComposerDraftStore,
  type ComposerQueuedTurnSnapshot,
} from "../useComposerDraftStore";

// Promise: a keyboard-only user never loses the keyboard. After any
// keystroke settles, focus is in the Reply input or inside a composer
// panel that is still on screen; it is never stranded on <body>, which
// would send the next keystroke nowhere.

afterEach(cleanup);

const codexBackend: BackendSummary = {
  kind: "codex",
  label: "OpenAI",
  available: true,
  methods: ["thread/start", "turn/start", "review/start"],
  capabilities: {
    listThreads: true,
    createThread: true,
    forkThread: true,
    resumeThread: true,
    archiveThread: true,
    restoreThread: true,
    archiveWorktree: true,
    restoreWorktree: true,
    renameThread: true,
    readThread: true,
    startTurn: true,
    startReview: true,
    reviewRunMode: true,
    reviewAutoFix: true,
    reviewPullRequestSet: true,
    reviewCodexSubAgent: true,
    reviewRunner: true,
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

const thread: NavigationThreadSummary = {
  id: "thread-a",
  source: "codex",
  title: "Thread A",
  titleSource: "explicit",
  gitBranch: "feature/focus",
  linkedDirectories: [{
    id: "/repo/project",
    kind: "worktree",
    label: "project",
    path: "/repo/project",
    worktreePath: "/repo/project",
    gitBranch: "feature/focus",
  }],
  inbox: { inInbox: false },
};

type Admission = "accept" | "reject";

function mountComposer(options: { busy: boolean; admission: Admission; attachments?: boolean }) {
  const startReview = vi.fn(async () => {
    if (options.admission === "reject") throw new Error("Review was rejected");
    return { backend: "codex" as const, threadId: thread.id, reviewThreadId: thread.id, turnId: "review-turn" };
  });
  const createScheduledThreadAction = vi.fn(async () => {
    if (options.admission === "reject") throw new Error("Review was rejected");
    return {
      action: {
        id: "sched-review",
        backend: "codex" as const,
        threadId: thread.id,
        kind: "review" as const,
        origin: "desktop" as const,
        status: "queued" as const,
        queueEntryId: "queue-review",
        scheduledFor: Date.now(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        displayText: "Review current changes",
      },
    };
  });
  const startTurn = vi.fn(async () => {
    if (options.admission === "reject") throw new Error("Turn was rejected");
    return { backend: "codex" as const, threadId: thread.id, turnId: "turn-1" };
  });
  const desktopApi = {
    onAgentEvent: () => () => undefined,
    startReview,
    startTurn,
    createScheduledThreadAction,
  } as unknown as DesktopApi;
  let seeded = false;
  function Harness() {
    const store = useComposerDraftStore();
    if (options.attachments && !seeded) {
      seeded = true;
      store.set(buildThreadComposerScopeKey(thread.source, thread.id, { scope: "local" }), {
        draft: "",
        skillTokens: [],
        imageAttachments: [{ id: "image", name: "fixture.png", size: 1, type: "image/png", url: "data:image/png;base64,AA==" }],
        fileAttachments: [{ id: "file", label: "fixture.txt", path: "/fixture.txt" }],
      });
    }
    return (
      <Composer
        activeTurnId={options.busy ? "active-turn" : undefined}
        backends={[codexBackend]}
        desktopApi={desktopApi}
        disabled={false}
        draftStore={store}
        skills={[]}
        thread={thread}
        threadBusy={options.busy}
      />
    );
  }
  render(<Harness />);
  return { startReview, createScheduledThreadAction };
}

function reply(): HTMLElement {
  return screen.getByLabelText("Reply");
}

/** The review panel takes the Reply input's place while it is open. */
function replyIfShown(): HTMLElement | null {
  return screen.queryByLabelText("Reply");
}

function reviewPanel(): HTMLElement | null {
  return screen.queryByRole("group", { name: "Review target" });
}

async function nextFrame(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
}

async function settle(): Promise<void> {
  // jsdom drops focus from disabled controls after running frame callbacks.
  // In that case Tiptap applies the resulting focus request on the next frame.
  const focusWillDrop = document.activeElement?.matches(":disabled");
  await nextFrame();
  if (focusWillDrop) await nextFrame();
}

/** A keystroke lands on whatever has focus, as it does for a real user. */
async function press(key: string): Promise<void> {
  const target = document.activeElement ?? document.body;
  await act(async () => {
    fireEvent.keyDown(target, { key });
  });
  await settle();
}

function describeFocus(): string {
  const active = document.activeElement;
  if (!active || active === document.body) return "body";
  if (active === replyIfShown()) return "reply";
  const panel = reviewPanel();
  if (panel?.contains(active)) {
    return `review-panel:${active.getAttribute("aria-label") ?? active.textContent?.trim().slice(0, 24) ?? active.tagName}`;
  }
  return `elsewhere:${active.tagName}:${active.getAttribute("aria-label") ?? ""}`;
}

function expectKeyboardFocusKept(label: string, userMovedAway: boolean): void {
  const where = describeFocus();
  // Once the user clicks away, the composer must not pull focus back; it
  // stays wherever the user put it. Otherwise a keystroke must have
  // somewhere to go: the input, the review panel, or a surface the
  // composer opened (a menu or dialog).
  const ok = userMovedAway
    ? where === "body"
    : where !== "body" && !document.activeElement?.matches(":disabled");
  expect({ label, where, ok }).toEqual({ label, where, ok: true });
}

function composerButtons(): HTMLButtonElement[] {
  const form = document.querySelector("form.composer");
  return form
    ? [...form.querySelectorAll<HTMLButtonElement>("button:not([disabled])")]
      .filter((button) => !button.closest("[hidden], [inert]"))
    : [];
}

type Command =
  | { kind: "type-review" }
  | { kind: "type-text" }
  | { kind: "key"; key: "Enter" | "Escape" | "ArrowRight" | "ArrowLeft" }
  // Activate the nth enabled composer button the way a pointer does:
  // focus it, then click.
  | { kind: "button"; pick: number }
  // The same, by accessible name, for the pinned counterexamples.
  | { kind: "button"; name: string }
  | { kind: "click-away" }
  | { kind: "focus-reply" };

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 2, arbitrary: fc.constant({ kind: "type-review" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "type-text" as const }) },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("key" as const),
      key: fc.constantFrom("Enter" as const, "Escape" as const, "ArrowRight" as const, "ArrowLeft" as const),
    }),
  },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("button" as const), pick: fc.nat({ max: 40 }) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "click-away" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "focus-reply" as const }) },
);

type Scenario = [busy: boolean, admission: Admission, attachments: boolean, commands: Command[]];

async function replay([busy, admission, attachments, commands]: Scenario): Promise<void> {
  cleanup();
  mountComposer({ busy, admission, attachments });
  await settle();
  act(() => reply().focus());
  let userMovedAway = false;
  for (const [step, cmd] of commands.entries()) {
    const replyFocused = Boolean(replyIfShown()) && document.activeElement === replyIfShown();
    if (cmd.kind === "type-review" || cmd.kind === "type-text") {
      // Typing reaches the input only while it has focus.
      if (!replyFocused) continue;
      fireEvent.change(reply(), { target: { value: cmd.kind === "type-review" ? "/review" : "draft text" } });
      await settle();
    } else if (cmd.kind === "key") {
      await press(cmd.key);
    } else if (cmd.kind === "button") {
      const buttons = composerButtons();
      const button = "name" in cmd
        ? buttons.find((candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent?.trim()) === cmd.name)
        : buttons[cmd.pick % (buttons.length || 1)];
      if (!button) {
        if ("name" in cmd) throw new Error(`No composer button named ${cmd.name}`);
        continue;
      }
      act(() => button.focus());
      userMovedAway = false;
      await act(async () => {
        fireEvent.click(button);
      });
      await settle();
    } else if (cmd.kind === "click-away") {
      // A click on something that cannot take focus (transcript text)
      // leaves focus on <body>.
      act(() => (document.activeElement as HTMLElement | null)?.blur());
      userMovedAway = true;
      await settle();
    } else {
      const input = replyIfShown();
      if (!input) continue;
      act(() => input.focus());
      userMovedAway = false;
    }
    expectKeyboardFocusKept(`${step}: ${JSON.stringify(cmd)}`, userMovedAway);
    // A surface the composer opened elsewhere (a menu, a dialog) is out of
    // this model's scope; close it before the next step.
    if (describeFocus().startsWith("elsewhere:")) await press("Escape");
  }
}

describe("composer keyboard focus", () => {
  // Reported: `/review`, Enter, Enter. The first Enter opens the review
  // panel and focuses its "Current changes" option; the second starts the
  // review, the panel unmounts with the focused option, and focus fell to
  // <body> until the user clicked back into the composer.
  it.each([
    ["starts immediately", false, "accept"],
    ["queues behind a busy turn", true, "accept"],
    ["is rejected", false, "reject"],
    ["is rejected while queued", true, "reject"],
  ] as const)("keeps keyboard focus when /review Enter Enter %s", async (_label, busy, admission) => {
    const api = mountComposer({ busy, admission });
    act(() => reply().focus());
    fireEvent.change(reply(), { target: { value: "/review" } });
    await press("Enter");
    expect(reviewPanel()).toBeInTheDocument();
    await press("Enter");
    expect(busy ? api.createScheduledThreadAction : api.startReview).toHaveBeenCalledOnce();
    if (admission === "accept") {
      expect(describeFocus()).toBe("reply");
    } else {
      // A rejected review reopens the panel with its error, and the option
      // the user pressed Enter on holds focus again so they can retry.
      expect(reviewPanel()).toBeInTheDocument();
      expect(document.activeElement).toHaveAttribute("aria-pressed", "true");
    }
  });

  it("keeps focus in the Reply input after a pointer click on Start review", async () => {
    mountComposer({ busy: false, admission: "accept" });
    act(() => reply().focus());
    fireEvent.change(reply(), { target: { value: "/review" } });
    await press("Enter");
    const start = screen.getAllByRole("button", { name: "Start review" }).at(-1)!;
    act(() => start.focus());
    await act(async () => {
      fireEvent.click(start);
    });
    await settle();
    expect(describeFocus()).toBe("reply");
  });

  // Counterexamples the generated search shrank to, against the first
  // version of the fix.
  it.each<[string, Scenario]>([
    // Removing an attachment while the review panel is open: the panel has
    // replaced the Reply input, so focus goes to the selected review target.
    ["removing an attachment under the review panel", [false, "accept", true, [
      { kind: "type-review" },
      { kind: "key", key: "Enter" },
      { kind: "button", name: "Remove fixture.png" },
    ]]],
    // Send disables itself while the turn starts; Chromium drops focus from
    // a disabled control before the button is enabled again.
    ["sending attachments with the Send button", [false, "accept", true, [
      { kind: "button", name: "Send" },
    ]]],
    // Queue disables itself once its draft is queued, and the editor is not
    // ready to take focus in the same tick.
    ["queueing attachments behind a busy turn", [true, "accept", true, [
      { kind: "button", name: "Queue" },
    ]]],
    ["dismissing the review panel's chosen attachment then starting the review", [false, "accept", true, [
      { kind: "type-review" },
      { kind: "key", key: "Enter" },
      { kind: "button", name: "Remove fixture.txt" },
      { kind: "key", key: "Enter" },
    ]]],
  ])("keeps keyboard focus when %s", (_label, scenario) => replay(scenario));

  it("never strands keyboard focus across review panel sequences", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.tuple(
          fc.boolean(),
          fc.constantFrom<Admission>("accept", "reject"),
          fc.boolean(),
          fc.array(command, { minLength: 1, maxLength: 8, size: "max" }),
        ),
        replay,
      ),
      { numRuns: 5 },
    );
  });

  async function withCapturedAnimationFrames(
    run: (controls: {
      clear: () => void;
      flush: () => Promise<void>;
    }) => Promise<void>,
  ): Promise<void> {
    const pendingFrames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextFrameId++;
      pendingFrames.set(id, cb);
      return id;
    });
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      pendingFrames.delete(id);
    });
    const flush = async (): Promise<void> => {
      for (let pass = 0; pass < 3 && pendingFrames.size > 0; pass++) {
        const batch = [...pendingFrames.entries()];
        pendingFrames.clear();
        await act(async () => {
          for (const [, cb] of batch) cb(performance.now());
        });
      }
    };
    try {
      await run({ clear: () => pendingFrames.clear(), flush });
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  }

  async function flushMicrotasks(): Promise<void> {
    for (let turn = 0; turn < 5; turn++) {
      await Promise.resolve();
    }
  }

  // Counterexample from outpost-owner-data.spec.ts: clicking Resume on a paused
  // queued row unmounts Resume once the owner confirms `paused: false`. When
  // focus retention restores the Tiptap input asynchronously (via rAF), a
  // newly focused composer control (like the next row's Reorder grip button)
  // loses focus ~16ms later right before ArrowUp runs.
  it("does not steal focus from a queued row Reorder button after Resume unmounts", async () => {
    await withCapturedAnimationFrames(async ({ flush }) => {
      const scopeKey = buildThreadComposerScopeKey(thread.source, thread.id, { scope: "local" });
      const queuedRow = (
        id: string,
        title: string,
        extra: Partial<ComposerQueuedTurnSnapshot> = {},
      ): ComposerQueuedTurnSnapshot => ({
        id,
        queueEntryId: id,
        title,
        text: title,
        imageAttachments: [],
        fileAttachments: [],
        ...extra,
      });
      const setQueuedTurnPaused = vi.fn(
        async (request: SetQueuedTurnPausedRequest): Promise<SetQueuedTurnPausedResponse> => ({
          queueEntryId: request.queueEntryId,
          disposition: "updated",
          paused: request.paused,
        }),
      );
      const moveQueuedTurn = vi.fn(
        async (): Promise<MoveQueuedTurnResponse> => ({
          queueEntryId: "q-2",
          disposition: "moved",
          queueEntryIds: ["q-2", "q-1"],
        }),
      );
      const desktopApi = {
        onAgentEvent: () => () => undefined,
        setQueuedTurnPaused,
        moveQueuedTurn,
      } as unknown as DesktopApi;

      let seeded = false;
      function Harness() {
        const draftStore = useComposerDraftStore();
        if (!seeded) {
          seeded = true;
          draftStore.setQueuedTurns(scopeKey, [
            queuedRow("q-1", "Invented first waiting input", { paused: true }),
            queuedRow("q-2", "Invented second waiting input"),
          ]);
        }
        return (
          <Composer
            backends={[codexBackend]}
            desktopApi={desktopApi}
            disabled={false}
            draftStore={draftStore}
            skills={[]}
            thread={thread}
            threadBusy
          />
        );
      }

      await act(async () => {
        render(<Harness />);
        await flushMicrotasks();
      });
      await flush();

      const firstRow = screen.getByText("Invented first waiting input")
        .closest<HTMLElement>(".composer__queued--message")!;
      const resume = within(firstRow).getByRole("button", { name: "Resume" });
      act(() => resume.focus());
      expect(resume).toHaveFocus();

      // Flush the click, owner confirmation, React commit, and MutationObserver
      // microtask — keeping any queued animation frames pending.
      await act(async () => {
        fireEvent.click(resume);
        await flushMicrotasks();
      });
      expect(resume.isConnected).toBe(false);
      expect(within(firstRow).queryByRole("button", { name: "Resume" })).toBeNull();
      expect(reply()).toHaveFocus();

      // Focus the second row's Reorder grip before any animation frame fires,
      // then flush all queued animation frames and press ArrowUp.
      const reorder = screen.getByRole("button", { name: "Reorder: Invented second waiting input" });
      act(() => reorder.focus());
      expect(reorder).toHaveFocus();

      await flush();

      expect(reorder).toHaveFocus();
      await act(async () => {
        fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
        await flushMicrotasks();
      });
      expect(moveQueuedTurn).toHaveBeenCalledWith({
        queueEntryId: "q-2",
        beforeQueueEntryId: "q-1",
      });
    });
  });

  it("never steals focus on a subsequent frame after any unmounting composer control", async () => {
    type UnmountAction = "toggle-first" | "toggle-second" | "remove-image" | "remove-file";
    const actionArb = fc.constantFrom<UnmountAction>(
      "toggle-first",
      "toggle-second",
      "remove-image",
      "remove-file",
    );
    await withCapturedAnimationFrames(async ({ clear, flush }) => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.record({
              action: actionArb,
              nextFocusPick: fc.nat({ max: 20 }),
            }),
            { minLength: 1, maxLength: 4, size: "max" },
          ),
          async (steps) => {
            clear();
            cleanup();
            const scopeKey = buildThreadComposerScopeKey(thread.source, thread.id, { scope: "local" });
            const desktopApi = {
              onAgentEvent: () => () => undefined,
              setQueuedTurnPaused: async (request: SetQueuedTurnPausedRequest): Promise<SetQueuedTurnPausedResponse> => ({
                queueEntryId: request.queueEntryId,
                disposition: "updated",
                paused: request.paused,
              }),
            } as unknown as DesktopApi;

            let seeded = false;
            function Harness() {
              const draftStore = useComposerDraftStore();
              if (!seeded) {
                seeded = true;
                draftStore.set(scopeKey, {
                  draft: "",
                  skillTokens: [],
                  imageAttachments: [{ id: "image", name: "fixture.png", size: 1, type: "image/png", url: "data:image/png;base64,AA==" }],
                  fileAttachments: [{ id: "file", label: "fixture.txt", path: "/fixture.txt" }],
                });
                draftStore.setQueuedTurns(scopeKey, [
                  {
                    id: "q-1",
                    queueEntryId: "q-1",
                    title: "Queued one",
                    text: "Queued one",
                    imageAttachments: [],
                    fileAttachments: [],
                    paused: true,
                  },
                  {
                    id: "q-2",
                    queueEntryId: "q-2",
                    title: "Queued two",
                    text: "Queued two",
                    imageAttachments: [],
                    fileAttachments: [],
                    paused: false,
                  },
                ]);
              }
              return (
                <Composer
                  backends={[codexBackend]}
                  desktopApi={desktopApi}
                  disabled={false}
                  draftStore={draftStore}
                  skills={[]}
                  thread={thread}
                  threadBusy
                />
              );
            }

            await act(async () => {
              render(<Harness />);
              await flushMicrotasks();
            });
            await flush();

            for (const { action, nextFocusPick } of steps) {
              let trigger: HTMLButtonElement | null = null;
              if (action === "toggle-first" || action === "toggle-second") {
                const title = action === "toggle-first" ? "Queued one" : "Queued two";
                const row = screen.getByText(title).closest<HTMLElement>(".composer__queued--message")!;
                trigger = within(row).queryByRole<HTMLButtonElement>("button", { name: /^(?:Pause|Resume)$/ });
              } else if (action === "remove-image") {
                trigger = screen.queryByRole<HTMLButtonElement>("button", { name: "Remove fixture.png" });
              } else {
                trigger = screen.queryByRole<HTMLButtonElement>("button", { name: "Remove fixture.txt" });
              }
              if (!trigger) continue;

              act(() => trigger.focus());
              await act(async () => {
                fireEvent.click(trigger);
                await flushMicrotasks();
              });
              // Control unmounted: focus retention must already have moved focus
              // synchronously back to the input without stranding on <body>.
              expect(trigger.isConnected).toBe(false);
              expect(reply()).toHaveFocus();

              const remaining = composerButtons();
              if (remaining.length === 0) continue;
              const nextControl = remaining[nextFocusPick % remaining.length]!;
              act(() => nextControl.focus());
              expect(nextControl).toHaveFocus();

              // Flushing any queued animation frames must never steal focus
              // from the newly focused control.
              await flush();
              expect(nextControl).toHaveFocus();
            }
          },
        ),
        { numRuns: 5 },
      );
    });
  });
});
