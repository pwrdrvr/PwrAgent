import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AppUpdateCheckResult,
  AppUpdateInstallProgress,
  AppUpdateStatus,
} from "../../../../../shared/app-metadata";
import type { DesktopApi } from "../../../lib/desktop-api";
import type { AppNoticeToastNotice } from "../../notifications/AppNoticeToast";
import { AppUpdateBanner, updateCheckOutcomeNotice } from "../AppUpdateBanner";
import { createUpdatesStore } from "../updates-store";
import { UpdatesTray } from "../UpdatesTray";

afterEach(() => {
  cleanup();
});

/** The banner and the tray, which between them hold the one offer. */
function Surfaces(props: Omit<Parameters<typeof AppUpdateBanner>[0], "updates">) {
  const [updates] = useState(createUpdatesStore);
  return (
    <>
      <div data-testid="card"><AppUpdateBanner {...props} updates={updates} /></div>
      <UpdatesTray store={updates} />
    </>
  );
}

/** Mounts with a download that Help -> Check for Updates found, on its card. */
async function renderCard(desktopApi: DesktopApi, version = "1.6.17") {
  let emitResult: ((result: AppUpdateCheckResult) => void) | undefined;
  render(<Surfaces desktopApi={{
    ...desktopApi,
    onAppUpdateCheckResult: (callback) => {
      emitResult = callback;
      return vi.fn();
    },
  }} />);
  act(() => {
    emitResult?.({ status: "checking" });
    emitResult?.({ status: "downloaded", version });
  });
  await screen.findByText(`Restart to update to v${version}.`);
}

function renderBanner(initialStatus: AppUpdateStatus) {
  let listener: ((status: AppUpdateStatus) => void) | undefined;
  let resultListener: ((result: AppUpdateCheckResult) => void) | undefined;
  const notices: AppNoticeToastNotice[] = [];
  const dismissed: string[] = [];
  const desktopApi = {
    readAppUpdateStatus: vi.fn(async () => initialStatus),
    onAppUpdateStatus: vi.fn((callback: (status: AppUpdateStatus) => void) => {
      listener = callback;
      return vi.fn();
    }),
    onAppUpdateCheckResult: vi.fn(
      (callback: (result: AppUpdateCheckResult) => void) => {
        resultListener = callback;
        return vi.fn();
      },
    ),
    cancelAppUpdateDownload: vi.fn(async () => ({ canceled: true })),
    installAppUpdate: vi.fn(async () => ({ status: "restarting" as const })),
  } satisfies DesktopApi;

  render(
    <Surfaces
      desktopApi={desktopApi}
      showNotice={(notice) => notices.push(notice)}
      dismissNotice={(id) => dismissed.push(id)}
    />,
  );
  return {
    desktopApi,
    notices,
    dismissed,
    emit: (status: AppUpdateStatus) => listener?.(status),
    emitResult: (result: AppUpdateCheckResult) => resultListener?.(result),
  };
}

function progressBar(): HTMLElement | null {
  return document.querySelector("[role='progressbar']");
}

/** The status line the strip shows, not the invisible lines that hold its height. */
function visibleStatusLine(): string | null | undefined {
  return document.querySelector(
    ".app-update-banner--progress .progress-strip__status > :not(.progress-strip__reserve)",
  )?.textContent;
}

