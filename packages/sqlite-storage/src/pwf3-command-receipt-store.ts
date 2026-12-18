import { randomBytes } from "node:crypto";
import type { DurableRequestReceipt } from "@pwragent/owner-core/durable-turn-request-storage";
import type { CommandReceiptStore, StoredCommand } from "@pwragent/owner-core/pwf3-command-receipts";
import { commandSchemas, type Receipt, type ReplayCursor } from "@pwragent/shared/contracts/pwf3-registry";
import { SqliteDurableTurnRequestStore } from "./durable-turn-request-store";
import type { StateDb } from "./state-db";

type Row = {
  work_id: string;
  required_grants: string;
  queued: number;
  receipt_json: string;
};

// The closed receipt schema rejects command inputs and projects only the
// registered fields. Preserve unsigned 64-bit values and binary digests.
function serialize(receipt: Receipt) {
  const { value } = commandSchemas(receipt.tag).receipt.parse(receipt, "encode", []);
  return JSON.stringify(value, function (key, item) {
    if (typeof item === "bigint") return { $integer: String(item) };
    // Buffer.toJSON runs before the replacer.
    if (this[key] instanceof Uint8Array) return { $bytes: Buffer.from(this[key]).toString("base64") };
    return item;
  });
}

function deserialize(json: string): Receipt {
  const receipt = JSON.parse(json, (_, item) => {
    if (typeof item?.$integer === "string") return BigInt(item.$integer);
    if (typeof item?.$bytes === "string") return Uint8Array.from(Buffer.from(item.$bytes, "base64"));
    return item;
  }) as Receipt;
  commandSchemas(receipt.tag).receipt.parse(receipt, "encode", []);
  return receipt;
}

function newEpoch() {
  return randomBytes(8).readBigUInt64BE();
}

export class SqliteCommandReceiptStore implements CommandReceiptStore {
  private readonly legacy: SqliteDurableTurnRequestStore;
  private readonly emptyEpoch = newEpoch();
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
      queued: !!row.queued, receipt: deserialize(row.receipt_json),
    };
  }

  readLegacy(scope: string, requestId: string) {
    return this.legacy.read(scope, requestId);
  }

  writeLegacy(scope: string, receipt: DurableRequestReceipt, event: Receipt) {
    const caller = "operation" in receipt ? JSON.parse(scope)[1] as string : scope;
    const key = JSON.stringify([receipt.ownerInstanceId, caller, receipt.id]);
    this.append(key, event);
    this.legacy.write(scope, receipt);
  }

  snapshot(key: string): ReplayCursor {
    const row = this.stateDb.raw.prepare(`
      SELECT epoch, seq FROM pwf3_command_events WHERE command_key = ? ORDER BY seq DESC LIMIT 1
    `).safeIntegers().get(key) as { epoch: string; seq: bigint } | undefined;
    // A pre-cutover lookup has no proven replay history across a restart.
    return row ? { epoch: BigInt(row.epoch), seq: row.seq } : { epoch: this.emptyEpoch, seq: 0n };
  }

  advance(key: string): ReplayCursor {
    if (!this.stateDb.raw.inTransaction || this.reservation) throw new Error("Invalid command reservation");
    const { epoch, seq } = this.snapshot(key);
    // A pruned and recreated log cannot inherit a previous replay position.
    const cursor = { epoch: seq === 0n ? newEpoch() : epoch, seq: seq + 1n };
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
      record ? String(record.requiredGrants) : null, record?.queued ? 1 : 0, serialize(receipt));
    this.reservation = undefined;
  }

  pruneExpired(nowMs: bigint): bigint | undefined {
    const db = this.stateDb.raw;
    db.prepare("DELETE FROM pwf3_command_events WHERE expires_at <= ?").run(nowMs);
    const row = db.prepare("SELECT min(expires_at) AS earliest FROM pwf3_command_events")
      .safeIntegers().get() as { earliest: bigint | null };
    return row.earliest ?? undefined;
  }
}
