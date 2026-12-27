import { randomBytes } from "node:crypto";
import type { ConnectAdmissionWindow, ConnectReceiptStore } from "@pwragent/owner-core/connect-action-receipts";
import type { DurableRequestReceipt } from "@pwragent/owner-core/durable-turn-request-storage";
import {
  hasTransientResult, legacyReceipt, type CommandReceiptStore, type StoredCommand,
} from "@pwragent/owner-core/pwf3-command-receipts";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { commandSchemas, type Receipt, type ReplayCursor } from "@pwragent/shared/contracts/pwf3-registry";
import { legacyCommandKey, SqliteDurableTurnRequestStore } from "./durable-turn-request-store";
import type { StateDb } from "./state-db";

type Row = {
  work_id: string;
  required_grants: string;
  queued: number;
  receipt_json: string;
};

// Terminal screens and generated commit messages are live responses only.
// Validate before projecting so unexpected command fields still fail closed.
function metadata(receipt: Receipt) {
  const { value } = commandSchemas(receipt.tag).receipt.parse(receipt, "encode", []);
  if (hasTransientResult(value.tag)) delete value.result;
  if ((value.tag === "thread.create" || value.tag === "thread.fork" || value.tag === "launchpad.materialize")
    && value.result && "codexEnvironmentRuntime" in value.result) {
    // Keep the live response intact. Setup and action output never belongs in the command log.
    const { codexEnvironmentRuntime: _runtime, ...result } = value.result;
    return { ...value, result };
  }
  return value;
}

// Preserve unsigned 64-bit values and binary digests.
function serialize(receipt: Receipt, connectRefusal?: StoredCommand["connectRefusal"]) {
  return JSON.stringify({ ...metadata(receipt), connectRefusal }, function (key, item) {
    if (typeof item === "bigint") return { $integer: String(item) };
    // Buffer.toJSON runs before the replacer.
    if (this[key] instanceof Uint8Array) return { $bytes: Buffer.from(this[key]).toString("base64") };
    return item;
  });
}

function deserialize(json: string): Pick<StoredCommand, "receipt" | "connectRefusal"> {
  const { connectRefusal, ...receipt } = JSON.parse(json, (_, item) => {
    if (typeof item?.$integer === "string") return BigInt(item.$integer);
    if (typeof item?.$bytes === "string") return Uint8Array.from(Buffer.from(item.$bytes, "base64"));
    return item;
  }) as Receipt & { connectRefusal?: unknown };
  if (connectRefusal !== undefined && connectRefusal !== E.ERR_CONFLICT
    && connectRefusal !== E.ERR_RESOURCE_NOT_FOUND && connectRefusal !== E.ERR_INVALID_REQUEST) {
    throw new Error("Invalid Connect refusal");
  }
  return { receipt: metadata(receipt) as Receipt, ...(connectRefusal !== undefined && { connectRefusal }) };
}

function newEpoch() {
  return randomBytes(8).readBigUInt64BE();
}

export class SqliteCommandReceiptStore implements CommandReceiptStore, ConnectReceiptStore {
  private readonly legacy: SqliteDurableTurnRequestStore;
  private reservation?: { key: string; cursor: ReplayCursor };

  constructor(private readonly stateDb: StateDb) {
    this.legacy = new SqliteDurableTurnRequestStore(stateDb);
  }

  transaction<T>(run: () => T): T {
    // Reuse BEGIN IMMEDIATE and synchronous=FULL on the same WAL handle.
    return this.legacy.transaction(() => {
      try {
        const result = run();
        if (this.reservation) throw new Error("Missing command receipt");
        return result;
      } finally {
        this.reservation = undefined;
      }
    });
  }

  read(key: string): StoredCommand | undefined {
    const row = this.stateDb.raw.prepare(`
      SELECT work_id, required_grants, queued, receipt_json FROM pwf3_command_events
      WHERE command_key = ? AND work_id IS NOT NULL ORDER BY seq DESC LIMIT 1
    `).get(key) as Row | undefined;
    if (!row) return undefined;
    return {
      workId: row.work_id, requiredGrants: BigInt(row.required_grants),
      queued: !!row.queued, ...deserialize(row.receipt_json),
    };
  }

  readLegacy(scope: string, requestId: string) {
    return this.legacy.read(scope, requestId);
  }

  writeLegacy(scope: string, receipt: DurableRequestReceipt, event: Receipt) {
    this.append(legacyCommandKey(scope, receipt), event);
    this.legacy.write(scope, receipt);
  }

