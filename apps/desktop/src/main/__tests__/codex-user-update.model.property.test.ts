import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCodexVersionCore } from "@pwragent/shared/codex-version";
import {
  CODEX_USER_UPDATE_ACTIVE_PHASES,
  type CodexUpdateTarget,
  type CodexUserUpdateState,
} from "../../shared/codex-user-update";
import { CodexUserUpdateService, type SpawnCodexUpdate } from "../codex-user-update";

/**
 * A model of the stock Codex update service driven through its real entry
 * points: window reads, Update presses (several windows can press at once),
 * npm answers that can be deferred or fail, installers that exit, fail, change
 * nothing, or hang, explicit selection changes, the operator updating Codex
 * outside PwrAgent, and time passing.
 *
 * Promises checked after every step, from the PR and the service's comments:
 * - one installer at a time;
 * - an installer runs only for a recognized install behind the latest release;
 * - version verification is requested for the command the installer updated;
 * - a failed probe is reported as a verification failure;
 * - "succeeded" and a Codex restart only when the same command moved forward;
 * - a run leaves "updating" once its installer exits, or times out;
 * - every subscribed window sees the offer a fresh read returns;
 * - the background check never stops scheduling itself.
 */

const BREW = "/opt/homebrew/bin/codex";
const OTHER = "/usr/local/bin/codex";
const VERSIONS = ["0.171.0", "0.172.0", "0.173.0", "0.174.0"] as const;
type Version = (typeof VERSIONS)[number];
type InstallKind = "homebrew" | "unknown" | "pwragent-openai";

type Command =
  | { kind: "read"; wait: boolean }
  /** One pending `readTarget` answers: the oldest, or the newest first. */
  | { kind: "targetAnswers"; newestFirst: boolean }
  | { kind: "answer"; latest: Version | "deferred" | "error" }
  | { kind: "press"; presses: 1 | 2 }
  | { kind: "exit"; code: 0 | 1; installs: Version | "same"; switchesCommand: boolean; probeFails: boolean }
  | { kind: "externalUpdate"; version: Version }
  | { kind: "advance"; ms: number };

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("read" as const), wait: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("targetAnswers" as const), newestFirst: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({
    kind: fc.constant("answer" as const),
    latest: fc.constantFrom<Version | "deferred" | "error">(...VERSIONS, "deferred", "error"),
  }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("press" as const), presses: fc.constantFrom<1 | 2>(1, 2) }) },
  { weight: 3, arbitrary: fc.record({
    kind: fc.constant("exit" as const),
    code: fc.constantFrom<0 | 1>(0, 0, 1),
    installs: fc.constantFrom<Version | "same">(...VERSIONS, "same"),
    switchesCommand: fc.boolean(),
    probeFails: fc.boolean(),
  }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("externalUpdate" as const), version: fc.constantFrom(...VERSIONS) }) },
  { weight: 2, arbitrary: fc.record({
    kind: fc.constant("advance" as const),
    ms: fc.constantFrom(1_000, 3_000, 6_000, 16 * 60_000, 6 * 60 * 60_000 + 1),
  }) },
);

type Scenario = {
  install: InstallKind;
  initial: Version;
  /** The installer (or something it started) keeps running after SIGTERM. */
  ignoresTerm: boolean;
  /** Homebrew's `brew` is where the Caskroom says it is. */
  brewFound: boolean;
  /** The settings service answers `readTarget` only when a command says so,
   *  so a read that began before Codex changed can land after one that began
   *  later. Otherwise it answers at once. */
  targetReadsLag: boolean;
  commands: Command[];
};
const scenario: fc.Arbitrary<Scenario> = fc.record({
  install: fc.constantFrom<InstallKind>("homebrew", "homebrew", "unknown", "pwragent-openai"),
  initial: fc.constantFrom(...VERSIONS),
  ignoresTerm: fc.boolean(),
  brewFound: fc.boolean(),
  targetReadsLag: fc.boolean(),
  commands: fc.array(command, { minLength: 1, maxLength: 30, size: "max" }),
});

function below(a: string | undefined, b: string | undefined): boolean {
  const x = parseCodexVersionCore(a);
  const y = parseCodexVersionCore(b);
  if (!x || !y) return false;
  for (let index = 0; index < 3; index += 1) {
    if (x[index] !== y[index]) return x[index]! < y[index]!;
  }
  return false;
}

