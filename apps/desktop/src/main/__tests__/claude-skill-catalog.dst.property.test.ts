import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeBackend } from "../claude/claude-backend";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const COOLDOWN_MS = 60_000;
const CWD = "/fixture/project";
const SKILL = "release";

type Outcome = "listed" | "failed" | "blank";
type Command =
  | { kind: "open" }
  | { kind: "refresh" }
  | { kind: "settle" }
  | { kind: "clock"; deltaMs: number }
  | { kind: "provider"; outcome: Outcome };

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<Command>({ kind: "open" }) },
  { weight: 2, arbitrary: fc.constant<Command>({ kind: "refresh" }) },
  { weight: 3, arbitrary: fc.constant<Command>({ kind: "settle" }) },
  // Negative steps are the clock moving back after sleep or an NTP correction.
  { weight: 3, arbitrary: fc.constantFrom(1_000, 30_000, COOLDOWN_MS, -3_600_000)
    .map((deltaMs): Command => ({ kind: "clock", deltaMs })) },
  { weight: 2, arbitrary: fc.constantFrom<Outcome>("listed", "failed", "blank")
    .map((outcome): Command => ({ kind: "provider", outcome })) },
);

/**
 * Drives the real `listCatalog` for one launchpad folder with no live turn.
 * The model knows only the promises: an answer without the folder's skills
 * says why, one probe runs at a time, an unasked retry waits out the cooldown,
 * and Refresh or the end of the cooldown reaches a provider that recovered.
 */
async function replay(scheduler: fc.Scheduler, commands: readonly Command[]) {
  const clock = createSimulatedClock();
  let provider: Outcome = "failed";
  let running = 0;
  let probes = 0;
  let failedAt: number | undefined;
  let listed = false;
  const pending = new Set<Promise<void>>();
  const readCatalog = vi.fn(async () => {
    probes += 1;
    running += 1;
    expect(running, "one probe per folder at a time").toBe(1);
    const outcome = provider;
    await scheduler.schedule(Promise.resolve(), `probe ${probes}: ${outcome}`);
    running -= 1;
    if (outcome === "listed") listed = true;
    else failedAt = clock.now();
    if (outcome === "failed") throw new Error("/private/path: probe failed");
    return {
      commands: outcome === "listed" ? [{ name: SKILL, description: "", argumentHint: "" } as SlashCommand] : [],
      skills: outcome === "listed"
        ? [{ name: SKILL, source: "projectSettings" as const, path: `${CWD}/.claude/skills/${SKILL}/SKILL.md`, tokens: 1 }]
        : [],
    };
  });
  const backend = new ClaudeBackend({
    discoverModels: async () => [],
    inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in" as const }),
    readCatalog,
    findSkillFiles: async () => new Map(),
    resolveEnv: async () => ({ PATH: "/fixture" }),
    emit: async () => {},
    request: async () => ({ decision: "accept" }),
    cancelRequest: async () => {},
  });
  const ask = (label: string, refresh: boolean) => {
    const before = probes;
    const elapsed = failedAt === undefined ? undefined : clock.now() - failedAt;
    const cooling = elapsed !== undefined && elapsed >= 0 && elapsed < COOLDOWN_MS;
    const joins = running > 0 || pending.size > 0;
    const known = listed;
    const answer = backend.listCatalog({ cwd: CWD, ...(refresh ? { refresh } : {}) }).then((catalog) => {
      const names = catalog.skills.map(({ name }) => name);
      if (names.length === 0) {
        expect(catalog.error, `${label}: an empty answer says why`).toBeTruthy();
        expect(catalog.error).not.toContain("/private/path");
      } else {
        expect(names).toEqual([SKILL]);
        expect(catalog.error, `${label}: a listed answer carries no error`).toBeUndefined();
      }
      if (known) expect(names, `${label}: a known list never regresses`).toEqual([SKILL]);
      if (joins) return;
      const started = probes - before;
      expect(started, `${label}: probes started`).toBe(known || (cooling && !refresh) ? 0 : 1);
    });
    pending.add(answer);
    void answer.finally(() => pending.delete(answer)).catch(() => {});
    return answer;
  };
  const settle = async () => {
    const answers = Promise.all(pending);
    let done = false;
    void answers.then(() => { done = true; }, () => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    await answers;
  };
  try {
    // The first installation check reads saved rate limits from disk. Finish it
    // here: the scheduler can only drain work whose turns it controls.
    await backend.discover({ models: false });
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "open" || cmd.kind === "refresh") {
        void ask(`${step}: ${cmd.kind}`, cmd.kind === "refresh").catch(() => {});
        // Requests in one burst share a probe; the next command may overlap it.
        await Promise.resolve();
      } else if (cmd.kind === "clock") {
        await settle();
        clock.jump(cmd.deltaMs);
      } else if (cmd.kind === "provider") {
        await settle();
        provider = cmd.outcome;
      } else {
        await settle();
      }
    }
    await settle();
    provider = "listed";
    clock.advance(COOLDOWN_MS);
    void ask("recovery", false);
    await settle();
    expect(listed, "the folder's skills arrive once the provider recovers").toBe(true);
  } finally {
    clock.restore();
    await backend.close();
  }
}

afterEach(() => { vi.restoreAllMocks(); });

describe("Claude skill catalog for a folder with no live turn", () => {
  const pinned: Array<[string, Command[]]> = [
    ["says why a failed probe has no skills, and why the cooldown answer has none", [
      { kind: "open" }, { kind: "settle" }, { kind: "open" }, { kind: "settle" },
    ]],
    ["lets Refresh ask during the cooldown", [
      { kind: "open" }, { kind: "provider", outcome: "listed" }, { kind: "refresh" }, { kind: "settle" },
    ]],
    ["does not stretch the cooldown when the clock moves back", [
      { kind: "open" }, { kind: "clock", deltaMs: -3_600_000 }, { kind: "open" }, { kind: "settle" },
    ]],
    // The blank listing used to stay and file the recovered skills as `/` commands.
    ["reports a probe that lists nothing and still finds the skills afterwards", [
      { kind: "provider", outcome: "blank" }, { kind: "open" }, { kind: "settle" },
    ]],
  ];
  it.each(pinned)("%s", async (_name, commands) => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), (scheduler) => replay(scheduler, commands)), { numRuns: 1 });
  });

  it("keeps its promises in any order of requests, failures and clock changes", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.array(command, { minLength: 1, maxLength: 16, size: "max" }), replay),
      { numRuns: dstRunCount(25) },
    );
  });
});
