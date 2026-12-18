import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexUserUpdateState } from "../../../../../shared/codex-user-update";
import { CodexUpdatePill } from "../CodexUpdatePill";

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

function setup(initial: CodexUserUpdateState) {
  let push: ((state: CodexUserUpdateState) => void) | undefined;
  const api = {
    copyText: vi.fn(async () => undefined),
    readCodexUserUpdate: vi.fn(async () => initial),
    startCodexUserUpdate: vi.fn(async (): Promise<CodexUserUpdateState> => ({
      ...initial,
      run: {
        id: 1,
        phase: "updating",
        installer: "homebrew",
        fromVersion: "0.172.0",
        targetVersion: "0.173.0",
        startedAt: 1,
        updatedAt: 1,
      },
    })),
    onCodexUserUpdate: vi.fn((callback: (state: CodexUserUpdateState) => void) => {
      push = callback;
      return () => undefined;
    }),
  };
  render(<CodexUpdatePill desktopApi={api} />);
  return { api, push: (state: CodexUserUpdateState) => act(() => push?.(state)) };
}

afterEach(cleanup);

describe("CodexUpdatePill", () => {
  it("runs the update from the sidebar and shows its progress", async () => {
    const { api } = setup(OFFER);
    expect(await screen.findByText("Codex 0.173.0 available")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    expect(await screen.findByText("Updating Codex")).toBeInTheDocument();
    expect(api.startCodexUserUpdate).toHaveBeenCalledExactlyOnceWith(OFFER.offerId);
    expect(screen.getByTestId("codex-update-strip")).toBeInTheDocument();
    expect(screen.getByText("Installing with Homebrew…")).toBeInTheDocument();
    // The Dismiss row is held, hidden, until the run has an outcome.
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByTestId("codex-update-pill")).toHaveAttribute("aria-busy", "true");
  });

  it("switches to the progress strip on the click, before main answers", async () => {
    const { api } = setup(OFFER);
    api.startCodexUserUpdate.mockImplementationOnce(() => new Promise<CodexUserUpdateState>(() => undefined));
    await screen.findByText("Codex 0.173.0 available");
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    expect(screen.getByTestId("codex-update-strip")).toBeInTheDocument();
    expect(screen.getByText("Updating Codex")).toBeInTheDocument();
    expect(screen.getByText("0.173.0")).toBeInTheDocument();
  });

  it("offers Try again on a failed run, with Dismiss last", async () => {
    const { push } = setup(OFFER);
    await screen.findByText("Codex 0.173.0 available");
    push({
      ...OFFER,
      run: {
        id: 1,
        phase: "failed",
        failedPhase: "updating",
        installer: "homebrew",
        fromVersion: "0.172.0",
        targetVersion: "0.173.0",
        error: "The update exited with code 1.",
        startedAt: 1,
        updatedAt: 2,
      },
    });
    expect(screen.getByText("Codex update failed")).toBeInTheDocument();
    expect(screen.getByText("The update exited with code 1.")).toBeInTheDocument();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Try again", "Dismiss"]);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    // Dismissing the result also retires the offer for the release it went after.
    expect(screen.queryByTestId("codex-update-pill")).not.toBeInTheDocument();
  });

  it("stays dismissed for the same release", async () => {
    const { push } = setup(OFFER);
    await screen.findByText("Codex 0.173.0 available");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss Codex update" }));
    expect(screen.queryByTestId("codex-update-pill")).not.toBeInTheDocument();
    push({ ...OFFER });
    expect(screen.queryByTestId("codex-update-pill")).not.toBeInTheDocument();
  });

  it("shows a start failure in place", async () => {
    const { api } = setup(OFFER);
    api.startCodexUserUpdate.mockRejectedValueOnce(new Error("PwrAgent could not find the tool that installed this Codex."));
    await screen.findByText("Codex 0.173.0 available");
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    expect(await screen.findByText("PwrAgent could not find the tool that installed this Codex.")).toBeInTheDocument();
  });

  it("drops a start failure once main sends a newer state", async () => {
    const { api, push } = setup(OFFER);
    api.startCodexUserUpdate.mockRejectedValueOnce(new Error("PwrAgent could not find the tool that installed this Codex."));
    await screen.findByText("Codex 0.173.0 available");
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    await screen.findByText("PwrAgent could not find the tool that installed this Codex.");
    push({ offer: { ...OFFER.offer!, latestVersion: "0.174.0" } });
    expect(screen.queryByText("PwrAgent could not find the tool that installed this Codex.")).not.toBeInTheDocument();
    expect(screen.getByText("You have 0.172.0. Updates with Homebrew.")).toBeInTheDocument();
  });

  it("renders nothing and skips local Codex update reads in a federation viewer window", async () => {
    const win = window as typeof window & {
      __pwragentFederationTarget?: { scope: "remote"; instanceId: string };
    };
    win.__pwragentFederationTarget = { scope: "remote", instanceId: "pwr_m4_mini" };
    try {
      const { api } = setup(OFFER);
      await act(async () => {});
      expect(api.readCodexUserUpdate).not.toHaveBeenCalled();
      expect(api.onCodexUserUpdate).not.toHaveBeenCalled();
      expect(screen.queryByTestId("codex-update-pill")).not.toBeInTheDocument();
    } finally {
      delete win.__pwragentFederationTarget;
    }
  });
});
