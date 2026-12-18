import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ReviewCoverageModelAnswer } from "@pwragent/owner-core/factory-review-coverage";
import type { FactoryReviewCoverageSummary } from "@pwragent/shared/factory-review-coverage";
import {
  FactoryReviewCoverageRuntime,
  type ReviewCoverageDecisionPort,
  type ReviewCoverageVerdictStore,
} from "../factory/factory-review-coverage-runtime";
import type { ReviewCoverageGitDelta } from "../factory/factory-review-staleness";
import type { FactoryReviewCoverageVerdictRow } from "../storage/factory-admission-storage";

/**
 * Model test for FactoryReviewCoverageRuntime's caches: the delta cache, the
 * per-key verdict cache with its retry window, stale-while-revalidate across
 * turn cursors, the persisted one-row-per-PR store, and restarts.
 *
 * Promises (from the design and docs/pr-review-readiness.md):
 * 1. Gates are exact: a policy, sensitive, outside-scope or oversized change
 *    is never covered, and rebase/tests/docs changes are always covered,
 *    whatever was cached before.
 * 2. Same code, same answer: a read returns the real model answer for this
 *    (head, turn cursor) once known, never one for another head.
 * 3. A real answer for a head is never replaced by "unavailable" because a
 *    later re-ask (a newer turn cursor) failed while the model was down.
 * 4. A background (coordinator) read never reports pending.
 */

type Kind = "rebase" | "tests" | "docs" | "inScope" | "outside" | "sensitive" | "policy" | "huge";
type Answer = "covered" | "reject" | "down";
type Command =
  | { kind: "push"; change: Kind }
  | { kind: "turn" }
  | { kind: "agent"; running: boolean }
  | { kind: "answer"; answer: Answer }
  | { kind: "strict"; on: boolean }
  | { kind: "read"; reader: "board" | "coordinator" }
  | { kind: "tick" }
  | { kind: "restart" };

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom<Kind>("rebase", "tests", "docs", "inScope", "inScope", "outside", "sensitive", "policy", "huge")
    .map((change) => ({ kind: "push" as const, change })) },
  { weight: 2, arbitrary: fc.constant({ kind: "turn" as const }) },
  { weight: 1, arbitrary: fc.boolean().map((running) => ({ kind: "agent" as const, running })) },
  { weight: 2, arbitrary: fc.constantFrom<Answer>("covered", "reject", "down").map((answer) => ({ kind: "answer" as const, answer })) },
  { weight: 1, arbitrary: fc.boolean().map((on) => ({ kind: "strict" as const, on })) },
  { weight: 5, arbitrary: fc.constantFrom("board" as const, "coordinator" as const).map((reader) => ({ kind: "read" as const, reader })) },
  { weight: 1, arbitrary: fc.constant({ kind: "tick" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "restart" as const }) },
);

const PR_KEY = "github.com/northwind-labs/aster#10";
const BASE = "b".repeat(40);
const REVIEWED = "0".repeat(40);
const RETRY_MS = 10 * 60_000;
const headSha = (index: number) => index.toString(16).padStart(40, "a");

type Expected = { verdict: "covered" | "needs_review"; reasonCode: string };
const ANSWERED: Record<Exclude<Answer, "down">, Expected> = {
  covered: { verdict: "covered", reasonCode: "decision_model_covered" },
  reject: { verdict: "needs_review", reasonCode: "decision_model_rejected" },
};
const UNAVAILABLE: Expected = { verdict: "needs_review", reasonCode: "decision_model_unavailable" };
const PENDING: Expected = { verdict: "needs_review", reasonCode: "decision_model_pending" };
const AGENT_RUNNING: Expected = { verdict: "needs_review", reasonCode: "agent_running" };

function deltaFor(head: string, kinds: ReadonlySet<Kind>): ReviewCoverageGitDelta {
  const files: Array<ReviewCoverageGitDelta["files"][number]> = [];
  const footprint = ["apps/desktop/src/main/auth/login.ts"];
  if (kinds.has("inScope") || kinds.has("huge")) {
    // The head is in the path so the model stub knows which head it judges.
    const path = `apps/desktop/src/main/feature/${head}.ts`;
    files.push({ path, added: kinds.has("huge") ? 700 : 12, deleted: 2 });
    footprint.push(path);
  }
  if (kinds.has("tests")) files.push({ path: "apps/desktop/src/main/__tests__/feature.test.ts", added: 9, deleted: 0 });
  if (kinds.has("docs")) files.push({ path: "docs/feature.md", added: 4, deleted: 0 });
  if (kinds.has("outside")) files.push({ path: "apps/desktop/src/main/unreviewed.ts", added: 3, deleted: 0 });
  if (kinds.has("sensitive")) files.push({ path: "apps/desktop/src/main/auth/login.ts", added: 2, deleted: 1 });
  if (kinds.has("policy")) files.push({ path: "AGENTS.md", added: 1, deleted: 0 });
  return {
    files,
    ...(files.length === 0 ? { patchEqual: true } : {}),
    reviewedFootprint: footprint,
    mergeBase: BASE,
    interdiff: [],
  };
}

