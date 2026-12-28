// Opt-in experiment, bundled with the real runtime and storage. No network port.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryReviewCoverageRuntime } from "../../apps/desktop/src/main/factory/factory-review-coverage-runtime";
import { StateDb } from "../../packages/sqlite-storage/src/state-db";
import { SqliteFactoryReviewCoverageStore } from "../../packages/sqlite-storage/src/factory-review-coverage-store";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../../packages/sqlite-storage/src/sqlite-write-metrics";

const file = "apps/desktop/src/main/factory/factory-board-loader.ts";
const request = {
  prKey: "test/repo#1", projectDir: "/example", currentHead: "b".repeat(40),
  anchor: { reviewId: "r", reviewedHead: "a".repeat(40), settled: true, openFindings: 0, createdAt: 1, findings: [] },
  threads: [], waitForModel: true,
};

// Experiment only. Every process owns a separate WAL connection.
const leaseMs = 30_000;
const capacity = 64;
const pending = { verdict: "needs_review", reasonCode: "decision_model_pending" };
const schema = `CREATE TABLE probe_claims (
  key BLOB PRIMARY KEY, token BLOB NOT NULL, issued INTEGER NOT NULL
) WITHOUT ROWID`;

function claimKey(pr, cacheKey) {
  return createHash("sha256").update(JSON.stringify([pr, cacheKey])).digest();
}

// A small backwards clock adjustment must not cancel every active writer.
// Reserve future-dated claims for at most one extra term, without letting
// their holders publish before issuance.
function occupied(db, key, now) {
  const live = db.prepare("SELECT issued FROM probe_claims WHERE key = ?").get(key);
  return live && live.issued <= now + leaseMs && live.issued > now - leaseMs;
}

// Independent runtimes can assign identical start times. Preserve the
// first durable answer until another evaluation is demonstrably newer.
function hasEqualOrNewerVerdict(db, pr, startedAt) {
  return db.prepare("SELECT 1 FROM factory_review_coverage_verdicts WHERE pr_key = ? AND judged_at >= ?")
    .get(pr, startedAt);
}

function acquire(db, store, pr, cacheKey, time, startedAt = time()) {
  const key = claimKey(pr, cacheKey);
  if (occupied(db, key, time())) return {};
  return db.transaction(() => {
    // Recheck after taking the writer slot. A peer may have finished while we resolved the provider.
    const winner = store.read(pr, cacheKey);
    if (winner) return { winner };
    const now = time();
    if (occupied(db, key, now)) return {};
    // A late transcript cannot start a fresh evaluation over a newer
    // verdict. Also reject misses when the wall clock has rolled back.
    if (hasEqualOrNewerVerdict(db, pr, Math.min(now, startedAt))) return {};
    if (db.prepare("SELECT 1 FROM probe_claims WHERE issued <= ? OR issued > ?").get(now - leaseMs, now + leaseMs)) {
      db.prepare("DELETE FROM probe_claims WHERE issued <= ? OR issued > ?").run(now - leaseMs, now + leaseMs);
    }
    if (db.prepare("SELECT count(*) AS n FROM probe_claims").get().n >= capacity) return {};
    const token = randomBytes(16);
    db.prepare("INSERT INTO probe_claims VALUES (?, ?, ?)").run(key, token, now);
    return { key, token, startedAt };
  }).immediate();
}

function publish(db, store, claim, pr, cacheKey, row, time) {
  return db.transaction(() => {
    const now = time();
    const own = db.prepare(`SELECT 1 FROM probe_claims
      WHERE key = ? AND token = ? AND issued <= ? AND issued > ?`)
      .get(claim.key, claim.token, now, now - leaseMs);
    if (own && row) {
      assert.equal(row.prKey, pr);
      assert.equal(row.cacheKey, cacheKey);
      // Local sub-millisecond tie breakers cannot order different processes.
      // Compare and store the same original clock sample used for admission.
      if (!hasEqualOrNewerVerdict(db, pr, claim.startedAt)
        && store.record({ ...row, judgedAt: claim.startedAt })) {
        db.prepare("DELETE FROM probe_claims WHERE key = ? AND token = ?").run(claim.key, claim.token);
      }
    }
    return store.read(pr, cacheKey) ?? pending;
  }).immediate();
}

