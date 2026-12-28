import { rmSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import { replayTail, type TailRequest } from "@pwragent/owner-core/history-tail";
import { claudeSubAgentTranscriptThreadId } from "@pwragent/shared/subagent-kind";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { attachSqliteWriteMetrics, measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { AcpRolloutStore } from "../acp/acp-rollout-store";
import { ownerHistory } from "../app-server/owner-capabilities";
import { codexRequestCountsAsActivity } from "../codex-app-server/request-activity";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import { createKimiAcpRegistry, createTestDesktopBackendRegistry, MockBackendClient } from "./helpers/backend-registry-fixture";
import { createTempStateDb } from "./sqlite-test-utils";

const scope = { session: new AbortController().signal, current: () => ({
  subject: "paired", generation: "one", revision: "cut", projection: "text" as const,
}) };
const params = { threadId: "visible", backend: "codex", items: 8, bytes: 128, signal: new AbortController().signal } as const;

function profile() {
  const { dbPath, tempDir } = createTempStateDb("pwf3-passive-");
  const db = StateDb.open(dbPath);
  onTestFinished(() => {
    if (db.raw.open) db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });
  attachSqliteWriteMetrics({ db: db.raw, dbPath });
  return { overlayStore: new SqliteOverlayStore(db), tempDir };
}

it("keeps the desktop passive port off the ownership, read mark and action paths", async () => {
  const { overlayStore } = profile();
  const assertOwnership = vi.fn();
  const readHistoryTail = vi.fn(async (request: TailRequest) => {
    await Promise.resolve();
    expect(codexRequestCountsAsActivity()).toBe(false);
    return replayTail(request, [{ type: "message", id: "reply", text: "found", role: "assistant" }]);
  });
  const codexClient = Object.assign(new MockBackendClient({ threads: [] }), {
    readHistoryTail, isDirectorWorker: (id: string) => id === "private",
  });
  const display = vi.spyOn(codexClient, "readThread");
  const action = vi.spyOn(codexClient, "startTurn");
  const registry = createTestDesktopBackendRegistry({ codexClient, overlayStore, ownerAdmission: { assertOwnership, close: vi.fn() } });
  try {
    const { writes } = await measureSqliteWrites(async () => {
      const read = ownerHistory(registry).windows.open(params, scope);
      const duplicate = ownerHistory(registry).windows.open(params, scope);
      const [a, b] = await Promise.all([read, duplicate]);
      expect(a).toMatchObject({ kind: "page", entries: [{ text: "found" }] });
      expect(b).toEqual(a);
      await expect(registry.readHistoryTail({ ...params, threadId: "private" })).rejects.toThrow("Director voice");
      const subagent = claudeSubAgentTranscriptThreadId("parent", "task");
      expect(await registry.readHistoryTail({ ...params, backend: "claude", threadId: subagent }))
        .toMatchObject({ kind: "unavailable", reason: "unsupported" });
    });
    expect(writes.commits).toBe(0);
    expect(readHistoryTail).toHaveBeenCalledOnce();
    expect(display).not.toHaveBeenCalled();
    expect(assertOwnership).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  } finally {
    await registry.close();
  }
});

it("uses only a visible passive ACP replay and rechecks visibility after the read", async () => {
  const { tempDir } = profile();
  const store = new AcpRolloutStore(tempDir);
  const assertOwnership = vi.fn();
  const { registry, acpClient, sessions, acpBackendId, startPrompt } = createKimiAcpRegistry({
    sessions: [{ sessionId: "visible", backendId: "acp:kimi", status: "idle", executionMode: "default",
      title: "test", titleSource: "explicit", createdAt: 1, updatedAt: 1 }],
    acpRolloutStore: store, ownerAdmission: { assertOwnership, close: vi.fn() },
  });
  const input = { ...params, backend: acpBackendId };
  let loseVisibility = false;
  const read = vi.spyOn(store, "readReplay").mockImplementation(() => {
    if (loseVisibility) sessions[0]!.hidden = true;
    return { entries: [{ type: "message", id: "row", text: "visible", role: "user" }], messages: [],
      pagination: { supportsPagination: false, hasPreviousPage: false }, threadStatus: "idle" };
  });
  try {
    expect(await registry.readHistoryTail(input)).toMatchObject({ source: "replay", entries: [{ text: "visible" }] });
    loseVisibility = true;
    expect(await registry.readHistoryTail(input)).toMatchObject({ reason: "denied" });
    expect(await registry.readHistoryTail(input)).toMatchObject({ reason: "denied" });
    expect(read).toHaveBeenCalledTimes(2);
    expect(assertOwnership).not.toHaveBeenCalled();
    expect(acpClient.initialize).not.toHaveBeenCalled();
    expect(acpClient.loadSession).not.toHaveBeenCalled();
    expect(acpClient.startSession).not.toHaveBeenCalled();
    expect(startPrompt).not.toHaveBeenCalled();
  } finally {
    await registry.close();
  }
});
