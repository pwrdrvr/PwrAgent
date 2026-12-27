import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { ConnectActionReceipts, type ConnectReceiptStore } from "@pwragent/owner-core/connect-action-receipts";
import type { StoredCommand } from "@pwragent/owner-core/pwf3-command-receipts";

export function memoryActionReceipts() {
  const records = new Map<string, StoredCommand>();
  const counts = { reads: 0, writes: 0 };
  let window = { hour: -1, count: 0, prunedThrough: 0 };
  const store: ConnectReceiptStore = {
    transaction: run => run(),
    connectWindow: () => window,
    saveConnectWindow: next => { window = next; },
    read: key => {
      counts.reads++;
      return records.get(key);
    },
    advance: key => ({ epoch: 1n, seq: (records.get(key)?.receipt.snapshot.seq ?? 0n) + 1n }),
    write(key, record) {
      counts.writes++;
      records.set(key, record);
    },
    pruneExpired(now) {
      for (const [key, record] of records) if (record.receipt.expiresAtMs <= now) records.delete(key);
      return undefined;
    },
  };
  return { actionReceipts: () => new ConnectActionReceipts(store, encodeCbor), records, counts, store };
}
