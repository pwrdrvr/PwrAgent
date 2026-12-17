import { expect, it, vi } from "vitest";
import { SqliteMessagingStore } from "../state/messaging-store-sqlite";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { createTempStateDb, openInMemoryStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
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

const button = {
  actionId: "approval:mcp:accept", pendingIntentId: "proposal",
  channel: { channel: "mattermost" as const, conversation: { id: "direct", kind: "dm" as const } },
  allowedActorIds: ["actor"], createdAt: 1, updatedAt: 1, expiresAt: 100,
  handle: "same-button",
};

it("keeps matching button deliveries independently claimable across bindings", async () => {
  const db = openInMemoryStateDb();
  try {
    const store = new SqliteMessagingStore(db);
    for (const [index, id] of ["first", "second"].entries()) {
      await store.upsertCallbackHandle({ ...button, id, bindingId: id, nonce: id, updatedAt: index + 1 });
    }
    // The newer binding must not shadow the older button or receive its click.
    for (const nonce of ["first", "second"]) {
      const lookup = { actorId: "actor", channel: button.channel, handle: button.handle, nonce, now: 3 };
      const record = await store.resolveCallbackHandle(lookup);
      expect(record?.id).toBe(nonce);
      expect(await store.consumeCallbackNonce(nonce, nonce)).toBe(true);
      expect(await store.resolveCallbackHandle(lookup)).toBeUndefined();
    }
  } finally {
    db.close();
  }
});

it("bounds decoded callback records per click independently of unrelated live buttons", async () => {
  const db = openInMemoryStateDb();
  try {
    const store = new SqliteMessagingStore(db);
    for (let i = 0; i < 16; i++) {
      const id = String(i);
      await store.upsertCallbackHandle({ ...button, id, handle: id });
    }
    const prepare = vi.spyOn(db.raw, "prepare");
    const parse = vi.spyOn(JSON, "parse");
    try {
      for (const handle of ["2", "absent", "2"]) {
        const record = await store.resolveCallbackHandle({
          actorId: "actor", channel: button.channel, handle, now: 2,
        });
        expect(record?.id).toBe(handle === "absent" ? undefined : handle);
      }
      const decoded = parse.mock.calls.filter(([text]) => text.includes("approval:mcp:accept"));
      expect.soft(decoded.length).toBeLessThanOrEqual(3);
      const query = prepare.mock.calls.find(([sql]) => sql.includes("FROM callback_handles"))?.[0];
      if (!query) throw new Error("Missing callback lookup");
      const plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...Array(query.split("?").length - 1).fill(null));
      expect(plan).toContainEqual(expect.objectContaining({
        detail: expect.stringContaining("idx_callback_handles_handle_expiry"),
      }));
    } finally {
      parse.mockRestore();
      prepare.mockRestore();
    }
  } finally {
    db.close();
  }
});
