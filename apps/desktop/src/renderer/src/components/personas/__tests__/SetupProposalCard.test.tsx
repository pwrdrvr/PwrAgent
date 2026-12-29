import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SetupProposal } from "@pwragent/shared/setup-proposal";
import type { DesktopApi } from "../../../lib/desktop-api";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { SetupProposalCard } from "../SetupProposalCard";
import { useApprovalNotices } from "../../../features/operator-requests/approval-notices";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { setupStore, useSetupApprovalKeys } from "../../../lib/useSetupProposals";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const proposal: SetupProposal = {
  id: "setup", version: 3, status: "pending", origin: { backend: "codex", threadId: "origin" },
  createdAt: 100, expiresAt: Date.now() + 600_000, agent: null, approvedGrants: [],
  plan: {
    projectKey: "local", repositoryKey: "org/repo", instanceId: "mac", revision: "1", head: "abc",
    requiredGrants: ["track_project", "open_ready_pr", "route_jev"],
    prerequisites: [{ grant: "route_jev", reason: "Jev account unavailable" }],
    info: [{ setting: "Merge", value: "Observe only" }],
    changes: [
      { grant: "track_project", setting: "tracking", before: false, after: true },
      { grant: "open_ready_pr", setting: "openPrAuthority", before: "ask", after: "auto_ready" },
      { grant: "open_ready_pr", setting: "publish", before: false, after: true },
      { grant: "route_jev", setting: "decisionModel", before: null, after: "jev-latest" },
    ],
  },
};

it("reports a failed decision beside the buttons, outside the scrolling details", () => {
  render(<SetupProposalCard proposal={{ ...proposal, status: "stale" }} busy={false} decide={vi.fn()}
    error="The owner refused to deny this proposal." />);
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("The owner refused to deny this proposal.");
  expect(alert.closest(".persona-actions")).toContainElement(screen.getByRole("button", { name: "Deny" }));
  expect(alert.closest(".persona-body")).toBeNull();
});

