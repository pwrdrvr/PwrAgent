import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PersonaTaskSummary } from "@pwragent/shared/persona-directory";
import type { SetupProposal } from "@pwragent/shared/setup-proposal";
import { ThreadSetup } from "../SetupProposalCard";
import { delegationReceiptKey } from "../delegation-receipts";
import { notifyDelegationsFocus, ThreadDelegations } from "../ThreadDelegations";
import { ThreadReceiptHistory } from "../ThreadReceiptHistory";

const origin = { backend: "codex", threadId: "origin" } as const;
const agent = { backend: "codex", threadId: "01a00000-0000-7000-8000-000000000001" } as const;
/** As 1.6.35 and earlier recorded it: a creation without a turn, listed as a finished task. */
const setupAgent: PersonaTaskSummary = {
  id: JSON.stringify(["codex", agent.threadId, null]), roleSlug: "setup-agent", roleName: "Setup Agent", agentMode: "isolated",
  title: "Setup Agent", status: "completed", startedAt: 1, finishedAt: 1, parent: origin, child: agent,
};
const task = (id: string, extra: Partial<PersonaTaskSummary> = {}): PersonaTaskSummary => ({
  id, title: id, roleName: "Reviewer", status: "completed", startedAt: 2, finishedAt: 2, parent: origin, deliveryState: "delivered",
  child: { backend: "codex", threadId: "worker-" + id, turnId: "turn" }, ...extra,
});
const denied = {
  id: "setup", version: 7, status: "denied", reason: "Denied by operator.", origin, createdAt: 100, expiresAt: 200, agent: null, approvedGrants: [],
  applied: { version: 3, grants: ["pr_late", "route_jev"], readback: [] },
  plan: { projectKey: "directory:/fixture/widgets", instanceId: "fixture", revision: "1", head: "abc", requiredGrants: ["semi_auto"],
    changes: [], prerequisites: [] },
} satisfies SetupProposal;

function profile(tasks: PersonaTaskSummary[], proposals: SetupProposal[] = []) {
  let changed = () => {};
  let current = tasks;
  let failing = false;
  let setupChanged = () => {};
  vi.stubGlobal("pwragent", {
    listSetupProposals: async () => {
      if (failing) throw new Error("Owner unavailable.");
      return proposals;
    },
    onSetupProposalsChanged: (listener: () => void) => { setupChanged = listener; return () => {}; },
    decideSetupProposal: vi.fn(),
    readPersonaDirectory: async () => ({ tasks: current, roles: [], projects: [], workers: [{ ...agent, name: agent.threadId }] }),
    onPersonaDirectoryChanged: (listener: () => void) => { changed = listener; return () => {}; },
  });
  return Object.assign(async (next: PersonaTaskSummary[]) => {
    current = next;
    await act(async () => changed());
  }, {
    async failSetupRead() {
      failing = true;
      await act(async () => setupChanged());
    },
  });
}

const delegations = () => screen.queryByRole("region", { name: "Delegations" });
const rows = () => Array.from(delegations()?.querySelectorAll("[data-delegation-row]") ?? []);

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("dismisses a legacy Setup Agent record for good, without showing its thread id", async () => {
  profile([setupAgent]);
  const onOpenWorker = vi.fn();
  const onFocusComposer = vi.fn();
  const view = render(<ThreadDelegations origin={origin} onOpenWorker={onOpenWorker} onFocusComposer={onFocusComposer} />);
  expect(await screen.findByText("Created")).toBeVisible();
  expect(delegations()).not.toHaveTextContent(agent.threadId);
  fireEvent.click(screen.getByRole("button", { name: "Open Setup Agent worker" }));
  expect(onOpenWorker).toHaveBeenCalledWith(agent);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss Setup Agent" }));
  expect(delegations()).toBeNull();
  expect(onFocusComposer).toHaveBeenCalledTimes(1);
  view.unmount();
  render(<ThreadDelegations origin={origin} />);
  await act(async () => {});
  expect(delegations()).toBeNull();
});

it("leaves the Setup Agent to the setup receipt, and both to history", async () => {
  profile([setupAgent], [denied]);
  const onOpenWorker = vi.fn();
  render(<>
    <ThreadSetup origin={origin} /><ThreadDelegations origin={origin} />
    <ThreadReceiptHistory origin={origin} tasks={[setupAgent]} onOpenWorker={onOpenWorker} />
  </>);
  await screen.findByRole("article");
  expect(delegations()).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss setup proposal" }));
  // Dismissing the receipt must not uncover the record it stood for.
  expect(screen.queryByRole("article")).toBeNull();
  expect(delegations()).toBeNull();
  const history = screen.getByRole("region", { name: "Setup and delegation history" });
  fireEvent.click(within(history).getByRole("button", { name: /Setup and delegations/ }));
  expect(within(history).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    expect.stringContaining("The 2 changes you approved earlier were kept."), expect.stringContaining("Created"),
  ]);
  fireEvent.click(within(history).getByRole("button", { name: "Open worker: Setup Agent" }));
  expect(onOpenWorker).toHaveBeenCalledWith(agent);
  fireEvent.click(within(history).getByRole("button", { name: "Show in thread: Setup · widgets" }));
  expect(screen.getByRole("article")).toHaveTextContent("Rest denied");
});

it("keeps the Setup Agent record away while its request cannot be read again", async () => {
  const set = profile([setupAgent], [denied]);
  render(<><ThreadSetup origin={origin} /><ThreadDelegations origin={origin} /></>);
  await screen.findByRole("article");
  await set.failSetupRead();
  expect(screen.getByRole("button", { name: "Reload" })).toBeVisible();
  expect(delegations()).toBeNull();
});