// One private runtime per cold reader. Capture its final evidence key at
// lookup, acquire at dispatch and expose only the fenced publication.
async function evaluate(db, store, ports, op, time) {
  const req = { ...request, ...op.request };
  if (op.baseline || req.readOnly) {
    return new FactoryReviewCoverageRuntime({ ...ports, verdicts: store }).evaluate(req);
  }
  const startedAt = time();
  let key;
  let claim;
  let publication;
  const runtime = new FactoryReviewCoverageRuntime({
    ...ports,
    verdicts: {
      read(pr, cacheKey) {
        key = cacheKey;
        return store.read(pr, cacheKey);
      },
      record(row) {
        // The runtime catches storage errors. A thrown transaction must
        // never expose its uncommitted candidate to the caller.
        publication = pending;
        publication = publish(db, store, claim, req.prKey, key, row, time);
        return publication !== pending;
      },
    },
    resolveDecisionPort: async () => {
      if (!key || occupied(db, claimKey(req.prKey, key), time())) return undefined;
      const port = await ports.resolveDecisionPort();
      if (!port) return undefined;
      return {
        label: port.label,
        async ask(input, signal) {
          claim = acquire(db, store, req.prKey, key, time, startedAt);
          if (!claim.token) return undefined;
          return port.ask(input, signal);
        },
      };
    },
  });
  const result = await runtime.evaluate(req);
  if (publication) return publication;
  if (claim?.winner) return claim.winner;
  return result.reasonCode === "decision_model_unavailable" ? pending : result;
}

function owner(filename) {
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const db = StateDb.open(filename);
  const store = new SqliteFactoryReviewCoverageStore(db);
  let reply;
  function exchange(message) {
    reply = Promise.withResolvers();
    process.send(message);
    return reply.promise;
  }
  let now;
  process.once("disconnect", () => {
    db.close();
    process.exit(0);
  });
  process.on("message", async (op) => {
    const responding = "finish" in op || "resume" in op;
    now = op.now ?? (responding ? now : 10_000);
    if (responding) return reply.resolve(op.finish);
    let reads = 0;
    const { result, writes } = await measureSqliteWrites(async () => {
      const ports = {
        now: () => now,
        operatorRequiresExactHead: () => Boolean(op.strict),
        readDelta: async () => ({
          files: [{ path: file, added: 12, deleted: 3 }],
          reviewedFootprint: [file], mergeBase: "e".repeat(40), interdiff: [],
        }),
        readPostReviewTurns: async () => {
          reads++;
          if (op.pauseAt === "transcript" && reads === 1) await exchange({ paused: op.pauseAt });
          return op.turns ?? [];
        },
        resolveDecisionPort: async () => {
          if (op.pauseAt === "provider") await exchange({ paused: op.pauseAt });
          return {
            label: "in-memory",
            async ask(input) {
              const matches = await exchange({ ask: input });
              if (matches === "fail") throw new Error("simulated unavailable model");
              return {
                coverage: "covered", dominant_change: "review_finding_fix",
                residual_risk: "medium", narrative_matches_diff: matches,
              };
            },
          };
        },
      };
      return evaluate(db.raw, store, ports, op, () => now);
    });
    process.send({ result, reads, commits: writes.commits, statements: writes.statements, rows: writes.rowsChanged });
  });
  process.send({ ready: true, pid: process.pid });
}

async function send(peer, command) {
  const reply = once(peer, "message", { signal: AbortSignal.timeout(10_000) });
  peer.send(command);
  return (await reply)[0];
}

function noWrite(reply, reason) {
  assert.ok(!reply.ask, "unexpected model call");
  assert.equal(reply.result?.reasonCode, reason);
  assert.equal(reply.commits, 0);
  assert.equal(reply.statements, 0);
}