async function flush(): Promise<void> {
  for (let round = 0; round < 6; round += 1) {
    await vi.advanceTimersByTimeAsync(0);
  }
}

type FakeChild = ChildProcess & { finished: boolean };

async function replay({ install, initial, ignoresTerm, brewFound, targetReadsLag, commands }: Scenario): Promise<void> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const initialCommand = install === "unknown" ? "/opt/tools/codex" : BREW;
  let target: CodexUpdateTarget = {
    command: initialCommand,
    version: initial,
    managedByPwrAgent: false,
    ...(install === "pwragent-openai" ? { openAiInstalledByPwrAgent: true } : {}),
  };
  // What the installer leaves on disk for the original command.
  let diskVersion = initial;
  let probeFails = false;
  let lastAnswer: Version | undefined;
  const fetches: Array<(value: string | undefined) => void> = [];
  const fetchFailures: Array<(error: Error) => void> = [];
  const children: FakeChild[] = [];
  let maxConcurrent = 0;
  let restarts = 0;
  const verifiedCommands: Array<{ requested: string; updated: string | undefined }> = [];
  const failedProbes = new Set<number>();
  const published: CodexUserUpdateState[] = [];

  const spawnedFor: Array<{ command: string; install: InstallKind; brewFound: boolean; behind: boolean }> = [];
  const spawn: SpawnCodexUpdate = () => {
    const child = new EventEmitter() as FakeChild;
    const stream = (): EventEmitter & { destroy: () => void } =>
      Object.assign(new EventEmitter(), { destroy: () => undefined });
    // SIGKILL always ends it; SIGTERM only when the scenario says so.
    const kill = (signal?: NodeJS.Signals): boolean => {
      if (child.finished || (ignoresTerm && signal !== "SIGKILL")) return true;
      child.finished = true;
      setTimeout(() => {
        child.emit("exit", null, signal ?? "SIGTERM");
        child.emit("close", null, signal ?? "SIGTERM");
      }, 0);
      return true;
    };
    Object.assign(child, { stdout: stream(), stderr: stream(), kill, finished: false });
    children.push(child);
    // Recorded, not asserted here: the runner turns a throwing spawn into a
    // failed run, which would swallow the assertion.
    // Scope: when Codex changed outside PwrAgent and the owner has not been
    // told yet (no answered recompute saw it), it runs on what it knows; that
    // check-then-run window is not this promise's to close.
    spawnedFor.push({
      command: target.command,
      install,
      brewFound,
      behind: lastAnswer !== undefined
        && (knownTarget !== target || below(target.version, lastAnswer)),
    });
    const running = children.filter((entry) => !entry.finished).length;
    maxConcurrent = Math.max(maxConcurrent, running);
    return child;
  };

  // `readTarget` answers with the target as it was when asked.
  const targetReads: Array<() => void> = [];
  const readTarget = (): Promise<CodexUpdateTarget | undefined> => {
    const asked = target;
    if (!targetReadsLag) return Promise.resolve(asked);
    return new Promise((resolve) => targetReads.push(() => resolve(asked)));
  };
  const answerTargetRead = (newestFirst: boolean): boolean => {
    const answer = newestFirst ? targetReads.pop() : targetReads.shift();
    answer?.();
    return answer !== undefined;
  };

  const service = new CodexUserUpdateService({
    readTarget,
    resolvePath: async (cmd) => (cmd === BREW ? `/opt/homebrew/Caskroom/codex/${target.version}/codex` : cmd),
    resolveEnv: async () => ({}),
    fetchLatestVersion: () => new Promise<string | undefined>((resolve, reject) => {
      fetches.push(resolve);
      fetchFailures.push(reject);
    }),
    refreshTargetVersion: async (command) => {
      verifiedCommands.push({ requested: command, updated: spawnedFor.at(-1)?.command });
      if (command !== target.command) return undefined;
      if (probeFails) {
        failedProbes.add(service.snapshot().run!.id);
        throw new Error("Could not verify Codex");
      }
      target = { ...target, version: diskVersion };
      return diskVersion;
    },
    restartCodex: async () => {
      restarts += 1;
    },
    isExecutable: async () => brewFound,
    resolveOnPath: async () => undefined,
    platform: "darwin",
    spawn,
    timeoutMs: 15 * 60_000,
  });
  // What the owner has asked and been told about Codex, through offer
  // recomputes: the target the newest one asked about, and the target behind
  // the newest one that has answered.
  let newestTargetAsked: CodexUpdateTarget | undefined;
  let knownTarget: CodexUpdateTarget | undefined;
  let asks = 0;
  let newestAnswer = 0;
  const internals = service as unknown as { recomputeOffer: () => Promise<boolean> };
  const recompute = internals.recomputeOffer.bind(service);
  internals.recomputeOffer = async () => {
    const asked = target;
    newestTargetAsked = asked;
    asks += 1;
    const ask = asks;
    try {
      return await recompute();
    } finally {
      if (ask > newestAnswer) {
        newestAnswer = ask;
        knownTarget = asked;
      }
    }
  };

  // A window applies pushes and replies in the order main sent them, as the
  // sidebar pill does: a push when published, a reply when the call returns.
  let windowState: CodexUserUpdateState = {};
  service.subscribe((state) => {
    published.push(state);
    windowState = state;
  });
  const reply = (call: Promise<CodexUserUpdateState>): Promise<void> =>
    call.then((state) => {
      windowState = state;
    }, () => undefined);

  const succeededRuns = new Set<number>();
  let lastRunPhase: { id: number; phase: string } | undefined;
  let everRead = false;
  let exitedAt: number | undefined;

  // Every pending target read answers, in the order this scenario chose.
  const settle = async (newestFirst: boolean) => {
    await flush();
    while (answerTargetRead(newestFirst)) await flush();
  };

  // `final` adds a fresh read, which recomputes and publishes the offer. Run
  // after every step, that read repaired what a step forgot to publish before
  // the next step could show it.
  const check = async (label: string, newestFirst: boolean, final = false) => {
    // Only the final check answers pending target reads, so reads overlap
    // across steps.
    if (final) await settle(newestFirst);
    else await flush();
    // Once nothing is in flight, a window shows the owner's state. Checked
    // before the fresh read below, which would publish what main forgot to.
    if (targetReads.length === 0) {
      expect({ label, window: windowState }).toEqual({ label, window: service.snapshot() });
    }
    // The owner's offer follows the newest target it asked about: a read that
    // began before Codex changed must not land last and restore the old offer.
    // A change no read has seen yet is not the owner's to know.
    const unseenChange = newestTargetAsked !== target;
    const before = service.snapshot().offer;
    const state = service.snapshot();
    const run = state.run;
    // An installer starts only for a recognized install that is behind.
    for (const { install, brewFound, behind } of spawnedFor) {
      expect({ label, install, brewFound, behind }).toEqual({ label, install: "homebrew", brewFound: true, behind: true });
    }
    for (const { requested, updated } of verifiedCommands) {
      expect({ label, command: requested }).toEqual({ label, command: updated });
    }
    // One installer at a time, including one a timed-out run left behind.
    expect({ label, concurrentInstallers: maxConcurrent > 1 }).toEqual({ label, concurrentInstallers: false });
    // Phases only move forward within a run.
    if (run && lastRunPhase?.id === run.id) {
      const order = ["updating", "verifying", "restarting", "succeeded"];
      const before = order.indexOf(lastRunPhase.phase);
      const after = order.indexOf(run.phase);
      if (before >= 0 && after >= 0) expect({ label, back: after < before }).toEqual({ label, back: false });
      if (!CODEX_USER_UPDATE_ACTIVE_PHASES.has(lastRunPhase.phase as never)) {
        expect({ label, phase: run.phase }).toEqual({ label, phase: lastRunPhase.phase });
      }
    }
    if (run) lastRunPhase = { id: run.id, phase: run.phase };
    if (run && failedProbes.has(run.id)) {
      expect({ label, phase: run.phase, failedPhase: run.failedPhase }).toEqual({
        label, phase: "failed", failedPhase: "verifying",
      });
    }
    // Credit only a real update of the same command, and restart only then.
    // "restarting" is the step that restarts Codex; "succeeded" follows once
    // the offer is recomputed, which can wait on a target read.
    if (run?.phase === "succeeded" || run?.phase === "restarting") {
      succeededRuns.add(run.id);
      expect({
        label,
        sameCommand: target.command === initialCommand,
        moved: below(run.fromVersion, run.toVersion),
      }).toEqual({ label, sameCommand: true, moved: true });
    }
    expect({ label, restarts }).toEqual({ label, restarts: succeededRuns.size });
    // No run stays "updating" once its installer is gone for longer than the drain grace.
    if (run?.phase === "updating" && exitedAt !== undefined && children.every((child) => child.finished)) {
      expect({ label, stuck: Date.now() - exitedAt > 5_000 }).toEqual({ label, stuck: false });
    }
    if (everRead) {
      // The background check never stops: a fetch or a target read is waiting,
      // or a timer is set.
      expect({
        label,
        alive: fetches.length > 0 || targetReads.length > 0 || vi.getTimerCount() > 0,
      }).toEqual({ label, alive: true });
    }
    if (everRead && final) {
      // Every subscribed window sees the offer a fresh read returns.
      const freshRead = service.readState();
      await settle(newestFirst);
      const fresh = await freshRead;
      if (!unseenChange) {
        expect({ label, owner: before ?? null }).toEqual({ label, owner: fresh.offer ?? null });
      }
      const lastPublished = published.at(-1);
      if (lastPublished !== undefined || fresh.offer !== undefined) {
        expect({ label, windows: lastPublished?.offer ?? null }).toEqual({ label, windows: fresh.offer ?? null });
      }
    }
  };

  const newestFirst = commands.some((entry) => entry.kind === "targetAnswers" && entry.newestFirst);
  try {
    for (const [step, cmd] of commands.entries()) {
      const label = `${step}: ${JSON.stringify(cmd)}`;
      switch (cmd.kind) {
        case "read": {
          everRead = true;
          const read = reply(service.readState());
          if (cmd.wait) {
            await settle(false);
            await read;
          }
          break;
        }
        case "targetAnswers":
          if (!answerTargetRead(cmd.newestFirst)) continue;
          break;
        case "answer": {
          // Scope: npm's latest tag moving back (a pulled release) is out of
          // this model; an Update racing it would run a no-op installer.
          if (cmd.latest !== "deferred" && cmd.latest !== "error" && below(cmd.latest, lastAnswer)) continue;
          const resolve = fetches.shift();
          const reject = fetchFailures.shift();
          if (!resolve || !reject) continue;
          if (cmd.latest === "error") reject(new Error("registry unreachable"));
          else if (cmd.latest === "deferred") resolve(undefined);
          else {
            lastAnswer = cmd.latest;
            resolve(cmd.latest);
          }
          break;
        }
        case "press":
          for (let press = 0; press < cmd.presses; press += 1) {
            void reply(service.startUpdate());
          }
          break;
        case "exit": {
          const child = children.find((entry) => !entry.finished);
          if (!child) continue;
          child.finished = true;
          if (cmd.code === 0 && cmd.installs !== "same") diskVersion = cmd.installs;
          probeFails = cmd.probeFails;
          if (cmd.switchesCommand) {
            target = { command: OTHER, version: "0.174.0", managedByPwrAgent: false };
          }
          exitedAt = Date.now();
          child.emit("exit", cmd.code, null);
          child.emit("close", cmd.code, null);
          break;
        }
        case "externalUpdate":
          if (target.command === initialCommand) diskVersion = cmd.version;
          target = { ...target, version: cmd.version };
          break;
        case "advance":
          await vi.advanceTimersByTimeAsync(cmd.ms);
          break;
      }
      await check(label, newestFirst);
    }
    await check("final", newestFirst, true);
  } finally {
    service.dispose();
    vi.useRealTimers();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Codex update service model", () => {
  // Waiting for the next offer left the run in verification after the probe failed.
  it("reports a failed version probe while the offer refresh is still waiting", async () => {
    await replay({
      install: "homebrew",
      initial: "0.171.0",
      ignoresTerm: false,
      brewFound: true,
      targetReadsLag: true,
      commands: [
        { kind: "read", wait: true },
        { kind: "answer", latest: "0.174.0" },
        { kind: "targetAnswers", newestFirst: false },
        { kind: "press", presses: 1 },
        { kind: "targetAnswers", newestFirst: false },
        { kind: "exit", code: 0, installs: "0.173.0", switchesCommand: false, probeFails: true },
      ],
    });
  });

  it("reports a failed verification when the binary moved forward on disk", async () => {
    await replay({
      install: "homebrew",
      initial: "0.171.0",
      ignoresTerm: false,
      brewFound: true,
      targetReadsLag: false,
      commands: [
        { kind: "read", wait: true },
        { kind: "answer", latest: "0.174.0" },
        { kind: "press", presses: 1 },
        { kind: "exit", code: 0, installs: "0.174.0", switchesCommand: false, probeFails: true },
      ],
    });
  });

  // Found by this model: a window's read recomputed the offer after Codex
  // changed outside PwrAgent, but only that window learned of it.
  it("tells every window when one window's read changes the offer", async () => {
    await replay({
      install: "homebrew",
      initial: "0.174.0",
      ignoresTerm: false,
      brewFound: true,
      targetReadsLag: false,
      commands: [
        { kind: "read", wait: true },
        { kind: "answer", latest: "0.174.0" },
        { kind: "externalUpdate", version: "0.171.0" },
      ],
    });
  });

  // Found by this model: a timeout sent one SIGTERM to the direct child and
  // ended the run after 5 s, so an installer that kept going (or the piped
  // `sh` the standalone installer starts) ran beside the next Update.
  it("stops a timed-out installer before Update can start another", async () => {
    await replay({
      install: "homebrew",
      initial: "0.171.0",
      ignoresTerm: true,
      brewFound: true,
      targetReadsLag: false,
      commands: [
        { kind: "read", wait: true },
        { kind: "answer", latest: "0.174.0" },
        { kind: "press", presses: 1 },
        { kind: "advance", ms: 6 * 60 * 60_000 + 1 },
        { kind: "press", presses: 1 },
        { kind: "read", wait: true },
      ],
    });
  });

  // Found by this model: an Update press after Codex was updated outside
  // PwrAgent recomputed the offer (nothing newer), refused, and published
  // nothing, so every window kept offering the update that was gone.
  it("tells every window when an Update press finds nothing newer", async () => {
    await replay({
      install: "homebrew",
      initial: "0.171.0",
      ignoresTerm: false,
      brewFound: true,
      targetReadsLag: false,
      commands: [
        { kind: "read", wait: false },
        { kind: "answer", latest: "0.173.0" },
        { kind: "externalUpdate", version: "0.173.0" },
        { kind: "press", presses: 1 },
      ],
    });
  });

  // Found by this model: a window's read set an offer for Codex 0.171. The
  // background check's recompute, on 0.174 after an outside update, cleared
  // it but compared with the offer from before its awaits, saw no change, and
  // told no window.
  it("tells every window when an overlapping recompute clears the offer", async () => {
    await replay({
      install: "homebrew",
      initial: "0.171.0",
      ignoresTerm: false,
      brewFound: false,
      targetReadsLag: true,
      commands: [
        { kind: "read", wait: false },
        { kind: "externalUpdate", version: "0.174.0" },
        { kind: "answer", latest: "0.173.0" },
        { kind: "press", presses: 1 },
      ],
    });
  });

  // Found by this model: a window's read asked about Codex 0.171, then the
  // background check asked about 0.172 after an outside update. The older
  // answer landed last and the owner offered an update from 0.171.
  it("keeps the offer for the newest Codex it asked about", async () => {
    await replay({
      install: "homebrew",
      initial: "0.171.0",
      ignoresTerm: false,
      brewFound: false,
      targetReadsLag: true,
      commands: [
        { kind: "read", wait: false },
        { kind: "externalUpdate", version: "0.172.0" },
        { kind: "answer", latest: "0.174.0" },
        { kind: "targetAnswers", newestFirst: true },
      ],
    });
  });

  // Found by this model: Update kept its own copy of the offer while it read
  // the target again. The background check landed meanwhile (Codex 0.173,
  // the latest) and withdrew the offer, and Update ran `brew upgrade` anyway.
  it("does not run an update the owner withdrew while it was starting", async () => {
    await replay({
      install: "homebrew",
      initial: "0.171.0",
      ignoresTerm: false,
      brewFound: true,
      targetReadsLag: true,
      commands: [
        { kind: "read", wait: false },
        { kind: "press", presses: 1 },
        { kind: "externalUpdate", version: "0.173.0" },
        { kind: "answer", latest: "0.173.0" },
      ],
    });
  });

  it("keeps its promises across reads, presses, installers, and time", async () => {
    await fc.assert(fc.asyncProperty(scenario, replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });
});
