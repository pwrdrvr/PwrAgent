import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  resolveEffectiveProjectWorkflow, resolveFactoryProjectAutomation,
  type FactoryProjectSetupSnapshot, type FactoryProjectSetupRequest,
} from "@pwragent/shared/factory-workflow";
import { chooseSelectOption } from "../../../test/select";
import { useUnsavedSettingsGuard } from "../../settings/UnsavedSettingsChanges";
import { FactoryLaunchSetup } from "../FactoryLaunchSetup";

afterEach(cleanup);

const projectKey = "directory:/fixture";
const ref = "pwragent://thread/fixture?backend=codex";

function snapshot(request: FactoryProjectSetupRequest): FactoryProjectSetupSnapshot {
  const assignment = "assignment" in request ? request.assignment : { workflowId: "pr-early" };
  const workflow = resolveEffectiveProjectWorkflow(projectKey, { assignments: { [projectKey]: assignment }, workflows: [], snippets: [] });
  return {
    projectKey, assignment, workflow, profileWorkflow: workflow, effectiveMode: "off",
    revision: "action" in request && request.action === "save" ? "r2" : "r1",
    owner: { instanceId: "fixture", label: "Test owner" },
    ownership: { complete: "action" in request, warnings: ["Missing peer", "Oversized inventory"] },
    tracked: "tracked" in request && request.tracked, eligibleThreadRefs: [ref],
    automation: resolveFactoryProjectAutomation(assignment), openPrAuthority: assignment.openPrAuthority ?? "ask",
    plan: { digest: "plan", summaries: ["Test provider"], holds: [] },
    preview: workflow.steps.map((step) => ({ automatic: false, stepId: step.id, reason: "Observe" })),
  };
}

function mount(setup: (request: FactoryProjectSetupRequest) => Promise<FactoryProjectSetupSnapshot>) {
  return render(<FactoryLaunchSetup projects={[{ key: projectKey, label: "Fixture", path: "/fixture" }]}
    api={{ factoryProjectSetup: setup }} items={[]} snippets={[]} onSaved={vi.fn()} onPolicy={vi.fn()} />);
}

it("names an absent machine's branches without saying that dispatch is held", async () => {
  const notice = "M5 Max is offline. Its branches stay with it: topic/shared.";
  mount(async (request) => ({ ...snapshot(request), ownership: { complete: true, warnings: [notice] } }));
  expect(await screen.findByText(notice)).toBeVisible();
  expect(screen.queryByText("Dispatch held until ownership is confirmed")).toBeNull();
});

it("explains why a model cannot run and names alternatives without offering to switch", async () => {
  const setup = vi.fn(async (request: FactoryProjectSetupRequest): Promise<FactoryProjectSetupSnapshot> => ({
    ...snapshot({ ...request, action: "preview", expectedRevision: "r1", tracked: true, assignment: { workflowId: "pr-late" } }),
    dispatchHolds: [
      { model: "opus", reason: "The session closed.", roles: ["investigation", "repair"], threadBackend: "claude", threads: 2,
        alternatives: [], alternativeCount: 0 },
      { model: "opus", reason: "No managed review.", roles: ["review"], threadBackend: "claude", threads: 1, alternativeCount: 3,
        alternatives: [{ backend: "codex", model: "backup", approval: "approved_fallback" }, { backend: "acp:grok", model: "grok-4", approval: "operator" }] },
    ],
  }));
  mount(setup);
  expect(await screen.findByText("Cannot run now · Investigation, Repair · opus · 2 Claude threads")).toBeVisible();
  expect(screen.getByText("The session closed.")).toBeVisible();
  expect(screen.getByText("No other model can run these steps now.")).toBeVisible();
  expect(screen.getByText("Cannot run now · Independent review · opus · 1 Claude thread")).toBeVisible();
  expect(screen.getByText("Could run instead · Codex / backup · Approved fallback")).toBeVisible();
  const other = screen.getByText("Could run instead · Grok / grok-4 · Needs your approval");
  expect(other.closest("ul")).toHaveTextContent("1 more");
  expect(other.closest("div")!.querySelector("button")).toBeNull();
  expect(setup).toHaveBeenCalledOnce();
});

