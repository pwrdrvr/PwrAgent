import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SetupProposal } from "@pwragent/shared/setup-proposal";
import type { DesktopApi } from "../../../lib/desktop-api";
import { SetupProposalCard } from "../SetupProposalCard";
import { setupStore } from "../../../lib/useSetupProposals";

afterEach(cleanup);

const proposal: SetupProposal = {
  id: "setup", version: 3, status: "pending", origin: { backend: "codex", threadId: "origin" },
  createdAt: 100, expiresAt: Date.now() + 600_000, agent: null, approvedGrants: [],
  plan: {
    projectKey: "local", repositoryKey: "org/repo", instanceId: "mac", revision: "1", head: "abc",
    requiredGrants: ["track_project", "observe_merge", "route_jev"],
    prerequisites: [{ grant: "route_jev", reason: "No route" }],
    changes: [{ grant: "track_project", setting: "tracking", before: false, after: true }],
  },
};

it("submits precisely the checked independent grants with the displayed version", () => {
  const decide = vi.fn();
  render(<SetupProposalCard proposal={proposal} busy={false} decide={decide} />);
  fireEvent.click(screen.getByText("Review each"));
  expect(screen.getByLabelText("route_jev")).toBeDisabled();
  fireEvent.click(screen.getByLabelText("observe_merge"));
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect(decide).toHaveBeenCalledWith({ action: "approve", id: "setup", version: 3, grants: ["track_project"] });
});

it("only accepts approvals while pending or independently actionable", () => {
  const statuses: SetupProposal["status"][] = [
    "pending", "applying", "applied", "partial", "denied", "stale", "expired", "failed", "blocked",
  ];
  for (const status of statuses) {
    const decide = vi.fn();
    const view = render(<SetupProposalCard proposal={{ ...proposal, status }} busy={false} decide={decide} />);
    const approve = screen.queryByRole("button", { name: "Approve" });
    if (approve) fireEvent.click(approve);
    expect(decide, status).toHaveBeenCalledTimes(["pending", "blocked"].includes(status) ? 1 : 0);
    view.unmount();
  }
});

it("ignores stale snapshots and serializes duplicate mirror clicks", async () => {
  let publish = () => {};
  const first = Promise.withResolvers<SetupProposal[]>();
  const decide = vi.fn(async () => proposal);
  const store = setupStore({
    onSetupProposalsChanged(callback: () => void) { publish = callback; return () => {}; },
    listSetupProposals: vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue([proposal]),
    decideSetupProposal: decide,
  } as unknown as DesktopApi);
  const unsubscribe = store.subscribe(() => {});
  await publish();
  first.resolve([{ ...proposal, version: 1 }]);
  await first.promise;
  expect(store.snapshot().proposals).toEqual([proposal]);
  const input = { id: "setup", version: 3, action: "deny" } as const;
  await Promise.all([store.decide(input), store.decide(input)]);
  expect(decide).toHaveBeenCalledTimes(1);
  unsubscribe();
});

it("expires both the approval and its notice without waiting for another IPC event", async () => {
  vi.useFakeTimers();
  const store = setupStore({
    listSetupProposals: async () => [{ ...proposal, expiresAt: Date.now() + 100 }],
  } as unknown as DesktopApi);
  const unsubscribe = store.subscribe(() => {});
  try {
    await vi.advanceTimersByTimeAsync(99);
    expect(store.snapshot().proposals?.[0].status).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(store.snapshot().proposals?.[0].status).toBe("expired");
  } finally {
    unsubscribe();
    vi.useRealTimers();
  }
});

it("renders owner readback instead of repeating proposed settings", () => {
  render(<SetupProposalCard proposal={{
    ...proposal, status: "applied",
    outcome: { status: "applied", remaining: [], readback: [{ setting: "tracking", value: "effective" }] },
  }} busy={false} decide={vi.fn()} />);
  expect(screen.getByLabelText("Actual settings")).toHaveTextContent('false"effective"');
  expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
});
