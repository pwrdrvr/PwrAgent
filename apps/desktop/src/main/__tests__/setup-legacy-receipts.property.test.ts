import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { createSetupProposalService } from "@pwragent/owner-core/setup-proposal-service";
import type { FactorySetupGrant, SetupProposal } from "@pwragent/shared/setup-proposal";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { approve, caller, fixture, project } from "./helpers/setup-proposal-fixture";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const grants: FactorySetupGrant[] = ["pr_late", "route_jev", "open_ready_pr", "repair_push", "semi_auto"];

/** Each round approves some grants, of which the owner confirms some. The last request is then refused. */
async function refuseRemainder(rounds: { approve: number; confirm: number }[]) {
  const db = openInMemoryStateDb();
  try {
    const store = new SetupProposalStore(db);
    const f = fixture(store);
    f.plan.requiredGrants = grants;
    f.plan.changes = grants.map((grant) => ({ grant, setting: grant, before: null, after: true }));
    let round = { approve: 0, confirm: 0 };
    f.ports.apply = async (_, approved, authorize) => {
      await authorize();
      const saved = approved.filter((grant) => round.confirm & 1 << grants.indexOf(grant));
      return {
        status: "partial", readback: saved.map((setting) => ({ setting, value: true })),
        remaining: grants.filter((grant) => !saved.includes(grant)).map((grant) => ({ grant, reason: "Not saved." })),
      };
    };
    let p = await f.requester.request(caller, project);
    // Model: whatever the operator approved and the owner confirmed stays applied.
    const kept = new Set<FactorySetupGrant>();
    for (round of rounds) {
      const approved = grants.filter((_, i) => round.approve & 1 << i);
      p = await f.operator.decide(approve(p, approved));
      for (const grant of approved) if (round.confirm & 1 << grants.indexOf(grant)) kept.add(grant);
      f.plan.revision += "+";
      p = await f.operator.decide({ action: "refresh", id: p.id, version: p.version });
    }
    await f.operator.decide({ action: "deny", id: p.id, version: p.version });
    const [current] = await f.operator.list();
    expect(new Set(current.applied?.grants)).toEqual(kept);
    const versions = Array.from({ length: current.version }, (_, i) => i + 1);
    const readable = async (requester: ReturnType<typeof createSetupProposalService>["requester"]) =>
      Promise.all(versions.map((version) => requester.status(caller, current.id, version).then((past) => past, () => null)));
    const history = await readable(f.requester);

    // Before 1.6.36 no version carried its applied changes. Nothing else about the record differs.
    db.raw.prepare("UPDATE setup_proposals SET payload = json_remove(payload, '$.proposal.applied')").run();
    db.raw.prepare("UPDATE setup_result_history SET payload = json_remove(payload, '$.applied')").run();
    const stored = db.raw.prepare("SELECT payload FROM setup_proposals").pluck().all();
    // A service that starts over these records, as after an update.
    const { operator, requester } = createSetupProposalService(f.ports);
    const archive = vi.spyOn(store, "history");
    for (let read = 0; read < 3; read++) expect(await operator.list()).toEqual([current]);
    // The archive can hold every version of a long request. Listing again must not read it again.
    expect(archive).toHaveBeenCalledTimes(rounds.length ? 1 : 0);
    // The Agent that asked reads the same history as the operator, version by version.
    expect(await readable(requester)).toEqual(history);
    // Reading a legacy receipt corrects what is shown, never the record.
    expect(db.raw.prepare("SELECT payload FROM setup_proposals").pluck().all()).toEqual(stored);
  } finally {
    db.close();
  }
}

// v3 saved four changes, v7 asked for the fifth and was refused. The card said "No changes made."
it("keeps an earlier approval visible after a legacy request's remainder is refused", () =>
  refuseRemainder([{ approve: 0b01111, confirm: 0b01111 }, { approve: 0b10000, confirm: 0 }]));

// Approved, but the owner saved only part of it, twice over. Only what was saved is claimed.
it("adds up what each earlier version really saved", () =>
  refuseRemainder([{ approve: 0b00111, confirm: 0b00101 }, { approve: 0b11000, confirm: 0 }, { approve: 0b01010, confirm: 0b01000 }]));

it("reads the same applied changes from a legacy request as from a current one", async () => {
  const mask = fc.integer({ min: 1, max: 31 });
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({ approve: mask, confirm: fc.integer({ min: 0, max: 31 }) }), { maxLength: 4 }), refuseRemainder,
  ), { numRuns: 5 });
});

// A request nobody approved carries nothing forward, so each refresh looks in the archive again.
it("reads each archived version once, however often a request is refreshed", async () => {
  const db = openInMemoryStateDb();
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const store = new SetupProposalStore(db);
    const f = fixture(store);
    const archive = vi.spyOn(store, "history");
    let p = await f.requester.request(caller, project);
    for (let refresh = 0; refresh < 20; refresh++) {
      now += 1_000_000_000;
      [p] = await f.operator.list();
      f.plan.revision += "+";
      p = await f.operator.decide({ action: "refresh", id: p.id, version: p.version });
    }
    await f.operator.list();
    expect(p.version).toBe(21);
    expect(archive.mock.results.flatMap(({ value }) => value as SetupProposal[]).map(({ version }) => version))
      .toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  } finally {
    clock.mockRestore();
    db.close();
  }
});