it("reads through partial peers, binds the preview and reopens with the owner's saved exclusions and prompt order", async () => {
  let current = snapshot({ projectKey });
  const setup = vi.fn(async (request: FactoryProjectSetupRequest) => {
    if (!("action" in request)) return current;
    const result = snapshot(request);
    if (request.action === "save") current = result;
    return result;
  });
  const view = mount(setup);
  fireEvent.click(await screen.findByText("Start from PR Late"));
  expect(screen.getByText("Missing peer")).toBeVisible();
  expect(screen.getByText("Oversized inventory")).toBeVisible();
  fireEvent.click(screen.getByText("Track project"));
  fireEvent.click(screen.getByText("Pause automation"));
  fireEvent.click(screen.getByText("Exclude thread"));
  chooseSelectOption(screen.getByLabelText("Independent review with auto-fix"), "No automatic repairs");
  fireEvent.change(screen.getByLabelText("Investigation prompt"), { target: { value: "Check the branch" } });
  fireEvent.click(screen.getByText("Add prompt before review"));
  fireEvent.change(screen.getByLabelText("Additional check prompt"), { target: { value: "Check again" } });
  fireEvent.click(screen.getByText("Preview changes"));
  await screen.findByText("Owner preview");
  expect(current.revision).toBe("r1");
  expect(screen.getByLabelText("Merge")).toHaveAttribute("data-value", "observe");
  chooseSelectOption(screen.getByLabelText("Merge"), "Auto-merge low risk");
  expect(screen.queryByText("Save PR Late")).toBeNull();
  fireEvent.change(screen.getByLabelText("Coding turn maximum (USD)"), { target: { value: "0" } });
  fireEvent.click(screen.getByText("Preview changes"));
  fireEvent.click(await screen.findByText("Save PR Late"));
  await screen.findByText("Saved on Test owner");
  expect(setup.mock.calls.at(-1)?.[0]).toMatchObject({
    projectKey, action: "save", expectedRevision: "r1", tracked: true, expectedPlanDigest: "plan", reattestCosts: true,
    assignment: { openPrAuthority: "ask", automation: {
      mode: "observe", repairAuthority: "ask", mergeAuthority: "auto_low", paused: true,
      excludedThreadRefs: [ref], turnMaxUsd: 0, spendUsd: 0,
    } },
  });
  expect(current.workflow.steps.map((step) => step.kind)).toEqual(["commit", "prompt", "prompt", "review", "rebase", "verify", "open_pr"]);
  expect(current.workflow.steps.find((step) => step.kind === "review")?.resolveFindings).toBe(false);
  view.unmount();
  mount(setup);
  fireEvent.click(await screen.findByText("Edit PR Late"));
  expect(screen.getByLabelText("Investigation prompt")).toHaveValue("Check the branch");
  expect(screen.getByLabelText("Independent review with auto-fix")).toHaveAttribute("data-value", "off");
  expect(screen.getByLabelText("Additional check prompt")).toHaveValue("Check again");
  expect(screen.getByText("Remove exclusion")).toBeInTheDocument();
  expect(screen.getByText("Resume automation")).toBeInTheDocument();
});

