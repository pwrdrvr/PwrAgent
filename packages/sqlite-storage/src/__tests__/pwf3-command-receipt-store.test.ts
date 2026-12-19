import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import fc from "fast-check";
import { DurableTurnRequestService } from "@pwragent/owner-core/durable-turn-request-service";
import { canonicalDurableSteerRequest, canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import { CommandReceipts, commandHash, type CommandWork } from "@pwragent/owner-core/pwf3-command-receipts";
import { durableFederationCallerScope, DURABLE_TURN_REQUEST_RETENTION_MS } from "@pwragent/shared/contracts/durable-turn-requests";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import type { Dispatch } from "@pwragent/shared/contracts/pwf3-registry";
import { SqliteCommandReceiptStore } from "../pwf3-command-receipt-store";
import { SqliteDurableTurnRequestStore } from "../durable-turn-request-store";
import { attachSqliteWriteMetrics, measureSqliteWrites } from "../sqlite-write-metrics";
import { StateDb } from "../state-db";

function profile() {
  const directory = mkdtempSync(join(tmpdir(), "pwf3-inbox-"));
  const handles = new Set<StateDb>();
  onTestFinished(() => {
    for (const db of handles) if (db.raw.open) db.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  return () => {
    const db = StateDb.open(join(directory, "state.db"));
    handles.add(db);
    return db;
  };
}

it("adds the command log when reopening an existing WAL profile", () => {
  const open = profile();
  const db = open();
  db.raw.exec("DROP TABLE IF EXISTS pwf3_command_events");
  db.close();
  const reopened = open();
  expect(reopened.raw.pragma("journal_mode", { simple: true })).toBe("wal");
  expect(reopened.raw.prepare("SELECT name FROM sqlite_master WHERE name = 'pwf3_command_events'").get()).toBeDefined();
});

const caller = { authenticatedOrigin: "peer", callerNamespace: "phone:device-key", grants: 7n };
const scope = durableFederationCallerScope(caller.authenticatedOrigin, caller.callerNamespace);
const target = { backend: "codex", threadId: "a" } as const;
const lookup = { tag: "turn.queue", owner: "owner", requestId: "req", target, callerScope: caller.callerNamespace } as const;
const expiry = 100 + DURABLE_TURN_REQUEST_RETENTION_MS;
const body = "command text must never enter the receipt log";

// Test codec for the subset of dispatch hashes used here.
function encode(value: DetCbor) {
  return new TextEncoder().encode(JSON.stringify(value, (_, item) => typeof item === "bigint" ? String(item) : item instanceof Map ? [...item] : item));
}

async function command(requestId = "req", createdAt = 100, input = body) {
  const request = {
    ...lookup, requestId, typedInput: { input }, createdAtMs: BigInt(createdAt), payloadHash: new Uint8Array(32),
  } satisfies Dispatch;
  return { ...request, payloadHash: await commandHash(request, encode) };
}

function engine(store: SqliteCommandReceiptStore, now = 100) {
  return new CommandReceipts("owner", store, encode, () => now);
}

const dispatched = () => Promise.resolve({ state: "dispatched" as const });

it("rolls back the event with the work ID and reopens at the last committed cursor", async () => {
  const open = profile();
  const db = open();
  const store = new SqliteCommandReceiptStore(db);
  const run = vi.fn(dispatched);
  const input = await command();
  const result = await engine(store).dispatch(caller, input, run);
  const key = JSON.stringify(["owner", scope, input.requestId]);
  const saved = store.read(key)!;
  expect(saved.workId).toBe(result.queueEntryId);
  expect(result.snapshot.seq).toBe(3n);
  expect(() => store.transaction(() => {
    store.write(key, { ...saved, workId: "lost", receipt: { ...result, snapshot: store.advance(key) } });
    throw new Error("rollback");
  })).toThrow("rollback");
  expect(() => store.transaction(() => {
    const receipt = { ...result, snapshot: store.advance(key), typedInput: input.typedInput };
    store.write(key, { ...saved, receipt });
  })).toThrow();
  db.close();

  const reopened = open();
  const next = new SqliteCommandReceiptStore(reopened);
  expect(next.read(key)).toEqual(saved);
  expect(next.snapshot(key)).toEqual(result.snapshot);
  expect(await engine(next).dispatch(caller, input, run)).toEqual(result);
  await expect(engine(next).dispatch(caller, await command("req", 100, "changed"), run))
    .rejects.toMatchObject({ code: E.ERR_CONFLICT });
  expect(run).toHaveBeenCalledTimes(1);
  expect(reopened.raw.prepare("SELECT seq FROM pwf3_command_events ORDER BY seq").pluck().all()).toEqual([1, 2, 3]);
  expect(JSON.stringify(reopened.raw.prepare("SELECT * FROM pwf3_command_events").all())).not.toContain(body);
});

it("recovers an interrupted admission with the same work ID and never reclaims a dispatched effect", async () => {
  const open = profile();
  const db = open();
  const store = new SqliteCommandReceiptStore(db);
  const input = await command();
  // Simulate loss between the committed acceptance and the claim.
  db.raw.exec(`CREATE TEMP TRIGGER stop_claim BEFORE INSERT ON pwf3_command_events
    WHEN NEW.seq = 2 BEGIN SELECT RAISE(ABORT, 'power loss'); END`);
  const run = vi.fn(async (_work: CommandWork) => ({ state: "accepted" as const }));
  await expect(engine(store).dispatch(caller, input, run)).rejects.toThrow("power loss");
  expect(run).not.toHaveBeenCalled();
  const prior = engine(store).lookup(caller, lookup);
  expect(prior.snapshot.seq).toBe(1n);
  db.close();
  const resumed = new SqliteCommandReceiptStore(open());
  const queued = await engine(resumed).dispatch(caller, input, run);
  expect(run.mock.calls[0][0].workId).toBe(prior.queueEntryId);
  expect(queued.snapshot).toEqual({ epoch: prior.snapshot.epoch, seq: 3n });
  expect(await engine(new SqliteCommandReceiptStore(open())).dispatch(caller, input, run)).toEqual(queued);
  expect(run).toHaveBeenCalledTimes(1);
});

it("never repeats an effect when completion could not commit after dispatch", async () => {
  const open = profile();
  const db = open();
  db.raw.exec(`CREATE TEMP TRIGGER stop_completion BEFORE INSERT ON pwf3_command_events
    WHEN NEW.seq = 3 BEGIN SELECT RAISE(ABORT, 'lost completion'); END`);
  const run = vi.fn(dispatched);
  const input = await command();
  await expect(engine(new SqliteCommandReceiptStore(db)).dispatch(caller, input, run)).rejects.toThrow("lost completion");
  db.close();
  const reopened = new SqliteCommandReceiptStore(open());
  const claim = engine(reopened).lookup(caller, lookup);
  expect(claim).toMatchObject({ state: "dispatching", snapshot: { seq: 2n } });
  expect(await engine(reopened, 300100).dispatch(caller, input, run)).toMatchObject({
    state: "uncertain", queueEntryId: claim.queueEntryId, snapshot: { epoch: claim.snapshot.epoch, seq: 3n },
  });
  expect(run).toHaveBeenCalledTimes(1);
});

it("fences legacy start and steer against a native claim on another WAL handle until expiry", async () => {
  const open = profile();
  const native = engine(new SqliteCommandReceiptStore(open()));
  const storage = new SqliteDurableTurnRequestStore(open());
  const id = "00000000-0000-4000-8000-000000000001";
  let now = 101;
  const dispatch = vi.fn(async () => ({ ...target, turnId: "turn" }));
  const steer = vi.fn(async () => ({ ...target, ok: true, requestId: id, turnId: "turn", disposition: "steered" } as const));
  const legacy = new DurableTurnRequestService({
    storage, ownerInstanceId: "owner", now: () => now, authorize: async () => {}, dispatch, steer,
  });
  const start = {
    clientRequest: { version: 1 as const, id, createdAt: now, payloadHash: "" },
    request: { ...target, input: [{ type: "text" as const, text: body }] },
  };
  const control = { clientRequest: { ...start.clientRequest }, request: { ...start.request, expectedTurnId: "turn" } };
  start.clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest("owner", start)).digest("hex");
  control.clientRequest.payloadHash = createHash("sha256").update(canonicalDurableSteerRequest("owner", control)).digest("hex");
  await native.dispatch(caller, await command(id), dispatched);
  await expect(legacy.submit(scope, start)).rejects.toMatchObject({ code: "request_conflict" });
  await expect(legacy.submitSteer(scope, control)).rejects.toMatchObject({ code: "request_conflict" });
  expect(storage.count()).toBe(0);
  expect(dispatch).not.toHaveBeenCalled();
  expect(steer).not.toHaveBeenCalled();
  now = expiry;
  expect((await legacy.submit(scope, start)).state).toBe("dispatched");
  expect(dispatch).toHaveBeenCalledOnce();
});

function seedLegacy(db: StateDb, steerExpiry = expiry) {
  const legacy = new SqliteDurableTurnRequestStore(db);
  const row = {
    version: 1, ownerInstanceId: "owner", id: "req", ...target, payloadHash: "ab".repeat(32),
    state: "dispatching", acceptedAt: 100, updatedAt: 100, expiresAt: expiry, queueEntryId: "old",
  } as const;
  legacy.insert(scope, row);
  legacy.insert(JSON.stringify(["steerTurn", scope]), { ...row, operation: "steerTurn", queueEntryId: "steer", expiresAt: steerExpiry });
  return legacy;
}

it("updates both legacy inboxes atomically without creating a native claim", async () => {
  const open = profile();
  const db = open();
  const legacy = seedLegacy(db);
  const store = new SqliteCommandReceiptStore(db);
  const service = engine(store, 300100);
  const start = { ...lookup, tag: "turn.start" as const };
  db.raw.exec(`CREATE TEMP TRIGGER stop_bridge BEFORE UPDATE ON durable_turn_requests
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  expect(() => service.lookup(caller, start)).toThrow("interrupted");
  expect(legacy.read(scope, "req")?.state).toBe("dispatching");
  expect(db.raw.prepare("SELECT count(*) FROM pwf3_command_events").pluck().get()).toBe(0);
  db.raw.exec("DROP TRIGGER stop_bridge");
  expect(service.lookup(caller, start)).toMatchObject({ state: "uncertain", queueEntryId: "old" });
  expect(service.lookup(caller, { ...lookup, tag: "turn.steer" })).toMatchObject({ state: "uncertain", queueEntryId: "steer" });
  expect(legacy.read(scope, "req")?.state).toBe("uncertain");
  expect(legacy.read(JSON.stringify(["steerTurn", scope]), "req")?.state).toBe("uncertain");
  expect(store.read(JSON.stringify(["owner", scope, "req"]))).toBeUndefined();
  await expect(service.dispatch(caller, await command(), dispatched)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
});

it("returns a live terminal snapshot without recording output in any command event", async () => {
  const open = profile();
  const db = open();
  const service = engine(new SqliteCommandReceiptStore(db));
  const viewer = { ...caller, grants: 64n };
  const identity = { ...lookup, tag: "pty.reattach", target: { sessionId: "shell" } } as const;
  const request = { ...identity, createdAtMs: 100n, payloadHash: new Uint8Array(32),
    typedInput: { lease: "lease", streamId: 1, lastOutputSeq: 0n } } satisfies Dispatch;
  const dispatch = { ...request, payloadHash: await commandHash(request, encode) };
  const screen = Buffer.from("sensitive terminal bytes");
  const result = { screen, reset: true, session: { ...identity.target, lease: "lease", columns: 80, rows: 24, outputSeq: 1n } };
  const run = vi.fn(async (_work: CommandWork) => ({ state: "dispatched" as const, result }));
  expect((await service.dispatch(viewer, dispatch, run)).result).toEqual(result);
  service.update(run.mock.calls[0][0], { state: "completed", outcome: "completed" });
  const events = db.raw.prepare("SELECT receipt_json FROM pwf3_command_events").pluck().all();
  expect(JSON.stringify(events)).not.toContain(screen.toString("base64"));
  const reopened = engine(new SqliteCommandReceiptStore(open()));
  expect(reopened.lookup(viewer, identity)).toMatchObject({ state: "completed" });
  expect((await reopened.dispatch(viewer, dispatch, run)).result).toBeUndefined();
  expect(run).toHaveBeenCalledOnce();
});

it("returns a generated Git draft only to the live caller and never stores the message", async () => {
  const open = profile();
  const db = open();
  const service = engine(new SqliteCommandReceiptStore(db));
  const viewer = { ...caller, grants: 32n };
  const identity = { ...lookup, tag: "git.draft", target: { dirId: "dir" } } as const;
  const request = { ...identity, createdAtMs: 100n, payloadHash: new Uint8Array(32),
    typedInput: { branch: "main", expectedHead: "abc" } } satisfies Dispatch;
  const dispatch = { ...request, payloadHash: await commandHash(request, encode) };
  const result = { message: "private helper-generated commit message" };
  const run = vi.fn(async (_work: CommandWork) => ({ state: "dispatched" as const, result }));
  expect((await service.dispatch(viewer, dispatch, run)).result).toEqual(result);
  const work = run.mock.calls[0][0];
  const before = service.lookup(viewer, identity);
  attachSqliteWriteMetrics({ db: db.raw, dbPath: db.raw.name });
  const duplicate = await measureSqliteWrites(() => service.update(work, { state: "dispatched", result }));
  expect(duplicate.writes.commits).toBe(0);
  expect(duplicate.result).toEqual(before);
  const completed = service.update(work, { state: "completed", outcome: "completed" });
  // A deliberately omitted result isn't missing evidence to backfill on a late ACK.
  const replay = service.update(work, { state: "dispatched", result });
  expect(replay.snapshot).toEqual(completed.snapshot);
  expect(replay.result).toBeUndefined();
  const events = db.raw.prepare("SELECT receipt_json FROM pwf3_command_events").pluck().all();
  expect(JSON.stringify(events)).not.toContain(result.message);
  const reopened = engine(new SqliteCommandReceiptStore(open()));
  expect(reopened.lookup(viewer, identity).result).toBeUndefined();
  expect((await reopened.dispatch(viewer, dispatch, run)).result).toBeUndefined();
  expect(run).toHaveBeenCalledOnce();
});

it("retires the stale command cursor when a second WAL owner proves a legacy turn started", () => {
  const open = profile();
  const db = open();
  seedLegacy(db);
  const commands = engine(new SqliteCommandReceiptStore(db), 300100);
  const start = { ...lookup, tag: "turn.start" as const };
  const before = commands.lookup(caller, start);
  expect(before.state).toBe("uncertain");
  const legacy = new DurableTurnRequestService({
    storage: new SqliteDurableTurnRequestStore(open()), ownerInstanceId: "owner",
    authorize: async () => {}, now: () => 300100, dispatch: async () => { throw new Error("unexpected dispatch"); },
  });
  legacy.observeQueueEvent({ ...target, queueEntryId: "old", status: "started", turnId: "turn" });
  const after = commands.lookup(caller, start);
  expect(after).toMatchObject({ state: "dispatched", result: { turnId: "turn" } });
  expect(after.snapshot).not.toEqual(before.snapshot);
});

it("never reuses either legacy replay epoch after another writer prunes a shorter-lived steer", () => {
  const open = profile();
  const db = open();
  seedLegacy(db, expiry - 1);
  const store = new SqliteCommandReceiptStore(db);
  const service = engine(store, 300100);
  const start = { ...lookup, tag: "turn.start" as const };
  const initial = engine(store).lookup(caller, start);
  expect(initial).toMatchObject({ state: "dispatching", snapshot: { seq: 0n } });
  service.lookup(caller, start);
  const head = service.lookup(caller, { ...lookup, tag: "turn.steer" }).snapshot;
  expect(head.seq).toBe(2n);
  expect(service.lookup(caller, start).snapshot).toEqual(head);
  const writer = new SqliteCommandReceiptStore(open());
  writer.transaction(() => writer.pruneExpired(BigInt(expiry - 1)));
  const remaining = engine(store, expiry - 1).lookup(caller, start);
  expect(remaining).toMatchObject({ state: "uncertain", queueEntryId: "old", snapshot: { seq: 0n } });
  expect(remaining.snapshot.epoch).not.toBe(head.epoch);
  expect(remaining.snapshot.epoch).not.toBe(initial.snapshot.epoch);
});

it("starts a new epoch even if a second owner inserted a shorter lifetime between sweeps", async () => {
  const open = profile();
  let now = expiry - 1;
  const service = new CommandReceipts("owner", new SqliteCommandReceiptStore(open()), encode, () => now);
  await service.dispatch(caller, await command("warm", now), dispatched);
  const prior = await engine(new SqliteCommandReceiptStore(open()), now).dispatch(caller, await command(), dispatched);
  now = expiry;
  const next = await service.dispatch(caller, await command("req", now), dispatched);
  expect(next.snapshot.epoch).not.toBe(prior.snapshot.epoch);
  expect(next.snapshot.seq).toBe(3n);
});

it("prunes at expiry and starts a new log incarnation for a reused key", async () => {
  const open = profile();
  const store = new SqliteCommandReceiptStore(open());
  const first = await engine(store).dispatch(caller, await command(), dispatched);
  await engine(store, 105).dispatch(caller, await command("later", 105), dispatched);
  const prune = (now: number) => store.transaction(() => store.pruneExpired(BigInt(now)));
  expect(prune(expiry - 1)).toBe(BigInt(expiry));
  expect(prune(expiry)).toBe(BigInt(expiry + 5));
  expect(prune(expiry + 5)).toBeUndefined();
  const next = await engine(store, expiry + 6).dispatch(caller, await command("req", expiry + 6), dispatched);
  expect(next.snapshot.epoch).not.toBe(first.snapshot.epoch);
  expect(next.snapshot.seq).toBe(3n);
  expect(next.queueEntryId).not.toBe(first.queueEntryId);
});

it("admits a new incarnation at expiry while the old provider call is still pending", async () => {
  const open = profile();
  let now = expiry - 1;
  const owner = new CommandReceipts("owner", new SqliteCommandReceiptStore(open()), encode, () => now);
  let enter!: (work: CommandWork) => void;
  let release!: () => void;
  const entered = new Promise<CommandWork>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = owner.dispatch(caller, await command(), async work => {
    enter(work);
    await gate;
    return dispatched();
  });
  const old = await entered;
  try {
    now = expiry;
    const replacement = await owner.dispatch(caller, await command("req", now, "fresh"), dispatched);
    expect(replacement.queueEntryId).not.toBe(old.queueEntryId);
    expect(replacement.state).toBe("dispatched");
  } finally {
    release();
    await expect(first).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
  }
  expect(engine(new SqliteCommandReceiptStore(open()), now).lookup(caller, lookup).state).toBe("dispatched");
});

it("models a single effect and stable receipt per ID across two owner handles", async () => {
  const open = profile();
  const stores = [new SqliteCommandReceiptStore(open()), new SqliteCommandReceiptStore(open())];
  let scenario = 0;
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()),
    { minLength: 4, maxLength: 10 }), async operations => {
    const prefix = String(++scenario);
    const model = new Map<string, { changed: boolean; work: string | undefined; epoch: bigint }>();
    const run = vi.fn(dispatched);
    for (const [second, id, changed] of operations) {
      const key = prefix + String(id);
      const prior = model.get(key);
      const attempt = engine(stores[Number(second)]).dispatch(caller, await command(key, 100, changed ? "other" : body), run);
      if (prior && prior.changed !== changed) await expect(attempt).rejects.toMatchObject({ code: E.ERR_CONFLICT });
      else {
        const result = await attempt;
        const value = { changed, work: result.queueEntryId, epoch: result.snapshot.epoch };
        expect(result.snapshot.seq).toBe(3n);
        if (prior) expect(value).toEqual(prior);
        else model.set(key, value);
      }
      expect(run).toHaveBeenCalledTimes(model.size);
    }
  }), { numRuns: 5 });
});

it("budgets commits per dispatch, retry, completion, legacy reconciliation and sweep", async () => {
  const open = profile();
  const db = open();
  attachSqliteWriteMetrics({ db: db.raw, dbPath: db.raw.name });
  const store = new SqliteCommandReceiptStore(db);
  const service = engine(store);
  const request = await command("native");
  const run = vi.fn((_work: CommandWork) => dispatched());
  const file = join(import.meta.dirname, "pwf3-command-write-budgets.json");
  const observed: string[] = [];
  async function budget(name: string, operation: () => unknown) {
    const { writes } = await measureSqliteWrites(operation);
    const { commits, statements, rowsChanged, walBytes } = writes;
    expect(writes.walSampleErrors).toBe(0);
    expect(writes.walCommits).toBe(commits);
    if (commits) expect(walBytes).toBeGreaterThan(0);
    const counts = { commits, statements, rowsChanged };
    observed.push(`  "${name}": ${JSON.stringify({ ...counts, observedWalBytes: walBytes })}`);
    if (!process.env.UPDATE_SQLITE_WRITE_BUDGETS) {
      expect(JSON.parse(readFileSync(file, "utf8"))[name], name).toMatchObject(counts);
    }
  }
  await budget("dispatch", () => service.dispatch(caller, request, run));
  await budget("retry", () => service.dispatch(caller, request, run));
  await budget("complete", () => service.update(run.mock.calls[0][0], { state: "completed", outcome: "completed" }));
  seedLegacy(db);
  await budget("legacy-stale", () => engine(store, 300100).lookup(caller, { ...lookup, tag: "turn.start" }));
  await budget("prune", () => store.transaction(() => store.pruneExpired(BigInt(expiry))));
  let now = expiry;
  const warm = new CommandReceipts("owner", store, encode, () => now);
  await warm.dispatch(caller, await command("warm", now), dispatched);
  // Use two independent sweep schedules on one instrumented handle so
  // the shared WAL is sampled once per commit.
  await engine(store, now).dispatch(caller, await command("reuse", 101), dispatched);
  now++;
  const reuse = await command("reuse", now);
  await budget("reuse-before-sweep", () => warm.dispatch(caller, reuse, dispatched));
  if (process.env.UPDATE_SQLITE_WRITE_BUDGETS) writeFileSync(file, "{\n" + observed.join(",\n") + "\n}\n");
});

it("returns setup output live without storing it in a thread creation receipt", async () => {
  const open = profile();
  const db = open();
  const service = engine(new SqliteCommandReceiptStore(db));
  const viewer = { ...caller, grants: 8191n };
  const identity = { tag: "thread.create", owner: "owner", requestId: "create", target: { owner: "owner" }, callerScope: caller.callerNamespace } as const;
  const request = { ...identity, createdAtMs: 100n, payloadHash: new Uint8Array(32), typedInput: { backend: "codex" } } satisfies Dispatch;
  const result = { ...target, executionMode: "auto", codexEnvironmentRuntime: { executionTarget: "local", setupOutput: "private stdout" } } as const;
  const live = await service.dispatch(viewer, { ...request, payloadHash: await commandHash(request, encode) },
    async () => ({ state: "completed", outcome: "completed", result }));
  expect(live.result).toEqual(result);
  const rows = db.raw.prepare("SELECT receipt_json FROM pwf3_command_events").pluck().all();
  expect(JSON.stringify(rows)).not.toContain("private stdout");
  expect(service.lookup(viewer, identity).result).toMatchObject(target);
});
