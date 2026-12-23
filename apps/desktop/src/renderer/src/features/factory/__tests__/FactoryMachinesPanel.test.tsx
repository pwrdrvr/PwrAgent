import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultFactoryAvailabilityPlan } from "@pwragent/shared/factory-availability";
import {
  factoryFleetWorkflowKey,
  MAX_FACTORY_FLEET_REPOSITORIES,
  type FactoryFleetCommand,
  type FactoryFleetCommandResult,
  type FactoryFleetHostView,
  type FactoryFleetView,
  type FactoryFleetWorkflow,
} from "@pwragent/shared/factory-fleet";
import { tabEscapes } from "../../../test/tab-walk";
import { useUnsavedSettingsGuard } from "../../settings/UnsavedSettingsChanges";
import { FactoryMachinesPanel } from "../FactoryMachinesPanel";

afterEach(cleanup);

const KEY = "github.com/pwrdrvr/pwragent";
const NOW = 1_790_000_000_000;

function host(id: string, label: string, more: Partial<FactoryFleetHostView> = {}): FactoryFleetHostView {
  return {
    instanceId: id, label, isLocal: false, isContainedOutpost: false, reach: "ready",
    status: {
      instanceId: id, instanceLabel: label, sampledAt: NOW,
      availability: { plan: defaultFactoryAvailabilityPlan() },
      enrollment: { grants: ["track_project", "pr_late"], dailySpendUsd: 20, costsConfirmed: true },
      projects: [{
        repositoryKey: KEY, ownerProjectKey: `directory:/${id}`,
        settings: {
          applied: ["track_project"],
          remaining: id === "m2" ? [{ grant: "pr_late", reason: "GitHub is not signed in." }] : [],
        },
        spend: { day: "2026-09-21", usedUsd: 1.5, limitUsd: 10 },
      }],
    },
    ...more,
  };
}

const WORKFLOW: FactoryFleetWorkflow = {
  repositoryKey: KEY, revision: 3, updatedAt: NOW, updatedByInstanceId: "m4",
  members: ["m4", "m2"], grants: ["track_project", "pr_late"], dailyBudgetUsd: 20,
};

function makeView(desired: FactoryFleetWorkflow | undefined = WORKFLOW): FactoryFleetView {
  const { status: _status, ...silent } = host("m5", "M5 Max");
  return {
    readAt: NOW,
    hosts: [
      host("m4", "M4 Mini", { isLocal: true, machineId: "mach-4" }),
      host("m2", "M2 Max"),
      { ...silent, reach: "disconnected", reachDetail: "M5 Max is not connected." },
      host("box", "Review Outpost", { isContainedOutpost: true }),
    ],
    projects: [{
      repositoryKey: KEY, desired,
      coordinator: { instanceId: "m4", label: "M4 Mini", isLocal: true, detail: "M4 Mini coordinates this project." },
      budget: { dailyBudgetUsd: 20, usedUsd: 3, sharedUsd: 20, staleHosts: ["m5"] },
    }],
    costSources: [{ projectKey: "directory:/m4", label: "PwrAgnt" }],
  };
}

function Harness(props: {
  send: (command: FactoryFleetCommand) => Promise<FactoryFleetCommandResult>;
  onClose?: () => void;
  onChangeCoordinator?: (projectKey: string) => void;
  projects?: Parameters<typeof FactoryMachinesPanel>[0]["projects"];
  initialRepositoryKey?: string;
}) {
  const guard = useUnsavedSettingsGuard();
  return guard.provide(
    <>
      <FactoryMachinesPanel
        send={props.send}
        projects={props.projects ?? [{ repositoryKey: KEY, projectKey: "directory:/m4", label: "PwrAgnt" }]}
        initialRepositoryKey={props.initialRepositoryKey}
        confirmLeave={guard.confirmLeave}
        onClose={props.onClose ?? vi.fn()}
        onChangeCoordinator={props.onChangeCoordinator}
      />
      {guard.dialog}
    </>,
  );
}

