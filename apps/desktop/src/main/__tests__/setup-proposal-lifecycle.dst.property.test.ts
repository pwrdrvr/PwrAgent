import { rmSync } from "node:fs";
import fc from "fast-check";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createSetupProposalService } from "@pwragent/owner-core/setup-proposal-service";
import type { SetupProposal, SetupProposalDecision } from "@pwragent/shared/setup-proposal";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { StateDb } from "../state/state-db";
import { createSimulatedClock, drainSchedulerUntil } from "./helpers/dst-kit";
import { fixture, project } from "./helpers/setup-proposal-fixture";
import { createTempStateDb } from "./sqlite-test-utils";

let db: StateDb;
let tempDir: string;
beforeAll(() => {
  const temp = createTempStateDb("setup-lifecycle-");
  tempDir = temp.tempDir;
  db = StateDb.open(temp.dbPath);
});
afterAll(() => {
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

type Command =
  | { kind: "request"; thread: number; turn: number }
  | { kind: "decide"; card: number; action: SetupProposalDecision["action"]; stale: boolean }
  | { kind: "read" }
  | { kind: "restart" }
  | { kind: "clock"; delta: number }
  | { kind: "blocked"; value: boolean }
  | { kind: "wakes"; fail: boolean }
  | { kind: "head"; value: string };

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("request" as const), thread: fc.nat(1), turn: fc.nat(2) }) },
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("decide" as const), card: fc.nat(5),
    action: fc.constantFrom("approve" as const, "deny" as const, "refresh" as const, "retry" as const), stale: fc.boolean() }) },
  fc.constant({ kind: "read" as const }),
  fc.constant({ kind: "restart" as const }),
  fc.record({ kind: fc.constant("clock" as const), delta: fc.constantFrom(-1_000, 1, 899_999, 900_000) }),
  fc.record({ kind: fc.constant("blocked" as const), value: fc.boolean() }),
  fc.record({ kind: fc.constant("wakes" as const), fail: fc.boolean() }),
  fc.record({ kind: fc.constant("head" as const), value: fc.constantFrom("abc", "def") }),
);

const otherRequest = "Another setup request is open for this thread and project. Use that request.";
const finished = (p: SetupProposal) => !["pending", "blocked", "applying"].includes(p.status);
// The only reasons an operator's click may be refused.
const explained = [
  "Proposal version changed.", "Proposal cannot be refreshed.", "Select at least one unblocked grant.",
  otherRequest,
  "Another setup request for this project is being applied. Try again when it finishes.",
];

/**
 * Two threads share one project. Batches of commands overlap at every owner
 * read, worker lookup, settings read and wake. Whatever the order, a thread has
 * one open request, each approval saves once, each result wakes its thread once,
 * replaced results stay readable, and a refused click says why.
 */