it("submits precisely the checked independent grants with the displayed version", () => {
  const decide = vi.fn();
  render(<SetupProposalCard proposal={proposal} busy={false} decide={decide} />);
  fireEvent.click(screen.getByText("Review each"));
  const article = screen.getByRole("article");
  expect(Array.from(article.querySelectorAll("button, input")).slice(0, 3).map((el) => el.textContent))
    .toEqual(["Approve", "Review each", "Deny"]);
  expect(screen.getByLabelText("decisionModel")).toBeDisabled();
  expect(screen.getByLabelText("decisionModel")).not.toBeChecked();
  expect(screen.getByText("Blocked · Jev account unavailable")).toBeInTheDocument();
  expect(screen.getAllByText(/Merge/)).toHaveLength(1);
  expect(article).not.toHaveTextContent("route_jev");
  expect(screen.getByText("You’re raising")).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("openPrAuthority"));
  expect(screen.getByLabelText("publish")).not.toBeChecked();
  expect(screen.queryByText("You’re raising")).not.toBeInTheDocument();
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

it("keeps the owner's own words when a decision fails", async () => {
  const store = setupStore({
    listSetupProposals: async () => [proposal],
    decideSetupProposal: async () => {
      throw new Error("Error invoking remote method 'setup-proposals:decide': Error: The owner refused to deny this proposal.");
    },
  } as unknown as DesktopApi);
  const unsubscribe = store.subscribe(() => {});
  await waitFor(() => expect(store.snapshot().proposals).toEqual([proposal]));
  await store.decide({ id: "setup", version: 3, action: "deny" });
  expect([...store.snapshot().errors.values()]).toEqual(["The owner refused to deny this proposal."]);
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

it("mirrors one actionable origin into Attention and Review, then removes both together", async () => {
  let changed: () => void = () => {};
  let proposals: SetupProposal[] = [{ ...proposal, selfApprovalRefused: true }];
  const openThreadInMainWindow = vi.fn();
  const listSetupProposals = vi.fn(async () => proposals);
  vi.stubGlobal("pwragent", {
    onSetupProposalsChanged(callback: () => void) { changed = callback; return () => {}; },
    listSetupProposals, openThreadInMainWindow, decideSetupProposal: vi.fn(),
  });
  const { result } = renderHook(() => ({
    keys: useSetupApprovalKeys({ original: true }),
    notices: useApprovalNotices({ waits: [], onReview: vi.fn(), threadTitleForKey: () => "Origin" }),
  }));
  const key = buildThreadIdentityKey("codex", "origin");
  await waitFor(() => expect(result.current.keys).toEqual({ original: true, [key]: true }));
  expect(listSetupProposals).toHaveBeenCalledTimes(1);
  expect(result.current.notices).toHaveLength(1);
  expect(result.current.notices[0].message).toContain("Only you can approve this. The agent can’t approve its own request.");
  const actions = result.current.notices[0].actions;
  expect(actions?.map((action) => action.label)).toEqual(["Review"]);
  actions?.[0].onClick();
  expect(openThreadInMainWindow).toHaveBeenCalledWith(proposal.origin);
  proposals = [{ ...proposal, status: "denied" }];
  await act(async () => { await changed(); });
  expect(result.current.keys).toEqual({ original: true });
  expect(result.current.notices).toHaveLength(0);
});

it("keeps refusal and delivery notices separate from the operator decision", () => {
  const decide = vi.fn();
  const view = render(<SetupProposalCard proposal={{ ...proposal, selfApprovalRefused: true }} busy={false} decide={decide} />);
  const warning = "Only you can approve this. The agent can’t approve its own request.";
  expect(screen.getByText(warning)).toBeInTheDocument();
  expect(screen.getByText("Approve")).toBeEnabled();
  fireEvent.change(screen.getByLabelText("Reason for denial"), { target: { value: "Leave it" } });
  fireEvent.click(screen.getByText("Deny"));
  expect(decide).toHaveBeenCalledWith({ id: "setup", version: 3, action: "deny", reason: "Leave it" });
  view.rerender(<SetupProposalCard proposal={{ ...proposal, version: 4 }} busy={false} decide={decide} />);
  expect(screen.queryByText(warning)).toBeNull();
  view.rerender(<SetupProposalCard proposal={{ ...proposal, version: 4, status: "denied",
    reason: "Leave it", deliveryFailed: true }} busy={false} decide={decide} />);
  expect(screen.getByRole("status")).toHaveTextContent(/^Denied$/);
  expect(screen.getByText("Leave it · No changes made.")).toBeInTheDocument();
  expect(screen.getByText("Couldn’t post this result to the origin thread.")).toBeInTheDocument();
});

it("paints the opaque setup panel above the positioned thread watermark", () => {
  const styles = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../personas.css"), "utf8");
  // The watermark precedes this flex item at z-index 0. Both must participate in stacking.
  expect(styles).toMatch(/\.persona-inline\s*\{[^}]*z-index: 0;/);
  expect(styles).toMatch(/\.persona-card\.transcript-request\s*\{[^}]*background: var\(--bg-panel\)/);
});

it("retains each prerequisite when a single grant has multiple blocking reasons", () => {
  const plan = {
    ...proposal.plan,
    prerequisites: [...proposal.plan.prerequisites, { grant: "route_jev" as const, reason: "Owner unavailable" }],
  };
  render(<SetupProposalCard proposal={{ ...proposal, plan }} busy={false} />);
  expect(screen.getByRole("article")).toHaveTextContent("Jev account unavailable");
  expect(screen.getByRole("article")).toHaveTextContent("Owner unavailable");
});

it("offers only refresh and dismissal when stale and keeps the readback on dismissal", () => {
  const decide = vi.fn();
  const stale: SetupProposal = {
    ...proposal, status: "stale", selfApprovalRefused: true,
    outcome: { status: "stale", readback: [{ setting: "tracking", value: "external" }], remaining: [] },
  };
  const view = render(<SetupProposalCard proposal={stale} busy={false} decide={decide} />);
  expect(screen.getByText("Settings changed since this was proposed.")).toBeVisible();
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Refresh proposal", "Deny"]);
  expect(screen.getByText("Refresh proposal")).toHaveClass("button--primary");
  fireEvent.click(screen.getByText("Deny"));
  expect(decide).toHaveBeenCalledWith({ id: "setup", version: 3, action: "deny" });
  view.rerender(<SetupProposalCard proposal={{ ...stale, status: "denied" }} busy={false} decide={decide} />);
  expect(screen.getByLabelText("Actual settings")).toHaveTextContent("external");
  expect(screen.queryByText("No changes made.")).toBeNull();
  expect(screen.getByText(/New Setup Agent \(not created\)/)).toBeVisible();
  expect(screen.queryByText(/Only you can approve/)).toBeNull();
});

it("maps remaining grants to failed settings and keeps unapproved gaps out of the readback", () => {
  const partial: SetupProposal = {
    ...proposal, status: "partial", approvedGrants: ["track_project", "open_ready_pr"],
    outcome: {
      status: "partial", readback: [{ setting: "tracking", value: true }, { setting: "publish", value: false }],
      remaining: [{ grant: "open_ready_pr", reason: "Denied by policy" }, { grant: "route_jev", reason: "No route" }],
    },
  };
  const view = render(<SetupProposalCard proposal={partial} busy={false} decide={vi.fn()} />);
  const actual = screen.getByLabelText("Actual settings");
  expect(actual).toHaveTextContent("WasEffective now");
  expect(actual).toHaveTextContent("Not applied · Denied by policy");
  expect(actual).not.toHaveTextContent("No route");
  expect(screen.getByText("decisionModel · No route")).toBeVisible();
  expect(screen.getByText("decisionModel · Jev account unavailable")).toBeVisible();
  expect(screen.getByText("Propose remaining changes")).toBeEnabled();
  expect(screen.queryByText("Proposed")).toBeNull();
  view.rerender(<SetupProposalCard proposal={{ ...partial, approvedGrants: ["track_project"] }} busy={false} decide={vi.fn()} />);
  expect(screen.getByRole("status")).toHaveTextContent(/^Applied$/);
  expect(actual).not.toHaveTextContent("Not applied");
  expect(screen.getByText("openPrAuthority, publish · Denied by policy")).toBeVisible();
});

it("keeps refresh secondary for partly blocked cards and primary after expiry", () => {
  const item: SetupProposal = { ...proposal, selfApprovalRefused: true, status: "blocked",
    plan: { ...proposal.plan, projectKey: "directory:/work/Editor", instanceLabel: "Office" } };
  const view = render(<SetupProposalCard proposal={item} busy={false} decide={vi.fn()} />);
  expect(screen.getByText("Editor").getAttribute("data-tooltip")).toContain("/work/Editor");
  expect(screen.getByText("Editor").getAttribute("data-tooltip")).toContain("setup");
  expect(screen.getByText("Editor").getAttribute("data-tooltip")).toContain("Office");
  expect(screen.getByRole("status")).toHaveTextContent("Missing prerequisite");
  expect(screen.getByText("Not included")).toBeVisible();
  expect(screen.getByText("You’re raising")).toBeVisible();
  expect(screen.getByLabelText("Reason for denial")).toHaveAttribute("placeholder", "Reason (optional)");
  expect(screen.getAllByRole("button").map((button) => button.textContent))
    .toEqual(["Approve", "Refresh proposal", "Review each", "Deny"]);
  expect(screen.getByText("Approve")).toHaveClass("button--primary");
  expect(screen.getByText("Refresh proposal")).toHaveClass("button--secondary");
  view.rerender(<SetupProposalCard proposal={{ ...item, status: "expired" }} busy={false} decide={vi.fn()} />);
  expect(screen.queryByText(/Only you can approve/)).toBeNull();
  expect(screen.getByText("Refresh proposal")).toHaveClass("button--primary");
  expect(screen.getByText(/New Setup Agent \(not created\)/)).toBeVisible();
});

it("shows the basename for a Windows directory while retaining the full scope tooltip", () => {
  const path = String.raw`C:\Projects\Editor`;
  render(<SetupProposalCard proposal={{ ...proposal, plan: { ...proposal.plan, projectKey: "directory:" + path } }} busy={false} />);
  expect(screen.getByText("Editor").getAttribute("data-tooltip")).toContain(path);
});

it("allows a failed result to be dismissed without asserting that nothing changed", () => {
  const decide = vi.fn();
  const failed = { ...proposal, status: "failed" as const, reason: "Unable to verify setup." };
  const view = render(<SetupProposalCard proposal={failed} busy={false} decide={decide} />);
  expect(screen.getAllByRole("button").map(el => el.textContent)).toEqual(["Retry", "Deny"]);
  expect(screen.getByText("Retry")).toHaveClass("button--primary");
  expect(screen.getByText("Couldn’t apply: Unable to verify setup.")).toBeVisible();
  fireEvent.click(screen.getByText("Deny"));
  expect(decide).toHaveBeenCalledWith({ id: failed.id, version: failed.version, action: "deny" });
  view.rerender(<SetupProposalCard proposal={{ ...failed, status: "denied", dismissedFrom: "failed" }}
    busy={false} decide={decide} />);
  expect(screen.queryByText("No changes made.")).toBeNull();
});

const deliveryFailure = "Couldn’t post this result to the origin thread.";
const uncertainDelivery = "This result may not have reached the origin thread. It wasn’t sent again, to avoid a duplicate.";
const uncertainAgent = "A Setup Agent may have been created but wasn’t confirmed. No second one was started.";
const checkBeforeRetry = uncertainAgent + " Check your threads before you retry.";

it.each([
  { status: "applied", flags: { deliveryUncertain: true }, rows: [uncertainDelivery] },
  { status: "failed", flags: { bootstrapUncertain: true }, rows: [checkBeforeRetry] },
  { status: "failed", flags: { deliveryFailed: true, deliveryUncertain: true, bootstrapUncertain: true },
    rows: [deliveryFailure, checkBeforeRetry] },
  { status: "denied", flags: { deliveryFailed: true, deliveryUncertain: true }, rows: [deliveryFailure] },
  { status: "denied", flags: { bootstrapUncertain: true }, rows: [uncertainAgent] },
  { status: "applying", flags: { deliveryUncertain: true, bootstrapUncertain: true },
    rows: [uncertainDelivery, uncertainAgent] },
] as const)("preserves $status and readback while showing $flags in order", ({ status, flags, rows }) => {
  const item: SetupProposal = {
    ...proposal, status,
    outcome: { status: status === "applied" ? "applied" : "failed",
      readback: [{ setting: "tracking", value: "observed" }], remaining: [] },
  };
  const decide = vi.fn();
  const view = render(<SetupProposalCard proposal={item} busy={false} decide={decide} />);
  const article = screen.getByRole("article");
  const header = article.querySelector("header")!.outerHTML;
  const footer = article.querySelector("footer")!.outerHTML;
  const readback = screen.getByLabelText("Actual settings").textContent;
  view.rerender(<SetupProposalCard proposal={{ ...item, ...flags }} busy={false} decide={decide} />);
  expect(article).toHaveAttribute("data-status", status);
  expect(article.querySelector("header")!.outerHTML).toBe(header);
  expect(article.querySelector("footer")!.outerHTML).toBe(footer);
  expect(screen.getByLabelText("Actual settings").textContent).toBe(readback);
  const warnings = article.querySelectorAll(".persona-body > .persona-warning-row");
  expect(Array.from(warnings, (row) => row.textContent)).toEqual(rows);
  expect(warnings[rows.length - 1].nextElementSibling).toBe(screen.getByText(/^Who applies it/));
  if ("bootstrapUncertain" in flags) {
    expect(screen.getByText("Who applies it · New Setup Agent (not confirmed)")).toBeVisible();
  }
});

const archivedWorker = {
  state: "archived", thread: { backend: "codex", threadId: "worker" }, message: "The Setup Agent is archived. Restore it and check again.",
} as const;

it("says when an approval replaces the recorded Agent, and lets the operator check again first", async () => {
  const decide = vi.fn();
  render(<SetupProposalCard proposal={{ ...proposal, worker: archivedWorker }} busy={false} decide={decide} />);
  expect(screen.getByText(archivedWorker.message)).toBeVisible();
  expect(screen.getByText("Who applies it · New Setup Agent (replaces the current one if you approve)")).toBeVisible();
  expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
  expect(decide).toHaveBeenCalledExactlyOnceWith({ id: "setup", version: 3, action: "refresh" });
  expect(screen.getByText("Nothing has changed since the last check.")).toBeVisible();
});

it("does not present an unreachable recorded Agent as a new one", () => {
  const message = "The Setup Agent could not be checked right now.";
  render(<SetupProposalCard busy={false} decide={vi.fn()} proposal={{
    ...proposal, status: "failed", reason: message, worker: { ...archivedWorker, state: "unavailable", message },
  }} />);
  expect(screen.getByText("Couldn’t apply: " + message)).toBeVisible();
  expect(screen.getByText("Who applies it · Setup Agent (can’t be used)")).toBeVisible();
  expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
});

it("keeps a confirmed Agent identity ahead of an uncertain bootstrap flag", () => {
  const agent = { ...proposal.origin, name: "Known agent" };
  render(<SetupProposalCard proposal={{ ...proposal, agent, bootstrapUncertain: true }} busy={false} />);
  expect(screen.getByText("Who applies it · Known agent · Existing Agent")).toBeVisible();
  expect(screen.queryByText(/A Setup Agent may have been created/)).toBeNull();
});

it("checks again without offering a new version when an older request names no remedy", async () => {
  const decide = vi.fn();
  const blocked: SetupProposal = {
    ...proposal, status: "blocked",
    plan: { ...proposal.plan, requiredGrants: ["route_jev"],
      changes: proposal.plan.changes.filter((item) => item.grant === "route_jev") },
  };
  const view = render(<SetupProposalCard proposal={blocked} busy={false} decide={decide} />);
  expect(screen.getAllByRole("button").map((button) => button.textContent))
    .toEqual(["Check again", "Close"]);
  expect(screen.getByText("Check again")).toHaveClass("button--primary");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
  expect(decide).toHaveBeenCalledExactlyOnceWith({ id: blocked.id, version: blocked.version, action: "refresh" });
  view.rerender(<SetupProposalCard proposal={blocked} busy decide={decide} />);
  expect(screen.getByText("Check again")).toBeDisabled();
  view.rerender(<SetupProposalCard proposal={{ ...blocked, version: 4 }} busy={false} decide={decide} />);
  expect(screen.getByText("v4")).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("Needs input");
  expect(screen.getByText("Check again")).toBeEnabled();
});

it("keeps the accepted worker identity distinct from grants when approval expires", () => {
  const item: SetupProposal = {
    ...proposal, status: "expired", approvedGrants: [], agent: { ...proposal.origin, name: "Late worker" },
  };
  render(<SetupProposalCard proposal={item} busy={false} decide={vi.fn()} />);
  expect(screen.getByRole("status")).toHaveTextContent("Expired");
  expect(screen.getByText("Who applies it · Late worker · Existing Agent")).toBeVisible();
  expect(screen.queryByText(/not created/)).toBeNull();
  expect(screen.queryByText("Approve")).toBeNull();
});

const spendingProposal: SetupProposal = {
  ...proposal,
  plan: {
    ...proposal.plan, prerequisites: [], requiredGrants: ["track_project"],
    changes: [{ grant: "track_project", setting: "tracking", before: false, after: true }],
    optIns: [
      { grant: "daily_spend", setting: "dailySpendUsd", before: 0, after: 5 },
      { grant: "decision_calls", setting: "decisionCallsApproved", before: false, after: true },
    ],
    spending: {
      period: "utc_day", scope: "project", currentDailyUsd: 0, offeredDailyUsd: 5, holds: [],
      limits: [{ source: "machine", usd: 3 }],
      decision: { provider: "jev", model: "jev-latest", account: "a1b2c3d4", bound: "operator", enabled: false, requiresRoute: false },
      codingTurns: { confirmed: false },
      requestCeilings: { threadsPerProjectDay: 24, turnsPerThreadDay: 8, decisionsPerThreadDay: 8 },
    },
  },
};

it("never approves the offered limit unless the operator selects it", () => {
  const decide = vi.fn();
  render(<SetupProposalCard proposal={spendingProposal} busy={false} decide={decide} />);
  const section = screen.getByRole("region", { name: "Spending" });
  expect(section).toHaveTextContent("No spending allowed");
  expect(section).toHaveTextContent("resets at 00:00 UTC");
  expect(section).toHaveTextContent("Each call reserves your maximum before dispatch.");
  expect(section).toHaveTextContent("settles the reservation to the estimated cost; otherwise the full maximum stays reserved.");
  expect(section).not.toHaveTextContent("Jev doesn’t report what a call costs");
  expect(screen.getByLabelText("Set a daily limit for this project")).not.toBeChecked();
  expect(screen.getByLabelText("Allow decision calls")).not.toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect(decide).toHaveBeenCalledWith({ action: "approve", id: "setup", version: 3, grants: ["track_project"] });
});

it("sends only stated amounts above zero and shows the narrower limit", () => {
  const decide = vi.fn();
  render(<SetupProposalCard proposal={spendingProposal} busy={false} decide={decide} />);
  const approve = screen.getByRole("button", { name: "Approve" });
  const enter = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fireEvent.click(screen.getByLabelText("Set a daily limit for this project"));
  expect(screen.getByLabelText("Daily limit (USD)")).toHaveValue("5");
  expect(screen.getByRole("region", { name: "Spending" })).toHaveTextContent("This machine allows $3.00 · $3.00 per day applies");
  for (const value of ["0", "", "-5", "five", "1e3", "Infinity"]) {
    enter("Daily limit (USD)", value);
    expect(approve, value).toBeDisabled();
  }
  enter("Daily limit (USD)", "5");
  fireEvent.click(screen.getByLabelText("Allow decision calls"));
  // No per-call amount is suggested, because no one but the operator can state it.
  expect(screen.getByLabelText("Most one call can cost (USD)")).toHaveValue("");
  expect(approve).toBeDisabled();
  enter("Most one call can cost (USD)", "4");
  expect(screen.getByLabelText("Most one call can cost (USD)")).toHaveAccessibleDescription(
    "$4.00 per decision call exceeds $3.00 per day (set by this machine). Enter $3.00 or less.");
  enter("Most one call can cost (USD)", "0.50");
  fireEvent.click(approve);
  expect(decide).toHaveBeenCalledExactlyOnceWith({
    action: "approve", id: "setup", version: 3, grants: ["track_project", "daily_spend", "decision_calls"],
    spending: { dailyUsd: 5, decisionMaxUsd: 0.5 },
  });
});

it.each([[4.1, "$4.10"], [1.15, "$1.15"], [0.125, "$0.125"]])("shows a limit of %s as %s", (limit, shown) => {
  const spending = { ...spendingProposal.plan.spending!, limits: [{ source: "machine" as const, usd: limit }] };
  render(<SetupProposalCard proposal={{ ...spendingProposal, plan: { ...spendingProposal.plan, spending } }}
    busy={false} decide={vi.fn()} />);
  fireEvent.click(screen.getByLabelText("Set a daily limit for this project"));
  expect(screen.getByRole("region", { name: "Spending" }))
    .toHaveTextContent(`This machine allows ${shown} · ${shown} per day applies`);
});

it("shows a running approval that the offered route would end", () => {
  const { decision } = spendingProposal.plan.spending!;
  const spending = { ...spendingProposal.plan.spending!, decision: { ...decision!, requiresRoute: true,
    replaces: { model: "gpt-6-luna", maxUsd: 0.08 } } };
  render(<SetupProposalCard proposal={{ ...spendingProposal, plan: { ...spendingProposal.plan, spending } }}
    busy={false} decide={vi.fn()} />);
  expect(screen.getByRole("region", { name: "Spending" }))
    .toHaveTextContent("Allowed now · gpt-6-luna · Up to $0.08 each. Changing the decision model ends this approval.");
});

it("doesn't say approved calls are allowed while they're held", () => {
  const { decision } = spendingProposal.plan.spending!;
  const spending = { ...spendingProposal.plan.spending!, decision: { ...decision!, enabled: true, maxUsd: 0.5 },
    holds: [{ grant: "decision_calls" as const, reason: "The daily limit is $0." }] };
  const plan = { ...spendingProposal.plan, optIns: [], spending };
  const view = render(<SetupProposalCard proposal={{ ...spendingProposal, plan }} busy={false} decide={vi.fn()} />);
  expect(screen.getByText("Decision calls are approved but held")).toBeVisible();
  expect(screen.getByText("Held · The daily limit is $0.")).toBeVisible();
  view.rerender(<SetupProposalCard proposal={{ ...spendingProposal, plan: { ...plan, spending: { ...spending, holds: [] } } }}
    busy={false} decide={vi.fn()} />);
  expect(screen.getByText("Decision calls are allowed")).toBeVisible();
});

it("states why spending can't be approved and offers no control for it", () => {
  const plan = { ...spendingProposal.plan, optIns: [], spending: { ...spendingProposal.plan.spending!,
    holds: [{ grant: "decision_calls" as const, reason: "Automation is paused. Resume separately in Factory." }] } };
  render(<SetupProposalCard proposal={{ ...spendingProposal, plan }} busy={false} decide={vi.fn()} />);
  expect(screen.getByText("Unavailable · Automation is paused. Resume separately in Factory.")).toBeInTheDocument();
  expect(screen.queryByLabelText("Allow decision calls")).not.toBeInTheDocument();
});

const semiAutoBlocked: SetupProposal = {
  ...proposal, status: "blocked", version: 2,
  plan: {
    ...proposal.plan, projectKey: "directory:/fixture", requiredGrants: ["semi_auto"],
    changes: [{ grant: "semi_auto", setting: "autopilotMode", before: null, after: "semi_auto" }],
    prerequisites: [
      { grant: "semi_auto", reason: "Select an explicit review model.", kind: "configuration", remedy: "project_setup" },
      { grant: "semi_auto", reason: "Authorize a daily budget and confirm a per-turn maximum within it.", kind: "authority", remedy: "project_setup" },
    ],
  },
};

it("asks a fully blocked request for its missing inputs, not for approval", () => {
  const decide = vi.fn();
  render(<SetupProposalCard proposal={semiAutoBlocked} busy={false} decide={decide} onOpenSettings={vi.fn()} />);
  const article = screen.getByRole("article");
  expect(screen.getByRole("status")).toHaveTextContent("Needs input");
  expect(within(article).getAllByRole("button").map((button) => button.textContent))
    .toEqual(["Set up models and costs", "Check again", "Close"]);
  expect(screen.getByText("Set up models and costs")).toHaveClass("button--primary");
  expect(article).not.toHaveTextContent(/Approve|Expires|Deny|Refresh proposal|You’re raising/);
  expect(screen.queryByLabelText("Reason for denial")).toBeNull();
  fireEvent.click(screen.getByText("Close"));
  expect(decide).toHaveBeenLastCalledWith({ id: "setup", version: 2, action: "deny" });
});

it("marks the blocked change on a request that can still be approved", () => {
  const mixed: SetupProposal = {
    ...semiAutoBlocked,
    plan: {
      ...semiAutoBlocked.plan, requiredGrants: ["track_project", "semi_auto"],
      changes: [{ grant: "track_project", setting: "tracking", before: false, after: true }, ...semiAutoBlocked.plan.changes],
    },
  };
  render(<SetupProposalCard proposal={mixed} busy={false} decide={vi.fn()} />);
  expect(screen.getByText("Approve")).toBeEnabled();
  expect(screen.getAllByText(/^Blocked · /)).toHaveLength(2);
});

it("approves only a chosen daily limit while the listed changes stay blocked", () => {
  const decide = vi.fn();
  const { optIns, spending } = spendingProposal.plan;
  render(<SetupProposalCard proposal={{ ...semiAutoBlocked, plan: { ...semiAutoBlocked.plan, optIns, spending } }}
    busy={false} decide={decide} />);
  expect(screen.getByRole("status")).toHaveTextContent("Needs input");
  expect(screen.queryByText("Approve")).toBeNull();
  fireEvent.click(screen.getByLabelText("Set a daily limit for this project"));
  fireEvent.click(screen.getByText("Approve"));
  expect(decide).toHaveBeenCalledExactlyOnceWith({ id: "setup", version: 2, action: "approve",
    grants: ["daily_spend"], spending: { dailyUsd: 5 } });
});

it("says so when checking again finds the same missing inputs", async () => {
  const decide = vi.fn(async () => {});
  render(<SetupProposalCard proposal={semiAutoBlocked} busy={false} decide={decide} />);
  expect(screen.queryByText("Nothing has changed since the last check.")).toBeNull();
  await act(async () => fireEvent.click(screen.getByText("Check again")));
  expect(decide).toHaveBeenCalledExactlyOnceWith({ id: "setup", version: 2, action: "refresh" });
  expect(screen.getByText("Nothing has changed since the last check.")).toBeVisible();
});

it("grants automatic merging only through its own unchecked choice", () => {
  const decide = vi.fn();
  const offered: SetupProposal = {
    ...proposal,
    plan: { ...proposal.plan, prerequisites: [],
      optIns: [{ grant: "auto_merge_low", setting: "merge_authority", before: "observe", after: "auto_low" }] },
  };
  render(<SetupProposalCard proposal={offered} busy={false} decide={decide} />);
  const choice = screen.getByRole("checkbox", { name: /Merge low-risk PRs automatically/ });
  expect(choice).not.toBeChecked();
  fireEvent.click(screen.getByText("Approve"));
  expect(decide).toHaveBeenLastCalledWith({ id: "setup", version: 3, action: "approve", grants: proposal.plan.requiredGrants });
  fireEvent.click(choice);
  fireEvent.click(screen.getByText("Approve"));
  expect(decide).toHaveBeenLastCalledWith({ id: "setup", version: 3, action: "approve",
    grants: [...proposal.plan.requiredGrants, "auto_merge_low"] });
});

it("shows what an earlier version applied while the remainder waits", () => {
  render(<SetupProposalCard proposal={{ ...semiAutoBlocked,
    applied: { version: 1, grants: ["track_project", "pr_late"], readback: [{ setting: "pr_late", value: true }] } }}
    busy={false} decide={vi.fn()} />);
  expect(screen.getByLabelText("Already applied")).toHaveTextContent("Already applied in v1pr_late");
});

it("counts only requests with something to approve in Attention and notices", async () => {
  const partlyBlocked: SetupProposal = {
    ...semiAutoBlocked, id: "partly", origin: { backend: "codex", threadId: "partly" },
    plan: { ...semiAutoBlocked.plan, requiredGrants: ["pr_late", "semi_auto"] },
  };
  vi.stubGlobal("pwragent", {
    onSetupProposalsChanged: () => () => {}, decideSetupProposal: vi.fn(),
    listSetupProposals: async () => [semiAutoBlocked, partlyBlocked],
  });
  const base = {};
  const { result } = renderHook(() => ({
    keys: useSetupApprovalKeys(base),
    notices: useApprovalNotices({ waits: [], onReview: vi.fn(), threadTitleForKey: () => "Origin" }),
  }));
  await waitFor(() => expect(result.current.keys).toEqual({ [buildThreadIdentityKey("codex", "partly")]: true }));
  expect(result.current.notices).toHaveLength(1);
});

it("shows requested amounts without granting them or opting into a merge", () => {
  const decide = vi.fn();
  const plan: SetupProposal["plan"] = {
    ...spendingProposal.plan, requiredGrants: ["semi_auto"],
    changes: [{ grant: "semi_auto", setting: "automationMode", before: "observe", after: "live" }],
    codingPlan: { digest: "verified", requiresConfirmation: true },
    preferences: { dailyUsd: 5, turnMaxUsd: 0.4, decisionMaxUsd: 0.03, semiAuto: true, autoMergeLow: true },
    optIns: [...spendingProposal.plan.optIns!,
      { grant: "coding_turns", setting: "turnMaxUsd", before: null, after: 0.4 },
      { grant: "auto_merge_low", setting: "mergeAuthority", before: "observe", after: "auto_low" },
    ],
  };
  render(<SetupProposalCard proposal={{ ...spendingProposal, plan }} busy={false} decide={decide} />);
  const approve = screen.getByRole("button", { name: "Approve" });
  expect(approve).toBeDisabled();
  fireEvent.click(screen.getByLabelText("Set a daily limit for this project"));
  fireEvent.click(screen.getByLabelText("Allow decision calls"));
  expect(approve).toBeDisabled();
  fireEvent.click(screen.getByLabelText(/Confirm coding costs/));
  expect(screen.getByLabelText("Daily limit (USD)")).toHaveValue("5");
  expect(screen.getByLabelText(/Most one call/)).toHaveValue("0.03");
  expect(screen.getByLabelText(/Most one turn/)).toHaveValue("0.4");
  fireEvent.click(approve);
  expect(decide).toHaveBeenCalledWith({
    id: proposal.id, version: proposal.version, action: "approve",
    grants: ["semi_auto", "daily_spend", "decision_calls", "coding_turns"],
    spending: { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 0.4 },
  });
});

it("marks each wrong amount, keeps what was typed and never sends it", () => {
  const decide = vi.fn();
  const plan: SetupProposal["plan"] = {
    ...spendingProposal.plan, requiredGrants: ["semi_auto", "model_plan"],
    changes: [
      { grant: "semi_auto", setting: "automationMode", before: "observe", after: "live" },
      { grant: "model_plan", setting: "modelPlan", before: "Original", after: "Updated" },
    ],
    codingPlan: { digest: "verified", requiresConfirmation: true },
    optIns: [...spendingProposal.plan.optIns!, { grant: "coding_turns", setting: "turnMaxUsd", before: null, after: null }],
    spending: { ...spendingProposal.plan.spending!, limits: [] },
  };
  render(<SetupProposalCard proposal={{ ...spendingProposal, plan }} busy={false} decide={decide} />);
  const approve = screen.getByRole("button", { name: "Approve" });
  const enter = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  for (const label of [/Set a daily limit/, /Allow decision calls/, /Confirm coding costs/]) fireEvent.click(screen.getByLabelText(label));
  enter(/Most one call/, "8");
  enter(/Most one turn/, "35");
  const turn = screen.getByLabelText(/Most one turn/);
  expect(turn).toHaveAttribute("aria-invalid", "true");
  expect(turn).toHaveAccessibleDescription("$35.00 per coding turn exceeds $5.00 per day. Enter $1.25 or less to finish a branch in a day.");
  // Both are marked. Approve states the one nearest the top.
  expect(screen.getByLabelText(/Most one call/)).toHaveAttribute("aria-invalid", "true");
  expect(approve).toHaveAccessibleDescription("$8.00 per decision call exceeds $5.00 per day. Enter $5.00 or less.");
  fireEvent.click(screen.getByRole("button", { name: "Go to decision calls" }));
  expect(screen.getByLabelText(/Most one call/)).toHaveFocus();
  enter(/Most one call/, "0.03");
  enter(/Most one turn/, "$0.35");
  expect(approve).toHaveAccessibleDescription("“$0.35” isn’t an amount. Use only digits and a decimal point, like 0.35.");
  enter(/Most one turn/, "35");
  // Turning the choice off and on again keeps the text, and only the operator's own edit makes it valid.
  fireEvent.click(screen.getByLabelText(/Confirm coding costs/));
  expect(approve).toHaveAccessibleDescription("Confirm coding costs before enabling automation.");
  fireEvent.click(screen.getByRole("button", { name: "Go to coding costs" }));
  expect(screen.getByLabelText(/Confirm coding costs/)).toHaveFocus();
  fireEvent.click(screen.getByLabelText(/Confirm coding costs/));
  expect(screen.getByLabelText(/Most one turn/)).toHaveValue("35");
  expect(screen.getByLabelText("Daily limit (USD)")).toHaveValue("5");
  fireEvent.click(approve);
  expect(decide).not.toHaveBeenCalled();
  // Allowed, but Factory would stop partway through its first branch.
  enter(/Most one turn/, "5");
  expect(approve).toBeEnabled();
  expect(approve).toHaveAccessibleDescription("After one decision call, $5.00 per day covers 0 coding turns at $5.00. "
    + "One branch can take 4, so Factory would stop partway until 00:00 UTC. Enter $1.24 or less to finish a branch in a day.");
  // Four turns fit the limit alone, but not beside the decision call.
  enter(/Most one turn/, "1.25");
  expect(approve).toHaveAccessibleDescription(expect.stringContaining("covers 3 coding turns at $1.25."));
  enter(/Most one turn/, "0.35");
  expect(approve).toHaveAccessibleDescription("");
  expect(screen.getByLabelText(/Most one turn/)).toHaveAccessibleDescription("Up to $0.35 per coding turn · Covers 14 turns a day");
  fireEvent.click(approve);
  expect(decide).toHaveBeenCalledExactlyOnceWith({
    id: proposal.id, version: proposal.version, action: "approve",
    grants: ["semi_auto", "model_plan", "daily_spend", "decision_calls", "coding_turns"],
    spending: { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 0.35 },
  });
});

it("moves Review each to its first choice and says why nothing can be approved", () => {
  render(<SetupProposalCard proposal={proposal} busy={false} decide={vi.fn()} />);
  const review = screen.getByRole("button", { name: "Review each" });
  fireEvent.click(review);
  expect(review).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByLabelText("tracking")).toHaveFocus();
  // The blocked change can't be selected, so it isn't counted.
  expect(screen.getByRole("region", { name: "Changes" })).toHaveTextContent("3 of 3 selected");
  fireEvent.click(screen.getByLabelText("tracking"));
  fireEvent.click(screen.getByLabelText("publish"));
  fireEvent.click(review);
  expect(screen.getAllByText("Not selected")).toHaveLength(3);
  expect(screen.getByRole("button", { name: "Approve" })).toHaveAccessibleDescription("Select at least one change to approve.");
  fireEvent.click(screen.getByRole("button", { name: "Go to changes" }));
  expect(screen.getByLabelText("tracking")).toHaveFocus();
});

it("validates an optional merge against the coding costs before submitting", () => {
  const plan: SetupProposal["plan"] = {
    ...spendingProposal.plan, requiredGrants: ["model_plan"],
    changes: [{ grant: "model_plan", setting: "modelPlan", before: "Original", after: "Updated" }],
    codingPlan: { digest: "updated", requiresConfirmation: true },
    optIns: [...spendingProposal.plan.optIns!,
      { grant: "coding_turns", setting: "turnMaxUsd", before: null, after: 0.4 },
      { grant: "auto_merge_low", setting: "mergeAuthority", before: "observe", after: "auto_low" },
    ],
  };
  render(<SetupProposalCard proposal={{ ...spendingProposal, plan }} busy={false} decide={vi.fn()} />);
  const approve = screen.getByRole("button", { name: "Approve" });
  expect(approve).toBeEnabled();
  fireEvent.click(screen.getByLabelText(/Merge low-risk PRs automatically/));
  expect(approve).toBeDisabled();
  expect(screen.getByText("Confirm coding costs before enabling automation.")).toBeVisible();
});

it.each([true, false])("shows the owner's settled coding costs (confirmed = %s)", (confirmed) => {
  const spending = { ...spendingProposal.plan.spending!, codingTurns: { confirmed: !confirmed, maxUsd: 1 } };
  const plan = { ...spendingProposal.plan, spending };
  render(<SetupProposalCard proposal={{
    ...spendingProposal, plan, status: "applied", approvedGrants: confirmed ? ["coding_turns"] : ["model_plan"],
    approvedSpending: confirmed ? { turnMaxUsd: 0.5 } : undefined,
    outcome: { status: "applied", remaining: [], readback: [
      { setting: "costsConfirmed", value: confirmed }, { setting: "turnMaxUsd", value: confirmed ? 0.5 : null },
    ] },
  }} busy={false} />);
  const section = screen.getByRole("region", { name: "Spending" });
  expect(section).toHaveTextContent(confirmed ? "Costs confirmed. They share this limit, up to $0.50" : "Costs not confirmed.");
  expect(section).not.toHaveTextContent(confirmed ? "Costs not confirmed." : "Costs confirmed.");
});

it.each([0, null])("uses the effective coding maximum even when the saved amount differs (%s)", (value) => {
  render(<SetupProposalCard proposal={{
    ...spendingProposal, status: "partial", approvedGrants: ["coding_turns"],
    outcome: { status: "partial", remaining: [], readback: [
      { setting: "costsConfirmed", value: true }, { setting: "turnMaxUsd", value: 1 },
      { setting: "effectiveTurnMaxUsd", value },
    ] },
  }} busy={false} />);
  expect(screen.getByRole("region", { name: "Spending" })).toHaveTextContent(
    value === null ? "Costs not confirmed." : "Costs confirmed. They share this limit, up to $0.00",
  );
});

it("approves subscription unlimited coding without turnMaxUsd, displays disclosures/readback, and hides toggle when ineligible", () => {
  const decide = vi.fn();
  const basePlan: SetupProposal["plan"] = {
    ...spendingProposal.plan,
    requiredGrants: ["semi_auto"],
    changes: [{ grant: "semi_auto", setting: "automationMode", before: "observe", after: "live" }],
    codingPlan: { digest: "verified", requiresConfirmation: true },
    preferences: { dailyUsd: 5, decisionMaxUsd: 0.03, codingBudgetMode: "unlimited", semiAuto: true },
    optIns: [...spendingProposal.plan.optIns!, { grant: "coding_turns", setting: "codingBudgetMode", before: "capped", after: "unlimited" }],
    spending: {
      ...spendingProposal.plan.spending!,
      limits: [],
      codingTurns: {
        confirmed: false,
        budgetMode: "capped",
        unlimitedEligible: true,
        subscriptionPlans: ["Codex (pro)", "Claude (max)"],
        disclosures: ["Extra usage is present on this account; unlimited coding never authorizes paid overages."],
      },
    },
  };
  const view = render(<SetupProposalCard proposal={{ ...spendingProposal, plan: basePlan }} busy={false} decide={decide} />);
  fireEvent.click(screen.getByLabelText("Set a daily limit for this project"));
  fireEvent.click(screen.getByLabelText("Allow decision calls"));
  fireEvent.click(screen.getByLabelText(/Confirm coding costs/));
  const toggle = screen.getByLabelText("Disable Factory dollar budget for eligible subscription coding turns");
  expect(toggle).toBeChecked();
  expect(screen.queryByLabelText(/Most one turn/)).toBeNull();
  expect(screen.getByText(/Covered plans · Codex \(pro\) · Claude \(max\)/)).toBeVisible();
  expect(screen.getByText(/never authorizes paid overages/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect(decide).toHaveBeenCalledExactlyOnceWith({
    id: proposal.id, version: proposal.version, action: "approve",
    grants: ["semi_auto", "daily_spend", "decision_calls", "coding_turns"],
    spending: { dailyUsd: 5, decisionMaxUsd: 0.03, codingBudgetMode: "unlimited" },
  });

  // Applied readback explicitly distinguishes disabled coding dollar cap from capped turns.
  view.rerender(<SetupProposalCard proposal={{
    ...spendingProposal, plan: basePlan, status: "applied",
    approvedGrants: ["semi_auto", "daily_spend", "decision_calls", "coding_turns"],
    approvedSpending: { dailyUsd: 5, decisionMaxUsd: 0.03, codingBudgetMode: "unlimited" },
    outcome: { status: "applied", remaining: [], readback: [
      { setting: "costsConfirmed", value: true },
      { setting: "codingBudgetMode", value: "unlimited" },
      { setting: "codingDollarLimitDisabled", value: true },
    ] },
  }} busy={false} />);
  expect(screen.getByRole("region", { name: "Spending" })).toHaveTextContent(
    "Factory dollar limit disabled for eligible subscription coding turns. Metered decision calls remain under the daily limit; non-dollar ceilings and provider limits still apply.",
  );

  // Ineligible plan never shows the unlimited toggle and explains why.
  const ineligiblePlan: SetupProposal["plan"] = {
    ...basePlan,
    spending: {
      ...basePlan.spending!,
      codingTurns: {
        confirmed: false,
        unlimitedEligible: false,
        unlimitedHoldReason: "API-key accounts are metered and cannot disable the coding dollar limit.",
      },
    },
  };
  view.rerender(<SetupProposalCard proposal={{ ...spendingProposal, plan: ineligiblePlan }} busy={false} decide={vi.fn()} />);
  expect(screen.queryByLabelText("Disable Factory dollar budget for eligible subscription coding turns")).toBeNull();
  expect(screen.getByText(/Subscription unlimited coding unavailable · API-key accounts are metered/)).toBeVisible();

  // In-place refresh that flips unlimitedEligible true -> false must not deadlock approval:
  // entering a valid capped per-turn amount must submit turnMaxUsd, not codingBudgetMode: "unlimited".
  const refreshDecide = vi.fn();
  const refreshView = render(<SetupProposalCard proposal={{ ...spendingProposal, plan: basePlan }} busy={false} decide={refreshDecide} />);
  fireEvent.click(within(refreshView.container).getByLabelText("Set a daily limit for this project"));
  fireEvent.click(within(refreshView.container).getByLabelText("Allow decision calls"));
  fireEvent.click(within(refreshView.container).getByLabelText(/Confirm coding costs/));
  expect(within(refreshView.container).getByLabelText("Disable Factory dollar budget for eligible subscription coding turns")).toBeChecked();
  refreshView.rerender(<SetupProposalCard proposal={{ ...spendingProposal, plan: ineligiblePlan }} busy={false} decide={refreshDecide} />);
  expect(within(refreshView.container).queryByLabelText("Disable Factory dollar budget for eligible subscription coding turns")).toBeNull();
  const perTurnInput = within(refreshView.container).getByLabelText(/Most one turn/);
  fireEvent.change(perTurnInput, { target: { value: "0.4" } });
  const approveAfterRefresh = within(refreshView.container).getByRole("button", { name: "Approve" });
  expect(approveAfterRefresh).toBeEnabled();
  fireEvent.click(approveAfterRefresh);
  expect(refreshDecide).toHaveBeenCalledExactlyOnceWith({
    id: proposal.id, version: proposal.version, action: "approve",
    grants: ["semi_auto", "daily_spend", "decision_calls", "coding_turns"],
    spending: { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 0.4 },
  });
});
