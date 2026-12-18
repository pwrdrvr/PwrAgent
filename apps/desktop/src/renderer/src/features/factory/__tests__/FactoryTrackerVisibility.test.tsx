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

describe("tracker sync lines", () => {
  // Oracle: a source shows "Synced …" only when its own read succeeded on the
  // evaluation the time comes from; a failed read never borrows that time, and
  // the Confluence PRD row (no page-read timestamp) never shows one.
  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])("a source's sync line follows its own read (linearFailed=%s, atlassianFailed=%s)", async (linearFailed, atlassianFailed) => {
    stubLinearReads();
    const project: FactoryProjectOption = { key: "directory:/work/local-only", label: "local-only", path: "/work/local-only", tracked: true };
    const base = loopSnapshot(true);
    const snapshot: FactoryDeliveryLoopSnapshot = {
      ...base,
      availableTrackers: { local: true, github: false, linear: true, atlassian: true },
      config: { ...base.config, enabledTrackers: ["local", "linear", "atlassian"] },
      atlassianPrdScope: { prdPages: ["PRD-1"], confluenceSpace: "PRD" },
      lastTick: {
        dryRun: true,
        evaluatedAt: Date.now(),
        controls: { ok: true, issuesRead: 0, errors: [] },
        actions: [],
      } as unknown as FactoryDeliveryLoopSnapshot["lastTick"],
      linearReadFailed: linearFailed,
      atlassianReadFailed: atlassianFailed,
    };
    const { container } = render(
      <FactoryBacklogView
        scope={project.key}
        projects={[project]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopSnapshot={snapshot}
        deliveryLoopProject={project}
        onDeliveryLoopCommand={vi.fn(async () => undefined)}
        onOpenThread={() => undefined}
      />,
    );
    await settle();
    const syncOf = (source: string) => {
      const row = container.querySelector(`[data-tracker-source="${source}"] .factory-tracker__scope`);
      expect(row).not.toBeNull();
      return row!.textContent ?? "";
    };
    expect(syncOf("local")).toContain("Synced just now");
    for (const [source, failed] of [["linear", linearFailed], ["atlassian", atlassianFailed]] as const) {
      expect(syncOf(source).includes("Synced")).toBe(!failed);
      expect(syncOf(source).includes("Last read failed")).toBe(failed);
    }
    const confluence = container.querySelector('[data-tracker-source="confluence"]');
    expect(confluence).not.toBeNull();
    expect(confluence!.textContent).not.toContain("Synced");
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
      expect(container.textContent).toContain(stepId === "workflow" ? `Rebase onto ${name}` : "Always you");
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
