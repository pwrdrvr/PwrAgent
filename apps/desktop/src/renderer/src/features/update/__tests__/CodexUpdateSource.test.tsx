import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopCodexVersionAdvisory,
  DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import type { CodexUserUpdateState } from "../../../../../shared/codex-user-update";
import type { ManagedRuntimeProgress } from "../../../../../shared/managed-runtime-progress";
import { checkForManagedCodexUpdates } from "../../settings/managed-codex-actions";
import { CodexUpdateSource } from "../CodexUpdateSource";
import { UpdatesTray } from "../UpdatesTray";
import { UPDATE_SUCCESS_VISIBLE_MS } from "../usePublishedUpdate";
import { inFederationViewer, recordingStore } from "./update-source-harness";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type Props = Omit<Parameters<typeof CodexUpdateSource>[0], "store" | "onOpenSettings">;

/** The source and the tray it publishes to, as the sidebar shows them. */
function mount(initial: Props) {
  const updates = recordingStore("codex");
  const onOpenSettings = vi.fn();
  const ui = (props: Props) => <>
    <CodexUpdateSource {...props} store={updates.store} onOpenSettings={onOpenSettings} />
    <UpdatesTray store={updates.store} />
  </>;
  const view = render(ui(initial));
  return { ...updates, onOpenSettings, rerender: (props: Props) => view.rerender(ui(props)) };
}

const button = (name: string) => screen.getByRole("button", { name });
const noButton = (name: string) => expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();

const INSTALL = "Install OpenAI's latest Codex";
const CHECK = "Check for a newer PwrAgent Codex build";
const RETRY = "Try again to update Codex";
const DISMISS = "Dismiss Codex update";

function advisory(patch: Partial<DesktopCodexVersionAdvisory> = {}): DesktopCodexVersionAdvisory {
  return {
    version: "0.152.0",
    minimumVersion: "0.159.0",
    command: "/opt/homebrew/bin/codex",
    installer: "homebrew",
    upgradeCommand: "brew upgrade codex",
    ...patch,
  };
}

function snapshot(
  value: DesktopCodexVersionAdvisory | undefined,
  source: "path" | "config" = "path",
): DesktopSettingsSnapshot {
  return {
    models: {
      codex: {
        path: { value: "", source: "default" },
        versionAdvisory: value,
        discovery: {
          candidates: [{
            command: "/opt/homebrew/bin/codex", source, executable: true, selected: true, version: "0.152.0",
          }],
        },
      },
    },
  } as unknown as DesktopSettingsSnapshot;
}

function customSnapshot(): DesktopSettingsSnapshot {
  return snapshot(advisory({ installer: "pwragent", upgradeCommand: undefined }));
}

/** The preload bridge: every subscriber hears every runtime's events. */
function progressBridge(initial: ManagedRuntimeProgress[] = []) {
  const handlers = new Set<(event: ManagedRuntimeProgress) => void>();
  const api = {
    readManagedRuntimeProgress: vi.fn(async () => initial),
    onManagedRuntimeProgress: vi.fn((handler: (event: ManagedRuntimeProgress) => void) => {
      handlers.add(handler);
      return () => { handlers.delete(handler); };
    }),
  };
  const sendProgress = (event: ManagedRuntimeProgress) => {
    for (const handler of handlers) handler(event);
  };
  return { api, sendProgress };
}

