import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  resolveEffectiveProjectWorkflow, resolveFactoryProjectAutomation,
  type FactoryProjectSetupSnapshot, type FactoryProjectSetupRequest,
} from "@pwragent/shared/factory-workflow";
import { chooseSelectOption } from "../../../test/select";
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
  view.unmount();
  mount(setup);
  fireEvent.click(await screen.findByText("Edit PR Late"));
  expect(screen.getByLabelText("Investigation prompt")).toHaveValue("Check the branch");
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
