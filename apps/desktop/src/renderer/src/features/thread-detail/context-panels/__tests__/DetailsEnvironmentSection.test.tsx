import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../../lib/desktop-api";
import {
  DetailsEnvironmentSection,
  type DetailsEnvironmentSectionProps,
} from "../DetailsEnvironmentSection";
import {
  EnvironmentSelectionStoreContext,
  createEnvironmentSelectionStore,
} from "../environment-selection-store";

/**
 * Details › Thread › Environment and the composer's Run split choose a
 * thread's environment from one model. These rules came over from the
 * composer's environment picker.
 */

type Runtime = NavigationThreadSummary["codexEnvironmentRuntime"];

const dev = { id: "dev", name: "Dev", command: "pnpm dev" };
const test = { id: "test", name: "Test", command: "pnpm test" };

function buildThread(codexEnvironmentRuntime?: Runtime, patch: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id: "thread-1",
    title: "Environment selection",
    titleSource: "explicit",
    source: "codex",
    executionMode: "default",
    linkedDirectories: [{ id: "fixture-repo", label: "FixtureRepo", path: "/repo/FixtureRepo", kind: "local" }],
    inbox: { inInbox: false },
    codexEnvironmentRuntime,
    codexEnvironmentOptions: [
      { id: "environment", name: "PwrAgnt", sourcePath: "/repo/.codex/environments/environment.toml", actions: [dev, test] },
      { id: "other", name: "Other", sourcePath: "/repo/.codex/environments/other.toml", actions: [] },
    ],
    ...patch,
  };
}

const runtime = (patch: Partial<NonNullable<Runtime>> = {}): NonNullable<Runtime> => ({
  environmentId: "environment",
  environmentName: "PwrAgnt",
  executionTarget: "local",
  ...patch,
});

// A fresh window's in-flight choices per test: they outlive an unmount.
let selections = createEnvironmentSelectionStore();
beforeEach(() => {
  selections = createEnvironmentSelectionStore();
});

function section(props: Partial<DetailsEnvironmentSectionProps> & { thread: NavigationThreadSummary }) {
  return (
    <EnvironmentSelectionStoreContext.Provider value={selections}>
      <DetailsEnvironmentSection actionRuns={[]} {...props} />
    </EnvironmentSelectionStoreContext.Provider>
  );
}

function picker(): HTMLElement {
  return screen.getByRole("combobox", { name: "Environment" });
}

function choose(name: string): void {
  fireEvent.click(picker());
  fireEvent.click(screen.getByRole("option", { name: new RegExp(`^${name}`) }));
}

/** A `setCodexThreadEnvironment` that waits for the test to settle it. */
function deferredSetEnvironment(outcome: "resolve" | "reject" = "resolve") {
  let settle: () => void = () => undefined;
  const setCodexThreadEnvironment = vi.fn(
    () => new Promise<{ backend: "codex"; threadId: string }>((resolve, reject) => {
      settle = outcome === "resolve"
        ? () => resolve({ backend: "codex", threadId: "thread-1" })
        : () => reject(new Error("Selected environment is not available for this thread."));
    }),
  );
  return { setCodexThreadEnvironment, settle: () => settle() };
}

