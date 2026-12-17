import { expect, it, vi } from "vitest";
import { SqliteMessagingStore } from "../state/messaging-store-sqlite";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

it("claims a button once across owners and preserves the controller's pending intent lookup", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("pwragent-callback-nonce");
  const db = StateDb.open(temp.dbPath);
  const peer = StateDb.open(temp.dbPath);
  try {
    const first = new SqliteMessagingStore(db);
    const second = new SqliteMessagingStore(peer);
    const record = await first.upsertCallbackHandle({
      id: "button", handle: "opaque", nonce: "fresh",
      actionId: "approval:mcp:accept", pendingIntentId: "proposal",
      channel: { channel: "mattermost", conversation: { id: "direct", kind: "dm" } },
      allowedActorIds: ["actor"], createdAt: 1, updatedAt: 1, expiresAt: 10,
    });
    expect(await second.consumeCallbackNonce(record.id, "older")).toBe(false);
    const { writes } = await measureSqliteWrites(async () => {
      expect(await first.consumeCallbackNonce(record.id, "fresh")).toBe(true);
    });
    expectSqliteWriteBudget({
      scenario: "messaging-callback-nonce",
      note: "Claim one privileged button before dispatch.",
      writes,
    });
    expect(await second.consumeCallbackNonce(record.id, "fresh")).toBe(false);
    const resolved = await second.resolveCallbackHandle({
      actorId: "actor", channel: record.channel, handle: record.handle, now: 2,
    });
    expect(resolved?.pendingIntentId).toBe("proposal");
    expect(resolved?.nonce).toBeUndefined();
  } finally {
    peer.close();
    db.close();
    removeTempStateDbDir(temp.tempDir);
    vi.unstubAllEnvs();
  }
});
