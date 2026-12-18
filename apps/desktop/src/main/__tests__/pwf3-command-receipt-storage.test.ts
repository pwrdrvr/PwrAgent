import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { commandHash, CommandReceipts } from "@pwragent/owner-core/pwf3-command-receipts";
import type { Dispatch } from "@pwragent/shared/contracts/pwf3-registry";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { attachSqliteWriteMetrics, measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { getAppStateDb } from "../state/app-state";
import { createPwf3CommandReceiptStore } from "../storage/desktop-federation-storage";

vi.mock("../state/app-state", () => ({ getAppStateDb: vi.fn() }));

it("reopens the selected profile and deduplicates a completed command without a write", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pwf3-receipts-"));
  let db: StateDb;
  onTestFinished(() => {
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  function open() {
    db?.close();
    db = StateDb.open(join(directory, "state.db"));
    attachSqliteWriteMetrics({ db: db.raw, dbPath: db.raw.name });
    vi.mocked(getAppStateDb).mockReturnValue(db);
    return new CommandReceipts("owner", createPwf3CommandReceiptStore(), encodeCbor);
  }

  const caller = { authenticatedOrigin: "viewer", grants: 8191n };
  const lookup = { tag: "admin.name", owner: "owner", requestId: "request", target: { owner: "owner" } } as const;
  const request: Dispatch = {
    ...lookup, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32), typedInput: { shortName: "lab" },
  };
  request.payloadHash = await commandHash(request, encodeCbor);
  const run = vi.fn(async () => ({ state: "completed", outcome: "completed" } as const));
  const first = await open().dispatch(caller, request, run);
  const reopened = open();
  expect(reopened.lookup(caller, lookup)).toEqual(first);
  const retry = await measureSqliteWrites(() => reopened.dispatch(caller, request, run));
  expect(retry.result).toEqual(first);
  expect(retry.writes.commits).toBe(0);
  expect(run).toHaveBeenCalledOnce();
});
