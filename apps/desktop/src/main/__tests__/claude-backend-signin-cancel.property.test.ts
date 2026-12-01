import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { ClaudeBackend } from "../claude/claude-backend";
import type { ClaudeInstallation } from "../claude/claude-executable";

type Command =
  | { kind: "start" }
  | { kind: "cancel" }
  | { kind: "finishResolveEnv" }
  | { kind: "finishCli"; succeed: boolean };

const arbCommand: fc.Arbitrary<Command> = fc.oneof(
  fc.constant({ kind: "start" } as const),
  fc.constant({ kind: "cancel" } as const),
  fc.constant({ kind: "finishResolveEnv" } as const),
  fc.record({ kind: fc.constant("finishCli" as const), succeed: fc.boolean() }),
);

const arbScenario = fc.array(arbCommand, { minLength: 1, maxLength: 18, size: "max" });

interface PendingEnv {
  gate: PromiseWithResolvers<NodeJS.ProcessEnv>;
}

interface PendingCli {
  id: number;
  signal: AbortSignal;
  gate: PromiseWithResolvers<void>;
  settled: boolean;
}

const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
};

async function replay(commands: readonly Command[]): Promise<void> {
  const pendingEnvs: PendingEnv[] = [];
  const pendingClis: PendingCli[] = [];
  const spawnedAttempts: Array<{ id: number; abortedBeforeSpawn: boolean; cancelledBeforeSpawn: boolean }> = [];
  let nextCliId = 0;

  // Oracle state:
  // `activeLogicalAttempt`: whether a user sign-in is currently active (not yet cancelled or settled).
  // `activeAttemptStartedCli`: whether the currently active attempt already spawned a CLI.
  let activeAttemptId = 0;
  let activeAttemptOpen = false;
  let activeAttemptPromise: Promise<"ok" | "aborted" | "error"> | undefined;
  let activeAttemptOutcome: "ok" | "aborted" | "error" | undefined;
  let completedSignIns = 0;

  let signedIn = false;
  let gateResolveEnv = false;
  const backend = new ClaudeBackend({
    emit: vi.fn(),
    request: vi.fn(),
    cancelRequest: vi.fn(),
    inspectInstallation: vi.fn(async (): Promise<ClaudeInstallation> => ({
      executable: "/fixture/claude",
      source: "system",
      version: "2.1.296 (Claude Code)",
      authStatus: signedIn ? "signed-in" : "sign-in-required",
    })),
    resolveEnv: vi.fn(async () => {
      if (!gateResolveEnv) return { PATH: "/fixture" };
      const gate = Promise.withResolvers<NodeJS.ProcessEnv>();
      pendingEnvs.push({ gate });
      return gate.promise;
    }),
    // A finished sign-in reads the new account's model catalog.
    discoverModels: vi.fn(async () => []),
    signInWithClaudeCode: vi.fn(async (_executable, _env, signal) => {
      const id = ++nextCliId;
      spawnedAttempts.push({
        id,
        abortedBeforeSpawn: signal.aborted,
        cancelledBeforeSpawn: !activeAttemptOpen,
      });
      if (signal.aborted) {
        const error = new Error("Claude Code sign-in was cancelled.");
        error.name = "AbortError";
        throw error;
      }
      const gate = Promise.withResolvers<void>();
      const entry: PendingCli = { id, signal, gate, settled: false };
      pendingClis.push(entry);
      await gate.promise;
      signedIn = true;
    }),
  });

  // Prime installation synchronously via discover so we focus on signIn/cancel interleavings.
  await backend.discover({ models: false });
  gateResolveEnv = true;

  try {
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "start") {
        if (activeAttemptOpen) continue;
        activeAttemptId += 1;
        const myId = activeAttemptId;
        activeAttemptOpen = true;
        activeAttemptOutcome = undefined;
        activeAttemptPromise = backend.signIn().then(
          () => {
            if (activeAttemptId === myId) {
              activeAttemptOpen = false;
              activeAttemptOutcome = "ok";
              completedSignIns += 1;
            }
            return "ok" as const;
          },
          (caught: unknown) => {
            const isAbort = caught instanceof Error && caught.name === "AbortError";
            if (activeAttemptId === myId) {
              activeAttemptOpen = false;
              activeAttemptOutcome = isAbort ? "aborted" : "error";
            }
            return isAbort ? ("aborted" as const) : ("error" as const);
          },
        );
        await flush();
      } else if (cmd.kind === "cancel") {
        if (!activeAttemptOpen) continue;
        backend.cancelSignIn();
        activeAttemptOpen = false;
        await flush();
        // A live non-aborted CLI must have been aborted by cancelSignIn.
        for (const cli of pendingClis) {
          if (!cli.settled) {
            expect(cli.signal.aborted, `step ${step}: cancel must abort in-flight CLI`).toBe(true);
          }
        }
      } else if (cmd.kind === "finishResolveEnv") {
        const nextEnv = pendingEnvs.shift();
        if (!nextEnv) continue;
        nextEnv.gate.resolve({ PATH: "/fixture" });
        await flush();
      } else if (cmd.kind === "finishCli") {
        const nextCli = pendingClis.shift();
        if (!nextCli) continue;
        nextCli.settled = true;
        if (nextCli.signal.aborted) {
          const error = new Error("Claude Code sign-in was cancelled.");
          error.name = "AbortError";
          nextCli.gate.reject(error);
        } else if (cmd.succeed) {
          nextCli.gate.resolve();
        } else {
          nextCli.gate.reject(new Error("Browser closed"));
        }
        await flush();
      }

      // Invariant 1: No CLI process may ever be spawned for an already-cancelled attempt.
      for (const spawned of spawnedAttempts) {
        expect(spawned.abortedBeforeSpawn, `step ${step}: spawned with already-aborted signal`).toBe(false);
        expect(spawned.cancelledBeforeSpawn, `step ${step}: spawned after cancelSignIn`).toBe(false);
      }

      // Invariant 2: At most one non-aborted CLI process is active at any time.
      const liveUnaborted = pendingClis.filter((cli) => !cli.settled && !cli.signal.aborted);
      expect(liveUnaborted.length, `step ${step}: multiple live CLI processes`).toBeLessThanOrEqual(1);

      // Invariant 3: An active (non-cancelled) retry must never fail with AbortError.
      if (!activeAttemptOpen && activeAttemptOutcome === "aborted" && cmd.kind === "start") {
        throw new Error(`step ${step}: fresh retry coalesced onto a cancelled sign-in attempt`);
      }
    }

    // Drain any remaining gates so close() finishes cleanly.
    gateResolveEnv = false;
    while (pendingEnvs.length > 0) {
      pendingEnvs.shift()!.gate.resolve({ PATH: "/fixture" });
      await flush();
    }
    while (pendingClis.length > 0) {
      const cli = pendingClis.shift()!;
      cli.settled = true;
      if (cli.signal.aborted) {
        const error = new Error("Claude Code sign-in was cancelled.");
        error.name = "AbortError";
        cli.gate.reject(error);
      } else {
        cli.gate.resolve();
      }
      await flush();
    }
    if (activeAttemptPromise) {
      await activeAttemptPromise;
    }

    // Re-check post-drain spawn invariant.
    for (const spawned of spawnedAttempts) {
      expect(spawned.cancelledBeforeSpawn).toBe(false);
    }
    if (completedSignIns > 0) {
      expect(backend.summary().claude?.authStatus).toBe("signed-in");
    }
  } finally {
    await backend.close();
  }
}

describe("ClaudeBackend sign-in cancellation model", () => {
  it("never spawns claude auth login if cancelled while resolving env", async () => {
    await replay([
      { kind: "start" },
      { kind: "cancel" },
      { kind: "finishResolveEnv" },
    ]);
  });

  it("lets a retry start cleanly even while a cancelled CLI child has not exited yet", async () => {
    await replay([
      { kind: "start" },
      { kind: "finishResolveEnv" },
      { kind: "cancel" },
      { kind: "start" },
      { kind: "finishResolveEnv" },
      { kind: "finishCli", succeed: false }, // dying cancelled child finishes
      { kind: "finishCli", succeed: true },  // retry child succeeds
    ]);
  });

  it("holds invariants across arbitrary start/cancel/env/cli interleavings", async () => {
    await fc.assert(fc.asyncProperty(arbScenario, replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 25),
    });
  });
});
