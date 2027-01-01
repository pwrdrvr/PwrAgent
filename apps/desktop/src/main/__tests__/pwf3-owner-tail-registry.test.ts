import fs, { rmSync } from "node:fs";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { replayTail, type TailRequest } from "@pwragent/owner-core/history-tail";
import type { AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import { claudeSubAgentTranscriptThreadId } from "@pwragent/shared/subagent-kind";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { attachSqliteWriteMetrics, measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { AcpRolloutStore, retainAntigravityHistoryUpdate } from "../acp/acp-rollout-store";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";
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

function passiveAcp() {
  const { tempDir } = profile();
  const store = new AcpRolloutStore(tempDir);
  const session = { backendId: "acp:kimi", sessionId: "visible" } as const;
  const { registry, acpClient, sessions } = createKimiAcpRegistry({
    sessions: [{ ...session, status: "idle", executionMode: "default",
      title: "test", titleSource: "explicit", createdAt: 1, updatedAt: 1 }],
    acpRolloutStore: store,
  });
  onTestFinished(() => registry.close());
  const input = { ...params, backend: session.backendId, items: 2 };
  const file = path.join(tempDir, "acp_kimi", session.sessionId, "rollout.jsonl");
  return { registry, acpClient, sessions, store, session, input, file };
}

it("shows buffered ACP text without flushing it or waking the agent", async () => {
  const { registry, acpClient, store, session, input, file } = passiveAcp();
  store.appendUpdate({ ...session, receivedAt: 1,
    update: { kind: "pwragent_user_prompt", turnId: "t", prompt: "hello" } });
  const before = fs.readFileSync(file, "utf8");
  for (const [chunk, expected] of [["part", "part"], [" two", "part two"]]) {
    store.appendUpdate({ ...session, receivedAt: 2,
      update: { session_update: "agent_message_chunk", content: { type: "text", text: chunk } } });
    const { writes } = await measureSqliteWrites(async () => {
      expect(await registry.readHistoryTail(input)).toMatchObject({
        kind: "page", entries: [{ text: "hello" }, { text: expected }],
      });
    });
    expect(writes.commits).toBe(0);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  }
  expect(acpClient.initialize).not.toHaveBeenCalled();
  store.flushAll();
  expect(store.readUpdates(session)).toHaveLength(2);
});

it("does only new ACP normalization work on append and no work on reopen, even across pages", async () => {
  const { registry, store, session, input, file } = passiveAcp();
  const apply = vi.spyOn(AcpSessionReplayNormalizer.prototype, "apply");
  try {
    for (let i = 0; i < 16; i++) {
      store.appendUpdate({ ...session, receivedAt: i + 1,
        update: { kind: "pwragent_user_prompt", turnId: "turn-" + i, prompt: "prompt-" + i } });
      const page = await registry.readHistoryTail(input);
      expect(page.kind === "page" && page.entries.at(-1)).toMatchObject({ text: "prompt-" + i, turnId: "turn-" + i });
      expect(await registry.readHistoryTail(input)).toEqual(page);
      if (page.kind === "page" && page.before) {
        const older = await registry.readHistoryTail({ ...input, before: page.before });
        expect(older.kind === "page" && older.entries.at(-1)).toMatchObject({ text: "prompt-" + (i - 2) });
      }
    }
    expect(apply).toHaveBeenCalledTimes(16);
    const replacement = fs.readFileSync(file, "utf8").replace("prompt-15", "edited-15");
    fs.writeFileSync(file + ".new", replacement);
    fs.renameSync(file + ".new", file);
    expect(await registry.readHistoryTail(input)).toMatchObject({ entries: [{ text: "prompt-14" }, { text: "edited-15" }] });
    store.deleteSession(session.backendId, session.sessionId);
    expect(await registry.readHistoryTail(input)).toMatchObject({ kind: "page", entries: [] });
  } finally {
    apply.mockRestore();
  }
});

it("keeps a cold ACP cut on append but refuses an in-flight replacement and observes cancellation", async () => {
  const { registry, store, session, input, file } = passiveAcp();
  const append = (turnId: string) => store.appendUpdate({ ...session, receivedAt: 1,
    update: { kind: "pwragent_user_prompt", turnId, prompt: turnId } });
  append("one");
  const open = fs.promises.open.bind(fs.promises);
  const afterOpen = vi.spyOn(fs.promises, "open");
  const during = (action: () => void) => afterOpen.mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    action();
    return handle;
  });
  try {
    const controller = new AbortController();
    during(() => controller.abort());
    await expect(registry.readHistoryTail({ ...input, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    during(() => append("two"));
    expect(await registry.readHistoryTail(input)).toMatchObject({ entries: [{ text: "one" }] });
    const replacement = fs.readFileSync(file, "utf8").replaceAll("two", "new");
    fs.writeFileSync(file + ".new", replacement);
    during(() => fs.renameSync(file + ".new", file));
    expect(await registry.readHistoryTail(input)).toEqual({ kind: "unavailable", reason: "changed" });
    expect(await registry.readHistoryTail(input)).toMatchObject({ entries: [{ text: "one" }, { text: "new" }] });
  } finally {
    afterOpen.mockRestore();
  }
});

it("reads a legacy ACP session in place and leaves migration to its writer", async () => {
  const { registry, store, session, input, file } = passiveAcp();
  store.appendUpdate({ ...session, receivedAt: 1, update: { kind: "pwragent_user_prompt", turnId: "t", prompt: "hello" } });
  const legacy = file.replace("acp_kimi", "acp_3Akimi");
  fs.mkdirSync(path.dirname(path.dirname(legacy)), { recursive: true });
  fs.renameSync(path.dirname(file), path.dirname(legacy));
  expect(await registry.readHistoryTail(input)).toMatchObject({ entries: [{ text: "hello" }] });
  expect(fs.existsSync(file)).toBe(false);
  expect(fs.existsSync(legacy)).toBe(true);
});

it("shares a cold ACP file cut across different windows without sharing a reader's cancellation", async () => {
  const { store, session, input, file } = passiveAcp();
  for (let i = 0; i < 8; i++) {
    store.appendUpdate({ ...session, receivedAt: i + 1,
      update: { kind: "pwragent_user_prompt", turnId: "t" + i, prompt: "q" + i } });
  }
  const open = vi.spyOn(fs.promises, "open");
  const apply = vi.spyOn(AcpSessionReplayNormalizer.prototype, "apply");
  try {
    const stop = new AbortController();
    const leaving = store.passiveSource(session, stop.signal);
    const staying = [1, 3, 5].map(async items => {
      const source = await store.passiveSource(session, input.signal);
      const result = replayTail({ ...input, items }, source!.replay().entries);
      expect(result.kind === "page" && result.entries).toHaveLength(items);
    });
    stop.abort();
    await Promise.all([expect(leaving).rejects.toMatchObject({ name: "AbortError" }), ...staying]);
    expect(open.mock.calls.filter(([name]) => name === file)).toHaveLength(1);
    expect(apply).toHaveBeenCalledTimes(8);
    store.appendUpdate({ ...session, receivedAt: 9,
      update: { session_update: "agent_message_chunk", content: { type: "text", text: "partial" } } });
    for (const flush of [false, false, true]) {
      if (flush) store.flushAll();
      const source = await store.passiveSource(session, input.signal);
      expect(source?.replay().entries.at(-1)).toMatchObject({ text: "partial" });
    }
    expect(apply).toHaveBeenCalledTimes(9);
  } finally {
    apply.mockRestore();
    open.mockRestore();
  }
});

it("does not traverse the unselected warm ACP prefix but still infers turns and clamps timestamps", async () => {
  const { registry, acpClient, input } = passiveAcp();
  await registry["acpBackend"].getClient(input.backend);
  const rows = Array.from({ length: 128 }, (_, index) => ({
    type: "message" as const, id: "row-" + index, text: "item " + index, role: "user" as const,
    createdAt: index, turn: { id: "turn-" + index, status: "completed" as const },
  }));
  const entries = new Proxy(rows, {
    get(target, key, receiver) {
      if (key === "0") throw new Error("warm read scanned the prefix");
      return Reflect.get(target, key, receiver);
    },
  });
  const replay = { entries, messages: [], pagination: { supportsPagination: false, hasPreviousPage: false }, threadStatus: "idle" as const };
  acpClient.readReplay.mockReturnValue(replay);
  expect(await registry.readHistoryTail(input)).toMatchObject({ entries: [{ text: "item 126" }, { text: "item 127" }] });
  acpClient.readReplay.mockReturnValue({ ...replay, entries: [
    { ...rows[0], createdAt: 100, turn: undefined }, { ...rows[1], role: "assistant", createdAt: 50, turn: undefined },
  ] });
  expect(await registry.readHistoryTail(input)).toMatchObject({ entries: [
    { turnId: "inferred:row-0", createdAt: 50 }, { turnId: "inferred:row-0", createdAt: 50 },
  ] });
});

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
  store.appendUpdate({ backendId: acpBackendId, sessionId: "visible", receivedAt: 1,
    update: { kind: "pwragent_user_prompt", prompt: "visible", turnId: "t" } });
  const load = store.passiveSource.bind(store);
  const read = vi.spyOn(store, "passiveSource").mockImplementation(async (...args) => {
    const source = await load(...args);
    if (!source) return undefined;
    const replay = source.replay;
    return { ...source, replay: () => {
      if (loseVisibility) sessions[0]!.hidden = true;
      return replay();
    } };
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

it("marks cold Antigravity rollouts with provider-owned history unsupported for passive tails, while serving warm and archived snapshots", async () => {
  const { tempDir } = profile();
  const store = new AcpRolloutStore(tempDir);
  const archivedAt = 1_700_000_000_000;
  const { registry, acpClient } = createKimiAcpRegistry({
    acpBackendId: "acp:antigravity",
    sessions: [
      {
        sessionId: "cold-flagged", backendId: "acp:antigravity", status: "idle", executionMode: "default",
        title: "cold flagged", titleSource: "explicit", createdAt: 1, updatedAt: 1, hasConversationHistory: true,
      },
      {
        sessionId: "cold-rollout-only", backendId: "acp:antigravity", status: "idle", executionMode: "default",
        title: "cold rollout only", titleSource: "explicit", createdAt: 1, updatedAt: 1,
      },
      {
        sessionId: "brand-new", backendId: "acp:antigravity", status: "idle", executionMode: "default",
        title: "brand new", titleSource: "explicit", createdAt: 1, updatedAt: 1,
      },
      {
        sessionId: "archived", backendId: "acp:antigravity", status: "idle", executionMode: "default",
        title: "archived", titleSource: "explicit", createdAt: 1, updatedAt: 1, hasConversationHistory: true, archivedAt,
      },
    ],
    acpRolloutStore: store,
  });
  try {
    for (const sessionId of ["cold-flagged", "cold-rollout-only"]) {
      const userPrompt = retainAntigravityHistoryUpdate({
        kind: "pwragent_user_prompt", turnId: "t1", prompt: "Explain the diff",
      });
      const turnFinished = retainAntigravityHistoryUpdate({
        kind: "turn_finished", turnId: "t1", stopReason: "end_turn", outputText: "The provider-owned reply.",
      });
      expect(userPrompt).toBeDefined();
      expect(turnFinished).toBeDefined();
      store.appendUpdate({ backendId: "acp:antigravity", sessionId, receivedAt: 1, update: userPrompt! });
      store.appendUpdate({ backendId: "acp:antigravity", sessionId, receivedAt: 2, update: turnFinished! });
    }
    await store.writeArchiveReplay({
      backendId: "acp:antigravity",
      sessionId: "archived",
      archivedAt,
      replay: {
        entries: [
          { type: "message", id: "u1", role: "user", text: "Archive question", turn: { id: "t1", status: "completed" } },
          { type: "message", id: "a1", role: "assistant", text: "Archived assistant reply", turn: { id: "t1", status: "completed" } },
        ],
        messages: [
          { id: "u1", role: "user", text: "Archive question" },
          { id: "a1", role: "assistant", text: "Archived assistant reply" },
        ],
        pagination: { supportsPagination: false, hasPreviousPage: false },
        threadStatus: "idle",
      },
    });

    // Cold Antigravity sessions whose rollout omits provider-owned assistant text
    // must NOT masquerade as a complete passive page.
    expect(await registry.readHistoryTail({ ...params, backend: "acp:antigravity", threadId: "cold-flagged" }))
      .toEqual({ kind: "unavailable", reason: "unsupported" });
    expect(await registry.readHistoryTail({ ...params, backend: "acp:antigravity", threadId: "cold-rollout-only" }))
      .toEqual({ kind: "unavailable", reason: "unsupported" });
    // A genuinely empty Antigravity session without provider history stays passive.
    expect(await registry.readHistoryTail({ ...params, backend: "acp:antigravity", threadId: "brand-new" }))
      .toMatchObject({ kind: "page", entries: [] });
    // An archived Antigravity session with an archive snapshot stays passive and complete.
    expect(await registry.readHistoryTail({ ...params, backend: "acp:antigravity", threadId: "archived" }))
      .toMatchObject({
        kind: "page",
        entries: [{ role: "user", text: "Archive question" }, { role: "assistant", text: "Archived assistant reply" }],
      });
    expect(acpClient.initialize).not.toHaveBeenCalled();

    // Once warm in memory with entries, passive tail serves the full warm replay,
    // while another cold-rollout-only session on the same warmed client still
    // refuses passive rollout fallback.
    await registry["acpBackend"].getClient("acp:antigravity");
    acpClient.readReplay
      .mockReturnValueOnce({
        entries: [
          { type: "message", id: "u1", role: "user", text: "Explain the diff", turn: { id: "t1", status: "completed" } },
          { type: "message", id: "a1", role: "assistant", text: "The provider-owned reply.", turn: { id: "t1", status: "completed" } },
        ],
        messages: [
          { id: "u1", role: "user", text: "Explain the diff" },
          { id: "a1", role: "assistant", text: "The provider-owned reply." },
        ],
        pagination: { supportsPagination: false, hasPreviousPage: false },
        threadStatus: "idle",
      })
      .mockReturnValueOnce({
        entries: [],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
        threadStatus: "idle",
      });
    expect(await registry.readHistoryTail({ ...params, backend: "acp:antigravity", threadId: "cold-flagged" }))
      .toMatchObject({
        kind: "page",
        entries: [{ role: "user", text: "Explain the diff" }, { role: "assistant", text: "The provider-owned reply." }],
      });
    expect(await registry.readHistoryTail({ ...params, backend: "acp:antigravity", threadId: "cold-rollout-only" }))
      .toEqual({ kind: "unavailable", reason: "unsupported" });
  } finally {
    await registry.close();
  }
});

it("hydrates persisted overlay message origins in readHistoryTail for ACP and Codex with zero SQLite writes", async () => {
  const { overlayStore, tempDir } = profile();
  const store = new AcpRolloutStore(tempDir);
  const session = { backendId: "acp:kimi" as const, sessionId: "origin-acp" };
  const { registry: acpRegistry, acpClient } = createKimiAcpRegistry({
    sessions: [{ ...session, status: "idle", executionMode: "default",
      title: "ACP origins", titleSource: "explicit", createdAt: 1, updatedAt: 1 }],
    acpRolloutStore: store,
    overlayStore,
  });
  store.appendUpdate({ ...session, receivedAt: 1,
    update: { kind: "pwragent_user_prompt", turnId: "turn-watch", prompt: "Watch complete" } });
  store.appendUpdate({ ...session, receivedAt: 2,
    update: { kind: "pwragent_user_prompt", turnId: "turn-compact", prompt: "Compacted" } });
  const watchOrigin = {
    kind: "pwragent" as const,
    prAutomation: { kind: "watch" as const, prKey: "pwrdrvr/PwrAgent#50", prNumber: 50, headSha: "feedface", outcome: "success" as const },
  };
  const compactOrigin = {
    kind: "pwragent" as const,
    systemReason: "auto-compaction" as const,
  };
  await overlayStore.upsertThreadMessageOrigin({ backend: session.backendId, threadId: session.sessionId, messageId: "user:turn-watch", origin: watchOrigin });
  await overlayStore.upsertThreadMessageOrigin({ backend: session.backendId, threadId: session.sessionId, messageId: "user:turn-compact", origin: compactOrigin });

  const codexTail = vi.fn(async (request: TailRequest) => replayTail(request, [
    { type: "message", id: "codex-u-direct", role: "user", text: "Direct message id", turn: { id: "codex-turn-1", status: "completed" } },
    { type: "message", id: "codex-u-turn", role: "user", text: "Continue after dep", turn: { id: "codex-turn-2", status: "completed" } },
    { type: "message", id: "codex-u-turn-steer", role: "user", text: "Second user message same turn", turn: { id: "codex-turn-2", status: "completed" } },
  ]));
  const codexClient = Object.assign(new MockBackendClient({ threads: [] }), { readHistoryTail: codexTail });
  const codexRegistry = createTestDesktopBackendRegistry({ codexClient, overlayStore });
  const depOrigin = { kind: "pwragent" as const, dependencyId: "dep-42", systemReason: "dependency-notice" as const };
  await overlayStore.upsertThreadMessageOrigin({ backend: "codex", threadId: "origin-codex", messageId: "codex-u-direct", origin: watchOrigin });
  await overlayStore.upsertThreadMessageOrigin({ backend: "codex", threadId: "origin-codex", messageId: "user:codex-turn-2", origin: depOrigin });

  try {
    const { writes } = await measureSqliteWrites(async () => {
      const acpPage = await acpRegistry.readHistoryTail({
        backend: session.backendId, threadId: session.sessionId, items: 8, bytes: 4096, signal: params.signal,
      });
      expect(acpPage.kind).toBe("page");
      if (acpPage.kind === "page") {
        expect(acpPage.entries).toMatchObject([
          { id: "user:turn-watch", origin: "pwragent", messageOrigin: watchOrigin },
          { id: "user:turn-compact", origin: "pwragent", messageOrigin: compactOrigin },
        ]);
      }

      const codexPage = await codexRegistry.readHistoryTail({
        backend: "codex", threadId: "origin-codex", items: 8, bytes: 4096, signal: params.signal,
      });
      expect(codexPage.kind).toBe("page");
      if (codexPage.kind === "page") {
        expect(codexPage.entries).toMatchObject([
          { id: "codex-u-direct", origin: "pwragent", messageOrigin: watchOrigin },
          { id: "codex-u-turn", origin: "pwragent", messageOrigin: depOrigin },
          { id: "codex-u-turn-steer" },
        ]);
        const steered = codexPage.entries[2];
        expect(steered?.type === "message" ? steered.messageOrigin : "wrong").toBeUndefined();
      }
    });
    expect(writes.commits).toBe(0);
    expect(acpClient.initialize).not.toHaveBeenCalled();
  } finally {
    await acpRegistry.close();
    await codexRegistry.close();
  }
});

it("synthesizes overlay handoffOrigin on the first tail page, deduplicates origin lookup IDs, and degrades corrupt persisted origins", async () => {
  const { overlayStore } = profile();
  const handoffThreadId = "handoff-tail-thread";
  const corruptThreadId = "corrupt-origin-thread";
  await overlayStore.setThreadHandoffOrigin({
    backend: "codex",
    threadId: handoffThreadId,
    handoffOrigin: {
      sourceBackend: "acp:kimi",
      sourceThreadId: "parent-thread-1",
      sourceTitle: "Parent planning thread",
      seedMode: "clean",
      groupingMode: "subthread",
      createdAt: 1,
      workspace: {
        mode: "none",
        git: { kind: "none", worktreeCreationAvailable: false, unavailableReason: "no-git" },
      },
    },
  });
  await overlayStore.upsertThreadMessageOrigin({
    backend: "codex",
    threadId: corruptThreadId,
    messageId: "user:turn-bad",
    origin: {
      kind: "pwragent",
      systemReason: "not-a-valid-wire-reason",
    } as unknown as AppServerThreadMessageOrigin,
  });

  const readOriginsSpy = vi.spyOn(overlayStore, "readThreadMessageOrigins");
  const codexClient = Object.assign(new MockBackendClient({ threads: [] }), {
    readHistoryTail: vi.fn(async (request: TailRequest) => {
      if (request.threadId === handoffThreadId) {
        return replayTail(request, [
          { type: "message", id: "user:turn-h1", role: "user", text: "Handoff start", turn: { id: "turn-h1", status: "completed" } },
          { type: "message", id: "assistant:turn-h1", role: "assistant", text: "On it", turn: { id: "turn-h1", status: "completed" } },
          { type: "message", id: "user:turn-h2", role: "user", text: "Later follow-up", turn: { id: "turn-h2", status: "completed" } },
        ]);
      }
      return replayTail(request, [
        { type: "message", id: "user:turn-bad", role: "user", text: "Corrupt origin", turn: { id: "turn-bad", status: "completed" } },
      ]);
    }),
  });
  const registry = createTestDesktopBackendRegistry({ codexClient, overlayStore });
  try {
    const { writes } = await measureSqliteWrites(async () => {
      const handoffPage = await registry.readHistoryTail({
        backend: "codex", threadId: handoffThreadId, items: 8, bytes: 4096, signal: params.signal,
      });
      expect(handoffPage.kind).toBe("page");
      if (handoffPage.kind === "page") {
        expect(handoffPage.entries[0]).toMatchObject({
          id: "user:turn-h1",
          origin: "agent",
          messageOrigin: {
            kind: "agent",
            sourceThread: {
              backend: "acp:kimi",
              threadId: "parent-thread-1",
              title: "Parent planning thread",
            },
          },
        });
      }
      // `user:turn-h1` equals `buildTurnUserMessageOriginId("turn-h1")`; lookup IDs must be deduplicated.
      expect(readOriginsSpy.mock.calls[0]?.[0].messageIds).toEqual(["user:turn-h1", "user:turn-h2"]);

      // A partial tail page (with `before` set) must NOT apply `handoffOrigin` to a later turn.
      const partialHandoffPage = await registry.readHistoryTail({
        backend: "codex", threadId: handoffThreadId, items: 1, bytes: 4096, signal: params.signal,
      });
      expect(partialHandoffPage.kind).toBe("page");
      if (partialHandoffPage.kind === "page") {
        expect(partialHandoffPage.before).toBeDefined();
        expect(partialHandoffPage.entries[0]).toMatchObject({ id: "user:turn-h2" });
        expect(partialHandoffPage.entries[0]?.type === "message" ? partialHandoffPage.entries[0].messageOrigin : "wrong").toBeUndefined();
      }

      const corruptPage = await registry.readHistoryTail({
        backend: "codex", threadId: corruptThreadId, items: 8, bytes: 4096, signal: params.signal,
      });
      expect(corruptPage.kind).toBe("page");
      if (corruptPage.kind === "page") {
        expect(corruptPage.entries[0]).toMatchObject({
          id: "user:turn-bad",
          origin: "pwragent",
        });
        expect(corruptPage.entries[0]?.type === "message" ? corruptPage.entries[0].messageOrigin : "wrong").toBeUndefined();
      }
    });
    expect(writes.commits).toBe(0);
  } finally {
    readOriginsSpy.mockRestore();
    await registry.close();
  }
});

it("avoids misattributing turn-level origins on mid-turn splits or point reads, handles >16 KiB handoff prompts, and drops corrupt kinds", async () => {
  const { overlayStore } = profile();
  const midTurnThreadId = "mid-turn-steer-thread";
  const longHandoffThreadId = "long-handoff-thread";
  const badKindThreadId = "bad-kind-thread";

  const watchOrigin: AppServerThreadMessageOrigin = {
    kind: "pwragent",
    prAutomation: { kind: "watch", prKey: "pwrdrvr/PwrAgent#88", prNumber: 88, headSha: "1234abcd", outcome: "success" },
  };
  await overlayStore.upsertThreadMessageOrigin({
    backend: "codex",
    threadId: midTurnThreadId,
    messageId: "user:turn-mid",
    origin: watchOrigin,
  });
  await overlayStore.setThreadHandoffOrigin({
    backend: "codex",
    threadId: longHandoffThreadId,
    handoffOrigin: {
      sourceBackend: "acp:kimi",
      sourceThreadId: "parent-long-1",
      sourceTitle: "Long handoff parent",
      seedMode: "clean",
      groupingMode: "subthread",
      createdAt: 1,
      workspace: {
        mode: "none",
        git: { kind: "none", worktreeCreationAvailable: false, unavailableReason: "no-git" },
      },
    },
  });
  await overlayStore.upsertThreadMessageOrigin({
    backend: "codex",
    threadId: badKindThreadId,
    messageId: "msg-unknown-kind",
    origin: { kind: "future-unrecognized-kind" } as unknown as AppServerThreadMessageOrigin,
  });
  await overlayStore.upsertThreadMessageOrigin({
    backend: "codex",
    threadId: badKindThreadId,
    messageId: "msg-null-delivered",
    origin: { kind: "pwragent", deliveredMessages: [null] } as unknown as AppServerThreadMessageOrigin,
  });

  const longPromptText = "h".repeat(20_000);
  const midTurnRows = [
    { type: "message" as const, id: "msg-init", role: "user" as const, text: "Automated watch prompt", turn: { id: "turn-mid", status: "completed" as const } },
    { type: "message" as const, id: "msg-reply-1", role: "assistant" as const, text: "Working", turn: { id: "turn-mid", status: "completed" as const } },
    { type: "message" as const, id: "msg-steer", role: "user" as const, text: "Human steer in same turn", turn: { id: "turn-mid", status: "completed" as const } },
    { type: "message" as const, id: "msg-reply-2", role: "assistant" as const, text: "Steered reply", turn: { id: "turn-mid", status: "completed" as const } },
  ];
  const codexClient = Object.assign(new MockBackendClient({ threads: [] }), {
    readHistoryTail: vi.fn(async (request: TailRequest) => {
      if (request.threadId === midTurnThreadId) {
        if (request.at) {
          const hit = midTurnRows.find((r) => r.id === request.at!.id && r.turn.id === request.at!.turnId);
          return replayTail(request, hit ? [hit] : []);
        }
        return replayTail(request, midTurnRows);
      }
      if (request.threadId === longHandoffThreadId) {
        return replayTail(request, [
          { type: "message", id: "msg-long-handoff", role: "user", text: longPromptText, turn: { id: "turn-lh1", status: "completed" } },
        ]);
      }
      return replayTail(request, [
        { type: "message", id: "msg-unknown-kind", role: "user", text: "Unknown kind", turn: { id: "turn-uk", status: "completed" } },
        { type: "message", id: "msg-null-delivered", role: "user", text: "Null delivered", turn: { id: "turn-nd", status: "completed" } },
      ]);
    }),
  });
  const registry = createTestDesktopBackendRegistry({ codexClient, overlayStore });
  try {
    // 1. Mid-turn split head page: steered human message must NOT inherit turn-level PR watch origin.
    const headMid = await registry.readHistoryTail({
      backend: "codex", threadId: midTurnThreadId, items: 2, bytes: 4096, signal: params.signal,
    });
    expect(headMid.kind).toBe("page");
    if (headMid.kind === "page") {
      expect(headMid.entries.map((e) => e.id)).toEqual(["msg-steer", "msg-reply-2"]);
      const steered = headMid.entries[0];
      expect(steered?.type === "message" ? { origin: steered.origin, messageOrigin: steered.messageOrigin } : "wrong")
        .toEqual({ origin: undefined, messageOrigin: undefined });

      // Earlier page starts at the beginning of turn-mid: initial prompt MUST receive PR watch origin.
      const earlierMid = await registry.readHistoryTail({
        backend: "codex", threadId: midTurnThreadId, items: 2, bytes: 4096, before: headMid.before, signal: params.signal,
      });
      expect(earlierMid.kind).toBe("page");
      if (earlierMid.kind === "page") {
        expect(earlierMid.entries[0]).toMatchObject({ id: "msg-init", origin: "pwragent", messageOrigin: watchOrigin });
      }
    }

    // 2. Point read on steered user message must NOT inherit turn-level PR watch origin.
    const pointSteer = await registry.readHistoryTail({
      backend: "codex",
      threadId: midTurnThreadId,
      items: 1,
      bytes: 4096,
      at: { turnId: "turn-mid", id: "msg-steer" },
      signal: params.signal,
    });
    expect(pointSteer.kind).toBe("page");
    if (pointSteer.kind === "page") {
      const steered = pointSteer.entries[0];
      expect(steered?.type === "message" ? { origin: steered.origin, messageOrigin: steered.messageOrigin } : "wrong")
        .toEqual({ origin: undefined, messageOrigin: undefined });
    }

    // 3. >16 KiB handoff prompt: both tail slice (with before.partial) and prefix slice receive handoffOrigin.
    const expectedHandoff = {
      kind: "agent",
      sourceThread: { backend: "acp:kimi", threadId: "parent-long-1", title: "Long handoff parent" },
    };
    const longTail = await registry.readHistoryTail({
      backend: "codex", threadId: longHandoffThreadId, items: 16, bytes: 96 * 1024, signal: params.signal,
    });
    expect(longTail.kind).toBe("page");
    if (longTail.kind === "page") {
      expect(longTail.before?.partial).toBeDefined();
      expect(longTail.entries[0]).toMatchObject({
        id: "msg-long-handoff",
        origin: "agent",
        messageOrigin: expectedHandoff,
      });
      const longPrefix = await registry.readHistoryTail({
        backend: "codex", threadId: longHandoffThreadId, items: 16, bytes: 96 * 1024, before: longTail.before, signal: params.signal,
      });
      expect(longPrefix.kind).toBe("page");
      if (longPrefix.kind === "page") {
        expect(longPrefix.entries[0]).toMatchObject({
          id: "msg-long-handoff",
          origin: "agent",
          messageOrigin: expectedHandoff,
        });
      }
    }

    // 4. Corrupt persisted origins: unknown kind omits origin; null deliveredMessages degrades cleanly to valid kind.
    const badPage = await registry.readHistoryTail({
      backend: "codex", threadId: badKindThreadId, items: 8, bytes: 4096, signal: params.signal,
    });
    expect(badPage.kind).toBe("page");
    if (badPage.kind === "page") {
      const [uk, nd] = badPage.entries;
      expect(uk?.type === "message" ? { origin: uk.origin, messageOrigin: uk.messageOrigin } : "wrong")
        .toEqual({ origin: undefined, messageOrigin: undefined });
      expect(nd?.type === "message" ? { origin: nd.origin, messageOrigin: nd.messageOrigin } : "wrong")
        .toEqual({ origin: "pwragent", messageOrigin: undefined });
    }
  } finally {
    await registry.close();
  }
});