async function race(peers, db, filename, baseline) {
  const prKey = "test/race#" + peers.length + (baseline ? "-base" : "-claim");
  db.raw.pragma("wal_checkpoint(TRUNCATE)");
  const replies = await Promise.all(peers.map((p) => send(p, { baseline, request: { prKey } })));
  const asks = replies.filter((r) => r.ask);
  assert.equal(asks.length, baseline && !process.argv.includes("--red") ? peers.length : 1,
    "one model call per simultaneous cold decision");
  for (const { ask } of asks) assert.deepEqual(ask, asks[0].ask);
  const first = replies.findIndex((r) => r.ask);
  const done = [];
  for (const [i, reply] of replies.entries()) {
    if (!reply.ask) noWrite(reply, pending.reasonCode);
    if (reply.ask) {
      // The first answer covers, any duplicate disagrees. Readers must converge.
      const result = await send(peers[i], { finish: i === first });
      assert.equal(result.result.verdict, "covered");
      done.push(result);
    } else {
      done.push(reply);
    }
  }
  const total = (k) => done.reduce((n, r) => n + r[k], 0);
  assert.equal(total("reads"), peers.length, "one transcript snapshot per cold reader");
  assert.equal(total("commits"), baseline ? 1 : 2);
  assert.equal(total("statements"), baseline ? 1 : 3);
  assert.equal(total("rows"), baseline ? 1 : 3);
  for (const peer of peers) {
    noWrite(await send(peer, { baseline, request: { prKey, readOnly: true } }), "decision_model_covered");
  }
  console.log(baseline ? "baseline" : "claim", peers.length, "owners", asks.length, "asks",
    total("commits"), "commits", total("rows"), "rows", statSync(filename + "-wal").size, "WAL bytes");
}

async function rollbackAfterPublication([first, second, third]) {
  const prKey = "test/clock#1";
  const published = { request: { prKey }, now: 130_000 };
  assert.ok((await send(first, published)).ask);
  assert.equal((await send(first, { finish: true })).result.verdict, "covered");
  const changed = { request: { prKey, currentHead: "c".repeat(40) }, now: 100_000 };
  let calls = 0;
  for (const peer of [second, third]) {
    const reply = await send(peer, changed);
    if (reply.ask) {
      calls++;
      assert.equal((await send(peer, { finish: true })).result.reasonCode, pending.reasonCode);
    } else {
      noWrite(reply, pending.reasonCode);
    }
  }
  assert.equal(calls, 0, "neither owner can publish the changed head before the clock catches up");
  noWrite(await send(second, { ...published, now: changed.now }), "decision_model_covered");
  assert.ok((await send(third, { ...changed, now: published.now + 1 })).ask);
  assert.equal((await send(third, { finish: false })).result.reasonCode, "decision_model_rejected");
  console.log("PASS clock rollback after publication and recovery");
}

async function takeoverDuringAsk([first, other, reader], start) {
  const op = { now: start };
  assert.ok((await send(first, op)).ask);
  noWrite(await send(reader, { ...op, request: { readOnly: true } }), pending.reasonCode);
  noWrite(await send(other, { ...op, turns: [{ request: "Check CI", outcome: "CI passed" }] }), pending.reasonCode);
  const strict = await send(reader, { ...op, strict: true });
  assert.equal(strict.result.verdict, "needs_review");
  assert.notEqual(strict.result.reasonCode, pending.reasonCode);
  assert.equal(strict.commits, 0);

  // Same key, new generation. A paused process cannot publish or clear its successor.
  const takeover = { now: start + leaseMs };
  assert.ok((await send(other, takeover)).ask);
  const late = await send(first, { finish: true, now: takeover.now });
  assert.equal(late.result.reasonCode, pending.reasonCode);
  assert.equal(late.commits, 1); // Its original claim only.
  noWrite(await send(reader, { ...takeover, request: { readOnly: true } }), pending.reasonCode);
  noWrite(await send(reader, takeover), pending.reasonCode);
  assert.equal((await send(other, { finish: false })).result.reasonCode, "decision_model_rejected");
  noWrite(await send(reader, { ...takeover, request: { readOnly: true } }), "decision_model_rejected");
}

async function evidenceOrdering([first, other, reader], start) {
  // Different evidence at one head must proceed while the old model is blocked.
  const request = { prKey: "test/new#2" };
  const fix = { request, now: start + 2, turns: [{ request: "Fix the guard", outcome: "Changed the condition" }] };
  assert.ok((await send(first, { request, now: start })).ask);
  // A new head can proceed while the original call is still blocked.
  const head = { request: { ...request, currentHead: "c".repeat(40) }, now: start + 1 };
  assert.ok((await send(reader, head)).ask);
  const changedHead = (await send(reader, { finish: true })).result;
  assert.equal(changedHead.verdict, "covered");
  assert.equal(Math.floor(changedHead.judgedAt), head.now);
  assert.ok((await send(other, fix)).ask);
  const changedEvidence = (await send(other, { finish: false })).result;
  assert.equal(changedEvidence.reasonCode, "decision_model_rejected");
  assert.equal(Math.floor(changedEvidence.judgedAt), fix.now);
  assert.equal((await send(first, { finish: true, now: start + 3 })).result.reasonCode, pending.reasonCode);
  noWrite(await send(reader, { ...fix, now: start + 4, request: { ...request, readOnly: true } }), "decision_model_rejected");
  // The rejected publication must not immediately reopen its original key.
  noWrite(await send(reader, { request, now: start + 4 }), pending.reasonCode);
}