describe("CodexUpdateSource: a Codex that is too old", () => {
  it("stays quiet while a bootstrap snapshot has no model settings", async () => {
    const updates = mount({ snapshot: {} as DesktopSettingsSnapshot });
    await act(async () => undefined);
    expect(updates.store.getView().rows).toEqual([]);
  });

  it("publishes once for an unchanged advisory, and clears when Codex is updated", async () => {
    const updates = mount({ snapshot: snapshot(advisory()) });
    await act(async () => undefined);
    const published = updates.published.length;
    // A later snapshot with an equal but new advisory object.
    updates.rerender({ snapshot: snapshot(advisory()) });
    expect(updates.published).toHaveLength(published);
    expect(screen.getByText("Codex is out of date")).toBeInTheDocument();
    updates.rerender({ snapshot: snapshot(undefined) });
    expect(screen.queryByText("Codex is out of date")).not.toBeInTheDocument();
  });

  it("stays dismissed for the launch, and says so again for a different old version", async () => {
    const updates = mount({ snapshot: snapshot(advisory()) });
    await act(async () => undefined);
    fireEvent.click(button(DISMISS));
    updates.rerender({ snapshot: snapshot(advisory()) });
    expect(screen.queryByTestId("updates-tray")).not.toBeInTheDocument();
    updates.rerender({ snapshot: snapshot(advisory({ version: "0.153.0" })) });
    expect(screen.getByText(/0\.153\.0 is too old/u)).toBeInTheDocument();
  });

  it("opens Codex settings, where the custom build switch is", async () => {
    const updates = mount({ snapshot: snapshot(advisory()) });
    await act(async () => undefined);
    fireEvent.click(button("Settings for Codex"));
    expect(updates.onOpenSettings).toHaveBeenCalledOnce();
  });
});

describe("CodexUpdateSource: PwrAgent's own build", () => {
  it("uses the shared Settings update action only after the user clicks, with a discovery intent", async () => {
    const value = customSnapshot();
    const api = {
      refreshCodexDiscovery: vi.fn(async () => ({ snapshot: value })),
      listBackends: vi.fn(async () => ({ fetchedAt: Date.now(), backends: [] })),
    };
    mount({ snapshot: value, onCheckManagedBuildUpdates: async () => { await checkForManagedCodexUpdates(api); } });
    await act(async () => undefined);
    expect(api.refreshCodexDiscovery).not.toHaveBeenCalled();
    fireEvent.click(button(CHECK));
    await waitFor(() => expect(api.refreshCodexDiscovery).toHaveBeenCalledExactlyOnceWith({
      discoveryIntent: "settings-user-action",
    }));
    await waitFor(() => expect(api.listBackends).toHaveBeenCalledExactlyOnceWith({
      includeUnavailable: true,
      refreshModels: "codex",
      discoveryIntent: "settings-user-action",
    }));
    // Nothing was downloaded, so the row must not claim an update.
    expect(await screen.findByText("Codex not updated")).toBeInTheDocument();
  });

  it("keeps the installed build's result after the advisory clears, then times it out", async () => {
    const { api, sendProgress } = progressBridge();
    const check = Promise.withResolvers<void>();
    const props = { desktopApi: api, onCheckManagedBuildUpdates: () => check.promise };
    const updates = mount({ ...props, snapshot: customSnapshot() });
    await act(async () => undefined);
    fireEvent.click(button(CHECK));
    act(() => sendProgress({ runtime: "codex", phase: "downloading", receivedBytes: 50, totalBytes: 100, updatedAt: Date.now() }));
    expect(screen.getByText("Updating Codex · 50%")).toBeInTheDocument();
    act(() => sendProgress({ runtime: "codex", phase: "ready", tag: "0.160.0", updatedAt: Date.now() }));
    updates.rerender({ ...props, snapshot: snapshot(undefined) });
    vi.useFakeTimers();
    await act(async () => check.resolve());
    expect(screen.getByText("Codex updated")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(UPDATE_SUCCESS_VISIBLE_MS));
    expect(screen.queryByTestId("updates-tray")).not.toBeInTheDocument();
  });

  it("retries a failed check as a check", async () => {
    const check = vi.fn().mockRejectedValueOnce(new Error("Release check failed")).mockResolvedValue(undefined);
    mount({ snapshot: customSnapshot(), onCheckManagedBuildUpdates: check });
    await act(async () => undefined);
    fireEvent.click(button(CHECK));
    await screen.findByText("Release check failed");
    fireEvent.click(button(RETRY));
    await waitFor(() => expect(check).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText("Release check failed")).not.toBeInTheDocument());
  });
});

