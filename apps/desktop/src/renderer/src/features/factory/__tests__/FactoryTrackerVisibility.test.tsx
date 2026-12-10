import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import { deriveFactorySetupProgress } from "@pwragent/shared/factory-guided-setup";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { FactoryBacklogView } from "../FactoryBacklogView";
import { FactoryDeliveryLoopPanel } from "../FactoryDeliveryLoopPanel";
import {
  FactorySetupChecklist,
  FactorySetupStepPane,
  type FactorySetupIntakeOption,
  type FactorySetupStepPaneProps,
} from "../FactorySetupGuide";

const NOW = 1_790_000_000_000;
const RAW_REF = /refs\/(?:heads|remotes)\//;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubLinearReads() {
  const readFactoryLinearScopeOptions = vi.fn(async () => ({ teams: [{ key: "PWR", name: "PwrDrvr" }], projects: [] }));
  vi.stubGlobal("pwragent", { readFactoryLinearScopeOptions });
  return readFactoryLinearScopeOptions;
}

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function intake(linearConnected: boolean): FactorySetupIntakeOption[] {
  return [
    { id: "local", kind: "todo", label: "To-dos", detail: "Deferred to-dos", connected: true, enabled: true },
    {
      id: "linear", kind: "linear", label: "Linear",
      detail: linearConnected ? "Team PWR" : "Not connected",
      connected: linearConnected, enabled: linearConnected,
    },
  ];
}

function stepPane(overrides: Partial<FactorySetupStepPaneProps>) {
  const props: FactorySetupStepPaneProps = {
    stepId: "workflow",
    projectName: "PwrAgnt",
    repoSlug: "PwrAgnt",
    ownerLabel: "This Mac",
    receipt: {} as FactorySetupStepPaneProps["receipt"],
    plan: {} as FactorySetupStepPaneProps["plan"],
    gates: [],
    prTiming: "late",
    localOnly: true,
    localBaseBranch: "refs/heads/main",
    intakeSources: intake(false),
    linearScope: { linearTeamKey: "PWR", linearProjectId: null },
    worktreePoolSize: 0,
    autopilotMode: "off",
    loopLive: false,
    wipCap: 2,
    inFlightCount: 0,
    now: NOW,
    onAdvanceStep: () => undefined,
    onSaveWorkflowAndIntake: () => undefined,
    onApprovePlan: () => undefined,
    onSaveAuthority: () => undefined,
    ...overrides,
  };
  return <FactorySetupStepPane {...props} />;
}

function loopSnapshot(linearConnected: boolean): FactoryDeliveryLoopSnapshot {
  const projectKey = "directory:/work/local-only";
  return {
    projectKey,
    linearConnected,
    githubConnected: false,
    availableTrackers: { local: true, github: false, linear: linearConnected, atlassian: false },
    liveExecutionAvailable: true,
    config: {
      ...defaultFactoryDeliveryLoopConfig(projectKey, { linearTeamKey: "PWR", now: NOW }),
      enrolled: true,
      enabledTrackers: ["local", "linear"],
    },
    issues: [],
  };
}

describe("unconnected trackers", () => {
  // Each case has a connected control: the same surface must read Linear
  // metadata once Linear is connected, so a zero is not a dead stub.
  it.each([false, true])("setup Step 2 reads Linear metadata only when Linear is connected (connected=%s)", async (connected) => {
    const reads = stubLinearReads();
    render(stepPane({ intakeSources: intake(connected) }));
    await settle();
    expect(reads.mock.calls.length > 0).toBe(connected);
    expect(screen.queryByText("Linear lists unavailable")).toBeNull();
    expect(screen.queryByRole("group", { name: "Linear intake scope" }) !== null).toBe(connected);
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
    if (!connected) expect(screen.getByTestId("factory-intake-unconnected")).toHaveTextContent(/Linear.*Settings/);
  });

  it.each([false, true])("the Delivery loop panel reads Linear metadata only when Linear is connected (connected=%s)", async (connected) => {
    const reads = stubLinearReads();
    render(<FactoryDeliveryLoopPanel projectLabel="local-only" snapshot={loopSnapshot(connected)} onCommand={vi.fn()} />);
    await settle();
    expect(reads.mock.calls.length > 0).toBe(connected);
    expect(screen.queryByText("Linear lists unavailable")).toBeNull();
    expect(screen.queryByRole("group", { name: "Linear intake scope" }) !== null).toBe(connected);
  });

  it.each([false, true])("the Backlog reads Linear metadata only when Linear is connected (connected=%s)", async (connected) => {
    const reads = stubLinearReads();
    const project: FactoryProjectOption = { key: "directory:/work/local-only", label: "local-only", path: "/work/local-only", tracked: true };
    render(
      <FactoryBacklogView
        scope={project.key}
        projects={[project]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopSnapshot={loopSnapshot(connected)}
        deliveryLoopProject={project}
        onDeliveryLoopCommand={vi.fn(async () => undefined)}
        onOpenThread={() => undefined}
      />,
    );
    await settle();
    expect(reads.mock.calls.length > 0).toBe(connected);
    expect(screen.queryByText("Linear lists unavailable")).toBeNull();
    expect(screen.queryByRole("group", { name: "Linear intake scope" }) !== null).toBe(connected);
  });
});

describe("branch labels", () => {
  it.each([
    ["refs/heads/main", "main"],
    ["refs/heads/release/2026", "release/2026"],
    ["refs/remotes/origin/main", "main"],
    ["refs/remotes/linux-vm/trunk", "trunk"],
  ])("names the local base %s as %s on every setup step", (ref, name) => {
    for (const stepId of ["workflow", "authority"] as const) {
      const { container, unmount } = render(stepPane({ stepId, localBaseBranch: ref }));
      expect(container.textContent).not.toMatch(RAW_REF);
      expect(container.textContent).toContain(stepId === "workflow" ? `Rebase onto ${name}` : `Land into ${name}`);
      unmount();
    }
  });
});

describe("setup rail", () => {
  it.each([
    [true, "Workflow and sources"],
    [false, "PR timing and sources"],
  ])("describes Step 2 by what a local-only=%s repo chooses", (localOnly, hint) => {
    const progress = deriveFactorySetupProgress({
      projectKey: "directory:/work/local-only",
      tracked: true,
      firstReadSucceeded: true,
      workflowConfigured: false,
      enabledIntakeCount: 0,
      autopilotMode: "off",
    });
    render(
      <FactorySetupChecklist progress={progress} projectName="local-only" selectedStep="workflow"
        localOnly={localOnly} onSelectStep={() => undefined} />,
    );
    expect(screen.getByRole("button", { name: /Choose workflow and intake/ })).toHaveTextContent(hint);
  });
});
