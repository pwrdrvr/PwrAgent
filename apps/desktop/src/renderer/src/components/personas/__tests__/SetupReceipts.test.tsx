import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SetupProposal, SetupProposalDecision } from "@pwragent/shared/setup-proposal";
import { ApprovalsPanel, ThreadSetup } from "../SetupProposalCard";
import { setupReceiptKey } from "../setup-receipts";

const origin = { backend: "codex", threadId: "origin" } as const;
const blocked: SetupProposal = {
  id: "setup", version: 7, status: "blocked", origin, createdAt: 100, expiresAt: Date.now() + 600_000,
  agent: null, approvedGrants: [],
  applied: { version: 3, grants: ["track_project", "pr_late", "route_jev", "open_ready_pr"],
    readback: [{ setting: "pr_late", value: true }] },
  plan: {
    projectKey: "directory:/fixture/widgets", repositoryKey: "org/widgets", instanceId: "fixture", revision: "1", head: "abc",
    requiredGrants: ["semi_auto"], info: [],
    changes: [{ grant: "semi_auto", setting: "autopilotMode", before: null, after: "semi_auto" }],
    prerequisites: [{ grant: "semi_auto", reason: "Select an explicit review model.", kind: "configuration", remedy: "project_setup" }],
  },
};
const denied: SetupProposal = { ...blocked, status: "denied", closedAt: 200, reason: "Closed by operator." };

/** An owner that answers one decision at a time and announces its changes. */
function owner(initial: SetupProposal[], readable = true) {
  let proposals = initial;
  let failing = !readable;
  const listeners = new Set<() => void>();
  const decide = vi.fn(async (input: SetupProposalDecision) => {
    proposals = proposals.map((item) => item.id === input.id && input.action === "deny"
      ? { ...item, status: "denied" as const, closedAt: 200, reason: "Closed by operator." } : item);
    return proposals[0];
  });
  vi.stubGlobal("pwragent", {
    listSetupProposals: async () => {
      if (failing) throw new Error("Owner unavailable.");
      return proposals;
    },
    decideSetupProposal: decide,
    onSetupProposalsChanged: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  });
  return {
    decide,
    async set(next: SetupProposal[], fails = false) {
      proposals = next;
      failing = fails;
      await act(async () => listeners.forEach((listener) => listener()));
    },
  };
}

const toggle = () => screen.getByRole("button", { name: "Details" });
const dismiss = () => screen.getByRole("button", { name: "Dismiss setup proposal" });

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("collapses to a receipt as soon as a blocked request is closed, and keeps the keyboard there", async () => {
  const { decide } = owner([blocked]);
  render(<ThreadSetup origin={origin} onOpenSettings={vi.fn()} />);
  const close = await screen.findByRole("button", { name: "Close" });
  expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
  close.focus();
  await act(async () => fireEvent.click(close));
  expect(decide).toHaveBeenCalledExactlyOnceWith({ id: "setup", version: 7, action: "deny" });
  expect(toggle()).toHaveAttribute("aria-expanded", "false");
  expect(toggle()).toHaveFocus();
  const article = screen.getByRole("article");
  expect(article.querySelector(".persona-body, footer")).toBeNull();
  expect(article).toHaveTextContent("The 4 changes you approved earlier were kept.");
  expect(article).not.toHaveTextContent("Select an explicit review model.");
});

it("tells a refusal of what was left from an earlier approval", async () => {
  const refused: SetupProposal = { ...denied, closedAt: undefined, reason: "Denied by operator." };
  const { set } = owner([refused]);
  render(<ThreadSetup origin={origin} />);
  const card = await screen.findByRole("article");
  expect(screen.getByRole("status")).toHaveTextContent("Rest denied");
  expect(card).toHaveTextContent("The 4 changes you approved earlier were kept.");
  expect(card).not.toHaveTextContent("No changes made");
  await set([{ ...refused, applied: undefined }]);
  expect(screen.getByRole("status")).toHaveTextContent("Denied");
  expect(screen.getByRole("article")).toHaveTextContent("No changes made.");
  await set([{ ...refused, reason: "Not this week" }]);
  expect(screen.getByRole("article")).toHaveTextContent("Not this week · The 4 changes");
});

it("does not say nothing was applied when an expired request kept earlier changes", async () => {
  owner([{ ...blocked, status: "expired" }]);
  render(<ThreadSetup origin={origin} />);
  const card = await screen.findByRole("article", { name: "Setup proposal" });
  expect(card).toHaveTextContent("The 4 changes you approved earlier were kept.");
  expect(card).not.toHaveTextContent("Nothing was applied.");
});

it("mounts an already denied request collapsed, and opening or closing it decides nothing", async () => {
  const { decide } = owner([denied]);
  render(<ThreadSetup origin={origin} />);
  await screen.findByRole("article");
  expect(toggle()).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(toggle());
  expect(toggle()).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByLabelText("Already applied")).toBeVisible();
  fireEvent.click(toggle());
  expect(screen.queryByLabelText("Already applied")).toBeNull();
  fireEvent.click(dismiss());
  expect(screen.queryByRole("article")).toBeNull();
  expect(decide).not.toHaveBeenCalled();
});