describe("CodexUpdateSource: OpenAI's Codex", () => {
  it("installs it from the row, follows its progress, and reports the release", async () => {
    const { api: bridge, sendProgress } = progressBridge();
    const discovery = Promise.withResolvers<never>();
    const api = { ...bridge, refreshCodexDiscovery: vi.fn(() => discovery.promise) };
    const installed = vi.fn(async () => undefined);
    const props = { desktopApi: api, onOpenAiCodexInstalled: installed };
    const updates = mount({ ...props, snapshot: snapshot(advisory()) });
    await act(async () => undefined);
    expect(api.refreshCodexDiscovery).not.toHaveBeenCalled();

    fireEvent.click(button(INSTALL));
    expect(api.refreshCodexDiscovery).toHaveBeenCalledExactlyOnceWith({
      discoveryIntent: "settings-user-action",
      installOpenAiCodex: true,
    });
    // The strip takes its place from the click, before main reports anything.
    noButton(INSTALL);
    expect(screen.getByTestId("update-strip-codex")).toHaveClass("progress-strip--busy");

    // PwrAgent's own build reports on another runtime; it is not this install.
    act(() => sendProgress({ runtime: "codex", phase: "failed", error: "pwrdrvr/codex failed", updatedAt: Date.now() }));
    expect(screen.getByTestId("update-strip-codex")).not.toHaveTextContent("pwrdrvr/codex failed");
    act(() => sendProgress({ runtime: "codex", phase: "idle", updatedAt: Date.now() }));

    act(() => sendProgress({
      runtime: "openai-codex", phase: "downloading", tag: "0.160.0",
      receivedBytes: 25, totalBytes: 100, updatedAt: Date.now(),
    }));
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");

    act(() => sendProgress({ runtime: "openai-codex", phase: "ready", tag: "0.160.0", updatedAt: Date.now() }));
    // Discovery selects the new Codex, which clears the advisory.
    updates.rerender({ ...props, snapshot: snapshot(undefined) });
    await act(async () => discovery.resolve(undefined as never));
    expect(installed).toHaveBeenCalledOnce();
    expect(updates.current()).toMatchObject({
      state: "succeeded",
      strip: { eyebrow: "Codex updated", tag: "0.160.0" },
    });
  });

  it("shows a failed install and retries the same request", async () => {
    const { api: bridge, sendProgress } = progressBridge();
    const api = { ...bridge, refreshCodexDiscovery: vi.fn(async () => ({ snapshot: snapshot(advisory()) })) };
    mount({ desktopApi: api, snapshot: snapshot(advisory()) });
    await act(async () => undefined);
    fireEvent.click(button(INSTALL));
    await waitFor(() => expect(api.refreshCodexDiscovery).toHaveBeenCalledOnce());
    act(() => sendProgress({
      runtime: "openai-codex", phase: "failed", failedPhase: "verifying",
      error: "SHA-256 mismatch for codex-package", updatedAt: Date.now(),
    }));
    expect(await screen.findByText("SHA-256 mismatch for codex-package")).toBeInTheDocument();
    fireEvent.click(button(RETRY));
    await waitFor(() => expect(api.refreshCodexDiscovery).toHaveBeenCalledTimes(2));
    expect(api.refreshCodexDiscovery).toHaveBeenLastCalledWith({
      discoveryIntent: "settings-user-action",
      installOpenAiCodex: true,
    });
  });

  it("says why a request failed before any download started, and retries it", async () => {
    const { api: bridge } = progressBridge();
    const api = {
      ...bridge,
      refreshCodexDiscovery: vi.fn()
        .mockRejectedValueOnce(new Error("PwrAgent couldn't install Codex."))
        .mockResolvedValue({ snapshot: snapshot(advisory()) }),
    };
    mount({ desktopApi: api, snapshot: snapshot(advisory()) });
    await act(async () => undefined);
    fireEvent.click(button(INSTALL));
    await screen.findByText("PwrAgent couldn't install Codex.");
    fireEvent.click(button(RETRY));
    await waitFor(() => expect(api.refreshCodexDiscovery).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText("PwrAgent couldn't install Codex.")).not.toBeInTheDocument());
  });

  it("offers no install over a path the operator chose, which would keep winning", async () => {
    const { api: bridge } = progressBridge();
    mount({ desktopApi: { ...bridge, refreshCodexDiscovery: vi.fn() }, snapshot: snapshot(advisory(), "config") });
    await act(async () => undefined);
    expect(button("Copy command to update Codex")).toBeInTheDocument();
    noButton(INSTALL);
  });

  it("shows an install another window started", async () => {
    const { api: bridge } = progressBridge([
      { runtime: "openai-codex", phase: "unpacking", tag: "0.160.0", updatedAt: Date.now() },
    ]);
    mount({ desktopApi: { ...bridge, refreshCodexDiscovery: vi.fn() }, snapshot: snapshot(advisory()) });
    expect(await screen.findByTestId("update-strip-codex")).toHaveTextContent("0.160.0");
    noButton(INSTALL);
  });
});

