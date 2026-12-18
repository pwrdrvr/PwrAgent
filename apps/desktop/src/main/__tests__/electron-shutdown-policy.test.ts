import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  advanceElectronShutdownCircuit,
  assertElectronShutdownCircuitClosed,
  buildElectronShutdownSummary,
  classifyElectronClose,
  ElectronShutdownCircuitOpenError,
  executeElectronClose,
  finalizeElectronFixtureTeardown,
  memoizeElectronClose,
  recordElectronShutdownCircuit,
  resetElectronShutdownCircuit,
  SLOW_ELECTRON_CLOSE_THRESHOLD_MS,
  waitForBootstrapClose,
  type ElectronShutdownCircuitState,
  type ElectronShutdownSummary,
} from "../../../e2e/fixtures/electron-shutdown-policy";

const CLOSED_STATE: ElectronShutdownCircuitState = {
  schemaVersion: 1,
  consecutiveAbnormalCloses: 0,
  open: false,
  forceKilledInStreak: false,
};

describe("Electron shutdown policy", () => {
  it("reaps the detached child after native exit while the launcher handshake is still pending", async () => {
    vi.useFakeTimers();
    try {
      await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 400 }), async (exitAt) => {
        const startedAt = Date.now();
        const events: string[] = [];
        const result = waitForBootstrapClose({
          bootstrapExited: () => Date.now() - startedAt >= exitAt,
          waitForHandshake: () => new Promise((resolve) => {
            setTimeout(() => resolve("timeout"), 500);
          }),
          reapDetachedProfiles: async () => {
            expect(Date.now() - startedAt).toBeGreaterThanOrEqual(exitAt);
            events.push("reaped");
          },
          drainLauncher: async () => events.length === 1 ? "closed" : "timeout",
        });
        // Model a launcher whose pipes stay open until its detached child dies.
        // The probe begins while the native main process is still alive.
        await vi.advanceTimersByTimeAsync(500);
        expect(await result).toBe("closed");
        expect(events).toEqual(["reaped"]);
      }), { numRuns: 25 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("classifies slow and force-killed closes at measured boundaries", () => {
    expect(classifyElectronClose({
      elapsedMs: SLOW_ELECTRON_CLOSE_THRESHOLD_MS - 1,
      forced: false,
    })).toBe("healthy");
    expect(classifyElectronClose({
      elapsedMs: SLOW_ELECTRON_CLOSE_THRESHOLD_MS,
      forced: false,
    })).toBe("slow");
    expect(classifyElectronClose({
      elapsedMs: 0,
      forced: false,
      shutdownElapsedMs: SLOW_ELECTRON_CLOSE_THRESHOLD_MS,
    })).toBe("slow");
    expect(classifyElectronClose({ elapsedMs: 1, forced: true })).toBe(
      "force-killed",
    );
  });

  it("tolerates one abnormal close, resets on health, and trips on two consecutive closes", () => {
    const oneSlow = advanceElectronShutdownCircuit(CLOSED_STATE, "slow");
    expect(oneSlow).toEqual({
      schemaVersion: 1,
      consecutiveAbnormalCloses: 1,
      open: false,
      forceKilledInStreak: false,
    });
    expect(advanceElectronShutdownCircuit(oneSlow, "healthy")).toEqual(
      CLOSED_STATE,
    );
    const open = advanceElectronShutdownCircuit(oneSlow, "force-killed");
    expect(open).toEqual({
      schemaVersion: 1,
      consecutiveAbnormalCloses: 2,
      open: true,
      forceKilledInStreak: true,
    });
    expect(advanceElectronShutdownCircuit(open, "healthy")).toBe(open);
  });

  it("continues a seeded circuit after Playwright clears test-results", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "shutdown-circuit-"));
    const seedFile = path.join(root, "seed.json");
    const stateFile = path.join(root, "test-results", "state.json");
    try {
      writeFileSync(seedFile, JSON.stringify(
        advanceElectronShutdownCircuit(CLOSED_STATE, "slow"),
      ));
      resetElectronShutdownCircuit(stateFile, seedFile);
      expect(recordElectronShutdownCircuit({
        classification: "slow",
        enabled: true,
        stateFile,
      }).tripped).toBe(true);

      // Without a seed the run starts closed, as a local run always does.
      resetElectronShutdownCircuit(stateFile);
      expect(existsSync(stateFile)).toBe(false);

      // A missing or open seed fails setup instead of starting over.
      expect(() => resetElectronShutdownCircuit(
        stateFile,
        path.join(root, "missing.json"),
      )).toThrow(/closed circuit state/);
      writeFileSync(seedFile, JSON.stringify({
        ...CLOSED_STATE,
        consecutiveAbnormalCloses: 2,
        open: true,
      }));
      expect(() => resetElectronShutdownCircuit(stateFile, seedFile))
        .toThrow(/closed circuit state/);

      // Seeds the retry gate refuses are refused here too.
      for (const refused of [
        advanceElectronShutdownCircuit(CLOSED_STATE, "force-killed"),
        { ...CLOSED_STATE, consecutiveAbnormalCloses: 2 },
      ]) {
        writeFileSync(seedFile, JSON.stringify(refused));
        expect(() => resetElectronShutdownCircuit(stateFile, seedFile))
          .toThrow(/closed circuit state/);
      }
      expect(() => resetElectronShutdownCircuit(undefined, seedFile))
        .toThrow(/needs PWRAGENT_E2E_SHUTDOWN_CIRCUIT_STATE_FILE/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("persists the open circuit across Playwright worker replacement", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "shutdown-circuit-"));
    const stateFile = path.join(root, "state.json");
    try {
      expect(recordElectronShutdownCircuit({
        classification: "slow",
        enabled: true,
        stateFile,
      }).tripped).toBe(false);
      expect(recordElectronShutdownCircuit({
        classification: "force-killed",
        enabled: true,
        stateFile,
      })).toMatchObject({
        consecutiveAbnormalCloses: 2,
        tripped: true,
      });
      expect(() => assertElectronShutdownCircuitClosed({
        enabled: true,
        stateFile,
      })).toThrow(ElectronShutdownCircuitOpenError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("records one close result when a launch is closed repeatedly", async () => {
    let closes = 0;
    const summary = trippedSummary();
    const closeOnce = memoizeElectronClose(async () => {
      closes += 1;
      return summary;
    });

    await expect(closeOnce()).resolves.toBe(summary);
    await expect(closeOnce()).resolves.toBe(summary);
    expect(closes).toBe(1);
  });

  it("force-kills only after the bounded graceful close and then waits for reaping", async () => {
    const order: string[] = [];
    let now = 100;
    let launcherExited = false;
    const closePromise = Promise.resolve();

    const result = await executeElectronClose({
      now: () => now,
      requestQuit: async () => {
        order.push("request-quit");
      },
      startClose: () => {
        order.push("start-close");
        return closePromise;
      },
      waitForGracefulClose: async (promise) => {
        expect(promise).toBe(closePromise);
        order.push("wait-graceful");
        now = 6_100;
        return "timeout";
      },
      observeLauncherExit: () => {
        order.push("observe-launcher-exit");
        return launcherExited;
      },
      forceKillTree: async () => {
        order.push("force-kill-tree");
        launcherExited = true;
      },
      waitForPostKillClose: async () => {
        order.push("wait-post-kill-close");
        now = 6_150;
        return "closed";
      },
    });

    expect(order).toEqual([
      "request-quit",
      "start-close",
      "wait-graceful",
      "observe-launcher-exit",
      "force-kill-tree",
      "wait-post-kill-close",
    ]);
    expect(result).toMatchObject({
      elapsedMs: 6_050,
      forced: true,
      launcherExitObservedBeforeForce: false,
      forceExitOutcome: "exited",
    });
  });

  it("keeps the owning close abnormal when the launcher exits before close completes", async () => {
    let forceKillCalls = 0;
    const result = await executeElectronClose({
      now: () => 0,
      requestQuit: async () => undefined,
      startClose: () => new Promise<void>(() => undefined),
      waitForGracefulClose: async () => "timeout",
      observeLauncherExit: () => true,
      forceKillTree: async () => {
        forceKillCalls += 1;
      },
      waitForPostKillClose: async () => "timeout",
    });

    expect(forceKillCalls).toBe(1);
    expect(result).toMatchObject({
      forced: true,
      gracefulCloseOutcome: "timeout",
      forceExitOutcome: "timed-out",
      launcherExitObservedBeforeForce: true,
    });
  });

  it("reports terminal, interrupted, and unobserved phases structurally", () => {
    const summary = buildElectronShutdownSummary({
      circuit: {
        enabled: true,
        consecutiveAbnormalCloses: 1,
        limit: 2,
        tripped: false,
      },
      classification: "force-killed",
      events: [
        phaseEvent("overall", "started", 0),
        phaseEvent("renderer-window", "completed", 8),
        phaseEvent("integrated-terminal", "timed-out", 2_000),
        phaseEvent("messaging", "started", 0),
        phaseEvent("federation", "started", 0),
        phaseEvent("mcp-connections", "completed", 12),
      ],
      execution: {
        elapsedMs: 6_100,
        forceExitOutcome: "exited",
        forced: true,
        gracefulCloseOutcome: "timeout",
        launcherExitObservedBeforeForce: true,
        quitRequestOutcome: "rejected",
      },
      launchId: "launch-3",
    });

    expect(summary.launcherExitObservedBeforeForce).toBe(true);
    expect(summary.phases).toEqual({
      rendererWindow: { durationMs: 8, outcome: "completed" },
      integratedTerminal: { durationMs: 2_000, outcome: "timed-out" },
      messaging: { durationMs: null, outcome: "interrupted" },
      federation: { durationMs: null, outcome: "interrupted" },
      mcpConnections: { durationMs: 12, outcome: "completed" },
      appServer: { durationMs: null, outcome: "not-observed" },
      overall: { durationMs: null, outcome: "interrupted" },
    });
  });

  it("raises a tripped circuit only after every cleanup step completes", async () => {
    const order: string[] = [];
    await expect(finalizeElectronFixtureTeardown({
      closeApplication: async () => {
        order.push("bounded-close");
        return trippedSummary();
      },
      cleanupProfileProcesses: async () => {
        order.push("profile-process-cleanup");
      },
      removeHomeRoot: async () => {
        order.push("remove-home-root");
      },
    })).rejects.toThrow(ElectronShutdownCircuitOpenError);
    expect(order).toEqual([
      "bounded-close",
      "profile-process-cleanup",
      "remove-home-root",
    ]);
  });

  it.each([
    [false, "The launcher had not reported process exit before forced cleanup."],
    [true, "The launcher had reported process exit before forced cleanup."],
    [undefined, "The launcher exit state before forced cleanup was unavailable."],
  ])("reports the launcher exit observation (%s) on the owning test after cleanup", async (
    launcherExitObservedBeforeForce,
    expectedObservation,
  ) => {
    const order: string[] = [];
    const summary = { ...trippedSummary(), launcherExitObservedBeforeForce };
    summary.circuit.tripped = false;
    await expect(finalizeElectronFixtureTeardown({
      closeApplication: async () => summary,
      cleanupProfileProcesses: async () => {
        order.push("profile-process-cleanup");
      },
      removeHomeRoot: async () => {
        order.push("remove-home-root");
      },
    })).rejects.toThrow(`Electron close timed out. ${expectedObservation}`);
    expect(order).toEqual(["profile-process-cleanup", "remove-home-root"]);
  });
});

function phaseEvent(
  phase:
    | "overall"
    | "renderer-window"
    | "integrated-terminal"
    | "messaging"
    | "federation"
    | "mcp-connections",
  outcome: "started" | "completed" | "timed-out",
  durationMs: number,
) {
  return {
    schemaVersion: 1 as const,
    kind: "phase" as const,
    launchId: "launch-3",
    phase,
    outcome,
    durationMs,
  };
}

function trippedSummary(): ElectronShutdownSummary {
  const phase = { durationMs: null, outcome: "not-observed" as const };
  return {
    schemaVersion: 1,
    kind: "close-summary",
    launchId: "launch-4",
    classification: "force-killed",
    elapsedMs: 6_100,
    quitRequestOutcome: "rejected",
    gracefulCloseOutcome: "timeout",
    forceExitOutcome: "exited",
    phases: {
      rendererWindow: phase,
      integratedTerminal: phase,
      messaging: phase,
      federation: phase,
      mcpConnections: phase,
      appServer: phase,
      overall: phase,
    },
    circuit: {
      enabled: true,
      consecutiveAbnormalCloses: 2,
      limit: 2,
      tripped: true,
    },
  };
}
