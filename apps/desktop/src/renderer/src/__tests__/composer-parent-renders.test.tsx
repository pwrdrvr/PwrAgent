import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { navigationOwnerApiFixture } from "../test/navigation-owner-api-fixture";
import type { DesktopApi } from "../lib/desktop-api";
import { App } from "../App";
import type { Composer } from "../features/composer/Composer";

const probe = vi.hoisted(() => ({
  renders: 0,
  props: undefined as ComponentProps<typeof Composer> | undefined,
}));
// Exercise the real App -> ThreadView prop path, preserving Composer's shallow
// memo boundary without loading its editor. Count renders, not elapsed time.
vi.mock("../features/composer/Composer", async () => {
  const { memo } = await import("react");
  return {
    Composer: memo((props: ComponentProps<typeof Composer>) => {
      probe.renders++;
      probe.props = props;
      return <div data-testid="composer-probe" />;
    }),
  };
});
vi.mock("../features/thread-detail/ThreadTerminalPanel", () => ({
  ThreadTerminalPanel: (props: { threadKey: string; visible: boolean }) => (
    <section data-testid="terminal-probe" data-thread-key={props.threadKey} hidden={!props.visible} />
  ),
}));
await import("../features/thread-detail/ThreadView");

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "pwragent");
  localStorage.clear();
  probe.renders = 0;
  probe.props = undefined;
});

async function setup() {
  let resolveThreadViewImported!: () => void;
  const threadViewImported = new Promise<void>((resolve) => {
    resolveThreadViewImported = resolve;
  });
  const thread: NavigationThreadSummary = {
    id: "thread-a",
    source: "codex",
    title: "Render fixture",
    titleSource: "explicit",
    executionMode: "default",
    gitBranch: "main",
    linkedDirectories: [],
    inbox: { inInbox: true },
  };
  const secondThread = {
    ...thread,
    id: "thread-b",
    title: "Second fixture",
    gitBranch: "feature",
  };
  const checkThreadBranchDrift = vi.fn(async (
    request: Parameters<NonNullable<DesktopApi["checkThreadBranchDrift"]>>[0],
  ) => ({
    ...request,
    drifted: false,
    observedBranch: request.expectedBranch,
    checkedAt: 1,
  }));
  const setThreadExecutionMode = vi.fn(async (
    request: Parameters<NonNullable<DesktopApi["setThreadExecutionMode"]>>[0],
  ) => ({ ...request }));
  Object.defineProperty(window, "pwragent", {
    configurable: true,
    value: navigationOwnerApiFixture({
      platform: "darwin",
      readPopulation: async () => ({
        backend: "all",
        fetchedAt: 1,
        unchanged: false,
        launchpadDefaults: { backend: "codex", executionMode: "default" },
        inboxThreadKeys: ["codex:thread-a", "codex:thread-b"],
        threads: [thread, secondThread],
        directories: [],
      }),
      listBackends: async () => ({ fetchedAt: 1, backends: [] }),
      recordStartupProfileEvent: (name) => {
        if (name === "thread-view-import:end") resolveThreadViewImported();
      },
      markThreadSeen: async ({ backend, threadId }) => ({ backend, threadId, seenAt: 1 }),
      checkThreadBranchDrift,
      setThreadExecutionMode,
      readThread: async (request) => ({
        backend: "codex",
        fetchedAt: 1,
        threadId: request.threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      }),
      onAgentEvent: () => () => undefined,
      onWindowFocus: () => () => undefined,
    }),
  });
  const view = render(<App />);
  // App defers the thread view behind two animation frames and an import.
  // Await that owner's completion before starting the heading query's budget.
  await act(async () => { await Promise.resolve(); });
  await act(async () => {
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          window.setTimeout(resolve, 0);
        });
      });
    });
  });
  await act(async () => { await threadViewImported; });
  await screen.findByRole("heading", { name: "Render fixture" });
  await screen.findByTestId("composer-probe");
  await waitFor(() => expect(probe.props?.thread?.id).toBe(thread.id));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return { view, checkThreadBranchDrift, setThreadExecutionMode };
}

it("does not rerender the memoized composer on unrelated shell updates", async () => {
  const { view } = await setup();
  const before = probe.renders;
  for (let i = 0; i < 4; i++) {
    await act(async () => { view.rerender(<App />); });
  }
  expect(probe.renders - before).toBe(0);
});

it("toggles the selected thread's terminal from the composer prop", async () => {
  await setup();
  fireEvent.click(screen.getByRole("button", { name: "Second fixture" }));
  await waitFor(() => expect(probe.props?.thread?.id).toBe("thread-b"));
  expect(screen.queryByRole("button", { name: /integrated terminal/i })).toBeNull();
  expect(probe.props?.integratedTerminal?.open).toBe(false);

  act(() => { probe.props!.integratedTerminal!.onToggle(); });
  const panel = await screen.findByTestId("terminal-probe");
  expect(panel).toHaveAttribute("data-thread-key", "codex:thread-b");
  expect(panel).toBeVisible();
  expect(probe.props?.integratedTerminal?.open).toBe(true);

  act(() => { probe.props!.integratedTerminal!.onToggle(); });
  expect(panel).not.toBeVisible();
  expect(probe.props?.integratedTerminal?.open).toBe(false);
});

it("uses the newly selected thread in retained callbacks and respects abort", async () => {
  const { checkThreadBranchDrift, setThreadExecutionMode } = await setup();
  const beforeStart = probe.props!.onBeforeStartTurn!;
  const beforeSend = probe.props!.onBeforeSendTurn!;
  const setExecutionMode = probe.props!.onSetExecutionMode!;
  const showRunningMonitors = probe.props!.onShowRunningMonitors!;
  fireEvent.click(screen.getByRole("button", { name: "Second fixture" }));
  await waitFor(() => expect(probe.props?.thread?.id).toBe("thread-b"));
  expect(probe.props!.onBeforeStartTurn).toBe(beforeStart);
  expect(probe.props!.onBeforeSendTurn).toBe(beforeSend);
  expect(probe.props!.onSetExecutionMode).toBe(setExecutionMode);
  expect(probe.props!.onShowRunningMonitors).toBe(showRunningMonitors);
  checkThreadBranchDrift.mockClear();
  await act(async () => { expect(await beforeStart()).toBe(true); });
  expect(checkThreadBranchDrift).toHaveBeenCalledWith(expect.objectContaining({
    threadId: "thread-b", expectedBranch: "feature",
  }));
  const controller = new AbortController();
  controller.abort();
  await act(async () => { expect(await beforeStart(controller.signal)).toBe(false); });
  await act(async () => { await setExecutionMode("default"); });
  expect(setThreadExecutionMode).toHaveBeenCalledWith(expect.objectContaining({
    threadId: "thread-b", executionMode: "default",
  }));
  await act(async () => { showRunningMonitors(); });
  expect(await screen.findByRole("heading", { name: "Waiting for" })).toHaveFocus();
});