describe("AppUpdateBanner", () => {
  it("keeps Linux fallback instructions visible and copies only the runnable command", () => {
    const manualUpdate = {
      description: "Close PwrAgent and run this in a terminal.",
      command: "curl -fL -o PwrAgent.deb https://example.test/PwrAgent.deb && sudo apt install ./PwrAgent.deb",
    };
    const notice = updateCheckOutcomeNotice({ status: "error", message: "offline", manualUpdate });
    expect(notice.autoDismiss).toBe(false);
    expect(notice.detail).toBe(manualUpdate.description);
    expect(notice.facts).toEqual([{ label: "Command", value: manualUpdate.command }]);
    expect(notice.copyText).toBe(manualUpdate.command);
  });

  it("names a downgrade as a channel switch rather than an update", async () => {
    const { emitResult } = renderBanner({ status: "idle" });
    await act(async () => undefined);
    act(() => {
      emitResult({ status: "checking" });
      emitResult({ status: "downloaded", version: "1.0.2", direction: "downgrade" });
    });

    expect(screen.getByText("Restart to switch to v1.0.2.")).toBeInTheDocument();
    expect(screen.getByText("Switch ready")).toBeInTheDocument();
    expect(screen.queryByText(/Restart to update/)).not.toBeInTheDocument();
  });

  it("stays hidden before the update is ready to install", async () => {
    const { desktopApi, emit } = renderBanner({ status: "idle" });

    await waitFor(() => {
      expect(desktopApi.onAppUpdateStatus).toHaveBeenCalledTimes(1);
    });
    act(() => {
      emit({ status: "available", version: "1.2.3" });
    });

    expect(screen.queryByText(/Restart to update/)).not.toBeInTheDocument();
  });

  it("calls the restart install IPC action", async () => {
    const { desktopApi, emitResult } = renderBanner({ status: "idle" });
    await act(async () => undefined);
    act(() => {
      emitResult({ status: "checking" });
      emitResult({ status: "downloaded", version: "1.2.3" });
    });

    fireEvent.click(screen.getByRole("button", { name: "Restart" }));

    await waitFor(() => {
      expect(desktopApi.installAppUpdate).toHaveBeenCalledTimes(1);
    });
  });

  it("says who holds the package lock while a Linux install waits, and cancels without an error", async () => {
    let progressListener: ((progress: AppUpdateInstallProgress | null) => void) | undefined;
    let finishInstall!: (result: { status: "error"; message: string; canceled: true }) => void;
    const desktopApi = {
      readAppUpdateStatus: vi.fn(async (): Promise<AppUpdateStatus> => ({ status: "downloaded", version: "1.6.17" })),
      onAppUpdateStatus: vi.fn(() => vi.fn()),
      onAppUpdateCheckResult: vi.fn(() => vi.fn()),
      onAppUpdateInstallProgress: vi.fn((callback: (progress: AppUpdateInstallProgress | null) => void) => {
        progressListener = callback;
        return vi.fn();
      }),
      cancelAppUpdateInstall: vi.fn(async () => {
        finishInstall({ status: "error", message: "Update installation canceled.", canceled: true });
        return true;
      }),
      installAppUpdate: vi.fn(() => new Promise<{ status: "error"; message: string; canceled: true }>((resolve) => { finishInstall = resolve; })),
    } satisfies DesktopApi;
    await renderCard(desktopApi);

    fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    await waitFor(() => expect(desktopApi.installAppUpdate).toHaveBeenCalledOnce());
    act(() => {
      progressListener?.({
        version: "1.6.17",
        phase: "waiting-for-package-manager",
        lockHolder: "Ubuntu's automatic updates (unattended-upgrades, process 1243062)",
        cancelable: true,
      });
    });
    expect(screen.getByText(
      "Waiting for Ubuntu's automatic updates (unattended-upgrades, process 1243062) to finish before installing v1.6.17.",
    )).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Waiting..." })).toBeDisabled();
    // The way out holds the last slot while nothing has been authorized.
    const buttons = screen.getAllByRole("button");
    expect(buttons.at(-1)).toHaveTextContent("Cancel");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled());
    expect(screen.queryByText("Update installation canceled.")).not.toBeInTheDocument();
    expect(screen.queryByText(/Waiting for Ubuntu/)).not.toBeInTheDocument();
  });

  it("says an installed update needs a restart when the operator kept running work", async () => {
    const desktopApi = {
      readAppUpdateStatus: vi.fn(async (): Promise<AppUpdateStatus> => ({ status: "downloaded", version: "1.6.17" })),
      onAppUpdateStatus: vi.fn(() => vi.fn()),
      onAppUpdateCheckResult: vi.fn(() => vi.fn()),
      onAppUpdateInstallProgress: vi.fn(() => vi.fn()),
      installAppUpdate: vi.fn(async () => ({
        status: "error" as const,
        message: "v1.6.17 is installed. Restart PwrAgent to finish updating.",
        canceled: true as const,
        installed: true as const,
      })),
    } satisfies DesktopApi;
    await renderCard(desktopApi);

    fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    const note = await screen.findByText("v1.6.17 is installed. Restart PwrAgent to finish updating.");
    // A note beside the Restart that finishes the job, not an error.
    expect(note).toHaveClass("app-update-banner__detail");
    expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
  });

  // Rule: a window that mounts mid-install shows the install's current
  // phase, and an install event newer than that read wins over it.
  it.each([
    { eventBeforeRead: false, expected: "waiting" },
    { eventBeforeRead: true, expected: "restart" },
  ])("picks up an install already running when it mounts: %o", async ({ eventBeforeRead, expected }) => {
    let progressListener: ((progress: AppUpdateInstallProgress | null) => void) | undefined;
    let resolveRead!: (progress: AppUpdateInstallProgress | null) => void;
    const desktopApi = {
      readAppUpdateStatus: vi.fn(async (): Promise<AppUpdateStatus> => ({ status: "downloaded", version: "1.6.17" })),
      onAppUpdateStatus: vi.fn(() => vi.fn()),
      onAppUpdateInstallProgress: vi.fn((callback: (progress: AppUpdateInstallProgress | null) => void) => {
        progressListener = callback;
        return vi.fn();
      }),
      readAppUpdateInstallProgress: vi.fn(async () => await new Promise<AppUpdateInstallProgress | null>((resolve) => {
        resolveRead = resolve;
      })),
      installAppUpdate: vi.fn(async () => ({ status: "restarting" as const })),
    } satisfies DesktopApi;
    await renderCard(desktopApi);
    if (eventBeforeRead) act(() => progressListener?.(null));
    await act(async () => {
      resolveRead({ version: "1.6.17", phase: "waiting-for-package-manager", lockHolder: "Ubuntu's automatic updates", cancelable: true });
    });
    if (expected === "waiting") {
      expect(screen.getByText("Waiting for Ubuntu's automatic updates to finish before installing v1.6.17.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Waiting..." })).toBeDisabled();
    } else {
      expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
    }
  });

  it("explains an install another surface started", async () => {
    let progressListener: ((progress: AppUpdateInstallProgress | null) => void) | undefined;
    const desktopApi = {
      readAppUpdateStatus: vi.fn(async (): Promise<AppUpdateStatus> => ({ status: "downloaded", version: "1.6.17" })),
      onAppUpdateStatus: vi.fn(() => vi.fn()),
      onAppUpdateInstallProgress: vi.fn((callback: (progress: AppUpdateInstallProgress | null) => void) => {
        progressListener = callback;
        return vi.fn();
      }),
      installAppUpdate: vi.fn(async () => ({ status: "restarting" as const })),
    } satisfies DesktopApi;
    await renderCard(desktopApi);

    act(() => {
      progressListener?.({ version: "1.6.17", phase: "authorizing", cancelable: false });
    });
    expect(screen.getByText("Approve the administrator prompt to install v1.6.17.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Authorizing..." })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Dismiss update notification" })).toBeDisabled();

    act(() => {
      progressListener?.(null);
    });
    expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
    expect(desktopApi.installAppUpdate).not.toHaveBeenCalled();
  });

  it("reports a menu check live, without a notice to run out a countdown", async () => {
    const { desktopApi, notices, emitResult } = renderBanner({ status: "idle" });

    await waitFor(() => {
      expect(desktopApi.onAppUpdateCheckResult).toHaveBeenCalledTimes(1);
    });
    act(() => {
      emitResult({ status: "checking" });
    });

    // The live card, NOT a transient notice: the check has no fixed duration,
    // so nothing may drain toward a dismissal while it is still working.
    expect(screen.getByText("Checking for updates")).toBeInTheDocument();
    expect(notices).toHaveLength(0);
    // Indeterminate while the release read is out.
    expect(progressBar()?.getAttribute("aria-valuenow")).toBe(null);
    // And no Cancel yet: there is no download to stop.
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("follows the download with a meter and a way out", async () => {
    const { desktopApi, notices, emit, emitResult } = renderBanner({
      status: "idle",
    });

    await waitFor(() => {
      expect(desktopApi.onAppUpdateCheckResult).toHaveBeenCalledTimes(1);
    });
    act(() => {
      emitResult({ status: "checking" });
    });
    act(() => {
      emit({ status: "available", version: "1.0.0" });
    });
    expect(visibleStatusLine()).toBe("Starting the download…");
    expect(screen.getByText("v1.0.0")).toBeInTheDocument();
    // Cancel is live from `available`, before any byte moves — which is why
    // main registers its cancelable download at that same moment.
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();

    act(() => {
      emit({
        status: "downloading",
        version: "1.0.0",
        percent: 42,
        transferred: 50_000_000,
        total: 118_000_000,
        bytesPerSecond: 3_300_000,
      });
    });

    expect(visibleStatusLine()).toBe("48 MB of 113 MB · 3.1 MB/s · about 21 s left");
    expect(progressBar()?.getAttribute("aria-valuenow")).toBe("42");
    // Still nothing in the notice stack to expire.
    expect(notices).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(desktopApi.cancelAppUpdateDownload).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("button", { name: "Canceling..." })).toBeDisabled();
  });

  it("hands a canceled download to the notice stack as an answer, not a failure", async () => {
    const { desktopApi, notices, emit, emitResult } = renderBanner({
      status: "idle",
    });

    await waitFor(() => {
      expect(desktopApi.onAppUpdateCheckResult).toHaveBeenCalledTimes(1);
    });
    act(() => {
      emitResult({ status: "checking" });
    });
    act(() => {
      emit({ status: "downloading", version: "1.0.0", percent: 42 });
    });
    // The check already returned `available`; the cancel lands on the status
    // channel, which is the only one still talking.
    act(() => {
      emit({ status: "canceled", version: "1.0.0" });
    });

    expect(screen.queryByText("Downloading update")).toBeNull();
    expect(notices).toHaveLength(1);
    expect(notices[0]?.title).toBe("Download canceled");
    expect(notices[0]?.tone).toBe("neutral");
    // Nothing was downloaded, so nothing is offered to restart into.
    expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
  });

  it("keeps the live card up across the check returning available", async () => {
    // PwrAgent's check resolves at `available` and lets the updater's events
    // carry the download. Treating that as an outcome would take the card
    // down for the whole download it just started.
    const { desktopApi, notices, emit, emitResult } = renderBanner({
      status: "idle",
    });

    await waitFor(() => {
      expect(desktopApi.onAppUpdateCheckResult).toHaveBeenCalledTimes(1);
    });
    act(() => {
      emitResult({ status: "checking" });
    });
    act(() => {
      emit({ status: "available", version: "1.0.0" });
    });
    act(() => {
      emitResult({ status: "available", version: "1.0.0" });
    });
    act(() => {
      emit({ status: "downloading", version: "1.0.0", percent: 30 });
    });

    expect(screen.getByText("Downloading update")).toBeInTheDocument();
    expect(notices).toHaveLength(0);
  });

  it("stays silent while a background check downloads", async () => {
    const { desktopApi, notices, emit } = renderBanner({ status: "idle" });

    await waitFor(() => {
      expect(desktopApi.onAppUpdateStatus).toHaveBeenCalledTimes(1);
    });
    // No check result — nobody asked, so nothing may appear until there is
    // something to act on.
    act(() => {
      emit({ status: "checking" });
    });
    act(() => {
      emit({ status: "downloading", version: "1.0.0", percent: 30 });
    });

    expect(screen.queryByText("Downloading update")).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(notices).toHaveLength(0);
  });

  it("picks the live card up mid-download when a check joins one", async () => {
    // Help -> Check for Updates while a background download is already running
    // joins it in main, so the `checking` tick arrives after the status has
    // moved on. Rewinding the card there would report a finished step.
    const { desktopApi, emitResult } = renderBanner({
      status: "downloading",
      version: "1.0.0",
      percent: 70,
    });

    await waitFor(() => {
      expect(desktopApi.onAppUpdateCheckResult).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(desktopApi.readAppUpdateStatus).toHaveBeenCalledTimes(1);
    });
    act(() => {
      emitResult({ status: "checking" });
    });

    expect(await screen.findByText("Downloading update")).toBeInTheDocument();
    expect(visibleStatusLine()).toBe("70% downloaded");
    expect(progressBar()?.getAttribute("aria-valuenow")).toBe("70");
    expect(screen.queryByText("Checking for updates")).toBeNull();
  });

  it("drops the live card the moment the download is ready to install", async () => {
    const { desktopApi, notices, emit, emitResult } = renderBanner({
      status: "idle",
    });

    await waitFor(() => {
      expect(desktopApi.onAppUpdateCheckResult).toHaveBeenCalledTimes(1);
    });
    act(() => {
      emitResult({ status: "checking" });
    });
    act(() => {
      emit({ status: "downloading", version: "1.0.0", percent: 99 });
    });
    expect(screen.getByText("Downloading update")).toBeInTheDocument();

    act(() => {
      emit({ status: "downloaded", version: "1.0.0" });
    });

    expect(screen.queryByText("Downloading update")).toBeNull();
    expect(screen.getByText("Restart to update to v1.0.0.")).toBeInTheDocument();
    // The sticky card carries this outcome, so a notice repeating it would
    // say the same thing twice.
    expect(notices).toHaveLength(0);
  });

  it("puts Dismiss in the slot Cancel held when the offer replaces the live card", async () => {
    // The stack is bottom-anchored, so the live card's action row and the
    // offer's cover the same pixels, and a click aimed at Cancel as the
    // download finishes lands on whatever took its place. That has to be
    // Dismiss, never Restart. This pins the order; app.css's trailing
    // button group places it, and update-check.spec.ts measures the result.
    const { desktopApi, emit, emitResult } = renderBanner({ status: "idle" });
    const actionLabels = () =>
      Array.from(
        document.querySelectorAll(".app-update-banner__actions button"),
        (button) => button.getAttribute("aria-label") ?? button.textContent,
      );

    await waitFor(() => {
      expect(desktopApi.onAppUpdateCheckResult).toHaveBeenCalledTimes(1);
    });
    act(() => {
      emitResult({ status: "checking" });
    });
    act(() => {
      emit({ status: "downloading", version: "1.0.0", percent: 99 });
    });
    expect(actionLabels()).toEqual(["Release notes", "Cancel"]);

    act(() => {
      emit({ status: "downloaded", version: "1.0.0" });
    });
    expect(actionLabels()).toEqual([
      "Release notes",
      "Restart",
      "Dismiss update notification",
    ]);
  });

  it("hands a failed check to the notice stack and takes the card down", async () => {
    const { desktopApi, notices, emitResult } = renderBanner({ status: "idle" });

    await waitFor(() => {
      expect(desktopApi.onAppUpdateCheckResult).toHaveBeenCalledTimes(1);
    });
    act(() => {
      emitResult({ status: "checking" });
    });
    act(() => {
      emitResult({
        status: "error",
        message: "GitHub releases request failed with 404",
      });
    });

    expect(screen.queryByText("Checking for updates")).toBeNull();
    expect(notices).toHaveLength(1);
    expect(notices[0]?.title).toBe("Update check failed");
    expect(notices[0]?.tone).toBe("error");
  });

  it("takes down the previous answer when the operator asks again", async () => {
    const { desktopApi, notices, dismissed, emitResult } = renderBanner({
      status: "idle",
    });

    await waitFor(() => {
      expect(desktopApi.onAppUpdateCheckResult).toHaveBeenCalledTimes(1);
    });
    act(() => {
      emitResult({ status: "checking" });
    });
    act(() => {
      emitResult({ status: "no-update", version: "0.8.0" });
    });
    expect(notices[0]?.title).toBe("PwrAgent is up to date");

    act(() => {
      emitResult({ status: "checking" });
    });

    // Otherwise the stale answer sits beside the card reporting the new check.
    expect(dismissed).toEqual([notices[0]?.id]);
  });

  it("brings a dismissed offer back when the operator checks again", async () => {
    const { desktopApi, emit, emitResult } = renderBanner({ status: "idle" });

    await waitFor(() => {
      expect(desktopApi.onAppUpdateStatus).toHaveBeenCalledTimes(1);
    });
    act(() => {
      emit({ status: "downloaded", version: "1.2.3" });
    });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss PwrAgent update" }));
    expect(screen.queryByTestId("updates-tray")).toBeNull();

    // Asking again is asking to see the answer again.
    act(() => {
      emitResult({ status: "checking" });
    });
    act(() => {
      emit({ status: "downloaded", version: "1.2.3" });
    });

    expect(screen.getByText("Restart to update to v1.2.3.")).toBeInTheDocument();
    expect(screen.queryByTestId("updates-tray")).toBeNull();
  });

  it("keeps the standing offer when the operator checks again", async () => {
    // A check that joins an already-downloaded update must not tear the
    // Restart card down: main answers `downloaded` straight away and never
    // re-broadcasts the status, so anything the renderer overwrites here is
    // gone until the window reloads.
    const { desktopApi, emit, emitResult } = renderBanner({ status: "idle" });

    await waitFor(() => {
      expect(desktopApi.onAppUpdateCheckResult).toHaveBeenCalledTimes(1);
    });
    act(() => {
      emit({ status: "downloaded", version: "1.2.3" });
    });
    expect(screen.getByText("PwrAgent 1.2.3 ready")).toBeInTheDocument();

    // The check moves the offer from the tray to the card it answers on.
    act(() => {
      emitResult({ status: "checking" });
    });
    expect(screen.getByText("Restart to update to v1.2.3.")).toBeInTheDocument();
    expect(screen.queryByTestId("updates-tray")).toBeNull();

    act(() => {
      emitResult({ status: "downloaded", version: "1.2.3" });
    });

    expect(screen.getByText("Restart to update to v1.2.3.")).toBeInTheDocument();
  });

  it("does not let a stale initial read hide a newer downloaded event", async () => {
    let listener: ((status: AppUpdateStatus) => void) | undefined;
    let resolveInitialStatus:
      | ((status: AppUpdateStatus) => void)
      | undefined;
    const initialStatus = new Promise<AppUpdateStatus>((resolve) => {
      resolveInitialStatus = resolve;
    });
    const desktopApi = {
      readAppUpdateStatus: vi.fn(async () => await initialStatus),
      onAppUpdateStatus: vi.fn((callback: (status: AppUpdateStatus) => void) => {
        listener = callback;
        return vi.fn();
      }),
      installAppUpdate: vi.fn(async () => ({ status: "restarting" as const })),
    } satisfies DesktopApi;

    render(<Surfaces desktopApi={desktopApi} />);
    await waitFor(() => {
      expect(desktopApi.onAppUpdateStatus).toHaveBeenCalledTimes(1);
    });

    act(() => {
      listener?.({ status: "downloaded", version: "1.2.3" });
    });
    expect(await screen.findByText("PwrAgent 1.2.3 ready")).toBeInTheDocument();

    await act(async () => {
      resolveInitialStatus?.({ status: "available", version: "1.2.3" });
    });

    expect(screen.getByText("PwrAgent 1.2.3 ready")).toBeInTheDocument();
  });
});