async function replay(s: fc.Scheduler, batches: Command[][]) {
  const clock = createSimulatedClock();
  try {
    db.raw.exec("DELETE FROM setup_reports; DELETE FROM setup_result_history; DELETE FROM setup_proposals;");
    const store = new SetupProposalStore(db);
    const f = fixture(store);
    const { ports, plan } = f;
    let lease = "lease-0";
    ports.owner = () => ({ machineId: "machine", instanceId: "local", leaseId: lease });
    ports.origin = (ref, key) => ref.threadId.startsWith("thread-") && key === project ? { title: ref.threadId } : undefined;
    const wakes: string[] = [];
    let wakesFail = false;
    ports.resume = async p => {
      wakes.push(p.id + ":" + p.version);
      const fails = wakesFail;
      // Reject after the scheduled step; scheduleFunction would leave the rejection unhandled.
      await s.schedule(Promise.resolve(), "resume");
      if (fails) throw new Error("No wake.");
    };
    const saves: string[] = [];
    ports.apply = async (_plan, _grants, authorize) => {
      await authorize();
      const applying = store.list().filter(row => row.proposal.status === "applying");
      expect(applying).toHaveLength(1);
      saves.push(applying[0].proposal.id + ":" + applying[0].proposal.version);
      return { status: "partial", readback: [{ setting: "workflow", value: "effective" }],
        remaining: [{ grant: "route_jev", reason: "Not approved." }] };
    };
    ports.candidate = s.scheduleFunction(ports.candidate);
    ports.create = s.scheduleFunction(ports.create);
    ports.inspect = s.scheduleFunction(ports.inspect);
    ports.plan = s.scheduleFunction(ports.plan);
    let service = createSetupProposalService(ports);
    const ends = new Map<string, SetupProposal>();
    const approved = new Set<string>();
    const answered = new Set<string>();
    const cards = () => store.list().map(row => row.proposal);
    function observe() {
      const rows = cards();
      for (const thread of ["thread-0", "thread-1"]) {
        expect(rows.filter(p => p.origin.threadId === thread && !finished(p)).length, "open requests").toBeLessThanOrEqual(1);
      }
      expect(rows.filter(p => p.status === "applying").length, "applications").toBeLessThanOrEqual(1);
      for (const p of rows) if (finished(p)) ends.set(p.id + ":" + p.version, p);
    }
    async function run(c: Command, alone: boolean) {
      await s.schedule(Promise.resolve(), c.kind);
      if (c.kind === "request") {
        const p = await service.requester.request({ backend: "codex", threadId: "thread-" + c.thread, turnId: "turn-" + c.turn }, project);
        expect(p.origin.threadId).toBe("thread-" + c.thread);
      } else if (c.kind === "decide") {
        const all = cards();
        if (!all.length) return;
        const p = all[c.card % all.length];
        const version = c.stale ? Math.max(1, p.version - 1) : p.version;
        if (c.action === "approve") approved.add(p.id + ":" + version);
        const before = JSON.stringify(p);
        try {
          await service.operator.decide(c.action === "approve"
            ? { id: p.id, version, action: c.action, grants: ["pr_late"] } : { id: p.id, version, action: c.action });
          if (c.action === "approve") answered.add(p.id + ":" + version);
        } catch (error) {
          const { message } = error as Error;
          expect(explained, `${c.action} ${before}`).toContain(message);
          if (alone && message === otherRequest) {
            expect(cards().filter(other => other.id !== p.id && other.origin.threadId === p.origin.threadId && !finished(other)
              && clock.now() >= other.createdAt && clock.now() < other.expiresAt), "usable request").toHaveLength(1);
          }
        }
      } else if (c.kind === "read") await service.operator.list();
      else if (c.kind === "restart") {
        lease = "lease-" + (Number(lease.slice(6)) + 1);
        service = createSetupProposalService(ports);
      } else if (c.kind === "clock") clock.jump(c.delta);
      else if (c.kind === "wakes") wakesFail = c.fail;
      else if (c.kind === "blocked") plan.prerequisites = c.value ? [
        { grant: "pr_late", reason: "Missing.", kind: "configuration" }, { grant: "route_jev", reason: "Missing.", kind: "configuration" }] : [];
      else plan.head = c.value;
      observe();
    }
    const trace = async () => {
      for (const batch of batches) {
        const results = await Promise.allSettled(batch.map(c => run(c, batch.length === 1)));
        for (const [i, result] of results.entries()) {
          if (result.status === "fulfilled") continue;
          const { message } = result.reason as Error;
          // Losing the owner mid-command is reported by the owner itself.
          if (batch.some(c => c.kind === "restart") && /ownership changed|origin or owner changed/.test(message)) continue;
          throw new Error(JSON.stringify(batch[i]), { cause: result.reason });
        }
        observe();
      }
      await service.operator.list();
      observe();
      expect(cards().filter(p => p.status === "applying"), "abandoned application").toEqual([]);
      expect(new Set(saves).size, "one save per approval").toBe(saves.length);
      for (const saved of saves) expect(approved.has(saved), "saved without approval").toBe(true);
      // A lost owner cannot answer. Otherwise a save is never reported as a refusal.
      if (lease === "lease-0") for (const saved of saves) expect(answered.has(saved), "saved but refused").toBe(true);
      expect(new Set(wakes).size, "one wake per result").toBe(wakes.length);
      for (const [name, p] of ends) {
        expect(wakes, "result without wake").toContain(name);
        const read = await service.requester.status({ backend: "codex", threadId: p.origin.threadId }, p.id, p.version);
        expect({ version: read.version, readback: read.outcome?.readback }).toEqual({ version: p.version, readback: p.outcome?.readback });
      }
    };
    let done = false;
    const pending = trace().finally(() => { done = true; });
    void pending.catch(() => undefined);
    await drainSchedulerUntil(s, () => done, 5_000);
    await pending;
  } finally {
    clock.restore();
  }
}

const inOrder = () => fc.sample(fc.scheduler(), { numRuns: 1, seed: 1 })[0];
const decide = (card: number, action: SetupProposalDecision["action"]): Command => ({ kind: "decide", card, action, stale: false });

// "Propose remaining changes" on an earlier result reported "Setup changed or
// another application is in progress", though nothing had changed or was running.
it("says that another request is open when an earlier result is refreshed", () => replay(inOrder(), [
  [{ kind: "request", thread: 0, turn: 0 }], [decide(0, "approve")],
  [{ kind: "clock", delta: 1 }], [{ kind: "request", thread: 0, turn: 1 }], [decide(1, "refresh")],
]));

it("closes an overdue request instead of sending the operator to it", () => replay(inOrder(), [
  [{ kind: "request", thread: 0, turn: 0 }], [decide(0, "approve")],
  [{ kind: "clock", delta: 1 }], [{ kind: "request", thread: 0, turn: 1 }],
  [{ kind: "clock", delta: 900_000 }], [decide(1, "refresh")],
]));

// The operator closes the partial result while its failing wake is in flight (the last two tasks).
it("answers a saved approval whose result is closed before its wake fails", () => replay(
  fc.schedulerFor([1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 6, 13]), [
    [{ kind: "wakes", fail: true }], [{ kind: "request", thread: 0, turn: 0 }], [decide(0, "approve"), decide(0, "deny")],
  ],
));
it("keeps one open request, one save per approval, one wake per result and readable history", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(),
    fc.array(fc.array(command, { minLength: 1, maxLength: 5, size: "max" }), { minLength: 1, maxLength: 10, size: "max" }), replay),
  { numRuns: 5 });
});