describe("DetailsEnvironmentSection", () => {
  it("chooses an environment with its remembered command", async () => {
    const setCodexThreadEnvironment = vi.fn(async () => ({ backend: "codex" as const, threadId: "thread-1" }));
    const onRefreshNavigation = vi.fn(async () => undefined);
    render(section({
      thread: buildThread(runtime({ environmentId: "other", environmentName: "Other", selectedActionIdByEnvironmentId: { environment: "test" } })),
      desktopApi: { setCodexThreadEnvironment } as unknown as DesktopApi,
      onRefreshNavigation,
    }));

    choose("PwrAgnt");
    await waitFor(() => expect(setCodexThreadEnvironment).toHaveBeenCalledWith({
      backend: "codex",
      federationTarget: undefined,
      threadId: "thread-1",
      environmentId: "environment",
      actionId: "test",
    }));
    await waitFor(() => expect(onRefreshNavigation).toHaveBeenCalled());
  });

  it("clears the environment with No environment", async () => {
    const setCodexThreadEnvironment = vi.fn(async () => ({ backend: "codex" as const, threadId: "thread-1" }));
    render(section({
      thread: buildThread(runtime()),
      desktopApi: { setCodexThreadEnvironment } as unknown as DesktopApi,
    }));
    expect(picker()).toHaveTextContent("PwrAgnt");
    choose("No environment");
    await waitFor(() => expect(setCodexThreadEnvironment).toHaveBeenCalledWith({
      backend: "codex",
      federationTarget: undefined,
      threadId: "thread-1",
      environmentId: undefined,
      actionId: undefined,
    }));
  });

  it("lists an environment the workspace no longer has, selected but not choosable", () => {
    render(section({
      thread: buildThread(runtime({ environmentId: "gone", environmentName: "Gone", actions: [dev] })),
      desktopApi: { setCodexThreadEnvironment: vi.fn() } as unknown as DesktopApi,
    }));
    expect(picker()).toHaveTextContent("Gone");
    fireEvent.click(picker());
    expect(screen.getByRole("option", { name: /^Gone/ })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("option", { name: /^PwrAgnt/ })).not.toHaveAttribute("aria-disabled", "true");
    expect(within(screen.getByRole("list", { name: "Environment commands" })).getByText("Dev")).toBeInTheDocument();
  });

  it("holds the picker with the target shown until the runtime reports it", async () => {
    const { setCodexThreadEnvironment, settle } = deferredSetEnvironment();
    const desktopApi = { setCodexThreadEnvironment } as unknown as DesktopApi;
    const { rerender } = render(section({ thread: buildThread(), desktopApi }));
    expect(picker()).toHaveTextContent("No environment");
    expect(picker()).toBeEnabled();

    choose("PwrAgnt");
    // Main records the runtime only after setup exits, so the thread still
    // has none here: the picker must not fall back to "No environment".
    expect(setCodexThreadEnvironment).toHaveBeenCalledTimes(1);
    expect(picker()).toHaveTextContent("PwrAgnt");
    expect(picker()).toBeDisabled();

    // The runtime event lands before the IPC call resolves.
    rerender(section({ thread: buildThread(runtime({ actions: [] })), desktopApi }));
    await act(async () => {
      settle();
      await Promise.resolve();
    });
    expect(picker()).toHaveTextContent("PwrAgnt");
    expect(picker()).toBeEnabled();
  });

  it("keeps the target when the call resolves before the runtime event, then lets go", async () => {
    // A federated thread's runtime event rides the peer's notification
    // stream, which is not ordered against the RPC response.
    const { setCodexThreadEnvironment, settle } = deferredSetEnvironment();
    const desktopApi = { setCodexThreadEnvironment } as unknown as DesktopApi;
    const { rerender } = render(section({ thread: buildThread(), desktopApi }));

    choose("PwrAgnt");
    await act(async () => {
      settle();
      await Promise.resolve();
    });
    expect(picker()).toHaveTextContent("PwrAgnt");
    expect(picker()).toBeEnabled();

    rerender(section({ thread: buildThread(runtime({ actions: [] })), desktopApi }));
    expect(picker()).toHaveTextContent("PwrAgnt");

    // Settled: a later change elsewhere back to no environment shows.
    rerender(section({ thread: buildThread(), desktopApi }));
    expect(picker()).toHaveTextContent("No environment");
  });

  it("returns to the recorded environment and says why when the choice fails", async () => {
    const { setCodexThreadEnvironment, settle } = deferredSetEnvironment("reject");
    render(section({
      thread: buildThread(),
      desktopApi: { setCodexThreadEnvironment } as unknown as DesktopApi,
    }));

    choose("PwrAgnt");
    expect(picker()).toBeDisabled();
    await act(async () => {
      settle();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(picker()).toHaveTextContent("No environment");
    expect(picker()).toBeEnabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Selected environment is not available for this thread.");
  });

  // The rail is not remounted per thread, so its state outlives a switch.
  it.each(["before", "after"] as const)(
    "holds a thread's choice across a switch away and back, the call resolving %s the return",
    async (resolveWhen) => {
      const { setCodexThreadEnvironment, settle } = deferredSetEnvironment();
      const desktopApi = { setCodexThreadEnvironment } as unknown as DesktopApi;
      const threadOne = buildThread();
      const threadTwo = buildThread(undefined, { id: "thread-2" });
      const { rerender } = render(section({ thread: threadOne, desktopApi }));
      const resolve = async () => {
        await act(async () => {
          settle();
          await Promise.resolve();
        });
      };

      choose("PwrAgnt");
      rerender(section({ thread: threadTwo, desktopApi }));
      expect(picker()).toHaveTextContent("No environment");
      expect(picker()).toBeEnabled();

      if (resolveWhen === "before") await resolve();
      rerender(section({ thread: threadOne, desktopApi }));
      expect(picker()).toHaveTextContent("PwrAgnt");
      if (resolveWhen === "after") {
        expect(picker()).toBeDisabled();
        await resolve();
      }
      expect(picker()).toBeEnabled();
      expect(picker()).toHaveTextContent("PwrAgnt");

      // The runtime catches up and the choice lets go.
      rerender(section({ thread: buildThread(runtime({ actions: [] })), desktopApi }));
      rerender(section({ thread: threadOne, desktopApi }));
      expect(picker()).toHaveTextContent("No environment");
    },
  );

  it("shows a run starting, and an error, on their own thread only", async () => {
    const { setCodexThreadEnvironment, settle } = deferredSetEnvironment("reject");
    let started: () => void = () => undefined;
    const runCodexEnvironmentAction = vi.fn(
      () => new Promise<{ backend: "codex"; threadId: string }>((resolve) => {
        started = () => resolve({ backend: "codex", threadId: "thread-1" });
      }),
    );
    const desktopApi = { setCodexThreadEnvironment, runCodexEnvironmentAction } as unknown as DesktopApi;
    const threadOne = buildThread(runtime());
    const threadTwo = buildThread(runtime(), { id: "thread-2" });
    const { rerender } = render(section({ thread: threadOne, desktopApi }));

    fireEvent.click(screen.getByRole("button", { name: "Run Test" }));
    expect(screen.getByRole("button", { name: "Run Test" })).toBeDisabled();
    rerender(section({ thread: threadTwo, desktopApi }));
    expect(screen.getByRole("button", { name: "Run Test" })).toBeEnabled();
    await act(async () => {
      started();
      await Promise.resolve();
    });

    rerender(section({ thread: threadOne, desktopApi }));
    choose("Other");
    await act(async () => {
      settle();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Selected environment is not available for this thread.");
    rerender(section({ thread: threadTwo, desktopApi }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    rerender(section({ thread: threadOne, desktopApi }));
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("changes nothing while the thread's configuration has not loaded", () => {
    render(section({
      thread: buildThread(runtime()),
      desktopApi: { setCodexThreadEnvironment: vi.fn(), runCodexEnvironmentAction: vi.fn() } as unknown as DesktopApi,
      configurationReadOnly: true,
    }));
    expect(picker()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Run Dev" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Run Test" })).toBeDisabled();
  });

  it("stays busy on a running setup's environment for a run it did not start", () => {
    render(section({
      thread: buildThread(),
      desktopApi: { setCodexThreadEnvironment: vi.fn(), runCodexEnvironmentAction: vi.fn() } as unknown as DesktopApi,
      environmentSetup: { environmentId: "environment" },
    }));
    expect(picker()).toHaveTextContent("PwrAgnt");
    expect(picker()).toBeDisabled();
  });

  it("runs a command in the thread's workspace and holds every ▶ while setup runs", async () => {
    const runCodexEnvironmentAction = vi.fn(async () => ({ backend: "codex" as const, threadId: "thread-1" }));
    const desktopApi = { setCodexThreadEnvironment: vi.fn(), runCodexEnvironmentAction } as unknown as DesktopApi;
    const thread = buildThread(runtime());
    const { rerender } = render(section({ thread, desktopApi }));

    fireEvent.click(screen.getByRole("button", { name: "Run Test" }));
    await waitFor(() => expect(runCodexEnvironmentAction).toHaveBeenCalledWith({
      backend: "codex",
      federationTarget: undefined,
      threadId: "thread-1",
      actionId: "test",
      cwd: "/repo/FixtureRepo",
    }));

    rerender(section({ thread, desktopApi, environmentSetup: { environmentId: "environment" } }));
    expect(screen.getByRole("button", { name: "Run Dev" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Run Test" })).toBeDisabled();
  });

  it("offers Edit environments only on the machine that runs them", () => {
    const onEditEnvironments = vi.fn();
    const { rerender } = render(section({
      thread: buildThread(runtime({ cwd: "/repo/.worktrees/thread-1/FixtureRepo" })),
      onEditEnvironments,
    }));
    fireEvent.click(screen.getByRole("button", { name: "Edit environments" }));
    expect(onEditEnvironments).toHaveBeenCalledWith("/repo/.worktrees/thread-1/FixtureRepo");

    rerender(section({ thread: buildThread(runtime({ executionTarget: "remote" })), onEditEnvironments }));
    expect(screen.queryByRole("button", { name: "Edit environments" })).not.toBeInTheDocument();
  });

  it("is left out when the thread has no environments and no runtime", () => {
    const { container } = render(section({ thread: buildThread(undefined, { codexEnvironmentOptions: [] }) }));
    expect(container).toBeEmptyDOMElement();
  });
});
