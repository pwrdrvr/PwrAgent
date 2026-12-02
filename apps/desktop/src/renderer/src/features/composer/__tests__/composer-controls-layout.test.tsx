import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useLayoutEffect, useMemo, type ComponentProps } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationLaunchpadDraft, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useThreadNavigation } from "../../../lib/useThreadNavigation";
import { ThreadView } from "../../thread-detail/ThreadView";
import { useIntegratedTerminals } from "../../../lib/useIntegratedTerminals";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { Composer as ProductionComposer } from "../Composer";

function Composer(props: ComponentProps<typeof ProductionComposer>) {
  const desktopApi = useMemo<DesktopApi>(() => ({
    ...props.desktopApi,
    getNavigationQueryPage: props.desktopApi?.getNavigationQueryPage
      ?? (async (request) => navigationQueryFixture(request, props)),
  }), [props.desktopApi, props.directories, props.threads]);
  return <ProductionComposer {...props} desktopApi={desktopApi} />;
}

function backendSummary(): BackendSummary {
  return {
    kind: "codex",
    label: "OpenAI",
    available: true,
    methods: ["thread/start", "turn/start"],
    capabilities: {
      listThreads: true,
      createThread: true,
      resumeThread: true,
      renameThread: false,
      readThread: true,
      startTurn: true,
      interruptTurn: true,
      steerTurn: true,
      transcriptPagination: true,
      toolUse: false,
      approvalRequests: true,
      multiDirectoryThreads: true,
    },
    executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
    launchpadOptions: {
      models: [{ id: "gpt-5.4", label: "GPT-5.4", supportsReasoning: true }],
      reasoningEfforts: ["low", "medium", "high"],
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const environmentThread: NavigationThreadSummary = {
  id: "thread-env",
  title: "Environment thread",
  titleSource: "explicit",
  source: "codex",
  executionMode: "default",
  linkedDirectories: [{ id: "project", kind: "local", label: "Demo", path: "/repo/demo" }],
  inbox: { inInbox: false },
  codexEnvironmentRuntime: { environmentId: "demo", environmentName: "Demo", executionTarget: "local" },
  codexEnvironmentOptions: [{
    id: "demo",
    name: "Demo",
    sourcePath: "/repo/demo/environment.toml",
    actions: [
      { id: "work", name: "Work", command: "pnpm dev" },
      { id: "test", name: "Test", command: "pnpm test" },
    ],
  }],
};

beforeAll(() => {
  const emptyRect = { bottom: 0, height: 0, left: 0, right: 0, toJSON: () => ({}), top: 0, width: 0, x: 0, y: 0 } as DOMRect;
  const textPrototype = Text.prototype as Text & {
    getClientRects?: () => DOMRect[];
    getBoundingClientRect?: () => DOMRect;
  };
  textPrototype.getClientRects ??= () => [];
  textPrototype.getBoundingClientRect ??= () => emptyRect;
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => emptyRect;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.head.querySelector("style[data-test-row-css]")?.remove();
});

/**
 * Lays the row out the way app.css does for the parts the fold reads, and
 * gives every control a fixed width, so the measuring hook runs as it does in
 * the window. jsdom has no layout of its own.
 */
function installRowLayout(rowWidth: number) {
  const style = document.createElement("style");
  style.dataset.testRowCss = "";
  style.textContent = `
    .composer__setup { display: flex; column-gap: 4px; }
    .composer__pending-controls { display: contents; }
    .composer__fold-slot.is-folded { position: absolute; }
  `;
  document.head.append(style);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("composer__setup") ? rowWidth : 0;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const width = this.dataset.composerFold === "details"
      ? 120
      : this.classList.contains("model-settings")
        ? 150
        : this.classList.contains("composer__actions")
          ? 90
          : 28;
    return { bottom: 26, height: 26, left: 0, right: width, top: 0, width, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
}

async function settleFold() {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
}

describe("composer controls layout", () => {
  it("draws the input and one control row inside the same box", () => {
    const { container } = render(
      <Composer
        backends={[backendSummary()]}
        disabled={false}
        onSetExecutionMode={async () => undefined}
        skills={[]}
        thread={environmentThread}
      />,
    );

    const box = container.querySelector(".composer__box");
    const setup = container.querySelector(".composer__setup");
    expect(box).not.toBeNull();
    expect(box?.querySelector(".composer-tiptap-input")).not.toBeNull();
    expect(setup?.parentElement).toBe(box);
    expect(container.querySelector(".composer__actions")?.parentElement).toBe(setup);
    // Send is icon-only; its label is still its name.
    const send = screen.getByRole("button", { name: "Send" });
    expect(send.querySelector("svg")).not.toBeNull();
    expect(within(setup as HTMLElement).getByRole("button", { name: "Plan mode" })).toHaveAttribute("aria-pressed", "false");
  });

  it("places ComposerTerminalToggle beside the external editor and terminal buttons in Composer tools", () => {
    const onToggle = vi.fn();
    const { container } = render(
      <Composer
        applications={{
          editors: [{ id: "vscode", kind: "editor", name: "VS Code", source: "application", canOpenWorkspace: true }],
          terminals: [{ id: "ghostty", kind: "terminal", name: "Ghostty", source: "application", canOpenWorkspace: true }],
          preferredEditorId: { value: "vscode", source: "config" },
          preferredTerminalId: { value: "ghostty", source: "config" },
          gh: {
            enabled: { value: false, source: "default" },
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
          git: {
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
        }}
        backends={[backendSummary()]}
        disabled={false}
        integratedTerminal={{ open: false, running: true, onToggle }}
        onSetExecutionMode={async () => undefined}
        skills={[]}
        thread={environmentThread}
      />,
    );

    const tools = container.querySelector(".composer__application-actions") as HTMLElement;
    expect(tools).not.toBeNull();
    const vscode = within(tools).getByRole("button", { name: "VS Code" });
    const ghostty = within(tools).getByRole("button", { name: "Ghostty" });
    const terminalToggle = within(tools).getByRole("button", { name: "Show running integrated terminal" });
    expect(vscode.compareDocumentPosition(ghostty) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(ghostty.compareDocumentPosition(terminalToggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(terminalToggle).toHaveClass("is-running");
    expect(terminalToggle.closest("fieldset")).toBeNull();
    fireEvent.click(terminalToggle);
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("shows the visible workspace bar above the input on a new thread", () => {
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey: "workspace:new-thread",
      directoryKind: "workspace",
      directoryLabel: "Scratch",
      backend: "codex",
      executionMode: "default",
      prompt: "Inspect example.com",
      workMode: "local",
      createdAt: 1,
      updatedAt: 1,
    };

    const { container } = render(
      <Composer
        backends={[backendSummary()]}
        disabled={false}
        launchpad={launchpad}
        onCancelLaunchpad={() => undefined}
        onMaterializeLaunchpad={async () => undefined}
        onSelectDirectoryFromPicker={() => undefined}
        onUpdateLaunchpad={async () => undefined}
        skills={[]}
      />,
    );

    const workspaceBar = screen.getByRole("group", { name: "New thread workspace" });
    expect(within(workspaceBar).getByRole("button", { name: "Choose a project" })).toHaveTextContent("Scratch");
    const setup = container.querySelector(".composer__setup") as HTMLElement;
    expect(within(setup).queryByRole("button", { name: /^Where:/ })).toBeNull();
    expect(within(setup).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(within(setup).getByRole("button", { name: "Start thread" })).toBeInTheDocument();
  });

  it("keeps the row's tools and send actions while preserving pending-send enablement", async () => {
    const check = createDeferred<boolean>();
    const thread: NavigationThreadSummary = {
      id: "thread-1",
      title: "Layout check",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      linkedDirectories: [],
      inbox: { inInbox: false },
    };

    const { container } = render(
      <Composer
        backends={[backendSummary()]}
        desktopApi={{ startTurn: vi.fn() }}
        disabled={false}
        onBeforeStartTurn={() => check.promise}
        onSetExecutionMode={async () => undefined}
        skills={[]}
        thread={thread}
      />,
    );

    const setup = container.querySelector(".composer__setup");
    expect(container.querySelector(".composer__actions")?.parentElement).toBe(setup);

    const input = screen.getByRole("textbox", { name: "Reply" });
    fireEvent.change(input, { target: { value: "Check pending send" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(screen.getByTestId("composer-model-settings")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Thread options" })).toBeDisabled();

    await act(async () => {
      check.resolve(false);
    });
    expect(screen.getByTestId("composer-model-settings")).toBeEnabled();
    expect(screen.getByRole("button", { name: "Thread options" })).toBeEnabled();
  });

  it("folds the Details-bound controls and then ▶ into ⋮ on a narrow row, keeping the pinned ones", async () => {
    // Access 28 + model 150 + Where 28 + attach 28 + ⋮ 28 + the Send group
    // 90, with five 4px gaps, is 372. The Details-bound controls (120px
    // each) and the Run split do not fit beside them.
    installRowLayout(377);
    const runCodexEnvironmentAction = vi.fn<NonNullable<DesktopApi["runCodexEnvironmentAction"]>>();
    const setCodexThreadEnvironment = vi.fn<NonNullable<DesktopApi["setCodexThreadEnvironment"]>>();
    const { container } = render(
      <Composer
        backends={[backendSummary()]}
        desktopApi={{ pickFileFromDisk: vi.fn(), runCodexEnvironmentAction, setCodexThreadEnvironment }}
        disabled={false}
        onSetExecutionMode={async () => undefined}
        skills={[]}
        thread={environmentThread}
      />,
    );
    await settleFold();

    const setup = container.querySelector(".composer__setup") as HTMLElement;
    // No dictation here, so folding ends at ▶: attach still fits.
    expect(setup.dataset.foldedTiers).toBe("2");
    for (const slot of setup.querySelectorAll<HTMLElement>("[data-composer-fold='details'], [data-composer-fold='run']")) {
      expect(slot).toHaveClass("is-folded");
      expect(slot).toHaveAttribute("inert");
    }
    expect(within(setup).getByTestId("composer-model-settings")).toBeVisible();
    expect(within(setup).getByRole("button", { name: "Add reference" })).toBeInTheDocument();
    expect(within(setup).getByRole("button", { name: "Send" })).toBeInTheDocument();

    fireEvent.click(within(setup).getByRole("button", { name: "Thread options" }));
    const menu = screen.getByRole("menu", { name: "Thread options" });
    // The split keeps its shape under ⋮: its ▶ is one row and its dropdown one
    // submenu, so the environments and commands cost two rows, not one each.
    expect(within(menu).getByRole("menuitem", { name: "Run Work" })).toBeEnabled();
    const environment = within(menu).getByRole("menuitem", { name: /^Environment · Demo/ });
    expect(environment).toHaveAttribute("aria-haspopup", "menu");
    expect(within(menu).queryByRole("menuitemradio")).toBeNull();
    // Attach still fits, so ⋮ does not repeat it.
    expect(within(menu).queryByRole("menuitem", { name: "Add reference…" })).toBeNull();
    // The menu opens above ⋮: its own switches stay on top, and what folded
    // out of the row sits below them, nearest the trigger.
    const agentThread = within(menu).getByRole("menuitemcheckbox", { name: /Agent thread/ });
    expect(agentThread.compareDocumentPosition(environment) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // The submenu holds what the split's dropdown holds.
    fireEvent.click(environment);
    const submenu = screen.getByRole("menu", { name: "Environment and commands" });
    expect(within(submenu).getByRole("menuitemradio", { name: /Demo/ })).toHaveAttribute("aria-checked", "true");
    expect(within(submenu).getByRole("menuitemradio", { name: /Work/ })).toHaveAttribute("aria-checked", "true");
    expect(within(submenu).getByRole("menuitemradio", { name: /Test/ })).toHaveAttribute("aria-checked", "false");

    // ▶ beside Test runs Test without making it the row's command.
    await act(async () => {
      fireEvent.click(within(submenu).getByRole("menuitem", { name: "Run Test" }));
    });
    expect(runCodexEnvironmentAction).toHaveBeenCalledWith(expect.objectContaining({ actionId: "test", threadId: "thread-env" }));
    expect(setCodexThreadEnvironment).not.toHaveBeenCalled();
  });

  it("walks the folded Run submenu from the keyboard and keeps ⋮ open for a press inside it", async () => {
    installRowLayout(377);
    // Its own thread: an environment chosen here is kept with the thread for
    // every surface that shows it, so it would outlive this render.
    const thread = { ...environmentThread, id: "thread-env-submenu" };
    const setCodexThreadEnvironment = vi.fn<NonNullable<DesktopApi["setCodexThreadEnvironment"]>>();
    const { container } = render(
      <Composer
        backends={[backendSummary()]}
        desktopApi={{ pickFileFromDisk: vi.fn(), runCodexEnvironmentAction: vi.fn(), setCodexThreadEnvironment }}
        disabled={false}
        onSetExecutionMode={async () => undefined}
        skills={[]}
        thread={thread}
      />,
    );
    await settleFold();
    const setup = container.querySelector(".composer__setup") as HTMLElement;
    const trigger = within(setup).getByRole("button", { name: "Thread options" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Thread options" });
    const row = within(menu).getByRole("menuitem", { name: /^Environment/ });

    // ArrowRight opens the submenu with focus on its selected command: the
    // commands are its last rows, lined up with the row, as in the split's
    // own dropdown.
    act(() => row.focus());
    fireEvent.keyDown(row, { key: "ArrowRight" });
    const submenu = await screen.findByRole("menu", { name: "Environment and commands" });
    expect(row).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(within(submenu).getByRole("menuitemradio", { name: /Work/ })).toHaveFocus());
    // The submenu is a portal: ⋮ scrolls and may be transformed, either of
    // which would clip a submenu inside it.
    expect(menu).not.toContainElement(submenu);

    // ArrowLeft returns to the row and closes the submenu, ⋮ still open.
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(screen.queryByRole("menu", { name: "Environment and commands" })).toBeNull();
    expect(row).toHaveFocus();
    expect(menu).toBeInTheDocument();

    // A press inside the submenu does not count as a press outside ⋮: the
    // row it lands on still gets its click.
    fireEvent.click(row);
    const reopened = await screen.findByRole("menu", { name: "Environment and commands" });
    const none = within(reopened).getByRole("menuitemradio", { name: "No environment" });
    fireEvent.pointerDown(none);
    expect(screen.getByRole("menu", { name: "Thread options" })).toBeInTheDocument();
    await act(async () => { fireEvent.click(none); });
    expect(setCodexThreadEnvironment).toHaveBeenCalled();
    // Choosing closes both menus and hands focus back to ⋮.
    expect(screen.queryByRole("menu")).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("closes ⋮ and its submenu on Tab, as Tab does anywhere in ⋮", async () => {
    installRowLayout(377);
    const { container } = render(
      <Composer
        backends={[backendSummary()]}
        desktopApi={{ pickFileFromDisk: vi.fn(), runCodexEnvironmentAction: vi.fn(), setCodexThreadEnvironment: vi.fn() }}
        disabled={false}
        onSetExecutionMode={async () => undefined}
        skills={[]}
        thread={environmentThread}
      />,
    );
    await settleFold();
    const setup = container.querySelector(".composer__setup") as HTMLElement;
    const trigger = within(setup).getByRole("button", { name: "Thread options" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Thread options" });
    const row = within(menu).getByRole("menuitem", { name: /^Environment/ });
    act(() => row.focus());
    fireEvent.keyDown(row, { key: "ArrowRight" });
    const submenu = await screen.findByRole("menu", { name: "Environment and commands" });
    await waitFor(() => expect(submenu).toContainElement(document.activeElement as HTMLElement));

    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("keeps the folded Environment submenu shut while the environment is switching", async () => {
    installRowLayout(377);
    const { container } = render(
      <Composer
        backends={[backendSummary()]}
        desktopApi={{ pickFileFromDisk: vi.fn(), runCodexEnvironmentAction: vi.fn(), setCodexThreadEnvironment: vi.fn() }}
        disabled={false}
        environmentSetup={{
          key: "progress:thread:codex:thread-env:1",
          phase: "setup",
          status: "running",
          environmentId: "demo",
          environmentName: "Demo",
          command: "pnpm install",
          startedAt: 1,
        }}
        onSetExecutionMode={async () => undefined}
        skills={[]}
        thread={environmentThread}
      />,
    );
    await settleFold();
    const setup = container.querySelector(".composer__setup") as HTMLElement;
    fireEvent.click(within(setup).getByRole("button", { name: "Thread options" }));
    const menu = screen.getByRole("menu", { name: "Thread options" });
    // The split's menu button is disabled while busy; folded, its row is too,
    // so a second switch cannot start before this one lands.
    const row = within(menu).getByRole("menuitem", { name: /^Environment/ });
    expect(row).toBeDisabled();
    fireEvent.mouseEnter(row);
    fireEvent.click(row);
    expect(screen.queryByRole("menu", { name: "Environment and commands" })).toBeNull();
  });

  it.each(["toolbar", "overflow", "cleared"] as const)("shows only confirmed actions on the first commit of a revisit (%s)", async (scenario) => {
    // This row has no access control or attach: model 150 + Where 28 + ⋮ 28
    // + the Send group 90, with three 4px gaps, is 308. The Run split
    // (28 + 4) does not fit beside them in 330, so it folds into ⋮.
    installRowLayout(scenario === "overflow" ? 330 : 1600);
    const listeners = new Set<(event: AgentEvent) => void>();
    const runCodexEnvironmentAction = vi.fn<NonNullable<DesktopApi["runCodexEnvironmentAction"]>>();
    const setCodexThreadEnvironment = vi.fn<NonNullable<DesktopApi["setCodexThreadEnvironment"]>>();
    const row = { ...environmentThread, codexEnvironmentRuntime: undefined, codexEnvironmentOptions: undefined };
    const other = { ...row, id: "other" };
    const acknowledgeThreadEnvironmentFailure = vi.fn(async () => ({ acknowledged: true, backend: "codex" as const, threadId: row.id }));
    const nextRead = createDeferred<void>();
    let revisiting = false;
    function ownerThread(): NavigationThreadSummary {
      if (!revisiting) return { ...environmentThread, codexEnvironmentRuntime: { ...environmentThread.codexEnvironmentRuntime!, setupStatus: "failed" } };
      if (scenario !== "toolbar") return row;
      return { ...environmentThread, codexEnvironmentRuntime: { ...environmentThread.codexEnvironmentRuntime!,
        selectedActionIdByEnvironmentId: { demo: "test" } } };
    }
    const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>(async ({ ref }) => {
      if (ref.threadId === row.id && revisiting) await nextRead.promise;
      return {
        protocol: 2, ref, revision: revisiting ? "new" : "initial", identity: "present", readiness: "ready",
        thread: ref.threadId === other.id ? other : ownerThread(),
      };
    });
    const api: DesktopApi = {
      getNavigationQueryPage: async (request) => navigationQueryFixture(request, { threads: [row, other] }),
      getNavigationSelectedDetail: read, runCodexEnvironmentAction, setCodexThreadEnvironment, acknowledgeThreadEnvironmentFailure,
      onAgentEvent: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
    const commits: Array<{ id?: string; run: boolean; environment: boolean; authorized: boolean }> = [];
    function ThreadComposer() {
      const navigation = useThreadNavigation(api);
      const terminals = useIntegratedTerminals(api);
      useLayoutEffect(() => {
        commits.push({
          id: navigation.selectedThread?.id,
          run: Boolean(document.querySelector('[data-composer-fold="run"] [aria-label^="Run "]')),
          environment: Boolean(document.querySelector('[data-composer-fold="run"] [aria-label^="Environment:"]')),
          authorized: navigation.selectedThreadConfigurationReady,
        });
      });
      return <>
        <button onClick={() => navigation.selectThread(row)}>Select A</button>
        <button onClick={() => navigation.selectThread(other)}>Select B</button>
        <ThreadView terminals={terminals} desktopApi={api} backends={[backendSummary()]} skills={[]}
          composerDisabled={!navigation.selectedThreadConfigurationReady} selectedThread={navigation.selectedThread}
          threadConfigurationReady={navigation.selectedThreadDetailReady}
          threadConfigurationPreview={navigation.composerConfigurationPreview}
          loading={!revisiting} loadingMore={false} messageCount={revisiting ? 1 : 0}
          transcriptEntries={revisiting ? [{ type: "message", id: "message", role: "user", text: "Hello" }] : []}
          clearPendingRequest={() => undefined} onLoadOlder={async () => undefined}
          addOptimisticUserMessage={() => "optimistic"} removeOptimisticMessage={() => undefined} />
      </>;
    }
    render(<ThreadComposer />);
    await act(async () => { fireEvent.click(screen.getByText("Select A")); });
    await waitFor(() => expect(commits.at(-1)).toMatchObject({ id: row.id, run: true, environment: true }));
    await act(async () => { fireEvent.click(screen.getByText("Select B")); });
    await waitFor(() => expect(commits.at(-1)).toMatchObject({ id: other.id, run: false, authorized: true }));
    if (scenario === "cleared") {
      await act(async () => {
        for (const listener of listeners) listener({ backend: "codex", notification: {
          method: "thread/codexEnvironment/updated", params: { threadId: row.id, codexEnvironmentRuntime: undefined },
        } });
      });
    }
    revisiting = true;
    commits.length = 0;
    read.mockClear();
    await act(async () => { fireEvent.click(screen.getByText("Select A")); });
    expect.soft(commits.find((commit) => commit.id === row.id)).toMatchObject({
      run: scenario !== "cleared", environment: true, authorized: false,
    });
    expect.soft(acknowledgeThreadEnvironmentFailure).not.toHaveBeenCalled();
    const setup = document.querySelector<HTMLElement>(".composer__setup")!;
    if (scenario === "toolbar") {
      const run = within(setup).getByRole("button", { name: /^Run / });
      const picker = within(setup).getByRole("button", { name: /^Environment:/i });
      await act(async () => { run.click(); picker.click(); });
      expect.soft(run).toBeDisabled();
      expect.soft(picker).toBeDisabled();
      expect.soft(runCodexEnvironmentAction).not.toHaveBeenCalled();
      expect.soft(screen.queryByRole("option", { name: "No environment" })).toBeNull();
    } else if (scenario === "overflow") {
      await settleFold();
      fireEvent.click(within(setup).getByRole("button", { name: "Thread options" }));
      const menu = screen.getByRole("menu", { name: "Thread options" });
      // ⋮'s run row runs the selected command.
      const run = within(menu).getByRole("menuitem", { name: "Run Work" });
      fireEvent.click(within(menu).getByRole("menuitem", { name: /^Environment/ }));
      const submenu = screen.getByRole("menu", { name: "Environment and commands" });
      const clear = within(submenu).getByRole("menuitemradio", { name: "No environment" });
      await act(async () => { run.click(); clear.click(); });
      expect.soft(run).toBeDisabled();
      expect.soft(clear).toBeDisabled();
      expect.soft(runCodexEnvironmentAction).not.toHaveBeenCalled();
      expect.soft(setCodexThreadEnvironment).not.toHaveBeenCalled();
    }
    expect(read.mock.calls.filter(([request]) => request.ref.threadId === row.id)).toHaveLength(1);
    await act(async () => nextRead.resolve());
    expect(commits.at(-1)).toMatchObject({ id: row.id, run: scenario === "toolbar", environment: scenario === "toolbar", authorized: true });
    if (scenario === "toolbar") {
      const run = within(setup).getByRole("button", { name: /^Run / });
      expect(run).toBeEnabled();
      await act(async () => { run.click(); });
      expect(runCodexEnvironmentAction).toHaveBeenCalledWith(expect.objectContaining({ threadId: row.id, actionId: "test" }));
    }
  });

  it("folds Plan with the Details controls while it is off and keeps it in the row once on", async () => {
    // Pinned controls are 372 (see above). The Run split (28 + 4) fits
    // beside them in 412; the Details controls, Plan among them, do not.
    installRowLayout(412);
    const { container } = render(
      <Composer
        backends={[backendSummary()]}
        desktopApi={{ pickFileFromDisk: vi.fn(), runCodexEnvironmentAction: vi.fn(), setCodexThreadEnvironment: vi.fn() }}
        disabled={false}
        onSetExecutionMode={async () => undefined}
        skills={[]}
        thread={environmentThread}
      />,
    );
    await settleFold();

    const setup = container.querySelector(".composer__setup") as HTMLElement;
    const planSlot = () => within(setup).getByRole("button", { name: "Plan mode", hidden: true })
      .closest(".composer__fold-slot") as HTMLElement;
    expect(setup.dataset.foldedTiers).toBe("1");
    expect(planSlot()).toHaveClass("is-folded");

    fireEvent.click(within(setup).getByRole("button", { name: "Thread options" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "Thread options" })).getByRole("menuitemcheckbox", { name: "Plan mode", checked: false }));
    // Refolded before a frame could paint: Plan now takes ▶'s room.
    await act(async () => {
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    });

    expect(planSlot()).not.toHaveClass("is-folded");
    expect(planSlot()).not.toHaveAttribute("data-composer-fold");
    expect(within(setup).getByRole("button", { name: "Plan mode" })).toHaveAttribute("aria-pressed", "true");
    expect(setup.dataset.foldedTiers).toBe("2");
  });

  it("draws the Details-bound controls and ▶ only once the thread's configuration has loaded", async () => {
    installRowLayout(345);
    const props = {
      backends: [backendSummary()],
      desktopApi: { runCodexEnvironmentAction: vi.fn(), setCodexThreadEnvironment: vi.fn() },
      disabled: false,
      onSetExecutionMode: async () => undefined,
      skills: [],
      thread: environmentThread,
    };
    // Opening a thread shows its sidebar row first. Whatever that row says
    // about the environment, the row must not draw these controls from it
    // and then refold them when the thread's configuration arrives.
    const { container, rerender } = render(<Composer {...props} threadConfigurationReady={false} />);
    await settleFold();
    const setup = container.querySelector(".composer__setup") as HTMLElement;
    expect(setup.querySelector("[data-composer-fold='details'], [data-composer-fold='run']")).toBeNull();
    expect(setup.dataset.foldedTiers).toBe("0");
    fireEvent.click(within(setup).getByRole("button", { name: "Thread options" }));
    const pendingMenu = screen.getByRole("menu", { name: "Thread options" });
    expect(within(pendingMenu).queryByRole("menuitemradio", { name: /Demo/ })).toBeNull();
    fireEvent.keyDown(pendingMenu, { key: "Escape" });

    rerender(<Composer {...props} threadConfigurationReady />);
    // Folded before a frame could paint: only microtasks run here, as they
    // do between a commit and the browser's next paint.
    await act(async () => {
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    });
    const folded = setup.dataset.foldedTiers;
    for (const slot of setup.querySelectorAll("[data-composer-fold='details']")) {
      expect(slot).toHaveClass("is-folded");
    }
    // A frame later nothing has moved: the row drew its final layout once.
    await settleFold();
    expect(setup.dataset.foldedTiers).toBe(folded);
  });

  it("keeps every control in the row when it fits", async () => {
    installRowLayout(2000);
    const { container } = render(
      <Composer
        backends={[backendSummary()]}
        desktopApi={{ runCodexEnvironmentAction: vi.fn(), setCodexThreadEnvironment: vi.fn() }}
        disabled={false}
        onSetExecutionMode={async () => undefined}
        skills={[]}
        thread={environmentThread}
      />,
    );
    await settleFold();

    const setup = container.querySelector(".composer__setup") as HTMLElement;
    expect(setup.dataset.foldedTiers).toBe("0");
    expect(setup.querySelector(".composer__fold-slot.is-folded")).toBeNull();
    fireEvent.click(within(setup).getByRole("button", { name: "Thread options" }));
    expect(within(screen.getByRole("menu", { name: "Thread options" })).queryByRole("menuitem", { name: "Run Work" })).toBeNull();
  });

  it.each([
    {
      name: "switching access mode to Auto",
      props: { updatingExecutionMode: "auto" as const },
      forbiddenText: /Switching to /i,
      expectAccessDisabled: true,
    },
    {
      name: "switching access mode to Full Access",
      props: { updatingExecutionMode: "full-access" as const },
      forbiddenText: /Switching to /i,
      expectAccessDisabled: true,
    },
    {
      name: "loading skills",
      props: { skillLoading: true },
      forbiddenText: /Loading skills/i,
      expectAccessDisabled: false,
    },
    {
      name: "waiting for pending user input",
      props: { pendingUserInputActive: true },
      forbiddenText: /Waiting for input before this turn can continue/i,
      expectAccessDisabled: false,
    },
    {
      name: "all transient states active together",
      props: {
        updatingExecutionMode: "full-access" as const,
        skillLoading: true,
        pendingUserInputActive: true,
      },
      forbiddenText: /Switching to |Loading skills|Waiting for input before this turn can continue/i,
      expectAccessDisabled: true,
    },
  ])("renders nothing below .composer__box while $name", ({ props: stateProps, forbiddenText, expectAccessDisabled }) => {
    const { container } = render(
      <Composer
        backends={[backendSummary()]}
        disabled={false}
        onSetExecutionMode={async () => undefined}
        skills={[]}
        thread={environmentThread}
        {...stateProps}
      />,
    );

    const box = container.querySelector(".composer__box");
    expect(box).not.toBeNull();

    // Any visible sibling after `.composer__box` pushes the composer and its
    // toolbar upward (CLS). Only an empty `display: contents` fieldset (for
    // the portaled workspace-handoff dialog) may follow the box here.
    const trailingContent: Element[] = [];
    let sibling = box?.nextElementSibling ?? null;
    while (sibling) {
      const isEmptyPendingFieldset =
        sibling.tagName === "FIELDSET"
        && sibling.classList.contains("composer__pending-controls")
        && sibling.childElementCount === 0
        && (sibling.textContent ?? "").trim() === "";
      if (!isEmptyPendingFieldset) {
        trailingContent.push(sibling);
      }
      sibling = sibling.nextElementSibling;
    }
    expect(trailingContent).toEqual([]);
    expect(screen.queryByText(forbiddenText)).toBeNull();

    const accessTrigger = screen.getByRole("button", { name: /^Access:/ });
    if (expectAccessDisabled) {
      expect(accessTrigger).toBeDisabled();
    } else {
      expect(accessTrigger).toBeEnabled();
    }
  });

  it("places unavailable notices and queued Agent changes in .composer__band above .composer__box with nothing below", async () => {
    const setThreadAgent = vi.fn(async () => ({ backend: "codex" as const, threadId: environmentThread.id }));
    const unavailableReason = "Codex profile not logged in. Please check your settings.";
    const { container } = render(
      <Composer
        backends={[{ ...backendSummary(), available: false }]}
        desktopApi={{ setThreadAgent }}
        disabled
        onSetExecutionMode={async () => undefined}
        skills={[]}
        thread={{
          ...environmentThread,
          agentChange: { enabled: true },
        }}
        unavailableReason={unavailableReason}
      />,
    );

    const band = container.querySelector(".composer__band");
    const box = container.querySelector(".composer__box");
    expect(band).not.toBeNull();
    expect(box).not.toBeNull();
    expect(band!.compareDocumentPosition(box!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const unavailableRow = within(band as HTMLElement).getByText(unavailableReason).closest(".composer__queued--unavailable");
    expect(unavailableRow).not.toBeNull();
    expect(unavailableRow).toHaveClass("composer__queued--failed");
    expect(within(unavailableRow as HTMLElement).getByText("Backend unavailable")).toBeInTheDocument();
    expect(within(unavailableRow as HTMLElement).getByText("You can keep drafting, but send is unavailable.")).toBeInTheDocument();

    const agentStatus = within(band as HTMLElement).getByText(/Agent promotion queued until the current turn finishes/);
    expect(agentStatus).toHaveAttribute("role", "status");
    const agentRow = agentStatus.closest(".composer__queued--permissions");
    expect(agentRow).not.toBeNull();
    fireEvent.click(within(agentRow as HTMLElement).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(setThreadAgent).toHaveBeenCalledWith({
        backend: "codex",
        federationTarget: undefined,
        threadId: environmentThread.id,
        agent: null,
      });
    });

    // Still zero visible siblings below `.composer__box`.
    const trailingContent: Element[] = [];
    let sibling = box?.nextElementSibling ?? null;
    while (sibling) {
      const isEmptyPendingFieldset =
        sibling.tagName === "FIELDSET"
        && sibling.classList.contains("composer__pending-controls")
        && sibling.childElementCount === 0
        && (sibling.textContent ?? "").trim() === "";
      if (!isEmptyPendingFieldset) {
        trailingContent.push(sibling);
      }
      sibling = sibling.nextElementSibling;
    }
    expect(trailingContent).toEqual([]);
  });
});