async function drain(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

async function replay(commands: readonly Command[]): Promise<void> {
  const world = {
    time: 1_790_000_000_000,
    strict: false,
    agentRunning: false,
    cursor: 1,
    heads: [REVIEWED],
    kinds: new Map<string, Set<Kind>>([[REVIEWED, new Set()]]),
    answers: new Map<string, Answer>(),
    everCovered: new Set<string>(),
  };
  const head = () => world.heads[world.heads.length - 1]!;

  const rows = new Map<string, FactoryReviewCoverageVerdictRow>();
  const store: ReviewCoverageVerdictStore = {
    read: (prKey, cacheKey) => {
      const row = rows.get(prKey);
      return row?.cacheKey === cacheKey ? row : undefined;
    },
    record: (row) => {
      rows.set(row.prKey, row);
      return true;
    },
  };
  const port: ReviewCoverageDecisionPort = {
    label: "model",
    async ask(input): Promise<ReviewCoverageModelAnswer> {
      const files = (input as { postReviewChange: { files: Array<{ path: string }> } }).postReviewChange.files;
      const judged = files.find((file) => file.path.includes("/feature/"))!.path.split("/feature/")[1]!.slice(0, 40);
      const answer = world.answers.get(judged) ?? "covered";
      if (answer === "down") throw new Error("HTTP 503");
      if (answer === "covered") world.everCovered.add(judged);
      return answer === "covered"
        ? { coverage: "covered", dominant_change: "review_finding_fix", narrative_matches_diff: true, residual_risk: "low" }
        : { coverage: "needs_review", dominant_change: "new_behavior_or_feature", narrative_matches_diff: true, residual_risk: "high" };
    },
  };
  const makeRuntime = () => new FactoryReviewCoverageRuntime({
    operatorRequiresExactHead: () => world.strict,
    readDelta: async ({ currentHeadSha }) => deltaFor(currentHeadSha, world.kinds.get(currentHeadSha)!),
    resolveDecisionPort: async () => port,
    verdicts: store,
    now: () => world.time,
    modelWaitMs: 0,
  });
  let runtime = makeRuntime();

  // Oracle state, mirroring what each promise allows.
  let lastReal = new Map<string, Exclude<Answer, "down">>();
  let downAt = new Map<string, number>();
  let realByHead = new Map<string, { cursor: number; answer: Exclude<Answer, "down"> }>();
  let persisted: { key: string; answer: Exclude<Answer, "down"> } | undefined;

  const noteReal = (key: string, current: string, answer: Exclude<Answer, "down">) => {
    lastReal.set(key, answer);
    realByHead.set(current, { cursor: world.cursor, answer });
  };

  const read = async (reader: "board" | "coordinator", step: number) => {
    const current = head();
    const kinds = world.kinds.get(current)!;
    const summary: FactoryReviewCoverageSummary = await runtime.evaluate({
      prKey: PR_KEY,
      projectDir: "/example/aster",
      currentHead: current,
      baseSha: BASE,
      anchor: { reviewId: "review-1", reviewedHead: REVIEWED, settled: true, openFindings: 0, createdAt: 1, findings: [] },
      agentRunning: reader === "board" ? world.agentRunning : false,
      turnCursor: String(world.cursor),
      threads: [],
      ...(reader === "board" ? { waitUntil: world.time } : { waitForModel: true }),
    });
    await drain();
    const actual = { verdict: summary.verdict, reasonCode: summary.reasonCode };
    const label = `step ${step} ${reader} head#${world.heads.length - 1} kinds=[${[...kinds].join(",")}] cursor=${world.cursor}`;

    // Promise 1: gates and fast passes, whatever was cached.
    if (current === REVIEWED) {
      expect({ label, ...actual }).toEqual({ label, verdict: "covered", reasonCode: "exact_head" });
      return;
    }
    if (world.strict) {
      expect({ label, ...actual }).toEqual({ label, verdict: "needs_review", reasonCode: "strict_head_moved" });
      return;
    }
    if (["outside", "sensitive", "policy", "huge"].some((kind) => kinds.has(kind as Kind))) {
      expect({ label, verdict: actual.verdict, judgedBy: summary.judgedBy })
        .toEqual({ label, verdict: "needs_review", judgedBy: "deterministic" });
      return;
    }
    if (!kinds.has("inScope")) {
      expect({ label, verdict: actual.verdict, judgedBy: summary.judgedBy })
        .toEqual({ label, verdict: "covered", judgedBy: "deterministic" });
      return;
    }

    // Model-judged change. Safety: covered only after a real covering answer for this head.
    if (actual.verdict === "covered") expect({ label, everCovered: world.everCovered.has(current) }).toEqual({ label, everCovered: true });

    const key = `${current}|${world.cursor}`;
    const previous = realByHead.get(current);
    const previousExpected = previous ? ANSWERED[previous.answer] : undefined;
    const known = lastReal.get(key);
    if (known) {
      realByHead.set(current, { cursor: world.cursor, answer: known });
      expect({ label, ...actual }).toEqual({ label, ...ANSWERED[known] });
      return;
    }
    const down = downAt.get(key);
    if (down !== undefined && world.time - down < RETRY_MS) {
      // Promise 3: a failed re-ask never hides the real answer for this head.
      expect({ label, ...actual }).toEqual({ label, ...(previousExpected ?? UNAVAILABLE) });
      return;
    }
    if (reader === "board" && world.agentRunning) {
      expect({ label, ...actual }).toEqual({ label, ...(previousExpected ?? AGENT_RUNNING) });
      return;
    }
    // A fresh ask happens now.
    const answer = world.answers.get(current) ?? "covered";
    if (answer === "down") {
      downAt.set(key, world.time);
      const allowed = reader === "board"
        ? [previousExpected ?? UNAVAILABLE, ...(previousExpected ? [] : [PENDING])]
        : [previousExpected ?? UNAVAILABLE];
      expect({ label, actual, allowed: allowed.some((entry) => entry.verdict === actual.verdict && entry.reasonCode === actual.reasonCode) })
        .toEqual({ label, actual, allowed: true });
      return;
    }
    noteReal(key, current, answer);
    persisted = { key, answer };
    const fresh = ANSWERED[answer];
    // Promise 4: a background read waits for the answer; a board read may see
    // the answer, the last answer for this head, or pending.
    const allowed = reader === "coordinator"
      ? [fresh]
      : [fresh, ...(previousExpected ? [previousExpected] : [PENDING])];
    expect({ label, actual, allowed: allowed.some((entry) => entry.verdict === actual.verdict && entry.reasonCode === actual.reasonCode) })
      .toEqual({ label, actual, allowed: true });
  };

  for (const [step, cmd] of commands.entries()) {
    switch (cmd.kind) {
      case "push": {
        const next = headSha(world.heads.length);
        const kinds = new Set(world.kinds.get(head())!);
        if (cmd.change !== "rebase") kinds.add(cmd.change);
        world.heads.push(next);
        world.kinds.set(next, kinds);
        break;
      }
      case "turn":
        world.cursor += 1;
        break;
      case "agent":
        world.agentRunning = cmd.running;
        break;
      case "answer":
        world.answers.set(head(), cmd.answer);
        break;
      case "strict":
        world.strict = cmd.on;
        break;
      case "tick":
        world.time += RETRY_MS + 1;
        break;
      case "restart": {
        runtime = makeRuntime();
        lastReal = new Map(persisted ? [[persisted.key, persisted.answer]] : []);
        downAt = new Map();
        // A stored verdict re-enters memory only when a read hits its key.
        realByHead = new Map();
        break;
      }
      case "read":
        await read(cmd.reader, step);
        break;
    }
  }
}

describe("review coverage runtime model", () => {
  // Shrunk counterexample: a real covering answer, then a new turn while the
  // model is down. The failed re-ask used to replace the real answer with
  // "Decision model unavailable" for the same code.
  it("keeps a real answer for the same head when a re-ask fails", async () => {
    await replay([
      { kind: "push", change: "inScope" },
      { kind: "read", reader: "coordinator" },
      { kind: "answer", answer: "down" },
      { kind: "turn" },
      { kind: "read", reader: "coordinator" },
      { kind: "read", reader: "board" },
    ]);
  });

  it("never serves another head's answer after a push", async () => {
    await replay([
      { kind: "push", change: "inScope" },
      { kind: "read", reader: "coordinator" },
      { kind: "push", change: "inScope" },
      { kind: "answer", answer: "reject" },
      { kind: "read", reader: "coordinator" },
      { kind: "read", reader: "board" },
    ]);
  });

  it("agrees with the oracle across pushes, turns, outages, restarts and policy", async () => {
    await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 4, maxLength: 30, size: "max" }), replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });
});