const OFFER: CodexUserUpdateState = {
  offerId: "homebrew-offer",
  offer: {
    installedVersion: "0.172.0",
    latestVersion: "0.173.0",
    installer: "homebrew",
    upgradeCommand: "brew upgrade --cask codex",
    canRunUpdate: true,
  },
};
const UPDATE = "Update Codex to 0.173.0";

function runState(phase: "updating" | "failed", error?: string): CodexUserUpdateState {
  return {
    ...OFFER,
    run: {
      id: 1, phase, installer: "homebrew", fromVersion: "0.172.0", targetVersion: "0.173.0",
      ...(phase === "failed" ? { failedPhase: "updating" as const } : {}),
      ...(error ? { error } : {}),
      startedAt: 1, updatedAt: 2,
    },
  };
}

function userUpdateApi(initial: CodexUserUpdateState | Promise<CodexUserUpdateState> = OFFER) {
  let push: ((state: CodexUserUpdateState) => void) | undefined;
  const api = {
    ...progressBridge().api,
    copyText: vi.fn(async () => undefined),
    refreshCodexDiscovery: vi.fn(),
    readCodexUserUpdate: vi.fn(async () => await initial),
    startCodexUserUpdate: vi.fn(async (): Promise<CodexUserUpdateState> => runState("updating")),
    onCodexUserUpdate: vi.fn((callback: (state: CodexUserUpdateState) => void) => {
      push = callback;
      return () => undefined;
    }),
  };
  return { api, push: (state: CodexUserUpdateState) => act(() => push?.(state)) };
}