async function delayedTranscript([slow, fast], now) {
  const request = { prKey: "test/transcript#1" };
  const changed = { ...request, currentHead: "d".repeat(40) };
  assert.equal((await send(slow, { now, request, pauseAt: "transcript" })).paused, "transcript");
  assert.ok((await send(fast, { now: now + 1, request: changed })).ask);
  assert.equal((await send(fast, { finish: false })).result.reasonCode, "decision_model_rejected");
  noWrite(await send(slow, { now: now + 2, resume: true }), pending.reasonCode);
  noWrite(await send(slow, { now: now + 3, request: { ...changed, readOnly: true } }), "decision_model_rejected");
}

async function delayedProvider([slow, fast], now) {
  const request = { prKey: "test/provider#1" };
  assert.equal((await send(slow, { now, request, pauseAt: "provider" })).paused, "provider");
  assert.ok((await send(fast, { now: now + leaseMs, request })).ask);
  assert.equal((await send(fast, { finish: true })).result.verdict, "covered");
  noWrite(await send(slow, { now: now + leaseMs + 1, resume: true }), "decision_model_covered");
}

async function smallClockRollback([leader, follower], now) {
  const request = { prKey: "test/skew#1" };
  assert.ok((await send(leader, { now, request })).ask);
  noWrite(await send(follower, { now: now - 1, request }), pending.reasonCode);
  assert.equal((await send(leader, { now: now + 1, finish: true })).result.verdict, "covered");
}

async function simultaneousEvidence([slow, fast, reader], now, prKey) {
  // Independent process clocks can tie. A late result cannot prove it
  // supersedes a different row with exactly the same start time.
  const request = { prKey };
  const repair = { request, turns: [{ request: "Fix the guard", outcome: "Changed the condition" }] };
  assert.ok((await send(slow, { now, request })).ask);
  assert.ok((await send(fast, { now, ...repair })).ask);
  assert.equal((await send(fast, { finish: false })).result.reasonCode, "decision_model_rejected");
  assert.equal((await send(slow, { finish: true })).result.reasonCode, pending.reasonCode);
  noWrite(await send(reader, { now: now + 1, ...repair, request: { ...request, readOnly: true } }),
    "decision_model_rejected");
  assert.ok((await send(reader, { now: now + leaseMs, request })).ask);
  assert.equal((await send(reader, { finish: true })).result.verdict, "covered");
}

async function ownerDeath([first, other], db, start) {
  // Kill the owner at the external call boundary. No cleanup can execute.
  const crash = { now: start, request: { prKey: "test/crash#3" } };
  assert.ok((await send(first, crash)).ask);
  const exited = once(first, "exit");
  first.kill("SIGKILL");
  await exited;
  noWrite(await send(other, { ...crash, now: start + leaseMs - 1 }), pending.reasonCode);
  assert.ok((await send(other, { ...crash, now: start + leaseMs })).ask);
  assert.equal((await send(other, { finish: true })).result.verdict, "covered");
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM probe_claims").get().n, 0);
}