it("retains unsaved edits after a stale save and invalidates the approval preview", async () => {
  mount(async (request) => {
    if ("action" in request && request.action === "save") throw new Error("Stale revision");
    return snapshot(request);
  });
  fireEvent.click(await screen.findByText("Start from PR Late"));
  fireEvent.change(screen.getByLabelText("Investigation prompt"), { target: { value: "Unpublished" } });
  fireEvent.click(screen.getByText("Preview changes"));
  fireEvent.click(await screen.findByText("Save PR Late"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Stale revision");
  expect(screen.getByLabelText("Investigation prompt")).toHaveValue("Unpublished");
  expect(screen.queryByText("Save PR Late")).toBeNull();
});

it("keeps all newly eligible worktrees available across exclusion edits before first save", async () => {
  mount(async (request) => {
    const owner = snapshot(request);
    const eligibleThreadRefs = owner.tracked
      ? [ref, ref.replace("fixture", "second")].filter((value) => !owner.automation.excludedThreadRefs.includes(value))
      : [];
    return { ...owner, eligibleThreadRefs };
  });
  fireEvent.click(await screen.findByText("Start from PR Late"));
  fireEvent.click(screen.getByText("Track project"));
  fireEvent.click(screen.getByText("Preview changes"));
  await screen.findByText("Owner preview");
  expect(screen.queryAllByText("Exclude thread")).toHaveLength(2);
  fireEvent.click(screen.getAllByText("Exclude thread")[0]!);
  expect(screen.getByText("Exclude thread")).toBeInTheDocument();
  expect(screen.queryByText("Save PR Late")).toBeNull();
  fireEvent.click(screen.getByText("Preview changes"));
  await screen.findByText("Owner preview");
  fireEvent.click(screen.getByText("Remove exclusion"));
  expect(screen.getAllByText("Exclude thread")).toHaveLength(2);
});

it("saves the configured daily limit on unrelated edits under a lower effective ceiling", async () => {
  const saved = snapshot({ projectKey, action: "save", tracked: true, expectedRevision: "r1",
    assignment: { workflowId: "pr-late", automation: { ...resolveFactoryProjectAutomation(), spendUsd: 4 } } });
  const setup = vi.fn(async (request: FactoryProjectSetupRequest) => "action" in request
    ? snapshot(request)
    : { ...saved, localPolicy: { dailySpendUsd: 3 }, automation: { ...saved.automation, spendUsd: 3 } });
  mount(setup);
  fireEvent.click(await screen.findByText("Edit PR Late"));
  fireEvent.click(screen.getByText("Pause automation"));
  fireEvent.click(screen.getByText("Preview changes"));
  fireEvent.click(await screen.findByText("Save PR Late"));
  await screen.findByText("Saved on Test owner");
  expect(setup.mock.calls.at(-1)?.[0]).toMatchObject({ action: "save", assignment: { automation: { spendUsd: 4 } } });
});

it("says when the limit in force cannot pay for one branch's turns in a day", async () => {
  // Project setup allows $500, PwrAgent's default stops at $60, and each coding turn reserves $35.
  const saved = snapshot({ projectKey, action: "save", tracked: true, expectedRevision: "r1",
    assignment: { workflowId: "pr-late", automation: { ...resolveFactoryProjectAutomation(), spendUsd: 500, turnMaxUsd: 35 } } });
  const read = (spendUsd: number) => async () => ({
    ...saved, automation: { ...saved.automation, spendUsd },
    dailyLimits: [{ source: "setup" as const, usd: 500 }, { source: "default" as const, usd: spendUsd }],
  });
  const first = mount(read(60));
  await screen.findByText("Project setup allows $500.00, but PwrAgent’s default stops at $60.00. "
    + "Set autopilot.daily_spend_usd in .pwragent/FACTORY.md to raise it.");
  expect(screen.getByText("$60.00 a day pays for 1 full turn of $35.00. One branch needs at least 2, so it cannot finish in one day."))
    .toBeVisible();
  first.unmount();
  // A limit that covers investigation and review needs no warning.
  mount(read(70));
  await screen.findByText(/PwrAgent’s default stops at \$70\.00/);
  expect(screen.queryByText(/a day pays for/)).toBeNull();
});

it("withdrawing the last guarantee lets a paused project save an unresolved model plan", async () => {
  const setup = vi.fn(async (request: FactoryProjectSetupRequest) => ({
    ...snapshot(request), plan: { digest: "unresolved", summaries: [], holds: ["Choose a model"] },
  }));
  mount(setup);
  fireEvent.click(await screen.findByText("Start from PR Late"));
  fireEvent.click(screen.getByText("Pause automation"));
  const field = screen.getByLabelText("Jev call maximum (USD)");
  fireEvent.change(field, { target: { value: "0" } });
  fireEvent.change(field, { target: { value: "" } });
  fireEvent.click(screen.getByText("Preview changes"));
  await screen.findByText("Owner preview");
  expect(setup.mock.calls.at(-1)?.[0]).not.toHaveProperty("reattestCosts");
  expect(screen.getByText("Save PR Late")).toBeEnabled();
});

function GuardedSetup({ setup, close, saved }: {
  setup: (request: FactoryProjectSetupRequest) => Promise<FactoryProjectSetupSnapshot>;
  close: () => void;
  saved: () => void;
}) {
  const guard = useUnsavedSettingsGuard();
  return guard.provide(<>
    <button type="button" onClick={() => guard.confirmLeave(close)}>Close</button>
    <FactoryLaunchSetup projects={[{ key: projectKey, label: "Fixture", path: "/fixture" }]}
      api={{ factoryProjectSetup: setup }} items={[]} snippets={[]} onSaved={saved} onPolicy={vi.fn()} />
    {guard.dialog}
  </>);
}

it("requires preview before offering Save in the leave prompt", async () => {
  render(<GuardedSetup setup={async (request) => snapshot(request)} close={vi.fn()} saved={vi.fn()} />);
  fireEvent.click(await screen.findByText("Start from PR Late"));
  fireEvent.click(screen.getByText("Close"));
  expect(screen.getByRole("alertdialog")).toHaveTextContent(/preview/i);
  expect(screen.queryByText("Save changes")).toBeNull();
  fireEvent.click(screen.getByText("Keep editing"));
  fireEvent.click(screen.getByText("Preview changes"));
  await screen.findByText("Owner preview");
  fireEvent.click(screen.getByText("Close"));
  expect(screen.getByText("Save changes")).toBeEnabled();
});

it("refuses a leave request until the owner's direct save reaches Factory", async () => {
  const close = vi.fn();
  const saved = vi.fn();
  let finish!: () => void;
  const saving = new Promise<void>((resolve) => { finish = resolve; });
  render(<GuardedSetup setup={async (request) => {
    if ("action" in request && request.action === "save") await saving;
    return snapshot(request);
  }} close={close} saved={saved} />);
  fireEvent.click(await screen.findByText("Start from PR Late"));
  fireEvent.click(screen.getByText("Preview changes"));
  fireEvent.click(await screen.findByText("Save PR Late"));
  fireEvent.click(screen.getByText("Close"));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(close).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(saved).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText("Close"));
  expect(close).toHaveBeenCalledOnce();
});

it("requires another preview after a stale save attempted from the leave prompt", async () => {
  render(<GuardedSetup setup={async (request) => {
    if ("action" in request && request.action === "save") throw new Error("Stale revision");
    return snapshot(request);
  }} close={vi.fn()} saved={vi.fn()} />);
  fireEvent.click(await screen.findByText("Start from PR Late"));
  fireEvent.click(screen.getByText("Preview changes"));
  await screen.findByText("Owner preview");
  fireEvent.click(screen.getByText("Close"));
  fireEvent.click(screen.getByText("Save changes"));
  await screen.findByRole("alert");
  expect(await screen.findByRole("alertdialog", { name: "Unsaved changes to PR Late" })).toHaveTextContent(/preview/i);
  expect(screen.queryByText("Save changes")).toBeNull();
});

const approvedCalls = { planDigest: "calls", maxUsd: 0.1 };
function approvedSnapshot(workflowId: string) {
  const assignment = { workflowId, decisionCalls: approvedCalls };
  return { ...snapshot({ projectKey, action: "preview", tracked: true, expectedRevision: "r1", assignment }), decisionCalls: approvedCalls };
}

it.each(["pr-late", "pr-early"])("turns approved decision calls off on %s without changing anything else", async (workflowId) => {
  let current: FactoryProjectSetupSnapshot = approvedSnapshot(workflowId);
  const setup = vi.fn(async (request: FactoryProjectSetupRequest) => {
    if ("action" in request) current = snapshot(request);
    return current;
  });
  mount(setup);
  const turnOff = await screen.findByText("Turn off decision calls");
  turnOff.focus();
  fireEvent.click(turnOff);
  await screen.findByText("Saved on Test owner");
  expect(setup.mock.calls.slice(1)).toEqual([[
    { projectKey, action: "save", tracked: true, expectedRevision: "r1", assignment: { workflowId } },
  ]]);
  // Factory can turn calls off. Only the setup proposal can turn them on.
  expect(screen.queryByText("Turn off decision calls")).toBeNull();
  expect(screen.queryByText(/Decision calls · Allowed/)).toBeNull();
  // The pressed button is gone, so keyboard focus must not fall to the page.
  expect(screen.getByText(workflowId === "pr-late" ? "Edit PR Late" : "Start from PR Late")).toHaveFocus();
});

it("keeps approved decision calls through an unrelated PR Late edit", async () => {
  const setup = vi.fn(async (request: FactoryProjectSetupRequest) => "action" in request ? snapshot(request) : approvedSnapshot("pr-late"));
  mount(setup);
  fireEvent.click(await screen.findByText("Edit PR Late"));
  fireEvent.click(screen.getByText("Pause automation"));
  fireEvent.click(screen.getByText("Preview changes"));
  await screen.findByText("Owner preview");
  expect(setup.mock.calls.at(-1)![0]).toMatchObject({ action: "preview", assignment: { decisionCalls: approvedCalls } });
});

it("shows an active decision-call approval on every workflow", async () => {
  mount(async () => approvedSnapshot("pr-early"));
  expect(await screen.findByText("Decision calls · Allowed · Up to $0.10 each")).toBeVisible();
});

it("enables and reverses subscription unlimited coding without an invented turnMaxUsd and blocks save when ineligible", async () => {
  let eligible = true;
  let current: FactoryProjectSetupSnapshot = {
    ...snapshot({
      projectKey, action: "preview", tracked: true, expectedRevision: "r1",
      assignment: { workflowId: "pr-late", automation: { ...resolveFactoryProjectAutomation(), spendUsd: 500, turnMaxUsd: 35 } },
    }),
    dailyLimits: [{ source: "setup", usd: 500 }, { source: "default", usd: 60 }],
    plan: {
      digest: "plan", summaries: ["Test provider"], holds: [],
      subscriptionCoding: { eligible: true, coveredPlans: ["Codex (pro)"], disclosures: [] },
    },
    codingBudget: { mode: "capped", effectiveUnlimited: false },
  };
  const setup = vi.fn(async (request: FactoryProjectSetupRequest): Promise<FactoryProjectSetupSnapshot> => {
    if (!("action" in request)) return current;
    const mode = request.assignment.automation?.codingBudgetMode === "unlimited" ? "unlimited" as const : "capped" as const;
    const baseSnap = snapshot(request);
    const next: FactoryProjectSetupSnapshot = {
      ...baseSnap,
      dailyLimits: [{ source: "setup", usd: request.assignment.automation?.spendUsd ?? 0 }, { source: "default", usd: 60 }],
      plan: {
        ...baseSnap.plan,
        subscriptionCoding: eligible
          ? { eligible: true, coveredPlans: ["Codex (pro)"], disclosures: ["Provider subscription limits still apply."] }
          : { eligible: false, coveredPlans: [], disclosures: [], reason: "Explicit machine daily limit cannot be bypassed." },
      },
      codingBudget: mode === "unlimited"
        ? {
          mode, effectiveUnlimited: eligible,
          ...eligible ? {} : { holdReason: "Explicit machine daily limit cannot be bypassed." },
        }
        : { mode, effectiveUnlimited: false },
    };
    if (request.action === "save") current = next;
    return next;
  });
  mount(setup);
  fireEvent.click(await screen.findByText("Edit PR Late"));
  expect(screen.getByLabelText("Coding turn maximum (USD)")).toHaveValue("35");
  chooseSelectOption(screen.getByLabelText("Coding turn budget"), "Subscription unlimited (no coding USD cap)");
  expect(screen.queryByLabelText("Coding turn maximum (USD)")).toBeNull();
  fireEvent.click(screen.getByText("Preview changes"));
  await screen.findByText("Owner preview");
  expect(screen.getByText(/Coding turns · Dollar limit disabled \(subscription plan\)/)).toBeVisible();
  expect(screen.getByText(/Covered plans · Codex \(pro\)/)).toBeVisible();
  expect(screen.getByText(/Provider subscription limits still apply\./)).toBeVisible();
  fireEvent.click(screen.getByText("Save PR Late"));
  await screen.findByText("Saved on Test owner");
  const savedReq = setup.mock.calls.at(-1)?.[0];
  expect(savedReq).toMatchObject({
    action: "save", reattestCosts: true,
    assignment: { automation: { codingBudgetMode: "unlimited", spendUsd: 500 } },
  });
  expect(savedReq && "assignment" in savedReq ? savedReq.assignment.automation?.turnMaxUsd : null).toBeUndefined();

  // Switching back to capped mode restores the per-turn USD field and removes codingBudgetMode.
  fireEvent.click(screen.getByText("Edit PR Late"));
  chooseSelectOption(screen.getByLabelText("Coding turn budget"), "Capped (per-turn USD)");
  fireEvent.change(screen.getByLabelText("Coding turn maximum (USD)"), { target: { value: "35" } });
  fireEvent.click(screen.getByText("Preview changes"));
  await screen.findByText("Owner preview");
  fireEvent.click(screen.getByText("Save PR Late"));
  await screen.findByText("Saved on Test owner");
  const revertedReq = setup.mock.calls.at(-1)?.[0];
  expect(revertedReq && "assignment" in revertedReq ? revertedReq.assignment.automation?.codingBudgetMode : null).toBeUndefined();
  expect(revertedReq && "assignment" in revertedReq ? revertedReq.assignment.automation?.turnMaxUsd : null).toBe(35);

  // When ineligible (e.g. explicit machine cap), previewing unlimited holds Save.
  eligible = false;
  fireEvent.click(screen.getByText("Edit PR Late"));
  chooseSelectOption(screen.getByLabelText("Coding turn budget"), "Subscription unlimited (no coding USD cap)");
  fireEvent.click(screen.getByText("Preview changes"));
  await screen.findByText("Owner preview");
  expect(screen.getByText(/Explicit machine daily limit cannot be bypassed\./)).toBeVisible();
  expect(screen.queryByText("Save PR Late")).toBeNull();
  expect(screen.getByText("Preview again")).toBeVisible();
});

function orderedSetup(offline = false) {
  const current = snapshot({ projectKey });
  const accountRef = "a".repeat(64);
  const roles = ["investigation" as const];
  current.codingChoices = [
    { model: "opus", backend: "claude", accountRef, roles, reasoningEfforts: ["high"] },
    ...offline ? [] : [{ model: "gpt-6.3-astra", backend: "codex" as const, accountRef, roles, reasoningEfforts: ["high"] }],
  ];
  current.automation = {
    ...current.automation, models: { investigation: "gpt-6.3-astra" }, turnMaxUsd: 3, jevMaxUsd: 1,
    modelOptions: offline ? undefined : { investigation: { accountRef,
      alternatives: [{ model: "opus", backend: "claude", accountRef }] } },
  };
  current.assignment = { workflowId: "pr-late", automation: current.automation, attestedPlanDigest: "prior" };
  current.profileWorkflow = resolveEffectiveProjectWorkflow(projectKey, {
    assignments: { [projectKey]: current.assignment }, snippets: [], workflows: [],
  });
  return vi.fn(async (request: FactoryProjectSetupRequest) => "action" in request ? snapshot(request) : current);
}

it("reordering roles clears the old guarantees and binds newly entered costs to the preview on save", async () => {
  const setup = orderedSetup();
  mount(setup);
  fireEvent.click(await screen.findByText("Edit PR Late"));
  const turn = screen.getByLabelText("Coding turn maximum (USD)");
  const jev = screen.getByLabelText("Jev call maximum (USD)");
  expect(turn).toHaveDisplayValue("3");
  expect(jev).toHaveDisplayValue("1");
  fireEvent.click(screen.getByRole("button", { name: /Move up Investigation/ }));
  expect(turn).toHaveDisplayValue("");
  expect(jev).toHaveDisplayValue("");
  fireEvent.change(turn, { target: { value: "2" } });
  fireEvent.change(jev, { target: { value: "0.5" } });
  fireEvent.click(screen.getByText("Preview changes"));
  fireEvent.click(await screen.findByText("Save PR Late"));
  await screen.findByText("Saved on Test owner");
  expect(setup.mock.calls.at(-1)?.[0]).toMatchObject({
    action: "save", expectedPlanDigest: "plan", reattestCosts: true, assignment: { automation: {
      turnMaxUsd: 2, jevMaxUsd: 0.5, models: { investigation: "opus" },
      modelOptions: { investigation: { alternatives: [{ model: "gpt-6.3-astra" }] } },
    } },
  });
});

it("offers replacement before adding to a legacy primary without a verified account", async () => {
  const setup = orderedSetup(true);
  mount(setup);
  fireEvent.click(await screen.findByText("Edit PR Late"));
  expect(screen.queryByLabelText("Add investigation model")).toBeNull();
  expect(screen.getByText(/Verify or replace the first model/)).toBeVisible();
  chooseSelectOption(screen.getByLabelText("Investigation · 1"), "Claude / opus");
  fireEvent.click(screen.getByText("Preview changes"));
  await screen.findByText("Owner preview");
  expect(setup.mock.calls.at(-1)?.[0]).toMatchObject({ assignment: { automation: {
    models: { investigation: "opus" }, modelOptions: { investigation: { accountRef: "a".repeat(64) } },
  } } });
});
