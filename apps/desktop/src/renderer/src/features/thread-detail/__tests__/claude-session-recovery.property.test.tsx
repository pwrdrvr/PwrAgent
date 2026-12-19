import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import fc from "fast-check";
import type { ReactElement } from "react";
import { afterEach, expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { useIntegratedTerminals } from "../../../lib/useIntegratedTerminals";
import { useComposerDraftStore } from "../../composer/useComposerDraftStore";
import { ThreadView as ThreadViewWithTerminals, type ThreadViewProps } from "../ThreadView";

/**
 * A Claude thread's composer shows while the owner checks whether Claude
 * still has the thread's session; only a confirmed missing session replaces
 * it with the recovery card. Checks, recoveries from other windows, and
 * Continue attempts answer in any order, across thread switches.
 *
 * The oracle is a model of the promise, not of the hook:
 * - the card shows only for the selected thread, only after that visit's own
 *   check said "missing", and never after a recovery for that thread;
 * - a failed Continue rechecks, and stays on the card unless the session
 *   came back;
 * - every check call is one the model expects (one per visit, one per
 *   failed Continue), so no visit checks twice or skips its check;
 * - text typed before the card replaced the composer is back when the
 *   composer returns.
 */

function ThreadView(props: Omit<ThreadViewProps, "terminals">): ReactElement {
  const terminals = useIntegratedTerminals(props.desktopApi);
  return <ThreadViewWithTerminals {...props} terminals={terminals} />;
}

afterEach(() => {
  cleanup();
});

type ThreadId = "ta" | "tb";
type Outcome = "missing" | "present" | "reject";
type Command =
  | { kind: "select"; thread: ThreadId }
  | { kind: "answer"; pick: number; outcome: Outcome }
  | { kind: "recovered"; thread: ThreadId | "other"; remote: boolean }
  | { kind: "type"; text: string }
  | { kind: "continue" }
  | { kind: "finishContinue"; ok: boolean };

const threadIds: ThreadId[] = ["ta", "tb"];
const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("select" as const), thread: fc.constantFrom(...threadIds) }),
  fc.record({
    kind: fc.constant("answer" as const),
    pick: fc.nat({ max: 3 }),
    outcome: fc.constantFrom<Outcome>("missing", "missing", "present", "reject"),
  }),
  fc.record({
    kind: fc.constant("recovered" as const),
    thread: fc.constantFrom<ThreadId | "other">("ta", "tb", "other"),
    remote: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("type" as const), text: fc.constantFrom("Draft one", "Second draft") }),
  fc.constant({ kind: "continue" as const }),
  fc.record({ kind: fc.constant("finishContinue" as const), ok: fc.boolean() }),
);
type Scenario = Command[];
const scenario: fc.Arbitrary<Scenario> = fc.array(command, { minLength: 1, maxLength: 20, size: "max" });

function claudeThread(id: ThreadId): NavigationThreadSummary {
  return {
    id, source: "claude", title: `Claude thread ${id}`, titleSource: "explicit",
    linkedDirectories: [], inbox: { inInbox: false },
  };
}

type Deferred<T> = { resolve: (value: T) => void; reject: (reason: unknown) => void };
function deferred<T>(): Deferred<T> & { promise: Promise<T> } {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, resolve, reject };
}

type ModelCheck = { thread: ThreadId; visit: number; purpose: "visit" | "recheck"; pending: boolean };

