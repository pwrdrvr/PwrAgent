import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { sensitiveKind } from "@pwragent/shared/factory-landing-risk";
import {
  classifyFactoryQueueBucket,
  classifyFactoryRollback,
  findFactoryBotUpdatesWaitingOnHumanPrs,
  type FactoryQueueInput,
  type FactoryUpdateOverlapPr,
} from "@pwragent/shared/factory-proof";

const green: FactoryQueueInput = {
  lifecycle: "open", draft: false, headOid: "head", checks: "passed", checksHeadOid: "head",
  reviewCoverage: { currentHead: "head", verdict: "covered", mode: "substantial", judgedBy: "exact", reasonCode: "exact_head", reason: "" },
  openFindings: 0, mergeableState: "clean", runningTurn: false, alwaysHumanMatches: [], rollbackKind: "clean_revert",
};

const gates = fc.record({
  draft: fc.boolean(),
  runningTurn: fc.boolean(),
  checks: fc.constantFrom("passed", "pending", "failed", "absent"),
  mergeableState: fc.constantFrom("clean", "conflicting", "unknown"),
  openFindings: fc.constantFrom(0, 1),
  reviewed: fc.boolean(),
  approved: fc.boolean(),
  protectedPath: fc.boolean(),
});

function queueInput(
  gate: typeof gates extends fc.Arbitrary<infer T> ? T : never,
  rollbackKind: FactoryQueueInput["rollbackKind"],
): FactoryQueueInput {
  return {
    ...green,
    draft: gate.draft,
    runningTurn: gate.runningTurn,
    checks: gate.checks,
    checksHeadOid: gate.checks === "absent" ? undefined : "head",
    mergeableState: gate.mergeableState,
    openFindings: gate.openFindings,
    reviewCoverage: gate.reviewed ? green.reviewCoverage : undefined,
    reviewDecision: gate.approved ? "approved" : undefined,
    alwaysHumanMatches: gate.protectedPath ? [".github/workflows/ci.yml"] : [],
    rollbackKind,
    changedFiles: ["package.json", "pnpm-lock.yaml"],
    filesObserved: true,
  };
}

// "Can't undo" is the top tier of Needs you. It names PRs a Git revert cannot
// repair (irreversible operations, migrations). A dependency bump or a
// protected path is still reverted by `git revert`, so it is a review, held out
// of Ready to land, but never ranked as Can't undo.
describe("Can't undo tier", () => {
  it("never ranks a revertible PR as Can't undo, and never lands a dependency or protected-path PR unreviewed", () => {
    fc.assert(fc.property(gates, fc.constantFrom("clean_revert", "careful_deps"), (gate, rollbackKind) => {
      const decision = classifyFactoryQueueBucket(queueInput(gate, rollbackKind));
      expect(decision.reasonKind).not.toBe("cant_undo");
      if (rollbackKind === "careful_deps" || gate.protectedPath) {
        expect(decision.bucket).not.toBe("ready_to_land");
      }
    }));
  });

  it("keeps irreversible operations and migrations in the Can't undo tier", () => {
    fc.assert(fc.property(gates, fc.constantFrom("irreversible_ops", "careful_migration"), (gate, rollbackKind) => {
      fc.pre(!gate.draft && !gate.runningTurn);
      expect(classifyFactoryQueueBucket(queueInput(gate, rollbackKind)).reasonKind).toBe("cant_undo");
    }));
  });

  // Counterexample: a manifest under a `schema/` directory matched the migration
  // pattern first, so a version bump there ranked as Can't undo.
  it.each(["packages/schema/package.json", "db/migrations/pnpm-lock.yaml", "packages/auth/package.json"])(
    "classifies %s as a dependency change, not a migration",
    (path) => {
      expect(classifyFactoryRollback({ changedFiles: [path] }).kind).toBe("careful_deps");
      expect(sensitiveKind(path)).toBe("dependencies");
    },
  );

  it("reports a failing dependency update as blocked on CI", () => {
    expect(classifyFactoryQueueBucket({ ...green, rollbackKind: "careful_deps", checks: "failed" }))
      .toMatchObject({ bucket: "needs_you", reasonKind: "blocked", reasonLabel: "CI failed" });
  });

  it("reports a green protected-path PR as a review", () => {
    expect(classifyFactoryQueueBucket({ ...green, reviewCoverage: undefined, alwaysHumanMatches: [".github/workflows/ci.yml"] }))
      .toMatchObject({ bucket: "needs_you", reasonKind: "needs_review", reasonLabel: "touches policy" });
  });

  // A reviewed diff whose file list was truncated must keep the "files not inspected"
  // hold that callers raise to Can't undo, even when the visible files are manifests.
  it("keeps a truncated dependency diff on the files-not-inspected hold", () => {
    expect(classifyFactoryQueueBucket({ ...green, rollbackKind: "careful_deps", filesObserved: false }))
      .toMatchObject({ bucket: "needs_you", reasonLabel: "files not inspected" });
  });

  it("reports a green dependency update as a review", () => {
    expect(classifyFactoryQueueBucket({ ...green, rollbackKind: "careful_deps" }))
      .toMatchObject({ bucket: "needs_you", reasonKind: "needs_review", reasonLabel: "dependency change" });
  });
});

