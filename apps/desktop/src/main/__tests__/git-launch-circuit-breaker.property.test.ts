import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  extractGitSubcommand,
  GitLaunchCircuitBreaker,
  GitLaunchCircuitOpenError,
  isGitLaunchCircuitOpenError,
  sanitizeGitArgsForLog,
  type GitLaunchCircuitLogDetails,
  type GitLaunchPurpose,
} from "../git-info/git-launch-circuit-breaker";

describe("GitLaunchCircuitBreaker property & reference-model oracles", () => {
  it("matches a rolling-window reference model across arbitrary launch bursts, cooldowns, and rate-limited logs", () => {
    const stepArb = fc.array(
      fc.record({
        advanceMs: fc.oneof(
          fc.constant(0),
          fc.integer({ min: 1, max: 150 }),
          fc.integer({ min: 500, max: 6_000 }),
        ),
        mode: fc.constantFrom("admit", "throwIfOpen") as fc.Arbitrary<"admit" | "throwIfOpen">,
        purpose: fc.constantFrom<GitLaunchPurpose>(
          "stack-checkout",
          "pr-remotes",
          "directory-status",
          "unspecified",
          "worktree-reflink",
        ),
        command: fc.constantFrom("rev-parse", "config", "status", "worktree", "for-each-ref"),
        cwdIndex: fc.integer({ min: 0, max: 4 }),
      }),
      { minLength: 10, maxLength: 120 },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 3, max: 12 }),
        fc.integer({ min: 200, max: 1_000 }),
        fc.integer({ min: 300, max: 2_000 }),
        stepArb,
        (maxLaunches, windowMs, cooldownMs, steps) => {
          let now = 1_000;
          const logIntervalMs = 500;
          const logs: GitLaunchCircuitLogDetails[] = [];
          const breaker = new GitLaunchCircuitBreaker({
            maxLaunches,
            windowMs,
            cooldownMs,
            logIntervalMs,
            now: () => now,
            onLog: (details) => logs.push(details),
          });

          // Naive reference model of rolling window + open/cooldown + rate-limited logging.
          let admittedTimestamps: number[] = [];
          let modelOpenUntil = 0;
          let modelSuppressed = 0;
          let modelTrips = 0;
          let modelLastLogAt = -Infinity;
          let expectedLogCount = 0;

          function invokeNamedOffender(mode: "admit" | "throwIfOpen", cwd: string, args: string[], purpose: GitLaunchPurpose): void {
            if (mode === "admit") {
              breaker.admit({ cwd, args, purpose });
            } else {
              breaker.throwIfOpen({ cwd, args, purpose });
            }
          }

          for (const step of steps) {
            now += step.advanceMs;
            const cwd = `/repo/wt-${step.cwdIndex}`;
            const args = [step.command, "--porcelain"];

            if (modelOpenUntil > 0 && now >= modelOpenUntil) {
              if (modelSuppressed > 0) expectedLogCount++;
              modelOpenUntil = 0;
              modelSuppressed = 0;
              admittedTimestamps = [];
            }

            let thrown: unknown;
            try {
              invokeNamedOffender(step.mode, cwd, args, step.purpose);
            } catch (error) {
              thrown = error;
            }

            if (modelOpenUntil > now) {
              expect(isGitLaunchCircuitOpenError(thrown)).toBe(true);
              expect(thrown).toBeInstanceOf(GitLaunchCircuitOpenError);
              modelSuppressed++;
              if (now - modelLastLogAt >= logIntervalMs) {
                modelLastLogAt = now;
                expectedLogCount++;
              }
            } else if (step.mode === "throwIfOpen") {
              expect(thrown).toBeUndefined();
            } else {
              admittedTimestamps = admittedTimestamps.filter((ts) => ts > now - windowMs);
              if (admittedTimestamps.length >= maxLaunches) {
                expect(isGitLaunchCircuitOpenError(thrown)).toBe(true);
                modelTrips++;
                modelOpenUntil = now + cooldownMs;
                modelSuppressed = 1;
                modelLastLogAt = now;
                expectedLogCount++;
                const lastLog = logs.at(-1)!;
                expect(lastLog.event).toBe("opened");
                expect(lastLog.windowLaunches).toBe(maxLaunches);
                expect(lastLog.totalTrips).toBe(modelTrips);
                expect(lastLog.trigger?.command).toBe(step.command);
                expect(lastLog.trigger?.cwd).toBe(cwd);
                expect(lastLog.stack?.some((frame) => frame.includes("invokeNamedOffender"))).toBe(true);
              } else {
                expect(thrown).toBeUndefined();
                admittedTimestamps.push(now);
              }
            }

            // Core safety invariant: admitted count inside the active rolling window never exceeds maxLaunches.
            const liveWindow = admittedTimestamps.filter((ts) => ts > now - windowMs);
            expect(liveWindow.length).toBeLessThanOrEqual(maxLaunches);
            // Metadata must wait for the launch whose expiry actually frees
            // its slot. Selected reads can use the reserved capacity.
            for (const selected of [false, true]) {
              const limit = selected ? maxLaunches : Math.max(1, Math.floor(maxLaunches * 0.75));
              const delay = modelOpenUntil > now ? modelOpenUntil - now
                : liveWindow.length < limit ? 0 : liveWindow[liveWindow.length - limit]! + windowMs - now;
              expect(breaker.metadataReadDelayMs(selected)).toBe(delay);
            }
            expect(logs.length).toBe(expectedLogCount);
          }
        },
      ),
      { numRuns: Number(process.env.MBT_GIT_LAUNCH_RUNS ?? 60), seed: 20261206 },
    );
  });

  it("caps log volume during a sustained storm, captures caller stack and busiest cwds, and logs recovery summary on close", () => {
    let now = 10_000;
    const logs: GitLaunchCircuitLogDetails[] = [];
    const breaker = new GitLaunchCircuitBreaker({
      maxLaunches: 20,
      windowMs: 2_000,
      cooldownMs: 5_000,
      logIntervalMs: 10_000,
      now: () => now,
      onLog: (details) => logs.push(details),
    });

    function degenerateGitStormCaller(cwd: string): void {
      breaker.admit({
        cwd,
        args: ["rev-parse", "--show-toplevel"],
        purpose: "stack-checkout",
        stackCheckoutSource: "sidebar",
      });
    }

    for (let i = 0; i < 20; i++) {
      now += 10;
      degenerateGitStormCaller(i < 15 ? "/repos/hot-repo" : "/repos/cold-repo");
    }
    expect(logs).toHaveLength(0);

    // 21st launch inside 2s window trips the circuit breaker!
    now += 10;
    expect(() => degenerateGitStormCaller("/repos/hot-repo")).toThrow(GitLaunchCircuitOpenError);
    expect(logs).toHaveLength(1);
    const opened = logs[0]!;
    expect(opened.event).toBe("opened");
    expect(opened.windowLaunches).toBe(20);
    expect(opened.maxLaunches).toBe(20);
    expect(opened.windowMs).toBe(2_000);
    expect(opened.launchesPerSecond).toBe(10);
    expect(opened.distinctCwds).toBe(2);
    expect(opened.topCwds?.[0]).toEqual({ cwd: "/repos/hot-repo", count: 15 });
    expect(opened.startsByPurpose).toEqual({ "stack-checkout": 20 });
    expect(opened.startsByCommand).toEqual({ "rev-parse": 20 });
    expect(opened.trigger).toEqual({
      purpose: "stack-checkout",
      stackCheckoutSource: "sidebar",
      command: "rev-parse",
      cwd: "/repos/hot-repo",
      args: ["rev-parse", "--show-toplevel"],
    });
    expect(opened.stack?.some((frame) => frame.includes("degenerateGitStormCaller"))).toBe(true);
    expect(opened.stack?.every((frame) => !frame.includes("git-launch-circuit-breaker.ts"))).toBe(true);

    // 500 subsequent storm calls during cooldown are all rejected with zero extra log spam.
    for (let i = 0; i < 500; i++) {
      now += 5;
      expect(() => degenerateGitStormCaller("/repos/hot-repo")).toThrow(GitLaunchCircuitOpenError);
    }
    expect(logs).toHaveLength(1);
    // Calling status() mid-cooldown after now - windowMs passes the trip timestamps
    // must preserve the trip window count and diagnostics without pruning them.
    expect(breaker.status()).toMatchObject({ open: true, windowLaunches: 20, suppressedSinceOpen: 501, totalTrips: 1 });

    // Once cooldown elapses, the next launch succeeds and logs one recovery summary.
    now += 5_000;
    expect(() => degenerateGitStormCaller("/repos/hot-repo")).not.toThrow();
    expect(logs).toHaveLength(2);
    expect(logs[1]).toMatchObject({
      event: "closed",
      suppressedSinceOpen: 501,
      totalTrips: 1,
      retryAfterMs: 0,
    });
    expect(breaker.status()).toMatchObject({ open: false, windowLaunches: 1, suppressedSinceOpen: 0 });
  });

  it("preserves trip window diagnostics across status() calls and subsequent still-open logs mid-cooldown", () => {
    let now = 20_000;
    const logs: GitLaunchCircuitLogDetails[] = [];
    const breaker = new GitLaunchCircuitBreaker({
      maxLaunches: 5,
      windowMs: 1_000,
      cooldownMs: 5_000,
      logIntervalMs: 1_500,
      now: () => now,
      onLog: (details) => logs.push(details),
    });

    for (let i = 0; i < 5; i++) {
      now += 10;
      breaker.admit({ cwd: "/repos/storm-target", args: ["rev-parse", "--git-dir"], purpose: "stack-checkout" });
    }
    now += 10;
    expect(() => breaker.admit({ cwd: "/repos/storm-target", args: ["rev-parse", "--git-dir"], purpose: "stack-checkout" }))
      .toThrow(GitLaunchCircuitOpenError);
    expect(logs).toHaveLength(1);

    // Advance past windowMs (1_000) and logIntervalMs (1_500), while still inside cooldownMs (5_000).
    now += 2_000;
    expect(breaker.status()).toMatchObject({ open: true, windowLaunches: 5, suppressedSinceOpen: 1, totalTrips: 1 });

    expect(() => breaker.admit({ cwd: "/repos/storm-target", args: ["rev-parse", "--git-dir"], purpose: "stack-checkout" }))
      .toThrow(GitLaunchCircuitOpenError);
    expect(logs).toHaveLength(2);
    expect(logs[1]).toMatchObject({
      event: "still-open",
      windowLaunches: 5,
      distinctCwds: 1,
      topCwds: [{ cwd: "/repos/storm-target", count: 5 }],
      startsByPurpose: { "stack-checkout": 5 },
      startsByCommand: { "rev-parse": 5 },
    });
  });

  it("redacts credentials, auth headers, tokens, and commit messages in logged git args and bounds length", () => {
    const sanitized = sanitizeGitArgsForLog([
      "-c",
      "http.extraheader=Authorization: Bearer super-secret-jwt",
      "-c",
      "user.name=Alice",
      "fetch",
      "https://alice:hunter2@github.com/org/repo.git",
      "-m",
      "private commit body",
      "--message=inline body",
      "ghp_1234567890abcdef1234567890abcdef",
      "a".repeat(200),
      "arg-12",
      "arg-13",
      "arg-14",
    ]);

    expect(sanitized[0]).toBe("-c");
    expect(sanitized[1]).toBe("http.extraheader=<redacted>");
    expect(sanitized[2]).toBe("-c");
    expect(sanitized[3]).toBe("user.name=Alice");
    expect(sanitized[4]).toBe("fetch");
    expect(sanitized[5]).toBe("https://<redacted>@github.com/org/repo.git");
    expect(sanitized[6]).toBe("-m");
    expect(sanitized[7]).toBe("<redacted>");
    expect(sanitized[8]).toBe("--message=<redacted>");
    expect(sanitized[9]).toBe("<redacted>");
    expect(sanitized[10]?.endsWith("...")).toBe(true);
    expect(sanitized[10]!.length).toBeLessThanOrEqual(120);
    expect(sanitized.at(-1)).toBe("...(+2 more)");
    expect(sanitized.join(" ")).not.toContain("hunter2");
    expect(sanitized.join(" ")).not.toContain("super-secret-jwt");
    expect(sanitized.join(" ")).not.toContain("private commit body");
    expect(sanitized.join(" ")).not.toContain("ghp_1234567890");

    expect(extractGitSubcommand(["-C", "/repo", "-c", "core.fsmonitor=false", "rev-parse", "--git-dir"])).toBe("rev-parse");
    expect(extractGitSubcommand(["--version"])).toBe("other");
  });
});