it("keeps a dismissed version away after switching threads and reopening, but shows the next one", async () => {
  const source = owner([denied]);
  const onFocusComposer = vi.fn();
  const view = render(<ThreadSetup key="origin" origin={origin} onFocusComposer={onFocusComposer} />);
  await screen.findByRole("article");
  dismiss().focus();
  fireEvent.click(dismiss());
  expect(onFocusComposer).toHaveBeenCalledTimes(1);
  await act(async () => view.rerender(<ThreadSetup key="other" origin={{ ...origin, threadId: "other" }} />));
  await act(async () => view.rerender(<ThreadSetup key="origin" origin={origin} />));
  expect(screen.queryByRole("article")).toBeNull();
  view.unmount();
  render(<ThreadSetup origin={origin} />);
  await act(async () => {});
  expect(screen.queryByRole("article")).toBeNull();
  await source.set([{ ...blocked, version: 8 }]);
  expect(screen.getByRole("status")).toHaveTextContent("Needs input");
  await source.set([{ ...denied, version: 8 }]);
  expect(toggle()).toBeVisible();
});

it("keeps the full history in Approvals after a receipt is dismissed", async () => {
  owner([denied]);
  window.localStorage.setItem("pwragent.setup.dismissedReceipts", JSON.stringify([setupReceiptKey(denied)]));
  render(<ApprovalsPanel onOpenThread={vi.fn()} />);
  expect(await screen.findByLabelText("Already applied")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
});

it("shows unresolved warnings in the summary, and brings back a receipt that gains one", async () => {
  const source = owner([{ ...denied, bootstrapUncertain: true }]);
  render(<ThreadSetup origin={origin} />);
  await screen.findByRole("article");
  expect(toggle()).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByText(/A Setup Agent may have been created/)).toBeVisible();
  fireEvent.click(dismiss());
  expect(screen.queryByRole("article")).toBeNull();
  await source.set([{ ...denied, bootstrapUncertain: true, deliveryFailed: true }]);
  expect(screen.getByText("Couldn’t post this result to the origin thread.")).toBeVisible();
});

it("leaves its cards alone while the thread around them streams", async () => {
  let reads = 0;
  const rows = [0, 1, 2, 3].map((i) => Object.defineProperty({ ...denied, id: `setup-${i}` }, "status", {
    enumerable: true, get() { reads++; return "denied" as const; },
  }));
  owner(rows);
  const callbacks = { onOpenSettings: vi.fn(), onFocusComposer: vi.fn() };
  // The thread view builds the origin again each time it renders.
  const view = render(<ThreadSetup origin={{ ...origin }} {...callbacks} />);
  expect(await screen.findAllByRole("article")).toHaveLength(4);
  reads = 0;
  for (let update = 0; update < 20; update++) view.rerender(<ThreadSetup origin={{ ...origin }} {...callbacks} />);
  expect(reads).toBe(0);
  view.rerender(<ThreadSetup origin={{ ...origin, threadId: "other" }} {...callbacks} />);
  expect(screen.queryByRole("article")).toBeNull();
});

it("keeps one receipt when a thread asks again after each refusal", async () => {
  const refused = [1, 2, 3, 4].map((i): SetupProposal => ({ ...denied, id: `setup-${i}`, createdAt: i, applied: undefined }));
  const { set } = owner(refused);
  render(<><ThreadSetup origin={origin} /><ApprovalsPanel onOpenThread={vi.fn()} /></>);
  const thread = await screen.findByRole("region", { name: "Thread setup" });
  expect(thread.querySelectorAll("article")).toHaveLength(1);
  expect(screen.getByRole("region", { name: "Approvals" }).querySelectorAll("article")).toHaveLength(4);
  // Putting the latest one away must not bring the earlier ones back.
  fireEvent.click(dismiss());
  expect(screen.queryByRole("region", { name: "Thread setup" })).toBeNull();
  // An earlier result that saved something, or still carries a warning, stays.
  await set([{ ...refused[0], applied: denied.applied }, { ...refused[1], deliveryFailed: true }, ...refused.slice(2)]);
  expect(screen.getByRole("region", { name: "Thread setup" }).querySelectorAll("article")).toHaveLength(2);
});

it("keeps a refused attempt that may have saved something after the thread asks again", async () => {
  const attempted: SetupProposal = {
    ...denied, id: "attempted", createdAt: 1, closedAt: undefined, applied: undefined, dismissedFrom: "failed",
    approvedGrants: ["pr_late"], outcome: { status: "failed", readback: [{ setting: "pr_late", value: true }], remaining: [] },
  };
  owner([attempted, { ...denied, id: "next", createdAt: 2 }]);
  render(<ThreadSetup origin={origin} />);
  expect(await screen.findAllByRole("article")).toHaveLength(2);
});

it("lets the operator pick a closed request up again, but not one they denied", async () => {
  const { decide, set } = owner([denied]);
  render(<ThreadSetup origin={origin} />);
  await screen.findByRole("article");
  expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
  fireEvent.click(toggle());
  expect(decide).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
  expect(decide).toHaveBeenCalledExactlyOnceWith({ id: "setup", version: 7, action: "refresh" });
  await set([{ ...denied, version: 8, closedAt: undefined, reason: "Denied by operator." }]);
  fireEvent.click(toggle());
  expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
});

it("reports a failed read only where a request may be hidden by it", async () => {
  const { set } = owner([denied]);
  render(<><ThreadSetup origin={origin} /><ThreadSetup origin={{ ...origin, threadId: "other" }} /></>);
  await screen.findByRole("article");
  await set([denied], true);
  expect(screen.getAllByRole("button", { name: "Reload" })).toHaveLength(1);
  await set([denied]);
  expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
});

it("reports a first read that failed, because the thread may have a request", async () => {
  owner([], false);
  render(<ThreadSetup origin={origin} />);
  expect(await screen.findByRole("button", { name: "Reload" })).toBeVisible();
});
