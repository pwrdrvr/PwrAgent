// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TurnRecoveryBanner,
  formatTurnRecoveryCountdown,
  nextTurnRecoveryCountdownDelayMs,
} from "../TurnRecoveryBanner";

afterEach(() => {
  cleanup();
});

const NOW = 1_700_000_000_000;

describe("TurnRecoveryBanner", () => {
  it("renders nothing when status is undefined or idle", () => {
    const { container, rerender } = render(<TurnRecoveryBanner status={undefined} />);
    expect(container.firstChild).toBeNull();

    rerender(<TurnRecoveryBanner status={{ threadId: "t1", phase: "idle" }} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders armed transient-error banner with live countdown, attempt count, Retry now, and Cancel", async () => {
    const onAction = vi.fn().mockResolvedValue(undefined);
    render(
      <TurnRecoveryBanner
        canControl
        now={() => NOW}
        status={{
          threadId: "t1",
          phase: "armed",
          mode: "transient-error",
          attempt: 2,
          maxAttempts: 4,
          scheduledAt: NOW + 4_000,
          reason: "Temporary provider error (HTTP 503)",
        }}
        onAction={onAction}
      />,
    );

    expect(screen.getByTestId("turn-recovery-banner")).toBeTruthy();
    expect(screen.getByTestId("turn-recovery-countdown").textContent).toBe("4s");
    expect(screen.getByText(/Attempt 2 of 4/)).toBeTruthy();
    expect(screen.queryByTestId("turn-recovery-opt-in")).toBeNull();

    fireEvent.click(screen.getByTestId("turn-recovery-retry-now"));
    await waitFor(() => expect(onAction).toHaveBeenCalledWith("retry-now"));

    fireEvent.click(screen.getByTestId("turn-recovery-cancel"));
    await waitFor(() => expect(onAction).toHaveBeenCalledWith("cancel"));
  });

  it("renders offered rate-limit banner with Auto-continue opt-in switch and toggles arm/disarm", async () => {
    const onAction = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <TurnRecoveryBanner
        canControl
        now={() => NOW}
        status={{
          threadId: "t1",
          phase: "offered",
          mode: "rate-limit",
          attempt: 1,
          maxAttempts: 3,
          resetAt: NOW + 872_000,
          scheduledAt: NOW + 887_000,
        }}
        onAction={onAction}
      />,
    );

    const optIn = screen.getByTestId("turn-recovery-opt-in");
    expect(optIn.getAttribute("role")).toBe("switch");
    expect(optIn.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("turn-recovery-countdown").textContent).toBe("14m 32s");
    expect(screen.getByTestId("turn-recovery-cancel").textContent).toBe("Dismiss");

    fireEvent.click(optIn);
    await waitFor(() => expect(onAction).toHaveBeenCalledWith("arm"));

    rerender(
      <TurnRecoveryBanner
        canControl
        now={() => NOW}
        status={{
          threadId: "t1",
          phase: "armed",
          mode: "rate-limit",
          attempt: 1,
          maxAttempts: 3,
          resetAt: NOW + 872_000,
          scheduledAt: NOW + 887_000,
        }}
        onAction={onAction}
      />,
    );

    const armedToggle = screen.getByTestId("turn-recovery-opt-in");
    expect(armedToggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("turn-recovery-cancel").textContent).toBe("Cancel");

    fireEvent.click(armedToggle);
    await waitFor(() => expect(onAction).toHaveBeenCalledWith("disarm"));
  });

  it("renders exhausted state with manual Retry now and Dismiss", () => {
    render(
      <TurnRecoveryBanner
        canControl
        now={() => NOW}
        status={{
          threadId: "t1",
          phase: "exhausted",
          mode: "transient-error",
          attempt: 4,
          maxAttempts: 4,
          reason: "Temporary provider or connection error",
        }}
        onAction={vi.fn()}
      />,
    );

    expect(screen.getByText("Auto-retry stopped after 4 attempts")).toBeTruthy();
    expect(screen.getByTestId("turn-recovery-retry-now")).toBeTruthy();
    expect(screen.getByTestId("turn-recovery-cancel").textContent).toBe("Dismiss");
  });

  it("hides mutation controls for read-only federated viewers", () => {
    render(
      <TurnRecoveryBanner
        canControl={false}
        now={() => NOW}
        status={{
          threadId: "t1",
          phase: "armed",
          mode: "rate-limit",
          attempt: 1,
          maxAttempts: 3,
          resetAt: NOW + 60_000,
          scheduledAt: NOW + 75_000,
        }}
      />,
    );

    expect(screen.getByTestId("turn-recovery-banner")).toBeTruthy();
    expect(screen.getByText(/View only/)).toBeTruthy();
    expect(screen.queryByTestId("turn-recovery-retry-now")).toBeNull();
    expect(screen.queryByTestId("turn-recovery-cancel")).toBeNull();
    expect(screen.queryByTestId("turn-recovery-opt-in")).toBeNull();
  });

  it("formats countdown durations cleanly", () => {
    expect(formatTurnRecoveryCountdown(0)).toBe("0s");
    expect(formatTurnRecoveryCountdown(4_200)).toBe("5s");
    expect(formatTurnRecoveryCountdown(872_000)).toBe("14m 32s");
    expect(formatTurnRecoveryCountdown(3_900_000)).toBe("1h 05m");
    expect(formatTurnRecoveryCountdown(7_200_000)).toBe("2h");
  });

  it("keeps actionError visible when Retry now rejects across a dispatching -> armed status bounce", async () => {
    let rejectAction!: (error: Error) => void;
    const onAction = vi.fn().mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectAction = reject;
        }),
    );

    const armedStatus = {
      threadId: "t1",
      phase: "armed" as const,
      mode: "rate-limit" as const,
      attempt: 1,
      maxAttempts: 3,
      resetAt: NOW + 60_000,
      scheduledAt: NOW + 75_000,
    };

    const { rerender } = render(
      <TurnRecoveryBanner canControl now={() => NOW} status={armedStatus} onAction={onAction} />,
    );

    fireEvent.click(screen.getByTestId("turn-recovery-retry-now"));
    // Main broadcasts dispatching while the IPC request is in flight.
    rerender(
      <TurnRecoveryBanner
        canControl
        now={() => NOW}
        status={{ ...armedStatus, phase: "dispatching" }}
        onAction={onAction}
      />,
    );

    // IPC rejects first, then the restored armed broadcast lands right after.
    rejectAction(new Error("Model unavailable"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe("Model unavailable");
    });

    rerender(
      <TurnRecoveryBanner
        canControl
        now={() => NOW}
        status={{ ...armedStatus, scheduledAt: NOW + 80_000 }}
        onAction={onAction}
      />,
    );
    expect(screen.getByRole("alert").textContent).toBe("Model unavailable");
  });

  it("stops countdown timers at 0s and ticks on minute boundaries above 1 hour", () => {
    expect(nextTurnRecoveryCountdownDelayMs(0)).toBeUndefined();
    expect(nextTurnRecoveryCountdownDelayMs(-5_000)).toBeUndefined();
    expect(nextTurnRecoveryCountdownDelayMs(45_000)).toBe(1_000);
    expect(nextTurnRecoveryCountdownDelayMs(3_600_000)).toBe(1_000);
    expect(nextTurnRecoveryCountdownDelayMs(7_200_000)).toBe(60_000);
    expect(nextTurnRecoveryCountdownDelayMs(3_615_000)).toBe(15_000);

    vi.useFakeTimers();
    try {
      let currentNow = NOW;
      render(
        <TurnRecoveryBanner
          canControl
          now={() => currentNow}
          status={{
            threadId: "t-expiry",
            phase: "offered",
            mode: "rate-limit",
            attempt: 1,
            maxAttempts: 3,
            resetAt: NOW + 2_000,
          }}
          onAction={vi.fn()}
        />,
      );
      expect(vi.getTimerCount()).toBe(1);

      currentNow = NOW + 2_000;
      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