describe("who owns a downloaded PwrAgent update", () => {
  const card = () => screen.getByTestId("card");
  const tray = () => screen.queryByTestId("updates-tray");
  const homes = () => [
    card().childElementCount > 0 ? "card" : undefined,
    tray() ? "tray" : undefined,
  ].filter(Boolean);

  async function mounted(initial: AppUpdateStatus = { status: "idle" }) {
    const banner = renderBanner(initial);
    await waitFor(() => expect(banner.desktopApi.onAppUpdateCheckResult).toHaveBeenCalledOnce());
    return banner;
  }

  it("puts a background find in the tray, and never raises a card for it", async () => {
    const { desktopApi, notices } = await mounted({ status: "downloaded", version: "1.2.3" });
    expect(await screen.findByText("PwrAgent 1.2.3 ready")).toBeInTheDocument();
    expect(homes()).toEqual(["tray"]);
    expect(notices).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Restart to update PwrAgent to 1.2.3" }));
    await waitFor(() => expect(desktopApi.installAppUpdate).toHaveBeenCalledOnce());
    expect(screen.getByRole("button", { name: /^Restarting/u })).toBeDisabled();
  });

  it("gives the offer to exactly one surface through every hand-over", async () => {
    const { emit, emitResult } = await mounted();
    act(() => emit({ status: "downloaded", version: "1.2.3" }));
    expect(homes()).toEqual(["tray"]);
    // Asked from the menu: the answer is on the card they are watching.
    act(() => emitResult({ status: "checking" }));
    expect(homes()).toEqual(["card"]);
    act(() => emitResult({ status: "downloaded", version: "1.2.3" }));
    expect(homes()).toEqual(["card"]);
    // Putting the card away does not make the tray ask the same thing.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss update notification" }));
    expect(homes()).toEqual([]);
    act(() => emit({ status: "downloaded", version: "1.2.3" }));
    expect(homes()).toEqual([]);
    // A newer release is a new offer, and nobody asked for this one.
    act(() => emit({ status: "downloaded", version: "1.2.4" }));
    expect(homes()).toEqual(["tray"]);
  });

  it("takes the offer off the card when a background check replaces it", async () => {
    const { emit, emitResult } = await mounted();
    act(() => {
      emitResult({ status: "checking" });
      emitResult({ status: "downloaded", version: "1.2.3" });
    });
    expect(homes()).toEqual(["card"]);
    act(() => emit({ status: "downloading", version: "1.2.4", percent: 10 }));
    expect(homes()).toEqual([]);
    act(() => emit({ status: "downloaded", version: "1.2.4" }));
    expect(homes()).toEqual(["tray"]);
  });

  it("returns a later background find to the tray after a menu check that found nothing", async () => {
    const { emit, emitResult } = await mounted();
    act(() => {
      emitResult({ status: "checking" });
      emitResult({ status: "no-update", version: "1.2.2" });
    });
    act(() => emit({ status: "downloaded", version: "1.2.3" }));
    expect(homes()).toEqual(["tray"]);
  });

  it("stays dismissed from the tray for that version", async () => {
    const { emit } = await mounted({ status: "downloaded", version: "1.2.3" });
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss PwrAgent update" }));
    act(() => emit({ status: "downloaded", version: "1.2.3" }));
    expect(homes()).toEqual([]);
  });

  it("keeps a failed restart, and the command that finishes it, in the row", async () => {
    const { desktopApi, notices } = await mounted({ status: "downloaded", version: "1.2.3" });
    const command = "sudo apt install ./PwrAgent.deb";
    desktopApi.installAppUpdate.mockResolvedValueOnce({
      status: "error",
      message: "The package manager is not available.",
      manualUpdate: { description: "Run this in a terminal.", command },
    } as never);
    fireEvent.click(await screen.findByRole("button", { name: "Restart to update PwrAgent to 1.2.3" }));
    expect(await screen.findByText("The package manager is not available.")).toBeInTheDocument();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Release notes", "Copy command", "Dismiss"]);
    // A card for it would put an update back in front of an approval.
    expect(notices).toEqual([]);
    expect(homes()).toEqual(["tray"]);
  });

  it("shows a Linux install in the row, with Cancel as the last button while it can be", async () => {
    let progressListener: ((progress: AppUpdateInstallProgress | null) => void) | undefined;
    const cancelAppUpdateInstall = vi.fn(async () => true);
    render(<Surfaces desktopApi={{
      readAppUpdateStatus: async () => ({ status: "downloaded", version: "1.6.17" }),
      onAppUpdateStatus: () => vi.fn(),
      onAppUpdateInstallProgress: (callback) => {
        progressListener = callback;
        return vi.fn();
      },
      cancelAppUpdateInstall,
    }} />);
    await screen.findByText("PwrAgent 1.6.17 ready");
    act(() => progressListener?.({
      version: "1.6.17", phase: "waiting-for-package-manager", lockHolder: "Ubuntu's automatic updates", cancelable: true,
    }));
    expect(screen.getByText("Waiting for Ubuntu's automatic updates to finish before installing v1.6.17.")).toBeInTheDocument();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Release notes", "Cancel"]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cancelAppUpdateInstall).toHaveBeenCalledOnce();
    act(() => progressListener?.({ version: "1.6.17", phase: "authorizing", cancelable: false }));
    // The password prompt is the way out now, so the row offers none.
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Release notes"]);
  });
});

