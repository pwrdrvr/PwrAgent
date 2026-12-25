import { rmSync } from "node:fs";
import fc from "fast-check";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createSetupProposalService } from "@pwragent/owner-core/setup-proposal-service";
import type { Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import type { SetupProposalDecision } from "@pwragent/shared/setup-proposal";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { isOutcomeUnknown } from "../federation/pwf3-command-outcome";
import { requestNativeSetupProposalDecide } from "../federation/pwf3-desktop-remote-services";
import { StateDb } from "../state/state-db";
import { network } from "./helpers/pwf3-desktop-network";
import { caller, fixture, project } from "./helpers/setup-proposal-fixture";
import { createTempStateDb } from "./sqlite-test-utils";

let db: StateDb;
let tempDir: string;
beforeAll(() => {
  const temp = createTempStateDb("setup-decision-receipts-");
  tempDir = temp.tempDir;
  db = StateDb.open(temp.dbPath);
});
afterAll(() => {
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

function owner() {
  db.raw.exec("DELETE FROM setup_reports; DELETE FROM setup_result_history; DELETE FROM setup_proposals;");
  const store = new SetupProposalStore(db);
  const f = fixture(store);
  f.plan.instanceId = "owner";
  f.ports.owner = () => ({ machineId: "machine", instanceId: "owner" });
  return { store, f, service: createSetupProposalService(f.ports) };
}

async function link() {
  const graph = await network(false);
  graph.owner.caps.push("setup_proposals", "pending_request_control");
  graph.viewer.caps.push("setup_proposals", "pending_request_control");
  const sent = vi.spyOn(graph.client, "command");
  return {
    use(service: ReturnType<typeof createSetupProposalService>) {
      Object.assign(graph.owner.desktop.registry, { setupProposalOperator: service.operator });
    },
    async decide(decision: SetupProposalDecision) {
      const error = await requestNativeSetupProposalDecide(graph.client, decision).then(() => undefined, (e: unknown) => e);
      const { state, outcome } = await (sent.mock.results.at(-1)!.value as Promise<Receipt>);
      return { state, outcome, unknown: isOutcomeUnknown(error), message: error instanceof Error ? error.message : undefined };
    },
  };
}

const refused = { state: "completed", outcome: "failed", unknown: false };
type Step = { action: SetupProposalDecision["action"]; stale: boolean; missing: boolean };
const step: fc.Arbitrary<Step> = fc.record({
  action: fc.constantFrom("approve" as const, "deny" as const, "refresh" as const, "retry" as const),
  stale: fc.boolean(), missing: fc.boolean(),
});

// A receipt of `uncertain` tells the viewer that its decision may have run. The
// owner's own refusal, taken before it changes anything, must never say that.
async function replay(viewer: Awaited<ReturnType<typeof link>>, steps: Step[]) {
  const { store, service } = owner();
  viewer.use(service);
  const { id } = await service.requester.request(caller, project);
  for (const s of steps) {
    const before = store.get(id)!;
    const version = before.proposal.version + (s.stale ? 1 : 0);
    const target = { id: s.missing ? "missing" : id, version };
    const result = await viewer.decide(s.action === "approve"
      ? { ...target, action: s.action, grants: ["pr_late"] } : { ...target, action: s.action });
    if (s.stale || s.missing) expect(result).toMatchObject(refused);
    if (result.outcome !== "completed") {
      expect(result).toMatchObject(refused);
      expect(store.get(id)).toEqual(before);
    }
  }
}

it("records a decision on a replaced version as refused", async () => {
  await replay(await link(), [{ action: "deny", stale: true, missing: false }]);
});

it("records every refusal that changed nothing as failed", async () => {
  const viewer = await link();
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 8, size: "max" }), steps => replay(viewer, steps)),
    { numRuns: 5 });
});

it("keeps the outcome unknown when the owner is lost after the settings were saved", async () => {
  const viewer = await link();
  const { f, service } = owner();
  viewer.use(service);
  const p = await service.requester.request(caller, project);
  const apply = f.ports.apply;
  f.ports.apply = async (...args) => {
    const outcome = await apply(...args);
    f.ports.owner = () => undefined;
    return outcome;
  };
  const result = await viewer.decide({ id: p.id, version: p.version, action: "approve", grants: ["pr_late"] });
  expect(f.effects.applied).toEqual([["pr_late"]]);
  expect(result).toMatchObject({ state: "uncertain", unknown: true });
});

// The wake runs after the decision is saved. While it is in flight another
// window can dismiss the result, which replaces the saved record.
it.each(["approve", "deny"] as const)("reports a saved %s when its wake fails after the result was replaced", async action => {
  const { store, f, service } = owner();
  const p = await service.requester.request(caller, project);
  f.ports.resume = async done => {
    const row = store.get(done.id)!;
    expect(store.write({ ...row, sequence: row.sequence + 1, proposal: { ...row.proposal, closedAt: 1 } }, false)).toBe(true);
    throw new Error("No wake.");
  };
  const result = await service.operator.decide(action === "approve"
    ? { id: p.id, version: p.version, action, grants: ["pr_late"] } : { id: p.id, version: p.version, action });
  expect(result.status).toBe(action === "approve" ? "partial" : "denied");
});
