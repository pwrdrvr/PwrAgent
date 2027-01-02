import { FactoryProfileOwner } from "@pwragent/owner-core/factory-profile-owner";
import { expect, it, vi } from "vitest";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { desktopSetupProposals } from "../factory/setup-proposal-owner";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { StateDb } from "../state/state-db";
import { MockBackendClient } from "./helpers/backend-registry-fixture";
import { approve, caller, fixture, project } from "./helpers/setup-proposal-fixture";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

// The only safe retry boundary is *before* provider dispatch. Queue acceptance
// itself isn't durable proof of dispatch. Each restart gets a fresh queue and DB handle.
for (const cut of ["terminal", "queued", "dispatch", "lost-ack", "accepted"] as const) {
  it("recovers the same report once across a cut at " + cut, async () => {
    const { dbPath, tempDir } = createTempStateDb("setup-report-");
    let db = StateDb.open(dbPath);
    const f = fixture(new SetupProposalStore(db));
    let committed!: () => void;
    const terminal = new Promise<void>(resolve => { committed = resolve; });
    f.ports.resume = () => {
      committed();
      return new Promise(() => {});
    };
    const p = await f.requester.request(caller, project);
    void f.operator.decide(approve(p));
    await terminal;
    const operation = "setup:" + p.id + ":1";
    const attempts: string[] = [];
    const sent: string[] = [];
    let machineId = "other";
    async function restart(stage?: typeof cut) {
      db.close();
      db = StateDb.open(dbPath);
      const store = new SetupProposalStore(db);
      const overlay = new SqliteOverlayStore(db);
      const client = new MockBackendClient({ threads: [], startTurnResults: [
        { threadId: caller.threadId, turnId: "report" },
      ] });
      const registry = createDesktopBackendRegistry({ codexClient: client, overlayStore: overlay, threadTitleGenerationService: null });
      const service = desktopSetupProposals(registry, store, overlay, f.ports, () => ({ instanceId: "local", machineId }));
      const wake = vi.spyOn(registry, "deliverOwnerWakeup");
      try {
        if (stage === "queued") {
          await registry.publishLocalEvent({ backend: "codex", notification: {
            method: "turn/started", params: { threadId: caller.threadId, turnId: "busy", turn: { id: "busy" } },
          } });
        }
        if (stage === "lost-ack") {
          vi.spyOn(store, "settleReport").mockImplementationOnce(() => { throw new Error("crash before ack"); });
        }
        if (stage === "dispatch") {
          // Simulate provider acceptance with lost response before the durable ack.
          vi.spyOn(client, "startTurn").mockImplementationOnce(async () => {
            sent.push(operation);
            throw new Error("lost response");
          });
        }
        await Promise.all([service.operator.list(), service.operator.list()]);
        await service.operator.list();
        if (stage === "lost-ack") expect(store.reports({ machineId, instanceId: "local" })[0]?.dispatch).toBeTruthy();
        for (const [target, id] of wake.mock.calls) {
          expect(target).toMatchObject({ backend: caller.backend, threadId: caller.threadId, registeredIn: { turnId: caller.turnId } });
          attempts.push(id);
        }
        if (stage === "queued") expect(registry.hasQueuedTurn({ ...caller, queueEntryId: operation })).toBe(true);
        for (const call of client.startTurnCalls) sent.push(call.threadId === caller.threadId ? operation : "wrong thread");
        return store.get(p.id)!.proposal;
      } finally {
        await registry.close();
      }
    }
    try {
      await restart();
      expect(attempts).toEqual([]);
      machineId = "machine";
      if (cut !== "terminal") await restart(cut);
      const result = await restart();
      await restart();
      expect(attempts).toEqual(cut === "queued" ? [operation, operation] : [operation]);
      expect(sent).toEqual([operation]);
      expect(result.deliveryUncertain === true).toBe(cut === "dispatch" || cut === "lost-ack");
      expect(result.outcome?.readback).toEqual([{ setting: "workflow", value: "effective" }]);
      expect(f.effects.applied).toEqual([["pr_late"]]);
      expect(f.effects.created).toBe(1);
    } finally {
      db.close();
      removeTempStateDbDir(tempDir);
    }
  });
}