it("does not work through its records again while the thread streams", async () => {
  let reads = 0;
  profile(Array.from({ length: 50 }, (_, i) => Object.defineProperty(task(`task-${i}`), "deliveryState", {
    enumerable: true, get() { reads++; return "failed" as const; },
  })));
  const view = render(<ThreadDelegations origin={{ ...origin }} />);
  await screen.findByRole("region", { name: "Delegations" });
  const settle = () => { reads = 0; view.rerender(<ThreadDelegations origin={{ ...origin }} />); return reads; };
  const each = settle();
  // Rendering a row reads its state a fixed number of times. Sorting and matching all rows must not add to it.
  expect(each).toBeLessThanOrEqual(50 * 8);
  expect(settle()).toBe(each);
});

it("does not list a thread's history again until its records or dismissals change", async () => {
  profile([]);
  let reads = 0;
  const tasks = Array.from({ length: 50 }, (_, i) => Object.defineProperty(task(`task-${i}`), "deliveryState", {
    enumerable: true, get() { reads++; return "delivered" as const; },
  }));
  const view = render(<ThreadReceiptHistory origin={{ ...origin }} tasks={tasks} />);
  await act(async () => {});
  reads = 0;
  view.rerender(<ThreadReceiptHistory origin={{ ...origin }} tasks={tasks} />);
  // Every window stores its layout and preferences beside the dismissals, and announces each write to the others.
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: "another.preference", newValue: "1" })); });
  expect(reads).toBe(0);
  const dismissed = JSON.stringify([delegationReceiptKey(tasks[0])]);
  window.localStorage.setItem("pwragent.delegations.dismissedReceipts", dismissed);
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: "pwragent.delegations.dismissedReceipts", newValue: dismissed })); });
  fireEvent.click(screen.getByRole("button", { name: /Setup and delegations/ }));
  expect(screen.getByRole("button", { name: "Show in thread: task-0" })).toBeVisible();
});

it("sweeps away finished work only, and keeps the keyboard in the list", async () => {
  const set = profile([task("one"), task("two"), task("lost", { deliveryState: "uncertain" }),
    task("live", { status: "running", deliveryState: undefined })]);
  render(<ThreadDelegations origin={origin} />);
  await screen.findByRole("region", { name: "Delegations" });
  expect(rows()).toHaveLength(4);
  expect(screen.queryByRole("button", { name: "Dismiss live" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss finished" }));
  expect(rows().map((row) => row.querySelector(".persona-task-title")?.textContent)).toEqual(["live", "lost"]);
  expect(rows()[0]).toContainElement(document.activeElement as HTMLElement);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss lost" }));
  expect(rows()).toHaveLength(1);
  // A result that later turns out not to have arrived is news.
  await set([task("one", { deliveryState: "failed" }), task("two"), task("live")]);
  expect(rows().map((row) => row.querySelector(".persona-task-title")?.textContent)).toEqual(["one", "live"]);
});

it("does not carry a request to focus dismissed work over to the next delegation", async () => {
  const set = profile([task("one")]);
  const view = render(<ThreadDelegations origin={origin} />);
  fireEvent.click(await screen.findByRole("button", { name: "Dismiss one" }));
  act(() => notifyDelegationsFocus("codex:origin"));
  view.unmount();
  const reply = render(<><textarea aria-label="Reply" /><ThreadDelegations origin={origin} /></>);
  await act(async () => {});
  screen.getByLabelText("Reply").focus();
  reply.rerender(<><textarea aria-label="Reply" /><ThreadDelegations origin={origin} /></>);
  await set([task("one"), task("two", { status: "running" })]);
  expect(rows()).toHaveLength(1);
  expect(screen.getByLabelText("Reply")).toHaveFocus();
});

it("answers a request to focus delegations once, and leaves later dismissals to their own focus", async () => {
  profile([task("one"), task("two"), task("three")]);
  render(<ThreadDelegations origin={origin} />);
  await screen.findByRole("region", { name: "Delegations" });
  act(() => notifyDelegationsFocus("codex:origin"));
  const heading = screen.getByRole("heading", { name: "Delegations" });
  expect(heading).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss one" }));
  expect(screen.getByRole("button", { name: "Dismiss two" })).toHaveFocus();
  act(() => notifyDelegationsFocus("codex:origin"));
  expect(heading).toHaveFocus();
});

it("drops a request to focus delegations that were all dismissed", async () => {
  const set = profile([task("one")]);
  render(<><textarea aria-label="Reply" /><ThreadDelegations origin={origin} /></>);
  fireEvent.click(await screen.findByRole("button", { name: "Dismiss one" }));
  act(() => notifyDelegationsFocus("codex:origin"));
  screen.getByLabelText("Reply").focus();
  await set([task("one"), task("two", { status: "running" })]);
  expect(rows()).toHaveLength(1);
  expect(screen.getByLabelText("Reply")).toHaveFocus();
});

// Shrunk from the scheduled model: the list for the first thread had not loaded when it was left.
it("does not take focus in the next thread, or on coming back, for a request made before leaving", async () => {
  const other = { backend: "codex", threadId: "other" } as const;
  const page = (at: typeof origin | typeof other) => <><textarea aria-label="Reply" /><ThreadDelegations origin={at} /></>;
  const set = profile([]);
  const view = render(page(origin));
  act(() => notifyDelegationsFocus("codex:origin"));
  view.rerender(page(other));
  screen.getByLabelText("Reply").focus();
  await set([task("one"), task("two", { parent: other })]);
  expect(rows()).toHaveLength(1);
  expect(screen.getByLabelText("Reply")).toHaveFocus();
  view.rerender(page(origin));
  expect(rows()).toHaveLength(1);
  expect(screen.getByLabelText("Reply")).toHaveFocus();
});
