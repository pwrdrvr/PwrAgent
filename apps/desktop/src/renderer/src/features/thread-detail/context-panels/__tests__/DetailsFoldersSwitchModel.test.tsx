import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import fc from "fast-check";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { SwitchThreadBranchResponse } from "@pwragent/shared/contracts/thread-git-actions";
import { afterEach, describe, expect, it } from "vitest";
import type { NavigationDirectoryView } from "../../../../lib/navigation-loaded-rows";
import { DetailsFoldersSection } from "../DetailsFoldersSection";

afterEach(cleanup);

/**
 * The section stays mounted across thread switches. Its promise for each
 * thread: while that thread's switch is in flight, its row says so and a
 * second pick sends nothing; another thread's switch never changes that.
 * A peer thread's switch can take minutes, so the two overlap in practice.
 */
type ThreadName = "local" | "peer";
type Command =
  | { kind: "show"; thread: ThreadName }
  | { kind: "pick" }
  | { kind: "settle"; thread: ThreadName };

const clean = { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 0 };
const checkout = { id: "/fixture/Project", kind: "local" as const, label: "Project", path: "/fixture/Project" };
const threads: Record<ThreadName, NavigationThreadSummary> = {
  local: {
    id: "local-t", title: "Local", titleSource: "explicit", source: "codex",
    projectKey: checkout.path, linkedDirectories: [checkout], gitBranch: "topic/x",
    gitWorkingState: clean, inbox: { inInbox: false },
  },
  peer: {
    id: "peer-t", title: "Peer", titleSource: "explicit", source: "codex",
    projectKey: checkout.path, linkedDirectories: [checkout], gitBranch: "topic/x",
    gitWorkingState: clean, inbox: { inInbox: false },
    federation: {
      ref: { backend: "codex", threadId: "peer-t", target: { scope: "remote", instanceId: "peer" } },
      instanceLabel: "Peer", capabilities: ["thread_git_actions_v1", "turn_control"],
    },
  } as NavigationThreadSummary,
};
const tracked = [{
  key: "project", label: "Project", path: checkout.path,
  gitStatus: { currentBranch: "topic/x", branchDetails: [{ name: "topic/x" }, { name: "main" }] },
}] as unknown as NavigationDirectoryView[];
const ownerWorkspaceDirectories = [{ key: checkout.id, label: "Project", path: checkout.path, gitStatus: tracked[0]!.gitStatus }];

async function replay(commands: readonly Command[]): Promise<void> {
  // Each thread's switches, oldest first, waiting for the test to settle them.
  const pending: Record<ThreadName, Array<(value: SwitchThreadBranchResponse) => void>> = { local: [], peer: [] };
  const sent: Record<ThreadName, number> = { local: 0, peer: 0 };
  // The model: which threads have a switch in flight, and how many it has started.
  const inFlight: Record<ThreadName, boolean> = { local: false, peer: false };
  const started: Record<ThreadName, number> = { local: 0, peer: 0 };
  // The refusal each thread's row shows: its own latest, until its next pick.
  const note: Record<ThreadName, string | undefined> = { local: undefined, peer: undefined };
  const desktopApi = {
    switchThreadBranch: (request: { threadId: string }) => {
      const name: ThreadName = request.threadId === "peer-t" ? "peer" : "local";
      sent[name] += 1;
      return new Promise<SwitchThreadBranchResponse>((resolve) => { pending[name].push(resolve); });
    },
  };
  let shown: ThreadName = "local";
  const element = () => (
    <DetailsFoldersSection
      thread={threads[shown]} trackedDirectories={tracked} ownerWorkspaceDirectories={ownerWorkspaceDirectories}
      desktopApi={desktopApi} hideTooltip={() => undefined} showTooltip={() => undefined}
    />
  );
  const view = render(element());
  try {
    for (const [step, command] of commands.entries()) {
      if (command.kind === "show") {
        shown = command.thread;
        view.rerender(element());
      } else if (command.kind === "pick") {
        fireEvent.click(screen.getByRole("button", { name: /^Branch:/ }));
        const list = screen.getByRole("listbox", { name: "Branch options" });
        await act(async () => { fireEvent.click(within(list).getByRole("option", { name: "main" })); });
        // Model: a pick starts a switch only when none is in flight for the shown thread.
        if (!inFlight[shown]) {
          inFlight[shown] = true;
          started[shown] += 1;
          note[shown] = undefined;
        }
      } else {
        const resolve = pending[command.thread].shift();
        if (!resolve) continue;
        await act(async () => { resolve({ ok: false, reason: "failed", message: `${command.thread} failed` }); });
        inFlight[command.thread] = pending[command.thread].length > 0;
        note[command.thread] = `${command.thread} failed`;
      }
      const label = `${step}: ${JSON.stringify(command)}`;
      expect({
        label,
        sent: { ...sent },
        row: screen.getByRole("button", { name: /^Branch:/ }).textContent,
        note: screen.queryByRole("alert")?.textContent,
      }).toEqual({
        label,
        // One request per switch the model started: no second pick slipped through.
        sent: started,
        row: inFlight[shown] ? "Switching to main" : "topic/x",
        note: note[shown],
      });
    }
  } finally {
    for (const queue of Object.values(pending)) for (const resolve of queue) resolve({ ok: false, reason: "failed", message: "done" });
    view.unmount();
  }
}

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("show" as const), thread: fc.constantFrom<ThreadName>("local", "peer") }),
  fc.constant({ kind: "pick" as const }),
  fc.record({ kind: fc.constant("settle" as const), thread: fc.constantFrom<ThreadName>("local", "peer") }),
);

describe("Details › Folders & git branch switches across threads", () => {
  // The shrunk counterexample: the local switch settling cleared the peer's.
  it("keeps a peer thread's switch in flight when another thread's settles", async () => {
    await replay([
      { kind: "pick" },
      { kind: "show", thread: "peer" },
      { kind: "pick" },
      { kind: "settle", thread: "local" },
      { kind: "pick" },
    ]);
  });

  // Shrunk: a pick on the local thread cleared the peer's refusal.
  it("keeps a peer thread's refusal when another thread's switch starts", async () => {
    await replay([
      { kind: "show", thread: "peer" },
      { kind: "pick" },
      { kind: "show", thread: "local" },
      { kind: "settle", thread: "peer" },
      { kind: "pick" },
      { kind: "show", thread: "peer" },
    ]);
  });

  it("agrees with the per-thread model", async () => {
    await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 10, size: "max" }), replay), {
      // A mounted tree: keep CI at 5. Searched locally at 1000 runs.
      numRuns: 5,
    });
  });
});
