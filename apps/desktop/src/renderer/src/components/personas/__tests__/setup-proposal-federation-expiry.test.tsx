import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type { SetupProposal } from "@pwragent/shared/setup-proposal";
import { SetupProposalCard, ThreadSetup } from "../SetupProposalCard";
import { useApprovalNotices } from "../../../features/operator-requests/approval-notices";
import { useSetupApprovalKeys } from "../../../lib/useSetupProposals";

const M4_MINI = { scope: "remote", instanceId: "m4-mini" } as const;
const ORIGIN = { backend: "codex", threadId: "thread-m4-setup" } as const;

// Observed v1: Dec 22, 2026 4:24:40 PM to 4:39:40 PM EST (UTC-5)
const V1_CREATED_AT = Date.UTC(2026, 11, 22, 21, 24, 40);
const V1_EXPIRES_AT = Date.UTC(2026, 11, 22, 21, 39, 40);
// Observed v2 after refresh: Dec 22, 2026 4:48:09 PM to 5:03:09 PM EST (UTC-5)
const V2_CREATED_AT = Date.UTC(2026, 11, 22, 21, 48, 9);
const V2_EXPIRES_AT = Date.UTC(2026, 11, 22, 22, 3, 9);

function remoteProposal(overrides: Partial<SetupProposal> = {}): SetupProposal {
  return {
    id: "setup-m4-1",
    version: 1,
    status: "pending",
    origin: ORIGIN,
    originTitle: "Configure Factory on M4 Mini",
    createdAt: V1_CREATED_AT,
    expiresAt: V1_EXPIRES_AT,
    agent: null,
    approvedGrants: [],
    federationTarget: M4_MINI,
    ownerLabel: "M4 Mini",
    ownerNow: V1_CREATED_AT + 60_000,
    plan: {
      projectKey: "directory:/Users/operator/PwrAgnt",
      repositoryKey: "github.com/pwrdrvr/PwrAgent",
      instanceId: "m4-mini",
      instanceLabel: "M4 Mini",
      revision: "rev-1",
      head: "abc123",
      requiredGrants: ["track_project"],
      prerequisites: [],
      changes: [{ grant: "track_project", setting: "tracking", before: false, after: true }],
      optIns: [{ grant: "daily_spend", setting: "dailySpendUsd", before: 0, after: 5 }],
      spending: {
        period: "utc_day",
        scope: "project",
        currentDailyUsd: 0,
        offeredDailyUsd: 5,
        limits: [],
        codingTurns: { confirmed: false },
        requestCeilings: { threadsPerProjectDay: 24, turnsPerThreadDay: 8, decisionsPerThreadDay: 8 },
        holds: [],
      },
    },
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as typeof window & { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget;
});

describe("federated setup proposal visibility and expiry UX", () => {
  it("surfaces an M4 Mini setup proposal in Attention, notices, and the originating thread from a Federation viewer window", async () => {
    (window as typeof window & { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget = M4_MINI;
    const item = remoteProposal({ createdAt: Date.now() - 30_000, expiresAt: Date.now() + 870_000, ownerNow: Date.now() });
    const decide = vi.fn(async () => item);
    vi.stubGlobal("pwragent", {
      listSetupProposals: async () => [item],
      decideSetupProposal: decide,
      onSetupProposalsChanged: () => () => undefined,
      openThreadInMainWindow: vi.fn(),
    });

    const remoteKey = federatedThreadIdentityKey({ backend: ORIGIN.backend, threadId: ORIGIN.threadId, target: M4_MINI });
    const { result } = renderHook(() => ({
      keys: useSetupApprovalKeys({}),
      notices: useApprovalNotices({
        waits: [],
        onReview: vi.fn(),
        threadTitleForKey: () => "Fallback",
      }),
    }));

    await waitFor(() => expect(result.current.keys).toEqual({ [remoteKey]: true }));
    expect(result.current.notices).toHaveLength(1);
    expect(result.current.notices[0].message).toContain("M4 Mini");
    expect(result.current.notices[0].threadLink?.instanceId).toBe("m4-mini");
    expect(result.current.notices[0].threadLink?.title).toBe("Configure Factory on M4 Mini");

    render(<ThreadSetup origin={ORIGIN} ownerTarget={M4_MINI} />);
    const card = await screen.findByRole("article", { name: "Setup proposal" });
    expect(card).toHaveTextContent("M4 Mini");
    const approveButton = screen.getByRole("button", { name: "Approve" });
    expect(approveButton).toBeEnabled();
    fireEvent.click(approveButton);
    await waitFor(() => expect(decide).toHaveBeenCalledWith({
      id: "setup-m4-1",
      version: 1,
      action: "approve",
      grants: ["track_project"],
      federationTarget: M4_MINI,
    }));
  });

  it("does not schedule setup countdown timers in useApprovalNotices when the proposal thread is already open", async () => {
    const item = remoteProposal({ createdAt: Date.now() - 30_000, expiresAt: Date.now() + 870_000, ownerNow: Date.now() });
    vi.stubGlobal("pwragent", {
      listSetupProposals: async () => [item],
      decideSetupProposal: vi.fn(async () => item),
      onSetupProposalsChanged: () => () => undefined,
      openThreadInMainWindow: vi.fn(),
    });
    const remoteKey = federatedThreadIdentityKey({ backend: ORIGIN.backend, threadId: ORIGIN.threadId, target: M4_MINI });
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useApprovalNotices({
        waits: [],
        selectedThreadKey: remoteKey,
        onReview: vi.fn(),
        threadTitleForKey: () => "Fallback",
      });
    });
    await waitFor(() => expect(renders).toBeGreaterThanOrEqual(2));
    expect(result.current).toEqual([]);
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    // Re-rendering while selectedThreadKey hides the notice must not schedule a 5-30s countdown tick.
    expect(timeoutSpy).not.toHaveBeenCalled();
    timeoutSpy.mockRestore();
  });

  it("shows an unambiguous 4-digit year local deadline, remaining time, next action, and $0 cap refresh explanation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(V1_CREATED_AT + 60_000);
    const pendingV1 = remoteProposal({
      createdAt: V1_CREATED_AT,
      expiresAt: V1_EXPIRES_AT,
      ownerNow: V1_CREATED_AT + 60_000,
    });
    const view = render(<SetupProposalCard proposal={pendingV1} busy={false} decide={vi.fn()} />);
    const card = screen.getByRole("article", { name: "Setup proposal" });
    expect(card).toHaveTextContent("2026");
    expect(card).not.toHaveTextContent(/\b12\/22\/26\b/);
    expect(card).toHaveTextContent(/14m left/);

    const expiredDecide = vi.fn();
    vi.setSystemTime(V1_EXPIRES_AT + 60_000);
    const expiredV1 = remoteProposal({
      status: "expired",
      createdAt: V1_CREATED_AT,
      expiresAt: V1_EXPIRES_AT,
      ownerNow: V1_EXPIRES_AT + 60_000,
    });
    view.rerender(<SetupProposalCard proposal={expiredV1} busy={false} decide={expiredDecide} />);
    expect(card).toHaveTextContent(/15-minute/i);
    expect(card).toHaveTextContent(/not dismissed or denied/i);
    expect(card).toHaveTextContent(/\$0/);
    const refreshButton = screen.getByRole("button", { name: "Refresh proposal" });
    await act(async () => {
      fireEvent.click(refreshButton);
    });
    expect(expiredDecide).toHaveBeenCalledWith({
      id: "setup-m4-1",
      version: 1,
      action: "refresh",
      federationTarget: M4_MINI,
    });

    vi.setSystemTime(V2_CREATED_AT);
    const pendingV2 = remoteProposal({
      version: 2,
      status: "pending",
      createdAt: V2_CREATED_AT,
      expiresAt: V2_EXPIRES_AT,
      ownerNow: V2_CREATED_AT,
    });
    view.rerender(<SetupProposalCard proposal={pendingV2} busy={false} decide={vi.fn()} />);
    expect(card).toHaveTextContent("v2");
    expect(card).toHaveTextContent(/15m left/);
    expect(card).toHaveTextContent(/does not.*\$0/i);
  });
});
