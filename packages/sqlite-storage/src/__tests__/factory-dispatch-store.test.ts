import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FactoryDispatchReceipt, FactoryWorkHolder } from "@pwragent/shared/factory-dispatch";
import { SqliteFactoryDispatchReceiptStore, SqliteFactoryWorkHolderStore } from "../factory-dispatch-store";
import { StateDb } from "../state-db";

const REPO = "github.com/acme/orchard";
const DAY = 24 * 60 * 60_000;
const START = 1_800_000_000_000;

let directory: string;
let db: StateDb;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "factory-dispatch-store-"));
  db = StateDb.open(join(directory, "state.db"));
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
});

function holder(item: string, updatedAt: number, over: Partial<FactoryWorkHolder> = {}): FactoryWorkHolder {
  return {
    repositoryKey: REPO, workItemKey: `linear:${item}`, holderInstanceId: "large", coordinatorId: "mini",
    refineryEpoch: 1, updatedAt, ...over,
  };
}

function receipt(key: string, updatedAt: number): FactoryDispatchReceipt {
  return {
    coordinatorId: "mini", dispatchKey: key, repositoryKey: REPO, workItemKey: `linear:${key}`,
    state: "reserved", updatedAt,
  } as FactoryDispatchReceipt;
}

/** Each one reads a whole table, because nothing indexes the age of a row. */
function countSweeps() {
  const prepare = vi.spyOn(db.raw, "prepare");
  return () => prepare.mock.calls.filter(([sql]) => /^\s*DELETE/i.test(sql)).length;
}

it.each([["oldest first", [1, 2, 3]], ["newest first", [3, 2, 1]], ["newest in the middle", [1, 3, 2]]])(
  "keeps the newest entry when one batch names an item more than once: %s", (_label, epochs) => {
    const store = new SqliteFactoryWorkHolderStore(db);
    store.merge(epochs.map((epoch) => holder("a", START, { refineryEpoch: epoch, holderInstanceId: `m${epoch}` })), START);
    expect(store.read(REPO, "linear:a")).toMatchObject({ refineryEpoch: 3, holderInstanceId: "m3" });
  },
);

it("does not read every stored row again for each new one", () => {
  const holders = new SqliteFactoryWorkHolderStore(db);
  const receipts = new SqliteFactoryDispatchReceiptStore(db);
  const sweeps = countSweeps();
  for (let index = 0; index < 5; index += 1) {
    holders.merge([holder(`i${index}`, START + index)], START + index);
    receipts.insert(receipt(`k${index}`, START + index));
  }
  expect(sweeps()).toBe(2);
});

it("still forgets rows after 90 days while the app keeps running", () => {
  const holders = new SqliteFactoryWorkHolderStore(db);
  const receipts = new SqliteFactoryDispatchReceiptStore(db);
  holders.merge([holder("old", START)], START);
  receipts.insert(receipt("old", START));
  const later = START + 91 * DAY;
  holders.merge([holder("new", later)], later);
  receipts.insert(receipt("new", later));
  expect(holders.list(REPO, 10).map((entry) => entry.workItemKey)).toEqual(["linear:new"]);
  expect(receipts.read("mini", "old")).toBeUndefined();
});

it("starts forgetting again after the clock is set back", () => {
  const holders = new SqliteFactoryWorkHolderStore(db);
  holders.merge([holder("ahead", START + 1_000 * DAY)], START + 1_000 * DAY);
  holders.merge([holder("old", START)], START);
  holders.merge([holder("new", START + 91 * DAY)], START + 91 * DAY);
  expect(holders.read(REPO, "linear:old")).toBeUndefined();
});