async function limits([a, b], db, start) {
  const target = { request: { prKey: "test/limits#1" }, now: start };
  const store = new SqliteFactoryReviewCoverageStore(db);
  const count = () => db.raw.prepare("SELECT count(*) AS n FROM probe_claims").get().n;
  for (let i = 0; i < capacity; i++) {
    assert.ok(acquire(db.raw, store, "test/cap", String(i), () => target.now).token);
  }
  noWrite(await send(a, target), pending.reasonCode);
  assert.equal(count(), capacity);
  // Skew within one term cannot evict active claims. Larger rollbacks
  // must still recover the bounded table after a clock reset.
  noWrite(await send(a, { ...target, now: target.now - leaseMs }), pending.reasonCode);
  assert.ok((await send(a, { ...target, now: target.now - leaseMs - 1 })).ask);
  assert.equal(count(), 1);
  const failure = await send(a, { finish: "fail" });
  assert.equal(failure.result.verdict, "needs_review");
  assert.equal(failure.commits, 1);
  noWrite(await send(b, { ...target, now: target.now - 2 }), pending.reasonCode);
  const retry = { ...target, now: target.now + 1 };
  assert.ok((await send(b, retry)).ask);
  assert.equal((await send(b, { finish: true })).result.verdict, "covered");
  assert.equal(count(), 0);
  noWrite(await send(a, retry), "decision_model_covered");
  db.raw.exec("BEGIN IMMEDIATE");
  try {
    // A fresh fleet reader can see committed data even with a separate writer.
    noWrite(await send(a, { ...retry, request: { ...target.request, readOnly: true } }), "decision_model_covered");
    const strict = await send(a, { ...retry, strict: true });
    assert.equal(strict.result.verdict, "needs_review");
    assert.equal(strict.statements, 0);
  } finally {
    db.raw.exec("ROLLBACK");
  }
  console.log("PASS capacity, clock rollback, provider failure, warm strict and concurrent WAL reads");
}

function rollback(db) {
  const store = new SqliteFactoryReviewCoverageStore(db);
  const time = () => 100_000;
  const pr = "test/rollback#1";
  const key = "synthetic";
  const row = {
    prKey: pr, cacheKey: key, headOid: request.currentHead, judgedAt: time(),
    verdict: "needs_review", reasonCode: "decision_model_rejected", reason: "test",
  };
  const claim = acquire(db.raw, store, pr, key, time);
  db.raw.exec(`CREATE TEMP TRIGGER fail_cleanup BEFORE DELETE ON probe_claims
    BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
  assert.throws(() => publish(db.raw, store, claim, pr, key, row, time), /injected failure/);
  db.raw.exec("DROP TRIGGER fail_cleanup");
  assert.equal(store.read(pr, key), undefined);
  assert.equal(acquire(db.raw, store, pr, key, time).token, undefined);
  assert.deepEqual(publish(db.raw, store, claim, pr, key, row, time), row);
  assert.deepEqual(acquire(db.raw, store, pr, key, time).winner, row);
  console.log("PASS publication rollback, atomic retry and acquisition recheck");
}

async function run() {
  const dir = mkdtempSync(join(tmpdir(), "review-race-"));
  const filename = join(dir, "state.db");
  const db = StateDb.open(filename);
  const peers = [];
  try {
    db.raw.exec(schema);
    for (let i = 0; i < 4; i++) {
      const peer = fork(process.argv[1], [filename]);
      peers.push(peer);
      const [ready] = await once(peer, "message", { signal: AbortSignal.timeout(10_000) });
      assert.equal(ready.pid, peer.pid);
    }
    for (const count of [1, 2, 4]) {
      for (const baseline of [true, false]) await race(peers.slice(0, count), db, filename, baseline);
    }
    await rollbackAfterPublication(peers);
    rollback(db);
    // evaluationStart is process-wide. Advance beyond each preceding
    // scenario's high-water mark even when constructing a new runtime.
    await limits(peers, db, 200_000);
    await takeoverDuringAsk(peers, 300_000);
    await evidenceOrdering(peers, 400_000);
    await delayedTranscript(peers, 500_000);
    await delayedProvider(peers, 600_000);
    await smallClockRollback(peers, 700_000);
    console.log("PASS delayed transcript, delayed provider and small clock rollback");
    await simultaneousEvidence(peers, 800_000, "test/tie#1");
    // An unrelated read advances one process's local ordering token.
    await send(peers[0], { now: 900_000, strict: true });
    await simultaneousEvidence(peers, 900_000, "test/tie#2");
    console.log("PASS concurrent evidence with equal clocks and unequal process histories");
    await ownerDeath(peers, db, 1_000_000);
    console.log("PASS fleet, strict, status, expiry, fencing, changed evidence, process death");
  } finally {
    const live = peers.filter((p) => p.exitCode === null && p.signalCode === null);
    const exits = live.map((p) => once(p, "exit"));
    for (const peer of live) if (peer.connected) peer.disconnect();
    await Promise.all(exits);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.send) owner(process.argv[2]);
else run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
