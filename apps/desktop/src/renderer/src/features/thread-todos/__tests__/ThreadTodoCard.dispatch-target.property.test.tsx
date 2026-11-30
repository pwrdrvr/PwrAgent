import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary, ListBackendsRequest } from "@pwragent/shared/contracts/backend";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ListThreadTodoDispatchEnvironmentsRequest,
  ListThreadTodoDispatchEnvironmentsResponse,
  SetThreadTodoAccessRequest,
  ThreadTodo,
} from "@pwragent/shared/contracts/thread-todos";
import { resolveThreadTodoStartAccess } from "@pwragent/shared/thread-todo-access";
import { accessPanelStopValues, chooseAccessPanelStop, openAccessPickerFrom } from "../../../test/access-picker";
import { ThreadTodoCard } from "../ThreadTodoCard";
import { TodoDispatchProvider } from "../TodoDispatchProvider";
import type { ThreadTodoInstance } from "../thread-todos-view";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const MODES: readonly ThreadExecutionMode[] = ["default", "auto", "full-access"];

function makeModes(...available: ThreadExecutionMode[]) {
  return MODES.map((mode) => ({ mode, label: mode, available: available.includes(mode) }));
}

function makeClaude(executionModes: ThreadExecutionMode[] = ["default", "auto", "full-access"]): BackendSummary {
  return {
    kind: "claude",
    label: "Claude",
    available: true,
    capabilities: { createThread: true },
    executionModes: makeModes(...executionModes),
    launchpadOptions: {
      models: [{ id: "opus", label: "Opus 5.5", current: true, reasoningEfforts: ["medium", "high"] }],
    },
  } as unknown as BackendSummary;
}

function makeCodex(executionModes: ThreadExecutionMode[] = ["default", "auto", "full-access"]): BackendSummary {
  return {
    kind: "codex",
    label: "OpenAI",
    available: true,
    capabilities: { createThread: true },
    codexFastAllowed: true,
    executionModes: makeModes(...executionModes),
    launchpadOptions: {
      models: [{ id: "sol", label: "GPT-6.1-Sol", current: true, reasoningEfforts: ["medium", "high"], supportsFast: true }],
    },
  } as unknown as BackendSummary;
}

type MachineId = "m4" | "m5" | "m2";

type MachineFault = "missing_project" | "no_providers" | "backends_fail_once" | "empty_backends_once" | "ok";

type Command =
  | { kind: "selectMachine"; target: MachineId }
  | { kind: "pickAccess"; mode: ThreadExecutionMode }
  | { kind: "toggleWorkMode" };

type Scenario = {
  cardMode: ThreadExecutionMode | undefined;
  threadMode: ThreadExecutionMode;
  m5Modes: ThreadExecutionMode[];
  m2Fault: MachineFault;
  outOfOrderEnv: boolean;
  commands: Command[];
};

const M4_OWNER: ThreadTodoInstance = {
  instanceId: "m4",
  label: "M4 Mini",
  dispatchTarget: true,
  placement: true,
  placementSibling: true,
  access: true,
};

const M2_PEER: ThreadTodoInstance = {
  instanceId: "m2",
  label: "M2 Max",
  dispatchTarget: true,
  placement: true,
  placementSibling: true,
  access: true,
};

const M5_LOCAL = { instanceId: "m5", label: "M5 Max" };

const PROJECT = { key: "directory:/src/pwragent-ai", label: "pwragent.ai", path: "/src/pwragent-ai" };