const FILES = [
  "package.json",
  "pnpm-lock.yaml",
  "packages/writer/package.json",
  ".github/workflows/ci.yml",
  ".github/workflows/publish.yml",
  "src/app.ts",
  "docs/guide.md",
] as const;
const DEPENDENCY_FILES = new Set<string>(FILES.slice(0, 5));

const overlapPr = (number: number) => fc.record({
  number: fc.constant(number),
  lifecycle: fc.constantFrom("open", "open", "merged", "closed"),
  isBot: fc.boolean(),
  firstParty: fc.constantFrom(true, true, false, undefined),
  hasOwningThread: fc.boolean(),
  changedFiles: fc.option(fc.uniqueArray(fc.constantFrom(...FILES), { minLength: 1, maxLength: 4 }), { nil: undefined }),
}) satisfies fc.Arbitrary<FactoryUpdateOverlapPr>;

const overlapPrs = fc.uniqueArray(fc.integer({ min: 1, max: 60 }), { minLength: 1, maxLength: 12, size: "max" })
  .chain((numbers) => fc.tuple(...numbers.map(overlapPr)));

// A bot dependency update that an open human PR also rewrites waits for that
// PR: landing it changes the same manifests, and the bot then rebases or
// closes the update. Until then the update is not the operator's next decision.
describe("bot updates waiting on a human PR", () => {
  it("maps exactly the unowned bot dependency updates that share a file with an open first-party human PR, to the lowest such PR", () => {
    fc.assert(fc.property(overlapPrs, (prs) => {
      const waiting = findFactoryBotUpdatesWaitingOnHumanPrs(prs);
      for (const pr of prs) {
        const files = pr.changedFiles;
        const eligible = pr.lifecycle === "open" && pr.isBot && !pr.hasOwningThread
          && Boolean(files?.length) && files!.every((file) => DEPENDENCY_FILES.has(file));
        const humans = prs
          .filter((other) => other.lifecycle === "open" && !other.isBot && other.firstParty !== false
            && other.changedFiles?.some((file) => files?.includes(file)))
          .map((other) => other.number);
        const expected = eligible && humans.length ? Math.min(...humans) : undefined;
        expect(waiting.get(pr.number)).toBe(expected);
      }
    }));
  });

  it("never lists a waiting update in Needs you or Ready to land", () => {
    fc.assert(fc.property(gates, fc.constantFrom("clean_revert", "careful_deps", "irreversible_ops"), (gate, rollbackKind) => {
      const decision = classifyFactoryQueueBucket({ ...queueInput(gate, rollbackKind), waitingOnPr: 7 });
      expect(decision.bucket).toBe("background");
    }));
  });

  // Counterexample from a real queue: twelve Dependabot PRs filled Needs you as
  // "Can't undo" while the operator's own dependency modernization PR was
  // already rewriting the same manifests.
  it("parks bot updates behind the human modernization PR they overlap", () => {
    const waiting = findFactoryBotUpdatesWaitingOnHumanPrs([
      { number: 7, lifecycle: "open", isBot: false, hasOwningThread: false,
        changedFiles: [".github/workflows/ci.yml", "package.json", "packages/writer/package.json", "pnpm-lock.yaml", "src/app.ts"] },
      { number: 8, lifecycle: "open", isBot: false, hasOwningThread: false, changedFiles: ["package.json", "src/cli.ts"] },
      { number: 3, lifecycle: "open", isBot: false, firstParty: false, hasOwningThread: false, changedFiles: ["pnpm-lock.yaml"] },
      { number: 11, lifecycle: "open", isBot: true, hasOwningThread: false,
        changedFiles: [".github/workflows/build-role.yml", ".github/workflows/codeql.yml"] },
      { number: 15, lifecycle: "open", isBot: true, hasOwningThread: false, changedFiles: ["package.json", "pnpm-lock.yaml"] },
      { number: 21, lifecycle: "open", isBot: true, hasOwningThread: false, changedFiles: ["packages/writer/package.json", "pnpm-lock.yaml"] },
      { number: 26, lifecycle: "open", isBot: true, hasOwningThread: false,
        changedFiles: [".github/workflows/ci.yml", ".github/workflows/publish.yml"] },
    ]);
    expect([...waiting]).toEqual([[15, 7], [21, 7], [26, 7]]);
    expect(classifyFactoryQueueBucket({ ...green, rollbackKind: "careful_deps", checks: "failed", waitingOnPr: 7 }))
      .toMatchObject({ bucket: "background", reasonLabel: "waiting on #7" });
  });
});