  snapshot(key: string, legacy?: DurableRequestReceipt): ReplayCursor {
    if (legacy) {
      // V1 queue updates need not append to this log. Start and steer can
      // each contribute one stale transition. Reuse their shared head only
      // when this lookup's exact projection still matches its event.
      const rows = this.stateDb.raw.prepare(`
        SELECT epoch, seq, receipt_json FROM pwf3_command_events
        WHERE command_key = ? AND work_id IS NULL ORDER BY seq DESC LIMIT 2
      `).safeIntegers().all(key) as { epoch: string; seq: bigint; receipt_json: string }[];
      const head = rows[0];
      for (const row of rows) {
        const event = legacyReceipt(legacy, { epoch: BigInt(row.epoch), seq: row.seq });
        if (row.epoch === head.epoch && serialize(event) === row.receipt_json) {
          return { epoch: BigInt(head.epoch), seq: head.seq };
        }
      }
      return { epoch: newEpoch(), seq: 0n };
    }
    const row = this.stateDb.raw.prepare(`
      SELECT epoch, seq FROM pwf3_command_events WHERE command_key = ? ORDER BY seq DESC LIMIT 1
    `).safeIntegers().get(key) as { epoch: string; seq: bigint } | undefined;
    // Without a log, even two reads on this handle cannot prove continuity.
    // Another WAL writer may have created and retired the log between reads.
    return row ? { epoch: BigInt(row.epoch), seq: row.seq } : { epoch: newEpoch(), seq: 0n };
  }

  advance(key: string, admissionAt?: bigint): ReplayCursor {
    const db = this.stateDb.raw;
    if (!db.inTransaction || this.reservation) throw new Error("Invalid command reservation");
    const { epoch, seq } = this.snapshot(key);
    if (admissionAt !== undefined && seq > 0n) {
      // Another WAL writer may have inserted a shorter-lived command since
      // our last sweep. Admission already excluded live native and legacy
      // claims under BEGIN IMMEDIATE. Clear only this expired incarnation.
      db.prepare("DELETE FROM pwf3_command_events WHERE command_key = ? AND expires_at <= ?").run(key, admissionAt);
    }
    // A pruned and recreated log cannot inherit a previous replay position.
    const cursor = seq > 0n && admissionAt !== undefined
      ? { epoch: newEpoch(), seq: 1n }
      : { epoch, seq: seq + 1n };
    this.reservation = { key, cursor };
    return { ...cursor };
  }

  write(key: string, record: StoredCommand) {
    this.append(key, record.receipt, record);
  }

  private append(key: string, receipt: Receipt, record?: StoredCommand) {
    const { epoch, seq } = receipt.snapshot;
    if (this.reservation?.key !== key || this.reservation.cursor.epoch !== epoch
      || this.reservation.cursor.seq !== seq || !this.stateDb.raw.inTransaction) {
      throw new Error("Unreserved command cursor");
    }
    this.stateDb.raw.prepare(`
      INSERT INTO pwf3_command_events
        (command_key, seq, epoch, expires_at, work_id, required_grants, queued, receipt_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(key, seq, String(epoch), receipt.expiresAtMs, record?.workId ?? null,
      record ? String(record.requiredGrants) : null, record?.queued ? 1 : 0, serialize(receipt, record?.connectRefusal));
    this.reservation = undefined;
  }

  connectWindow(): ConnectAdmissionWindow {
    const json = this.stateDb.getMeta("pwf3_connect_admissions");
    return json ? JSON.parse(json) : { hour: -1, count: 0, prunedThrough: 0 };
  }

  saveConnectWindow(window: ConnectAdmissionWindow) {
    this.stateDb.setMeta("pwf3_connect_admissions", JSON.stringify(window));
  }

  pruneExpired(nowMs: bigint): bigint | undefined {
    const db = this.stateDb.raw;
    // Start and steer share a replay key but have independent lifetimes.
    // Retire their replay log as a unit at the first gap. The authoritative
    // unexpired legacy receipts remain readable from durable_turn_requests.
    // Native claims must always survive until their own expiry.
    const removed = db.prepare(`
      DELETE FROM pwf3_command_events
      WHERE command_key IN (SELECT command_key FROM pwf3_command_events WHERE expires_at <= ?)
        AND (work_id IS NULL OR expires_at <= ?)
    `).run(nowMs, nowMs);
    // A native command can sweep Connect receipts too. Fence a later wall
    // clock rollback in the same transaction that removes their evidence.
    if (removed.changes) {
      const window = this.connectWindow();
      if (window.hour >= 0 && window.prunedThrough < nowMs) {
        this.saveConnectWindow({ ...window, prunedThrough: Number(nowMs) });
      }
    }
    const row = db.prepare("SELECT min(expires_at) AS earliest FROM pwf3_command_events")
      .safeIntegers().get() as { earliest: bigint | null };
    return row.earliest ?? undefined;
  }
}
