import { act, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { expect, it } from "vitest";
import type {
  FactoryEvidenceSnapshot, FactoryProjectProjection, FactoryProjectPullRequest, FactoryProjectReadRequest,
} from "@pwragent/shared/factory-projection";
import { factoryRows, factoryTrack } from "../factory-board";
import { useFactoryReads } from "../useFactoryReads";

/**
 * The board never shows an older GitHub observation of a PR's checks than the
 * newest one it read. Every read returns the list, and the list carries the
 * check rollup of each head, so after any read a row must agree with it.
 */
type Checks = "passed" | "failed" | "pending";
type Command =
  | { kind: "checks"; pr: number; state: Checks }
  | { kind: "push"; pr: number }
  | { kind: "refresh" }
  | { kind: "open"; pr: number };

const PRS = [1, 2, 3];
const BASE = "b".repeat(40);
const scope = { projectKey: "directory:/example/aster", repository: "Aster" };
const repository = { host: "github.com", owner: "northwind-labs", name: "Aster", id: "R_aster" } as const;
const oid = (n: number) => n.toString(16).padStart(40, "0");

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("checks" as const), pr: fc.constantFrom(...PRS), state: fc.constantFrom<Checks>("passed", "failed", "pending") }),
  fc.record({ kind: fc.constant("push" as const), pr: fc.constantFrom(...PRS) }),
  fc.constant({ kind: "refresh" as const }),
  fc.record({ kind: fc.constant("open" as const), pr: fc.constantFrom(...PRS) }),
);
const scenario = fc.array(command, { minLength: 1, maxLength: 16, size: "max" });

async function replay(commands: Command[]) {
  let heads = 0;
  const world = new Map(PRS.map((number) => [number, { head: oid(++heads), checks: "pending" as Checks }]));
  let observedAt = 0;
  const row = (number: number): FactoryProjectPullRequest => ({
    number, title: `PR ${number}`, url: `https://github.com/northwind-labs/Aster/pull/${number}`,
    lifecycle: "open", draft: false, firstParty: true,
    revision: { headOid: world.get(number)!.head, baseOid: BASE },
    activity: { checks: world.get(number)!.checks },
  });
  const read = async (request: FactoryProjectReadRequest): Promise<FactoryProjectProjection> => {
    const projection: FactoryProjectProjection = {
      projectKey: scope.projectKey, repository, authority: { source: "local_owner_github", observedAt: ++observedAt },
      inventory: "observed", truncated: false, pullRequests: PRS.map(row),
    };
    const selection = request.selection;
    if (!selection) return projection;
    const { head, checks } = world.get(selection.number)!;
    const { activity: _unused, ...pullRequest } = row(selection.number);
    const evidence: FactoryEvidenceSnapshot = {
      pullRequest, revision: { headOid: head, baseOid: BASE },
      revisionState: selection.expected && selection.expected.headOid !== head ? "head_changed" : "current",
      // No required checks are selected, so a green head reads as inconclusive, as the collector reports it.
      ci: checks === "passed" ? "inconclusive" : checks,
      review: "absent", reviewCoverage: "complete", candidate: { kind: "none" }, receipts: [], digest: `${head}:${checks}`,
    };
    return { ...projection, selected: { kind: "observed", evidence } };
  };

  const hook = renderHook(() => useFactoryReads(read));
  const seen = new Map<number, { head: string; checks: Checks }>();
  try {
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "checks") {
        world.get(cmd.pr)!.checks = cmd.state;
        continue;
      }
      if (cmd.kind === "push") {
        world.set(cmd.pr, { head: oid(++heads), checks: "pending" });
        continue;
      }
      if (cmd.kind === "open" && !hook.result.current.board?.inventory) continue;
      await act(async () => {
        if (cmd.kind === "refresh") await hook.result.current.readScope(scope);
        else await hook.result.current.readPr(cmd.pr, false);
      });
      for (const number of PRS) seen.set(number, { ...world.get(number)! });

      const board = hook.result.current.board!;
      const evidence = new Map<number, FactoryEvidenceSnapshot>();
      for (const [number, detail] of board.details) if (detail.evidence) evidence.set(number, detail.evidence);
      for (const shown of factoryRows(board.inventory, board.branch, evidence)) {
        const latest = seen.get(shown.pr!.number)!;
        const track = factoryTrack(shown);
        const label = `${step}: ${cmd.kind} #${shown.pr!.number}, GitHub last said ${latest.checks}`;
        if (latest.checks === "failed") {
          expect({ label, lane: shown.lane, checks: track.Verify }).toEqual({ label, lane: "Needs you", checks: "blocked" });
        } else {
          expect({ label, checks: track.Verify === "blocked" && shown.evidence?.revisionState === "current" })
            .toEqual({ label, checks: false });
        }
        if (latest.checks !== "passed") expect({ label, done: track.Verify === "done" }).toEqual({ label, done: false });
        if (latest.checks === "passed" && shown.evidence?.revisionState !== "head_changed") {
          expect({ label, checks: track.Verify }).toEqual({ label, checks: "done" });
        }
      }
    }
  } finally {
    hook.unmount();
  }
}

// The shrunk counterexample: evidence read while checks were pending outranked
// a later list that saw them pass, so the row stayed in Now with Checks running.
it("drops evidence read before GitHub's checks changed at the same head", () => replay([
  { kind: "refresh" }, { kind: "open", pr: 3 }, { kind: "checks", pr: 3, state: "passed" }, { kind: "refresh" },
]));

// The same stale evidence hid a failure: the row stayed in Now instead of Needs you.
it("moves a PR to Needs you when its checks fail after its evidence was read", () => replay([
  { kind: "refresh" }, { kind: "open", pr: 2 }, { kind: "checks", pr: 2, state: "failed" }, { kind: "refresh" },
]));

it("agrees with the newest GitHub check observation after every read", async () => {
  await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: 5 });
});