describe("CodexUpdateSource: a newer release of the operator's own Codex", () => {
  it("runs the update from the sidebar and shows its progress", async () => {
    const { api } = userUpdateApi();
    mount({ desktopApi: api });
    fireEvent.click(await screen.findByRole("button", { name: UPDATE }));
    expect(await screen.findByText("Installing with Homebrew…")).toBeInTheDocument();
    expect(api.startCodexUserUpdate).toHaveBeenCalledExactlyOnceWith(OFFER.offerId);
    // The Dismiss row is held, hidden, until the run has an outcome.
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("switches to the progress strip on the click, before main answers", async () => {
    const { api } = userUpdateApi();
    api.startCodexUserUpdate.mockImplementationOnce(() => new Promise<CodexUserUpdateState>(() => undefined));
    mount({ desktopApi: api });
    fireEvent.click(await screen.findByRole("button", { name: UPDATE }));
    expect(screen.getByTestId("update-strip-codex")).toHaveTextContent("0.173.0");
  });

  it("offers Try again on a failed run, with Dismiss last, and Dismiss answers the offer too", async () => {
    const { api, push } = userUpdateApi();
    mount({ desktopApi: api });
    await screen.findByRole("button", { name: UPDATE });
    push(runState("failed", "The update exited with code 1."));
    expect(screen.getByText("The update exited with code 1.")).toBeInTheDocument();
    expect(screen.getAllByRole("button").map((entry) => entry.textContent)).toEqual(["Try again", "Dismiss"]);
    fireEvent.click(button(DISMISS));
    expect(screen.queryByTestId("updates-tray")).not.toBeInTheDocument();
    push({ ...OFFER });
    expect(screen.queryByTestId("updates-tray")).not.toBeInTheDocument();
  });

  it("shows a start failure in place, until main sends a newer state", async () => {
    const { api, push } = userUpdateApi();
    api.startCodexUserUpdate.mockRejectedValueOnce(new Error("PwrAgent could not find the tool that installed this Codex."));
    mount({ desktopApi: api });
    fireEvent.click(await screen.findByRole("button", { name: UPDATE }));
    await screen.findByText("PwrAgent could not find the tool that installed this Codex.");
    push({ offer: { ...OFFER.offer!, latestVersion: "0.174.0" } });
    expect(screen.queryByText("PwrAgent could not find the tool that installed this Codex.")).not.toBeInTheDocument();
    expect(button("Update Codex to 0.174.0")).toBeInTheDocument();
  });

  // Caught by a scheduled model: the launched Codex changed as Update was
  // clicked, and that change's read answered last, without the run.
  it("keeps a started run over a read that began before it", async () => {
    const { api } = userUpdateApi();
    const updates = mount({ desktopApi: api });
    await screen.findByRole("button", { name: UPDATE });
    const older = Promise.withResolvers<CodexUserUpdateState>();
    const started = Promise.withResolvers<CodexUserUpdateState>();
    api.readCodexUserUpdate.mockImplementationOnce(() => older.promise);
    api.startCodexUserUpdate.mockImplementationOnce(() => started.promise);
    fireEvent.click(button(UPDATE));
    updates.rerender({ desktopApi: api, snapshot: snapshot(advisory()) });
    await act(async () => started.resolve(runState("updating")));
    await act(async () => older.resolve(OFFER));
    expect(updates.current()?.state).toBe("running");
  });

  // These used to be a sidebar pill and a toast about the same Codex, each with
  // a button of its own.
  it("is one row, with its own installer, when this Codex is also too old", async () => {
    const { api } = userUpdateApi();
    mount({ desktopApi: api, snapshot: snapshot(advisory()) });
    await screen.findByRole("button", { name: UPDATE });
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("Codex is out of date")).toBeInTheDocument();
    noButton(INSTALL);
    fireEvent.click(button(UPDATE));
    await waitFor(() => expect(api.startCodexUserUpdate).toHaveBeenCalledOnce());
    expect(api.refreshCodexDiscovery).not.toHaveBeenCalled();
  });

  it("offers OpenAI's Codex when PwrAgent cannot run this Codex's installer", async () => {
    const { api } = userUpdateApi({ offer: { ...OFFER.offer!, canRunUpdate: false } });
    mount({ desktopApi: api, snapshot: snapshot(advisory()) });
    expect(await screen.findByRole("button", { name: INSTALL })).toBeInTheDocument();
    noButton(UPDATE);
  });

  it("offers nothing to click until it knows whether the installer can run", async () => {
    const answer = Promise.withResolvers<CodexUserUpdateState>();
    const { api } = userUpdateApi(answer.promise);
    mount({ desktopApi: api, snapshot: snapshot(advisory()) });
    await act(async () => undefined);
    expect(screen.getAllByRole("button").map((entry) => entry.getAttribute("aria-label")))
      .toEqual(["Settings for Codex", DISMISS]);
    await act(async () => answer.resolve(OFFER));
    expect(button(UPDATE)).toBeInTheDocument();
  });

  it("keeps a pushed state over an older read, and starts once for a double click", async () => {
    const answer = Promise.withResolvers<CodexUserUpdateState>();
    const { api, push } = userUpdateApi(answer.promise);
    api.startCodexUserUpdate.mockRejectedValue(new Error("Homebrew is busy."));
    const updates = mount({ desktopApi: api });
    await act(async () => undefined);
    push(OFFER);
    // The read began before the push, so its answer is older.
    await act(async () => answer.resolve({ offer: { ...OFFER.offer!, canRunUpdate: false } }));
    const offered = updates.current()!;
    expect(offered.action?.kind).toBe("update");
    await act(async () => {
      offered.action!.run();
      offered.action!.run();
    });
    expect(await screen.findByText("Homebrew is busy.")).toBeInTheDocument();
    expect(api.startCodexUserUpdate).toHaveBeenCalledOnce();
  });
});

it("stays silent and skips local Codex reads in a federation viewer window", async () => {
  await inFederationViewer(async () => {
    const { api } = userUpdateApi();
    const updates = mount({ desktopApi: api, snapshot: snapshot(advisory()) });
    await act(async () => undefined);
    expect(api.readCodexUserUpdate).not.toHaveBeenCalled();
    expect(api.onCodexUserUpdate).not.toHaveBeenCalled();
    expect(api.readManagedRuntimeProgress).not.toHaveBeenCalled();
    expect(api.onManagedRuntimeProgress).not.toHaveBeenCalled();
    expect(updates.store.getView().rows).toEqual([]);
  });
});