describe("the release page every card names a version to", () => {
  // One case per card. The composer and the control have their own tests;
  // these pin that each REAL surface wires them to the version it prints.
  const openWindow = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("open", openWindow);
  });

  afterEach(() => {
    openWindow.mockReset();
    vi.unstubAllGlobals();
  });

  it("opens the offered version's page from the sticky Restart card", async () => {
    const { emitResult } = renderBanner({ status: "idle" });
    await act(async () => undefined);
    act(() => {
      emitResult({ status: "checking" });
      emitResult({ status: "downloaded", version: "1.2.3" });
    });

    fireEvent.click(screen.getByRole("button", { name: "Release notes" }));

    expect(openWindow).toHaveBeenCalledWith(
      "https://github.com/pwrdrvr/PwrAgent/releases/tag/v1.2.3",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("opens the offered version's page from the tray's row", async () => {
    renderBanner({ status: "downloaded", version: "1.2.3" });

    fireEvent.click(await screen.findByRole("button", { name: "Release notes for PwrAgent" }));

    expect(openWindow).toHaveBeenCalledWith(
      "https://github.com/pwrdrvr/PwrAgent/releases/tag/v1.2.3",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("opens the downloading version's page from the live card", async () => {
    const { emit, emitResult } = renderBanner({ status: "idle" });

    act(() => {
      emitResult({ status: "checking" });
    });
    // `checking` names no version, so it is the one card with no link.
    expect(screen.queryByRole("button", { name: "Release notes" })).toBeNull();

    act(() => {
      emit({ status: "downloading", version: "1.1.0-beta.1", percent: 40 });
    });
    fireEvent.click(screen.getByRole("button", { name: "Release notes" }));

    expect(openWindow).toHaveBeenCalledWith(
      "https://github.com/pwrdrvr/PwrAgent/releases/tag/v1.1.0-beta.1",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("carries the page as a notice action when the check settles on a version", async () => {
    // The settled outcome leaves the component for the notice stack, which
    // renders its own buttons — so here the link is an action, not markup.
    const { emit, emitResult, notices } = renderBanner({ status: "idle" });

    act(() => {
      emitResult({ status: "checking" });
    });
    act(() => {
      emit({ status: "canceled", version: "1.2.3" });
    });

    await waitFor(() => {
      expect(notices).toHaveLength(1);
    });
    const action = notices[0]?.actions?.[0];
    expect(action?.label).toBe("Release notes");
    action?.onClick();
    expect(openWindow).toHaveBeenCalledWith(
      "https://github.com/pwrdrvr/PwrAgent/releases/tag/v1.2.3",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("offers no notice action for the outcomes that name no version", async () => {
    const { emit, emitResult, notices } = renderBanner({ status: "idle" });

    act(() => {
      emitResult({ status: "checking" });
    });
    act(() => {
      emit({ status: "error", message: "404" });
    });

    await waitFor(() => {
      expect(notices).toHaveLength(1);
    });
    expect(notices[0]?.actions).toBeUndefined();
  });
});

describe("AppUpdateBanner federation viewer isolation", () => {
  it("stays silent and renders nothing in a federation viewer window", () => {
    const win = window as typeof window & {
      __pwragentFederationTarget?: { scope: "remote"; instanceId: string };
    };
    win.__pwragentFederationTarget = { scope: "remote", instanceId: "pwr_m2_max" };
    try {
      const { desktopApi, emit, emitResult, notices } = renderBanner({
        status: "downloaded",
        version: "1.6.3",
      });

      expect(desktopApi.readAppUpdateStatus).not.toHaveBeenCalled();
      expect(desktopApi.onAppUpdateStatus).not.toHaveBeenCalled();
      expect(desktopApi.onAppUpdateCheckResult).not.toHaveBeenCalled();
      expect(screen.queryByText(/Restart to update/i)).toBeNull();

      act(() => {
        emitResult({ status: "checking" });
        emit({ status: "downloaded", version: "1.6.3" });
      });

      expect(screen.queryByText(/Restart to update/i)).toBeNull();
      expect(screen.queryByTestId("updates-tray")).toBeNull();
      expect(notices).toEqual([]);
    } finally {
      delete win.__pwragentFederationTarget;
    }
  });
});