async function replay(commands: Scenario): Promise<void> {
  const listeners = new Set<(event: AgentEvent) => void>();
  const checkCalls: Array<{ threadId: string; answer: Deferred<boolean> }> = [];
  const continueCalls: Array<Deferred<{ threadId: string }>> = [];
  const desktopApi = {
    isClaudeResumeSessionMissing: ({ threadId }: { threadId: string }) => {
      const answer = deferred<boolean>();
      checkCalls.push({ threadId, answer });
      return answer.promise;
    },
    continueClaudeThreadInNewSession: () => {
      const done = deferred<{ threadId: string }>();
      continueCalls.push(done);
      return done.promise;
    },
    onAgentEvent: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  const { result: draftStore, unmount: unmountStore } = renderHook(() => useComposerDraftStore());
  const props: Omit<ThreadViewProps, "terminals"> = {
    addOptimisticUserMessage: () => "optimistic-1",
    backends: [],
    clearPendingRequest: () => undefined,
    composerDisabled: false,
    composerDraftStore: draftStore.current,
    desktopApi,
    loading: false,
    loadingMore: false,
    messageCount: 0,
    skills: [],
    transcriptEntries: [],
    onLoadOlder: async () => undefined,
    removeOptimisticMessage: () => undefined,
  };

  // The model.
  let selected: ThreadId = "ta";
  let visit = 0;
  let visitCheckApplies = true;
  let shown: "composer" | "card" = "composer";
  let cardError = false;
  let continuing: { visit: number } | undefined;
  const checks: ModelCheck[] = [{ thread: "ta", visit: 0, purpose: "visit", pending: true }];
  const drafts: Partial<Record<ThreadId, string>> = {};

  const flush = async () => {
    await act(async () => {
      for (let tick = 0; tick < 8; tick++) await Promise.resolve();
    });
  };

  const view = render(<ThreadView {...props} selectedThread={claudeThread("ta")} />);
  try {
    await flush();
    const check = async (label: string) => {
      const composer = view.container.querySelector(".composer");
      const button = screen.queryByRole("button", { name: /Continue in a new session|Continuing…/ });
      const reply = screen.queryByRole("textbox", { name: "Reply" });
      expect({
        label,
        shown: composer ? "composer" : button ? "card" : "neither",
        checkCalls: checkCalls.map((call) => call.threadId),
        error: Boolean(screen.queryByRole("alert")),
      }).toEqual({
        label,
        shown,
        checkCalls: checks.map((entry) => entry.thread),
        error: shown === "card" && cardError,
      });
      if (shown === "composer" && drafts[selected] !== undefined) {
        expect({ label, draft: reply?.textContent }).toEqual({ label, draft: drafts[selected] });
      }
    };
    await check("mount");

    for (const [step, cmd] of commands.entries()) {
      const label = `${step}: ${JSON.stringify(cmd)}`;
      if (cmd.kind === "select") {
        if (cmd.thread === selected) continue;
        selected = cmd.thread;
        visit += 1;
        visitCheckApplies = true;
        shown = "composer";
        cardError = false;
        checks.push({ thread: selected, visit, purpose: "visit", pending: true });
        view.rerender(<ThreadView {...props} selectedThread={claudeThread(selected)} />);
      } else if (cmd.kind === "answer") {
        const pending = checks.flatMap((entry, index) => entry.pending ? [index] : []);
        if (pending.length === 0) continue;
        const index = pending[cmd.pick % pending.length]!;
        const entry = checks[index]!;
        entry.pending = false;
        const call = checkCalls[index]!;
        await act(async () => {
          if (cmd.outcome === "reject") call.answer.reject(new Error("Lookup failed"));
          else call.answer.resolve(cmd.outcome === "missing");
        });
        const current = entry.visit === visit;
        if (entry.purpose === "visit") {
          // A failed lookup is not evidence that Claude deleted the session.
          if (current && visitCheckApplies) shown = cmd.outcome === "missing" ? "card" : "composer";
        } else if (current) {
          continuing = undefined;
          // A failed recheck keeps the Continue error and the card.
          if (cmd.outcome === "present") shown = "composer";
          else cardError = shown === "card";
        } else {
          continuing = undefined;
        }
      } else if (cmd.kind === "recovered") {
        act(() => listeners.forEach((listener) => listener({
          backend: "claude",
          federationTarget: cmd.remote ? { scope: "remote", instanceId: "peer" } : undefined,
          notification: { method: "thread/claudeSession/recovered", params: { threadId: cmd.thread } },
        })));
        if (!cmd.remote && cmd.thread === selected) {
          visitCheckApplies = false;
          shown = "composer";
          cardError = false;
        }
      } else if (cmd.kind === "type") {
        const reply = screen.queryByRole("textbox", { name: "Reply" });
        if (shown !== "composer" || !reply) continue;
        fireEvent.change(reply, { target: { value: cmd.text } });
        drafts[selected] = cmd.text;
      } else if (cmd.kind === "continue") {
        const button = screen.queryByRole("button", { name: "Continue in a new session" });
        if (shown !== "card" || continuing || !button) continue;
        fireEvent.click(button);
        continuing = { visit };
        cardError = false;
      } else {
        const call = continueCalls.at(-1);
        if (!continuing || !call || continueCalls.length === 0) continue;
        continueCalls.length = 0;
        const attempt = continuing;
        await act(async () => {
          if (cmd.ok) call.resolve({ threadId: selected });
          else call.reject(new Error("Session changed"));
        });
        if (cmd.ok) {
          continuing = undefined;
          if (attempt.visit === visit) shown = "composer";
        } else {
          // The failed attempt asks the owner again before keeping its error.
          checks.push({ thread: visitThread(checks, attempt.visit), visit: attempt.visit, purpose: "recheck", pending: true });
        }
      }
      await flush();
      await check(label);
    }
  } finally {
    view.unmount();
    unmountStore();
  }
}

function visitThread(checks: ModelCheck[], visit: number): ThreadId {
  return checks.find((entry) => entry.visit === visit && entry.purpose === "visit")!.thread;
}

// Shrunk counterexamples. Each failed against one broken variant of
// useClaudeSessionRecovery.
it.each<[string, Scenario]>([
  // The pre-#5637 hook held the composer back while the check ran.
  ["shows the composer while the first check is pending", [{ kind: "recovered", thread: "other", remote: false }]],
  // A lookup that throws read as a missing session.
  ["keeps the composer when the lookup fails", [{ kind: "answer", pick: 0, outcome: "reject" }]],
  // A recovery from another window did not supersede the check in flight.
  ["ignores a late missing answer after another window recovered the thread", [
    { kind: "select", thread: "tb" },
    { kind: "recovered", thread: "tb", remote: false },
    { kind: "answer", pick: 1, outcome: "missing" },
    { kind: "continue" },
  ]],
  // A failed Continue kept its error without asking the owner again.
  ["rechecks after a failed Continue", [
    { kind: "answer", pick: 0, outcome: "missing" },
    { kind: "continue" },
    { kind: "finishContinue", ok: false },
    { kind: "answer", pick: 0, outcome: "present" },
  ]],
  ["brings back a draft typed before the card replaced the composer", [
    { kind: "type", text: "Draft one" },
    { kind: "answer", pick: 0, outcome: "missing" },
    { kind: "continue" },
    { kind: "finishContinue", ok: true },
  ]],
])("%s", async (_name, commands) => {
  await replay(commands);
});

it("keeps the composer until the selected visit's own check says the session is missing", async () => {
  // A mounted ThreadView per run: keep five in CI. Searched locally with
  // 2000 runs (raise numRuns and pass --testTimeout); every interesting
  // state, including a draft back after a failed then successful Continue,
  // was reached.
  await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: 5 });
});