const MACHINE_LABELS: Record<MachineId, string> = {
  m4: "M4 Mini",
  m5: "M5 Max",
  m2: "M2 Max",
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function makeRemoteCard(params: { cardMode?: ThreadExecutionMode; threadMode: ThreadExecutionMode; updatedAt?: number }): ThreadTodo {
  return {
    id: "remote-todo:m4:card-1",
    backend: "codex",
    threadId: "thread-m4",
    kind: "handoff",
    status: "open",
    title: "Label macOS downloads by processor on pwragent.ai",
    createdAt: 0,
    updatedAt: params.updatedAt ?? 0,
    sourceProject: { key: "directory:/src/pwragent", label: "PwrAgnt", path: "/src/pwragent" },
    targetProject: PROJECT,
    cwd: "/wt/pwragent",
    federationTarget: { scope: "remote", instanceId: "m4" },
    action: {
      type: "start_thread",
      prompt: "Update pwragent.ai downloads.",
      workMode: "worktree",
      ...(params.cardMode ? { executionMode: params.cardMode } : {}),
    },
    dispatchDefaults: {
      thread: { backend: "codex", model: "sol", reasoningEffort: "high" },
      threadExecutionMode: params.threadMode,
    },
  };
}

async function replay(scenario: Scenario) {
  let currentTodo = makeRemoteCard({ cardMode: scenario.cardMode, threadMode: scenario.threadMode, updatedAt: 1 });
  let m2BackendCalls = 0;
  const pendingEnvReads: Array<{ target: MachineId; d: Deferred<ListThreadTodoDispatchEnvironmentsResponse> }> = [];
  const onRun = vi.fn();

  const catalogs = {
    m4: [makeCodex(), makeClaude()],
    m5: [makeClaude(scenario.m5Modes)],
    m2: scenario.m2Fault === "no_providers" ? [] : [makeClaude()],
  };

  const api = {
    listBackends: vi.fn(async (request?: ListBackendsRequest) => {
      const target = request?.federationTarget;
      const id: MachineId = target?.scope === "remote"
        ? (target.instanceId as MachineId)
        : "m5";
      if (id === "m2") {
        m2BackendCalls += 1;
        if (scenario.m2Fault === "backends_fail_once" && m2BackendCalls === 1) {
          throw new Error("M2 Max backend catalog timed out.");
        }
        if (scenario.m2Fault === "empty_backends_once" && m2BackendCalls === 1) {
          return { fetchedAt: 0, backends: [] };
        }
      }
      return { fetchedAt: 0, backends: catalogs[id] };
    }),
    listModelSettingsRecents: vi.fn(async () => ({ recents: [] })),
    listThreadTodoDispatchEnvironments: vi.fn((request: ListThreadTodoDispatchEnvironmentsRequest) => {
      if (request.repositoryOnly) {
        return Promise.resolve({
          projectFound: true,
          projectLabel: PROJECT.label,
          environments: [],
          defaultSource: "none" as const,
          repositoryKey: "github.com/pwrdrvr/pwragent.ai",
        });
      }
      const id: MachineId = request.id
        ? "m4"
        : request.federationTarget?.scope === "remote"
          ? (request.federationTarget.instanceId as MachineId)
          : "m5";
      const response: ListThreadTodoDispatchEnvironmentsResponse = id === "m2" && scenario.m2Fault === "missing_project"
        ? { projectFound: false, environments: [], defaultSource: "none" }
        : {
            projectFound: true,
            projectLabel: PROJECT.label,
            environments: [{ id: `${id}-env`, name: `${MACHINE_LABELS[id]} Env` }],
            defaultEnvironmentId: `${id}-env`,
            defaultSource: "project",
          };
      if (scenario.outOfOrderEnv && id === "m2") {
        const d = deferred<ListThreadTodoDispatchEnvironmentsResponse>();
        pendingEnvReads.push({ target: id, d });
        return d.promise;
      }
      return Promise.resolve(response);
    }),
    setThreadTodoAccess: vi.fn(async (request: SetThreadTodoAccessRequest) => {
      if (currentTodo.action?.type !== "start_thread") throw new Error("Not a start card");
      currentTodo = {
        ...currentTodo,
        updatedAt: currentTodo.updatedAt + 1,
        action: {
          ...currentTodo.action,
          executionMode: request.executionMode,
          ...(request.nativeAccessMode ? { nativeAccessMode: request.nativeAccessMode } : { nativeAccessMode: undefined }),
        },
      };
      return { todo: currentTodo };
    }),
  };

  const renderTree = (todo: ThreadTodo) => (
    <TodoDispatchProvider
      api={api}
      backends={catalogs.m5}
      backendsTarget={{ scope: "local" }}
      todos={[todo]}
    >
      <ThreadTodoCard
        todo={todo}
        running={false}
        now={0}
        onRun={onRun}
        onResolve={vi.fn()}
        onStartReview={vi.fn()}
        onSetItemChecked={vi.fn()}
        instances={[M4_OWNER, M2_PEER]}
        localMachine={M5_LOCAL}
      />
    </TodoDispatchProvider>
  );

  const view = render(renderTree(currentTodo));
  let activeMachine: MachineId = "m4";
  let m2VisitedOnce = false;

  const machineChip = () => screen.getByTestId("todo-dispatch-machine") as HTMLButtonElement;
  const envChip = () => screen.getByTestId("todo-dispatch-environment") as HTMLButtonElement;
  const whereChip = () => screen.getByTestId("todo-dispatch-where") as HTMLButtonElement;
  const startButton = () => screen.getByRole("button", { name: "Start thread" }) as HTMLButtonElement;
  const accessChip = () => screen.queryByTestId("todo-dispatch-access");

  async function selectMachine(next: MachineId) {
    await act(async () => {
      fireEvent.click(machineChip());
    });
    const menu = screen.getByRole("menu", { name: "Machine for the new thread" });
    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitemradio", { name: new RegExp(`^${MACHINE_LABELS[next]}`) }));
    });
    activeMachine = next;
    if (next === "m2") m2VisitedOnce = true;
    // Flush out-of-order delayed m2 env responses after switching away to confirm stale responses do not clobber the active machine.
    if (next !== "m2" && pendingEnvReads.length > 0) {
      while (pendingEnvReads.length > 0) {
        const entry = pendingEnvReads.shift()!;
        entry.d.resolve(
          scenario.m2Fault === "missing_project"
            ? { projectFound: false, environments: [], defaultSource: "none" }
            : { projectFound: true, projectLabel: PROJECT.label, environments: [], defaultSource: "none" },
        );
      }
    }
    await settle();
  }

  function flushPendingForCurrent() {
    while (pendingEnvReads.length > 0) {
      const entry = pendingEnvReads.shift()!;
      entry.d.resolve(
        scenario.m2Fault === "missing_project"
          ? { projectFound: false, environments: [], defaultSource: "none" }
          : {
              projectFound: true,
              projectLabel: PROJECT.label,
              environments: [{ id: "m2-env", name: "M2 Max Env" }],
              defaultEnvironmentId: "m2-env",
              defaultSource: "project",
            },
      );
    }
  }

  function checkOracle(label: string) {
    const onOwner = activeMachine === "m4";
    const m2BlockedByFault = activeMachine === "m2" && (
      scenario.m2Fault === "no_providers"
      || ((scenario.m2Fault === "backends_fail_once" || scenario.m2Fault === "empty_backends_once") && m2BackendCalls <= 1 && m2VisitedOnce)
    );
    const m2MissingProject = activeMachine === "m2" && scenario.m2Fault === "missing_project";

    const activeCatalog = activeMachine === "m4"
      ? catalogs.m4
      : activeMachine === "m5"
        ? catalogs.m5
        : m2BlockedByFault ? [] : catalogs.m2;
    const activeDestination = activeCatalog.find((entry) => entry.available && entry.capabilities.createThread);

    const cardAction = currentTodo.action?.type === "start_thread" ? currentTodo.action : undefined;
    const expectedAccess = activeDestination
      ? resolveThreadTodoStartAccess({
          card: onOwner
            ? (cardAction ?? {})
            : (cardAction?.executionMode ? { executionMode: cardAction.executionMode } : {}),
          sourceBackend: currentTodo.backend,
          sourceExecutionMode: scenario.threadMode,
          destination: onOwner ? activeDestination : { ...activeDestination, acp: undefined },
          destinationBackend: activeDestination.kind,
          sameMachine: onOwner,
        })
      : undefined;

    // 1. Machine chip always stays interactive and reflects the active machine.
    expect({ label, machine: machineChip().textContent, disabled: machineChip().disabled })
      .toEqual({ label, machine: MACHINE_LABELS[activeMachine], disabled: false });

    // 2. When a destination provider offers modes, Access MUST be an interactive picker (never locked static text).
    const chip = accessChip();
    if (expectedAccess && expectedAccess.options.length > 0) {
      expect(chip, `${label}: access chip should render`).not.toBeNull();
      expect({
        label,
        tag: chip!.tagName,
        popup: chip!.getAttribute("aria-haspopup"),
        tooltip: chip!.getAttribute("data-tooltip"),
      }).toEqual({
        label,
        tag: "BUTTON",
        popup: "dialog",
        tooltip: expect.not.stringContaining("Access is chosen on"),
      });
    }

    // 3. Full Access MUST always show danger styling (never muted gray), and Auto must show auto styling.
    if (chip && expectedAccess?.status === "ready") {
      if (expectedAccess.executionMode === "full-access") {
        expect(chip.className, `${label}: Full Access must keep danger styling`).toMatch(/--danger\b/);
      } else if (expectedAccess.executionMode === "auto") {
        expect(chip.className, `${label}: Auto must keep auto styling`).toMatch(/--auto\b/);
      }
    }

    // 4. Unstartable machine MUST disable Start thread; startable machine MUST enable it (unless access refused).
    const accessRefused = expectedAccess?.status === "refused";
    const shouldBlockStart = m2MissingProject || m2BlockedByFault || accessRefused;
    expect({
      label,
      activeMachine,
      m2Fault: scenario.m2Fault,
      accessStatus: expectedAccess?.status,
      startDisabled: startButton().disabled,
    }).toEqual({
      label,
      activeMachine,
      m2Fault: scenario.m2Fault,
      accessStatus: expectedAccess?.status,
      startDisabled: shouldBlockStart,
    });

    // 5. On a startable machine, Where and Env MUST be enabled and functional.
    if (!m2MissingProject) {
      expect(envChip().disabled, `${label}: Env should be enabled on ${activeMachine}`).toBe(false);
    } else {
      expect(envChip().disabled, `${label}: Env should be disabled when project is missing`).toBe(true);
    }
    expect(whereChip().disabled, `${label}: Where should stay enabled`).toBe(false);
  }

  try {
    await settle();
    checkOracle("initial");
    for (const [step, cmd] of scenario.commands.entries()) {
      if (cmd.kind === "selectMachine") {
        if (cmd.target === activeMachine) continue;
        await selectMachine(cmd.target);
        if (cmd.target === "m2") {
          flushPendingForCurrent();
          await settle();
        }
        checkOracle(`${step}: selectMachine(${cmd.target})`);
      } else if (cmd.kind === "pickAccess") {
        const chip = accessChip();
        if (!chip || chip.tagName !== "BUTTON" || (chip as HTMLButtonElement).disabled) continue;
        const panel = openAccessPickerFrom(chip);
        const stops = accessPanelStopValues(panel);
        if (!stops.includes(cmd.mode)) {
          await act(async () => {
            fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
          });
          continue;
        }
        await act(async () => {
          chooseAccessPanelStop(panel, cmd.mode);
        });
        await settle();
        view.rerender(renderTree(currentTodo));
        await settle();
        checkOracle(`${step}: pickAccess(${cmd.mode})`);
      } else {
        await act(async () => {
          fireEvent.click(whereChip());
        });
        const menu = screen.getByRole("menu", { name: "Where the new thread works" });
        const unchecked = within(menu)
          .getAllByRole("menuitemradio")
          .find((item) => item.getAttribute("aria-checked") !== "true");
        if (unchecked) {
          await act(async () => {
            fireEvent.click(unchecked);
          });
          await settle();
        }
        checkOracle(`${step}: toggleWorkMode`);
      }
    }
  } finally {
    view.unmount();
  }
}

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  cardMode: fc.option(fc.constantFrom(...MODES), { nil: undefined }),
  threadMode: fc.constantFrom(...MODES),
  m5Modes: fc.constantFrom<ThreadExecutionMode[]>(
    ["default", "auto", "full-access"],
    ["default", "full-access"],
    ["default", "auto"],
  ),
  m2Fault: fc.constantFrom<MachineFault>("missing_project", "no_providers", "backends_fail_once", "empty_backends_once", "ok"),
  outOfOrderEnv: fc.boolean(),
  commands: fc.array(
    fc.oneof(
      fc.record({ kind: fc.constant("selectMachine" as const), target: fc.constantFrom<MachineId>("m4", "m5", "m2") }),
      fc.record({ kind: fc.constant("pickAccess" as const), mode: fc.constantFrom(...MODES) }),
      fc.constant({ kind: "toggleWorkMode" as const }),
    ),
    { minLength: 1, maxLength: 8, size: "max" },
  ),
});