it("fences replay by operation, owner and origin even outside the card window, without per-replay writes", async () => {
  const { dbPath, tempDir } = createTempStateDb("setup-replay-");
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const db = StateDb.open(dbPath);
  const store = new SetupProposalStore(db);
  const local = { instanceId: "local", machineId: "machine" };
  const f = fixture(store);
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [] }), overlayStore: new SqliteOverlayStore(db), threadTitleGenerationService: null,
  });
  try {
    const p = await f.requester.request(caller, project);
    await f.operator.decide({ action: "deny", id: p.id, version: p.version });
    const terminal = store.get(p.id)!;
    for (let i = 1; i <= 101; i++) {
      expect(store.write({ ...terminal, sequence: 1, proposal: {
        ...terminal.proposal, id: "recent-" + i, createdAt: p.createdAt + 1,
      } })).toBe(true);
    }
    // Timestamps can coincide after an operator batch. The newest 100
    // terminal receipts must be selected in the same order they are shown.
    expect(store.list().map(row => row.proposal.id)).toEqual(
      Array.from({ length: 100 }, (_, i) => "recent-" + (101 - i)),
    );
    const wake = vi.spyOn(registry, "deliverOwnerWakeup").mockResolvedValue(undefined);
    const service = desktopSetupProposals(registry, store, new SqliteOverlayStore(db), f.ports, () => local);
    await service.operator.list();
    expect(wake).toHaveBeenCalledOnce();
    const [{ text }, id] = wake.mock.calls[0]!;
    const entry = { ...p.origin, id };
    const gate = registry.setupReports!;
    expect(store.reports({ ...local, instanceId: "foreign" })).toEqual([]);
    expect(gate.claim({ ...entry, threadId: "other" }, text)).toBeUndefined();
    expect(gate.claim(entry, "substituted")).toBeUndefined();
    expect(gate.claim({ ...entry, id: id + "1" }, text)).toBeUndefined();
    const { writes } = await measureSqliteWrites(async () => {
      const ack = gate.claim(entry, text);
      expect(ack).toBeDefined();
      expect(gate.claim(entry, text)).toBeUndefined();
      ack!("accepted");
      for (const n of [8, 16, 32]) {
        for (let i = 0; i < n; i++) expect(gate.claim(entry, text)).toBeUndefined();
      }
    });
    expect(store.reports(local)).toEqual([]);
    expectSqliteWriteBudget({ scenario: "setup-report", note: "Fence and acknowledge a report, including replay.", writes });
    expect(f.effects.applied).toEqual([]);
  } finally {
    await registry.close();
    db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});

it("refreshes once when reconciling a batch of interrupted report acknowledgements", async () => {
  const { dbPath, tempDir } = createTempStateDb("setup-reports-");
  const db = StateDb.open(dbPath);
  const store = new SetupProposalStore(db);
  const overlay = new SqliteOverlayStore(db);
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [] }), overlayStore: overlay, threadTitleGenerationService: null,
  });
  const local = { instanceId: "local", machineId: "machine" };
  const f = fixture(store);
  try {
    for (const turnId of ["one", "two", "three"]) {
      const p = await f.requester.request({ ...caller, turnId }, project);
      await f.operator.decide({ action: "deny", id: p.id, version: p.version });
      expect(store.claimReport(local, "setup:" + p.id + ":1", "previous")).toBe(true);
    }
    const service = desktopSetupProposals(registry, store, overlay, f.ports, () => local);
    const changed = vi.fn();
    service.operator.subscribe(changed);
    const results = await Promise.all([service.operator.list(), service.operator.list()]);
    for (const rows of results) expect(rows.map(r => r.deliveryUncertain)).toEqual([true, true, true]);
    expect(changed).toHaveBeenCalledOnce();
    expect(store.reports(local)).toEqual([]);
  } finally {
    await registry.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("rebuilds approval navigation after automatic and explicit lease transfers with no proposal writes", async () => {
  const { dbPath, tempDir } = createTempStateDb("setup-ownership-");
  const db = StateDb.open(dbPath);
  const store = new SetupProposalStore(db);
  const overlay = new SqliteOverlayStore(db);
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [] }), overlayStore: overlay, threadTitleGenerationService: null,
  });
  let held = false;
  const acquire = () => { held = true; return { acquired: true } as const; };
  const lease = new FactoryProfileOwner({
    snapshot: () => ({ instanceId: "runtime", leaseHeld: held }),
    shouldRetryAcquisition: () => true, acquire, takeOverFactoryLease: acquire,
  });
  try {
    const f = fixture(store);
    const p = await f.requester.request(caller, project);
    const service = desktopSetupProposals(registry, store, overlay, f.ports,
      () => lease.status().held ? f.ports.owner() : undefined, lease);
    registry.setupProposalOperator = service.operator;
    const projected = () => registry.getNavigationPendingRequestThreadKeysByKind().approvalRequestThreadKeys.has("codex:ordinary");
    await new Promise(resolve => setImmediate(resolve));
    expect(projected()).toBe(false);
    expect(lease.recover()).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(projected()).toBe(true);
    held = false;
    lease.status();
    await new Promise(resolve => setImmediate(resolve));
    expect(projected()).toBe(false);
    expect(lease.takeOver("other").held).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(projected()).toBe(true);
    expect(store.get(p.id)?.sequence).toBe(1);
  } finally {
    registry.setupProposalOperator = undefined;
    await registry.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});