/** Answers reads with the current view and records every change. */
function fakeFleet(answer: (command: FactoryFleetCommand) => FactoryFleetCommandResult = () => ({ ok: true })) {
  const state = { view: makeView() };
  const changes: FactoryFleetCommand[] = [];
  const send = vi.fn(async (command: FactoryFleetCommand): Promise<FactoryFleetCommandResult> => {
    if (command.action === "read") return { ok: true, fleet: state.view };
    changes.push(command);
    return answer(command);
  });
  return { state, changes, send };
}

describe("FactoryMachinesPanel", () => {
  it("shows the coordinator, each machine's state and what is not in force", async () => {
    const onChangeCoordinator = vi.fn();
    render(<Harness send={fakeFleet().send} onChangeCoordinator={onChangeCoordinator} />);
    const list = await screen.findByRole("list", { name: "Machines" });
    expect(within(list).getAllByRole("listitem").filter((row) => row.className === "factory-machine")).toHaveLength(4);
    expect(screen.getByTestId("factory-machine-m4")).toHaveTextContent("Coordinator");
    expect(screen.getByTestId("factory-machine-m2")).toHaveTextContent("Run PR Late: GitHub is not signed in.");
    const silent = screen.getByTestId("factory-machine-m5");
    expect(silent).toHaveTextContent("Disconnected");
    expect(within(silent).queryByRole("button")).toBeNull();
    expect(screen.getByText(/\$3\.00 of \$20\.00 used today/)).toBeInTheDocument();
    expect(screen.getByText(/Spending on M5 Max is from an earlier read/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Change coordinator" }));
    expect(onChangeCoordinator).toHaveBeenCalledWith("directory:/m4");
    expect(tabEscapes(screen.getByRole("dialog"))).toEqual({ forward: [], backward: [] });
  });

  it("reads the selected project when there are more than one read can cover", async () => {
    const fleet = fakeFleet();
    const others = Array.from({ length: MAX_FACTORY_FLEET_REPOSITORIES + 4 }, (_, index) => ({
      repositoryKey: `github.com/acme/repo-${index}`, projectKey: `directory:/repo-${index}`, label: `Repo ${index}`,
    }));
    render(
      <Harness
        send={fleet.send}
        projects={[...others, { repositoryKey: KEY, projectKey: "directory:/m4", label: "PwrAgnt" }]}
        initialRepositoryKey={KEY}
      />,
    );
    await screen.findByRole("list", { name: "Machines" });
    const read = fleet.send.mock.calls[0]![0] as Extract<FactoryFleetCommand, { action: "read" }>;
    expect(read.repositoryKeys).toHaveLength(MAX_FACTORY_FLEET_REPOSITORIES);
    expect(read.repositoryKeys).toContain(KEY);
  });

  it("saves the shared workflow against the version on screen", async () => {
    const fleet = fakeFleet();
    render(<Harness send={fleet.send} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Project workflow" }));
    expect(screen.getByRole("switch", { name: "Review Outpost" })).toBeDisabled();
    fireEvent.click(await screen.findByRole("switch", { name: "M5 Max" }));
    fireEvent.click(screen.getByRole("button", { name: "Save workflow" }));
    await waitFor(() => expect(fleet.changes).toEqual([{
      action: "set_workflow",
      workflow: {
        repositoryKey: KEY, members: ["m4", "m2", "m5"], grants: ["track_project", "pr_late"],
        dailyBudgetUsd: 20, expectedKey: factoryFleetWorkflowKey(WORKFLOW),
      },
    }]));
  });

  it("removes a silent machine only after the operator accepts the risk", async () => {
    const fleet = fakeFleet((command) => (
      command.action === "set_workflow" && command.workflow.forget
        ? { ok: true, hosts: [] }
        : {
          ok: false,
          detail: "A machine that leaves the project has to confirm first.",
          hosts: [{ instanceId: "m2", label: "M2 Max", ok: false, detail: "It did not answer." }],
        }
    ));
    render(<Harness send={fleet.send} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Project workflow" }));
    expect(screen.queryByRole("button", { name: "Remove without an answer" })).toBeNull();
    fireEvent.click(await screen.findByRole("switch", { name: "M2 Max" }));
    fireEvent.click(screen.getByRole("button", { name: "Save workflow" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("has to confirm first");
    fireEvent.click(await screen.findByRole("button", { name: "Remove without an answer" }));
    await waitFor(() => expect(fleet.changes).toHaveLength(2));
    expect(fleet.changes[1]).toMatchObject({ workflow: { members: ["m4"], forget: ["m2"] } });
  });

  it("keeps the operator's edit and says so when another machine changed the workflow", async () => {
    const fleet = fakeFleet();
    render(<Harness send={fleet.send} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Project workflow" }));
    fireEvent.change(await screen.findByLabelText(/Daily budget/), { target: { value: "35" } });
    fleet.state.view = makeView({ ...WORKFLOW, revision: 4, members: ["m4"] });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(await screen.findByText(/Someone changed this while you were editing/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Daily budget/)).toHaveValue("35");
    expect(screen.getByRole("switch", { name: "M2 Max" })).not.toBeChecked();
  });

  it("asks before an unsaved form is left", async () => {
    render(<Harness send={fakeFleet().send} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Project workflow" }));
    fireEvent.change(await screen.findByLabelText(/Daily budget/), { target: { value: "35" } });
    fireEvent.click(screen.getByRole("tab", { name: "Machines" }));
    expect(screen.getByRole("tab", { name: "Project workflow" })).toHaveAttribute("aria-selected", "true");
  });

  it("changes a remote machine's availability with the revision on screen", async () => {
    const fleet = fakeFleet();
    render(<Harness send={fleet.send} />);
    fireEvent.click(await screen.findByRole("button", { name: "Change availability of M2 Max" }));
    fireEvent.click(screen.getByRole("radio", { name: "Finish current work" }));
    fireEvent.click(screen.getByRole("button", { name: "Save availability" }));
    await waitFor(() => expect(fleet.changes).toHaveLength(1));
    expect(fleet.changes[0]).toMatchObject({
      action: "set_availability", instanceId: "m2", expectedRevision: 0, plan: { mode: "draining" },
    });
  });

  it("lets this machine take part with nothing chosen for the operator", async () => {
    const fleet = fakeFleet();
    render(<Harness send={fleet.send} />);
    fireEvent.click(await screen.findByRole("tab", { name: "This machine" }));
    for (const box of screen.getAllByRole("switch")) expect(box).not.toBeChecked();
    expect(screen.queryByRole("switch", { name: "Review Outpost" })).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "M2 Max" }));
    fireEvent.click(screen.getByRole("button", { name: "Take part" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter the daily limit");
    fireEvent.change(screen.getByLabelText(/Largest daily budget/), { target: { value: "15" } });
    fireEvent.click(screen.getByRole("button", { name: "Take part" }));
    await waitFor(() => expect(fleet.changes).toEqual([
      { action: "enroll", enrollment: { managers: ["m2"], grants: [], dailySpendUsd: 15 } },
    ]));
  });

  it("never reads the machines twice at once", async () => {
    let open = 0;
    let most = 0;
    const pending: (() => void)[] = [];
    const send = vi.fn(async (): Promise<FactoryFleetCommandResult> => {
      open += 1;
      most = Math.max(most, open);
      await new Promise<void>((resolve) => pending.push(resolve));
      open -= 1;
      return { ok: true, fleet: makeView() };
    });
    render(<Harness send={send} />);
    for (let i = 0; i < 5; i += 1) act(() => void window.dispatchEvent(new Event("focus")));
    for (let i = 0; i < 4; i += 1) {
      await act(async () => pending.shift()?.());
    }
    expect(most).toBe(1);
    // The five requests made during the first read share one more.
    expect(send).toHaveBeenCalledTimes(2);
  });
});