describe("to-do dispatch target cross-machine model", () => {
  it("reproduces cycling M4 Mini -> M2 Max (missing project) -> M5 Max with editable Full Access", () =>
    replay({
      cardMode: "full-access",
      threadMode: "full-access",
      m5Modes: ["default", "auto", "full-access"],
      m2Fault: "missing_project",
      outOfOrderEnv: true,
      commands: [
        { kind: "selectMachine", target: "m2" },
        { kind: "selectMachine", target: "m5" },
        { kind: "pickAccess", mode: "auto" },
      ],
    }));

  it("recovers from a machine whose backend catalog failed or returned empty once", async () => {
    await replay({
      cardMode: "default",
      threadMode: "default",
      m5Modes: ["default", "auto", "full-access"],
      m2Fault: "empty_backends_once",
      outOfOrderEnv: false,
      commands: [
        { kind: "selectMachine", target: "m2" },
        { kind: "selectMachine", target: "m5" },
        { kind: "selectMachine", target: "m2" },
      ],
    });
    cleanup();
    await replay({
      cardMode: "full-access",
      threadMode: "full-access",
      m5Modes: ["default", "auto", "full-access"],
      m2Fault: "backends_fail_once",
      outOfOrderEnv: false,
      commands: [
        { kind: "selectMachine", target: "m2" },
        { kind: "selectMachine", target: "m5" },
        { kind: "selectMachine", target: "m2" },
      ],
    });
  });

  it("refuses a peer-unsupported card mode and lets the operator pick an offered mode on that peer", () =>
    replay({
      cardMode: "full-access",
      threadMode: "full-access",
      m5Modes: ["default", "auto"],
      m2Fault: "ok",
      outOfOrderEnv: false,
      commands: [
        { kind: "selectMachine", target: "m5" },
        { kind: "pickAccess", mode: "auto" },
      ],
    }));

  it("keeps Full Access danger styling on static chips for older owners, native-only peer providers, and while loading", async () => {
    const kimi = {
      kind: "acp:kimi",
      label: "Kimi",
      available: true,
      capabilities: { createThread: true },
      executionModes: [],
      acp: {
        runtime: {
          schemaVersion: 1,
          status: "ready",
          modes: { currentModeId: "default", availableModes: [{ id: "default", label: "Default" }, { id: "yolo", label: "Yolo" }] },
        },
      },
      launchpadOptions: { models: [{ id: "kimi-k2", label: "Kimi K2", current: true }] },
    } as unknown as BackendSummary;
    const antigravity = {
      kind: "acp:antigravity",
      label: "Antigravity",
      available: true,
      capabilities: { createThread: true },
      executionModes: makeModes("default", "full-access"),
      acp: {
        runtime: {
          schemaVersion: 1,
          status: "ready",
          modes: { currentModeId: "default", availableModes: [{ id: "default", label: "Default" }, { id: "plan", label: "Plan" }, { id: "auto", label: "Auto" }] },
        },
      },
      launchpadOptions: { models: [{ id: "gemini", label: "Gemini 4", current: true }] },
    } as unknown as BackendSummary;

    const pendingM2Catalog = deferred<{ fetchedAt: number; backends: BackendSummary[] }>();
    const todo = makeRemoteCard({ cardMode: undefined, threadMode: "full-access", updatedAt: 1 });
    const api = {
      listBackends: vi.fn((request?: ListBackendsRequest) => {
        if (request?.federationTarget?.scope === "remote" && request.federationTarget.instanceId === "m2") {
          return pendingM2Catalog.promise;
        }
        if (request?.federationTarget?.scope === "remote" && request.federationTarget.instanceId === "m4") {
          return Promise.resolve({ fetchedAt: 0, backends: [makeCodex()] });
        }
        return Promise.resolve({ fetchedAt: 0, backends: [antigravity] });
      }),
      listModelSettingsRecents: vi.fn(async () => ({ recents: [] })),
      listThreadTodoDispatchEnvironments: vi.fn(async () => ({
        projectFound: true,
        projectLabel: PROJECT.label,
        environments: [],
        defaultSource: "none" as const,
      })),
      setThreadTodoAccess: vi.fn(async () => ({ todo })),
    };

    const view = render(
      <TodoDispatchProvider api={api} backends={[antigravity]} backendsTarget={{ scope: "local" }} todos={[todo]}>
        <ThreadTodoCard
          todo={todo}
          running={false}
          now={0}
          onRun={vi.fn()}
          onResolve={vi.fn()}
          onStartReview={vi.fn()}
          onSetItemChecked={vi.fn()}
          instances={[M4_OWNER, M2_PEER]}
          localMachine={M5_LOCAL}
        />
      </TodoDispatchProvider>,
    );
    await settle();

    // Antigravity on M5 Max offers only PwrAgent modes (not native Plan/Auto) and stays danger-styled.
    await act(async () => { fireEvent.click(screen.getByTestId("todo-dispatch-machine")); });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu", { name: "Machine for the new thread" }))
        .getByRole("menuitemradio", { name: /^M5 Max/ }));
    });
    await settle();
    const m5Access = screen.getByTestId("todo-dispatch-access");
    expect(m5Access.tagName).toBe("BUTTON");
    expect(m5Access.className).toMatch(/access-picker__trigger--danger\b/);
    const panel = openAccessPickerFrom(m5Access);
    expect(accessPanelStopValues(panel)).toEqual(["default", "full-access"]);
    await act(async () => { fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }); });

    // While M2 Max's catalog is loading, inherited Full Access stays visible with danger tone and holds Start.
    await act(async () => { fireEvent.click(screen.getByTestId("todo-dispatch-machine")); });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu", { name: "Machine for the new thread" }))
        .getByRole("menuitemradio", { name: /^M2 Max/ }));
    });
    await settle();
    const loadingChip = screen.getByTestId("todo-dispatch-access");
    expect(loadingChip.tagName).toBe("SPAN");
    expect(loadingChip.className).toMatch(/todo-dispatch-chips__static--danger\b/);
    expect((screen.getByRole("button", { name: "Start thread" }) as HTMLButtonElement).disabled).toBe(true);

    // Once M2 Max resolves with a native-only provider (Kimi), it stays static with danger styling and names why.
    pendingM2Catalog.resolve({ fetchedAt: 0, backends: [kimi] });
    await settle();
    const kimiChip = screen.getByTestId("todo-dispatch-access");
    expect(kimiChip.tagName).toBe("SPAN");
    expect(kimiChip.className).toMatch(/todo-dispatch-chips__static--danger\b/);
    expect(kimiChip.getAttribute("data-tooltip"))
      .toBe("Kimi's own access modes can only be chosen on M4 Mini, the card's machine.");
    expect((screen.getByRole("button", { name: "Start thread" }) as HTMLButtonElement).disabled).toBe(false);
    view.unmount();

    // Older owner without thread_todo_access also preserves danger styling on Full Access.
    const legacyOwner: ThreadTodoInstance = { ...M4_OWNER, access: false };
    const legacyTodo = makeRemoteCard({ cardMode: "full-access", threadMode: "default", updatedAt: 1 });
    render(
      <TodoDispatchProvider api={api} backends={[makeClaude()]} backendsTarget={{ scope: "local" }} todos={[legacyTodo]}>
        <ThreadTodoCard
          todo={legacyTodo}
          running={false}
          now={0}
          onRun={vi.fn()}
          onResolve={vi.fn()}
          onStartReview={vi.fn()}
          onSetItemChecked={vi.fn()}
          instances={[legacyOwner]}
          localMachine={M5_LOCAL}
        />
      </TodoDispatchProvider>,
    );
    await settle();
    const legacyChip = screen.getByTestId("todo-dispatch-access");
    expect(legacyChip.tagName).toBe("SPAN");
    expect(legacyChip.className).toMatch(/todo-dispatch-chips__static--danger\b/);
  });

  it("checks same-provider inherited access against the peer catalog instead of bypassing it", async () => {
    const todo = makeRemoteCard({ cardMode: undefined, threadMode: "full-access", updatedAt: 1 });
    const api = {
      listBackends: vi.fn(async (request?: ListBackendsRequest) => ({
        fetchedAt: 0,
        backends: request?.federationTarget?.scope === "remote" && request.federationTarget.instanceId === "m2"
          ? [makeCodex(["default", "auto"])]
          : [makeCodex(["default", "auto", "full-access"])],
      })),
      listModelSettingsRecents: vi.fn(async () => ({ recents: [] })),
      listThreadTodoDispatchEnvironments: vi.fn(async () => ({
        projectFound: true,
        projectLabel: PROJECT.label,
        environments: [],
        defaultSource: "none" as const,
      })),
      setThreadTodoAccess: vi.fn(async () => ({ todo })),
    };

    render(
      <TodoDispatchProvider api={api} backends={[makeCodex()]} backendsTarget={{ scope: "local" }} todos={[todo]}>
        <ThreadTodoCard
          todo={todo}
          running={false}
          now={0}
          onRun={vi.fn()}
          onResolve={vi.fn()}
          onStartReview={vi.fn()}
          onSetItemChecked={vi.fn()}
          instances={[M4_OWNER, M2_PEER]}
          localMachine={M5_LOCAL}
        />
      </TodoDispatchProvider>,
    );
    await settle();

    // Switch to M2 Max where Codex lacks Full Access: inherited Full Access lowers to Default Access.
    await act(async () => { fireEvent.click(screen.getByTestId("todo-dispatch-machine")); });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu", { name: "Machine for the new thread" }))
        .getByRole("menuitemradio", { name: /^M2 Max/ }));
    });
    await settle();
    expect(screen.getByTestId("todo-dispatch-access").getAttribute("aria-label"))
      .toBe("Access for the new thread: Default Access");
    expect(screen.getByTestId("todo-dispatch-access-note").textContent)
      .toBe("OpenAI has no Full Access, so the thread starts at Default Access.");
  });

  it("does not stick backendErrors or block Start when a refresh fails on an already-cached peer", async () => {
    const todo = makeRemoteCard({ cardMode: "default", threadMode: "default", updatedAt: 1 });
    let m2Calls = 0;
    const api = {
      listBackends: vi.fn(async (request?: ListBackendsRequest) => {
        if (request?.federationTarget?.scope === "remote" && request.federationTarget.instanceId === "m2") {
          m2Calls += 1;
          if (m2Calls === 2) throw new Error("Transient refresh timeout");
          return { fetchedAt: 0, backends: [makeClaude()] };
        }
        return { fetchedAt: 0, backends: [makeCodex()] };
      }),
      listModelSettingsRecents: vi.fn(async () => ({ recents: [] })),
      listThreadTodoDispatchEnvironments: vi.fn(async () => ({
        projectFound: true,
        projectLabel: PROJECT.label,
        environments: [],
        defaultSource: "none" as const,
      })),
      setThreadTodoAccess: vi.fn(async () => ({ todo })),
    };

    const m2Todo: ThreadTodo = {
      ...todo,
      id: "remote-todo:m2:card-refresh",
      federationTarget: { scope: "remote", instanceId: "m2" },
    };
    render(
      <TodoDispatchProvider api={api} backends={[makeClaude()]} backendsTarget={{ scope: "local" }} todos={[todo, m2Todo]}>
        <ThreadTodoCard
          todo={todo}
          running={false}
          now={0}
          onRun={vi.fn()}
          onResolve={vi.fn()}
          onStartReview={vi.fn()}
          onSetItemChecked={vi.fn()}
          instances={[M4_OWNER, M2_PEER]}
          localMachine={M5_LOCAL}
        />
        <ThreadTodoCard
          todo={m2Todo}
          running={false}
          now={0}
          onRun={vi.fn()}
          onResolve={vi.fn()}
          onStartReview={vi.fn()}
          onSetItemChecked={vi.fn()}
          instances={[M4_OWNER, M2_PEER]}
          localMachine={M5_LOCAL}
        />
      </TodoDispatchProvider>,
    );
    await settle();

    // Open the second card's model picker so TodoModelPicker triggers refresh=true for m2 (call #2 -> rejects).
    const modelButtons = screen.getAllByTestId("todo-dispatch-model");
    await act(async () => { fireEvent.click(modelButtons[1]!); });
    await settle();
    expect(m2Calls).toBe(2);
    await act(async () => { fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }); });

    // Now switch the first card to M2 Max: the cached catalog stays usable and Start stays enabled.
    const machineButtons = screen.getAllByTestId("todo-dispatch-machine");
    await act(async () => { fireEvent.click(machineButtons[0]!); });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu", { name: "Machine for the new thread" }))
        .getByRole("menuitemradio", { name: /^M2 Max/ }));
    });
    await settle();
    const startButtons = screen.getAllByRole("button", { name: "Start thread" }) as HTMLButtonElement[];
    expect(startButtons[0]!.disabled).toBe(false);
    expect(screen.queryByTestId("todo-dispatch-blocked-note")).toBeNull();
  });

  it("avoids outdated-PwrAgent tooltip and auto styling when a peer provider lists all modes unavailable", async () => {
    const todo = makeRemoteCard({ cardMode: undefined, threadMode: "auto", updatedAt: 1 });
    const api = {
      listBackends: vi.fn(async (request?: ListBackendsRequest) => ({
        fetchedAt: 0,
        backends: request?.federationTarget?.scope === "remote" && request.federationTarget.instanceId === "m2"
          ? [makeClaude([])]
          : [makeCodex()],
      })),
      listModelSettingsRecents: vi.fn(async () => ({ recents: [] })),
      listThreadTodoDispatchEnvironments: vi.fn(async () => ({
        projectFound: true,
        projectLabel: PROJECT.label,
        environments: [],
        defaultSource: "none" as const,
      })),
      setThreadTodoAccess: vi.fn(async () => ({ todo })),
    };

    render(
      <TodoDispatchProvider api={api} backends={[makeClaude()]} backendsTarget={{ scope: "local" }} todos={[todo]}>
        <ThreadTodoCard
          todo={todo}
          running={false}
          now={0}
          onRun={vi.fn()}
          onResolve={vi.fn()}
          onStartReview={vi.fn()}
          onSetItemChecked={vi.fn()}
          instances={[M4_OWNER, M2_PEER]}
          localMachine={M5_LOCAL}
        />
      </TodoDispatchProvider>,
    );
    await settle();

    await act(async () => { fireEvent.click(screen.getByTestId("todo-dispatch-machine")); });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu", { name: "Machine for the new thread" }))
        .getByRole("menuitemradio", { name: /^M2 Max/ }));
    });
    await settle();

    const chip = screen.getByTestId("todo-dispatch-access");
    expect(chip.tagName).toBe("SPAN");
    expect(chip.getAttribute("aria-label")).toBe("Access for the new thread: Choose access");
    expect(chip.getAttribute("data-tooltip")).not.toContain("Update PwrAgent on");
    expect(chip.className).not.toMatch(/todo-dispatch-chips__static--auto\b/);
    expect(screen.getByTestId("todo-dispatch-access-note").textContent)
      .toBe("Claude has no access mode it can start with now, not even Default Access. Choose another provider.");
    expect((screen.getByRole("button", { name: "Start thread" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps cross-machine access, danger styling, and startability in step across machine switches", async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, replay), { numRuns: 5 });
  });
});
