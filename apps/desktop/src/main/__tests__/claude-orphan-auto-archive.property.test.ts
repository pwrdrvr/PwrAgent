import fc from "fast-check";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import type { ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { ClaudeOrphanArchiveStaleError } from "../app-server/thread-archive-coordinator";
import {
  CLAUDE_FORK_SOURCE_GONE_MESSAGE,
  CLAUDE_SESSION_GONE_MESSAGE,
  CLAUDE_SESSION_GONE_REWIND_MESSAGE,
  shouldAutoArchiveGoneClaudeSession,
  type ClaudeBackendOptions,
} from "../claude/claude-backend";
import { ClaudeSessionReaderError } from "../claude/claude-session-reader";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { ScheduledThreadActionService } from "../scheduled-actions/scheduled-thread-action-service";
import { installTestOwnerHost } from "../shell/testing/owner-host-fixture";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { ThreadDependencyStore } from "../state/thread-dependency-store";
import { ScheduledThreadActionStore } from "../storage/scheduled-thread-action-store";
import { MockBackendClient } from "./helpers/backend-registry-fixture";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const PR: PrSummary = {
  provider: "github.com",
  org: "fixture",
  repo: "project",
  number: 42,
  title: "Fixture PR",
  url: "https://github.com/fixture/project/pull/42",
  state: "passing",
  checkState: "passing",
  lifecycleState: "open",
  headSha: "a".repeat(40),
};

function missingSessionResult(sessionId: string): SDKMessage {
  return {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    num_turns: 0,
    errors: [`No conversation found with session ID: ${sessionId}`],
  } as unknown as SDKMessage;
}

function makeQuery(generator: AsyncGenerator<SDKMessage>): Query {
  return Object.assign(generator, {
    close: vi.fn(),
    interrupt: vi.fn(async () => {}),
    setPermissionMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    supportedCommands: vi.fn(async () => []),
    supportedModels: vi.fn(async () => []),
    mcpServerStatus: vi.fn(async () => []),
    accountInfo: vi.fn(async () => ({})),
    initializationResult: vi.fn(async () => ({ mcp_servers_applied: true })),
    setMcpServers: vi.fn(async () => ({ errors: {} })),
    rewindFiles: vi.fn(async () => ({ canRewind: false, error: "none" })),
  }) as unknown as Query;
}

type UpstreamFault =
  | "none"
  | "startupMissing"
  | "transient"
  | "otherSessionMissing"
  | "readerError"
  | "readerThrows";

type Harness = {
  root: string;
  db: ReturnType<typeof openInMemoryStateDb>;
  overlayStore: SqliteOverlayStore;
  claudeStore: ClaudeSessionStore;
  registry: ReturnType<typeof createDesktopBackendRegistry>;
  scheduledActions: ScheduledThreadActionService;
  events: AgentEvent[];
  liveUpstreamSessions: Set<string>;
  nextFault: UpstreamFault;
  resumeCalls: string[];
  waitForTerminal: (threadId: string, afterIndex: number) => Promise<AgentEvent>;
  waitForSettled: (predicate: () => Promise<boolean> | boolean, label: string) => Promise<void>;
  close: () => Promise<void>;
};

async function createHarness(options?: {
  beforeArchive?: () => Promise<void>;
  beforeGetSessionInfo?: (sessionId: string) => Promise<void>;
}): Promise<Harness> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-orphan-"));
  const db = openInMemoryStateDb();
  const overlayStore = new SqliteOverlayStore(db);
  const claudeStore = new ClaudeSessionStore(path.join(root, "claude-state"));
  const liveUpstreamSessions = new Set<string>();
  const resumeCalls: string[] = [];
  const events: AgentEvent[] = [];
  let nextSdkNumber = 0;

  const harnessState: { nextFault: UpstreamFault } = { nextFault: "none" };

  const claudeBackendOptions: Partial<ClaudeBackendOptions> = {
    store: claudeStore,
    inspectInstallation: async () => ({
      executable: "/fixture/claude",
      version: "2.1.332",
      authStatus: "signed-in",
    }),
    resolveEnv: async () => ({ ...process.env }),
    discoverModels: vi.fn().mockResolvedValue([]),
    readCommands: vi.fn().mockResolvedValue([]),
    getSessionInfo: vi.fn(async (sessionId: string) => {
      if (options?.beforeGetSessionInfo) {
        await options.beforeGetSessionInfo(sessionId);
      }
      if (harnessState.nextFault === "readerError") {
        harnessState.nextFault = "none";
        throw new ClaudeSessionReaderError("Claude session reader stopped.");
      }
      if (harnessState.nextFault === "readerThrows") {
        harnessState.nextFault = "none";
        throw new Error("EACCES: cannot read Claude session store");
      }
      return liveUpstreamSessions.has(sessionId) ? ({ sessionId } as never) : undefined;
    }),
    getSessionMessages: vi.fn(async (sessionId: string) => {
      return liveUpstreamSessions.has(sessionId)
        ? ([{ type: "user", uuid: "prompt-1", parent_tool_use_id: null }] as never)
        : [];
    }),
    getSubagentMessages: vi.fn(async () => []),
    query: (({ prompt, options: queryOptions }: {
      prompt: string | AsyncIterable<SDKUserMessage>;
      options?: Options;
    }) => {
      if (harnessState.nextFault === "startupMissing" && queryOptions?.resume) {
        harnessState.nextFault = "none";
        throw new Error(`Claude Code returned an error result: No conversation found with session ID: ${queryOptions.resume}`);
      }
      const gen = (async function* (): AsyncGenerator<SDKMessage> {
        if (typeof prompt !== "string") {
          await prompt[Symbol.asyncIterator]().next();
        }
        const fault = harnessState.nextFault;
        harnessState.nextFault = "none";
        const resumed = queryOptions?.resume;
        if (resumed) resumeCalls.push(resumed);

        if (fault === "transient") {
          yield {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            num_turns: 0,
            errors: ["HTTP 503 service unavailable"],
          } as unknown as SDKMessage;
          return;
        }
        if (fault === "otherSessionMissing") {
          yield missingSessionResult("other-unrelated-session-id");
          return;
        }
        if (resumed && !liveUpstreamSessions.has(resumed)) {
          yield missingSessionResult(resumed);
          return;
        }
        const id = resumed && !queryOptions?.forkSession
          ? resumed
          : queryOptions?.sessionId ?? `sdk-session-${++nextSdkNumber}`;
        liveUpstreamSessions.add(id);
        yield { type: "system", subtype: "init", session_id: id } as SDKMessage;
        yield {
          type: "assistant",
          parent_tool_use_id: null,
          message: { id: `ans-${nextSdkNumber}`, content: [{ type: "text", text: `Reply from ${id}` }] },
        } as SDKMessage;
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          result: `Reply from ${id}`,
        } as SDKMessage;
      })();
      return makeQuery(gen);
    }) as unknown as typeof import("@anthropic-ai/claude-agent-sdk").query,
  };

  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [] }),
    overlayStore,
    claudeBackendOptions,
    threadTitleGenerationService: null,
  });

  if (options?.beforeArchive) {
    const origArchive = registry.archiveThread.bind(registry);
    vi.spyOn(registry, "archiveThread").mockImplementation(async (request) => {
      await options.beforeArchive?.();
      return await origArchive(request);
    });
  }

  const scheduledStore = new ScheduledThreadActionStore(db);
  const scheduledActions = new ScheduledThreadActionService({
    store: scheduledStore,
    registry,
    now: () => Date.now(),
  });
  scheduledActions.start();

  registry.onEvent((event) => {
    events.push(event);
  });

  async function waitForSettled(
    predicate: () => Promise<boolean> | boolean,
    label: string,
  ): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await predicate()) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for: ${label}`);
  }

  async function waitForTerminal(threadId: string, afterIndex: number): Promise<AgentEvent> {
    let found: AgentEvent | undefined;
    await waitForSettled(() => {
      found = events.slice(afterIndex).find((event) =>
        event.backend === "claude"
        && (event.notification.method === "turn/completed"
          || event.notification.method === "turn/failed"
          || event.notification.method === "turn/cancelled")
        && event.notification.params.threadId === threadId,
      );
      return Boolean(found);
    }, `terminal event for ${threadId}`);
    return found!;
  }

  return {
    root,
    db,
    overlayStore,
    claudeStore,
    registry,
    scheduledActions,
    events,
    liveUpstreamSessions,
    get nextFault() {
      return harnessState.nextFault;
    },
    set nextFault(value: UpstreamFault) {
      harnessState.nextFault = value;
    },
    resumeCalls,
    waitForTerminal,
    waitForSettled,
    close: async () => {
      scheduledActions.dispose();
      await registry.close();
      db.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("automatic archiving of orphaned Claude threads", () => {
  beforeAll(installTestOwnerHost);

  it("auto-archives only for local, durable, unarchived own-session confirmations (exhaustive policy matrix)", () => {
    const sources = ["resume", "rewind"] as const;
    const sdkSessionIds = [undefined, "", "sdk-session-1"] as const;
    const flags = [undefined, false, true] as const;
    for (const source of sources) {
      for (const sdkSessionId of sdkSessionIds) {
        for (const fork of flags) {
          for (const ephemeral of flags) {
            for (const alreadyArchived of flags) {
              for (const cancelled of flags) {
                for (const federatedRemote of flags) {
                  const expected = Boolean(sdkSessionId)
                    && fork !== true
                    && ephemeral !== true
                    && alreadyArchived !== true
                    && cancelled !== true
                    && federatedRemote !== true;
                  expect(shouldAutoArchiveGoneClaudeSession({
                    source,
                    sdkSessionId,
                    fork,
                    ephemeral,
                    alreadyArchived,
                    cancelled,
                    federatedRemote,
                  })).toBe(expected);
                }
              }
            }
          }
        }
      }
    }
  });

  it("leaves selection read-only and archives a missing session rejected during startup", async () => {
    const h = await createHarness();
    try {
      const { threadId } = await h.registry.startThread({ backend: "claude", cwd: h.root });
      const session = await h.claudeStore.read(threadId);
      session.sdkSessionId = threadId;
      await h.claudeStore.save(session);
      expect(await h.registry.isClaudeResumeSessionMissing({ threadId })).toBe(true);
      expect((await h.claudeStore.read(threadId)).thread.archivedAt).toBeUndefined();
      h.nextFault = "startupMissing";
      await expect(h.registry.startTurn({
        backend: "claude", threadId, input: [{ type: "text", text: "Hello" }],
      })).rejects.toThrow(CLAUDE_SESSION_GONE_MESSAGE);
      expect((await h.claudeStore.read(threadId)).thread.archivedAt).toBeDefined();
      await h.registry.continueClaudeThreadInNewSession({ threadId });
      expect(h.events).toContainEqual(expect.objectContaining({
        backend: "claude",
        notification: { method: "thread/claudeSession/recovered", params: { threadId } },
      }));
      expect(await h.registry.isClaudeResumeSessionMissing({ threadId })).toBe(false);
      expect((await h.claudeStore.read(threadId)).thread.archivedAt).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it("auto-archives a local Claude thread when resume confirms its own session is gone, preserves transcript, and stops wakes", async () => {
    const h = await createHarness();
    try {
      const { threadId } = await h.registry.startThread({ backend: "claude", cwd: h.root });
      const beforeFirst = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: "Initial prompt" }],
      });
      expect((await h.waitForTerminal(threadId, beforeFirst)).notification.method).toBe("turn/completed");

      const session = await h.claudeStore.read(threadId);
      const sdkSessionId = session.sdkSessionId!;
      expect(sdkSessionId).toBeTruthy();

      // Attach a PR watch, Auto-fix, dependency wait, and scheduled follow-up before upstream deletion.
      const watch: ThreadPullRequestWatchSummary = {
        watchId: "watch-1",
        backend: "claude",
        threadId,
        prKey: buildPullRequestStatusKey(PR),
        prUrl: PR.url,
        prNumber: PR.number,
        headSha: PR.headSha!,
        kind: "checks",
        notifyOn: ["success"],
        createdAt: 1,
        failureHandledByAutoFix: false,
      };
      await h.overlayStore.registerThreadPrStatusWatch({ watch, now: 1 });
      await h.overlayStore.setThreadPrAutoDispatchEnabled({ backend: "claude", threadId, enabled: true });
      const dep: ThreadDependency = {
        id: "dep-1",
        backend: "claude",
        threadId,
        status: "waiting",
        mode: "all",
        onFailure: "notify",
        createdAt: 1,
        updatedAt: 1,
        evidence: [],
        conditions: [{ backend: "codex", threadId: "upstream", when: "turn_completed" }],
      };
      const depStore = new ThreadDependencyStore(h.db.raw);
      depStore.register(dep);
      expect(depStore.active()).toHaveLength(1);
      const scheduled = await h.scheduledActions.create({
        backend: "claude",
        threadId,
        kind: "turn",
        origin: "desktop",
        scheduledFor: Date.now() + 60 * 60_000,
        displayText: "Later follow-up",
        turn: { input: [{ type: "text", text: "Later follow-up" }] },
      });
      expect(scheduled.action.status).toBe("scheduled");

      // Simulate Claude Code deleting the upstream session after cleanupPeriodDays.
      h.liveUpstreamSessions.delete(sdkSessionId);

      const beforeResume = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: "Follow-up after 31 days" }],
      });
      const terminal = await h.waitForTerminal(threadId, beforeResume);
      expect(terminal.notification).toMatchObject({
        method: "turn/failed",
        params: {
          threadId,
          turn: { error: { message: CLAUDE_SESSION_GONE_MESSAGE, recovery: "claudeSessionGone" } },
        },
      });

      // Wait for automatic archive to land.
      await h.waitForSettled(
        async () => (await h.claudeStore.read(threadId)).thread.archivedAt !== undefined,
        "auto-archive after resume confirmed session gone",
      );

      // Thread is archived, absent from active listings, present in archived listings.
      const active = await h.registry.listThreads({ backend: "claude", archived: false, forceRefresh: true });
      const archived = await h.registry.listThreads({ backend: "claude", archived: true, forceRefresh: true });
      expect(active.map((t) => t.id)).not.toContain(threadId);
      expect(archived.map((t) => t.id)).toContain(threadId);
      expect(h.events.slice(beforeResume).some((event) =>
        event.backend === "claude"
        && event.notification.method === "thread/archived"
        && event.notification.params.threadId === threadId,
      )).toBe(true);

      // Transcript is preserved intact.
      const { replay } = await h.registry.readThread({ backend: "claude", threadId });
      expect(replay.messages.map((m) => m.text)).toContain("Initial prompt");
      expect(replay.messages.map((m) => m.text)).toContain(`Reply from ${sdkSessionId}`);

      // PR watches, Auto-fix, dependencies, and scheduled follow-ups are retired/cancelled.
      expect(await h.overlayStore.listActiveThreadPrStatusWatches({ backend: "claude", threadId })).toEqual([]);
      expect(depStore.active()).toEqual([]);
      const overlay = await h.overlayStore.getThreadOverlayState({ backend: "claude", threadId });
      expect(overlay?.archiveRetentionStartedAt).toBeDefined();
      expect(overlay?.prAutoDispatchEnabled).not.toBe(true);
      await h.waitForSettled(
        () => h.scheduledActions.list({ backend: "claude", threadId }).actions
          .every((action) => action.status === "cancelled"),
        "scheduled action cancelled on archive",
      );

      // Subsequent resume attempts fail before launching Claude.
      const resumesBefore = h.resumeCalls.length;
      await expect(h.registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: "Should not launch Claude while archived" }],
      })).rejects.toThrow(/Restore this Claude thread/i);
      expect(h.resumeCalls.length).toBe(resumesBefore);

      // Explicit operator recovery restores the thread and continues in a new primed session.
      await h.registry.continueClaudeThreadInNewSession({ threadId });
      const recovered = await h.claudeStore.read(threadId);
      expect(recovered.thread.archivedAt).toBeUndefined();
      expect(recovered.sdkSessionId).toBeUndefined();
      expect(recovered.primerPending).toBe(true);

      const beforeNewTurn = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: "Continue cleanly" }],
      });
      expect((await h.waitForTerminal(threadId, beforeNewTurn)).notification.method).toBe("turn/completed");
      const activeAfterRecovery = await h.registry.listThreads({ backend: "claude", archived: false, forceRefresh: true });
      expect(activeAfterRecovery.map((t) => t.id)).toContain(threadId);
    } finally {
      await h.close();
    }
  });

  it("auto-archives a local Claude thread when rewind preview confirms its own session is gone", async () => {
    const h = await createHarness();
    try {
      const { threadId } = await h.registry.startThread({ backend: "claude", cwd: h.root });
      const beforeFirst = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: "Prompt to rewind" }],
      });
      await h.waitForTerminal(threadId, beforeFirst);
      const { replay } = await h.registry.readThread({ backend: "claude", threadId });
      const userMsg = replay.entries.find((entry) => entry.type === "message" && entry.role === "user")!;
      const sdkSessionId = (await h.claudeStore.read(threadId)).sdkSessionId!;

      h.liveUpstreamSessions.delete(sdkSessionId);
      const preview = await h.registry.previewThreadRewind({
        backend: "claude",
        threadId,
        target: { messageId: userMsg.id, turnId: userMsg.turn?.id },
      });
      expect(preview.unavailableReason).toBe(CLAUDE_SESSION_GONE_REWIND_MESSAGE);

      await h.waitForSettled(
        async () => (await h.claudeStore.read(threadId)).thread.archivedAt !== undefined,
        "auto-archive after rewind preview confirmed session gone",
      );
      expect((await h.registry.readThread({ backend: "claude", threadId })).replay.messages.map((m) => m.text))
        .toContain("Prompt to rewind");

      // Restoring and running rewindThread itself also detects the gone session and re-archives.
      await h.registry.restoreThread({ backend: "claude", threadId });
      expect((await h.claudeStore.read(threadId)).thread.archivedAt).toBeUndefined();
      await expect(h.registry.rewindThread({
        backend: "claude",
        threadId,
        target: { messageId: userMsg.id, turnId: userMsg.turn?.id },
        mode: "conversation",
      })).rejects.toThrow(CLAUDE_SESSION_GONE_REWIND_MESSAGE);
      await h.waitForSettled(
        async () => (await h.claudeStore.read(threadId)).thread.archivedAt !== undefined,
        "auto-archive after rewindThread confirmed session gone",
      );
    } finally {
      await h.close();
    }
  });

  it("does NOT auto-archive an unstarted fork on fork-source gone, and preserves a started fork whose own session still exists", async () => {
    const h = await createHarness();
    try {
      const source = await h.registry.startThread({ backend: "claude", cwd: h.root });
      const beforeSource = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId: source.threadId,
        input: [{ type: "text", text: "Source turn" }],
      });
      await h.waitForTerminal(source.threadId, beforeSource);
      const sourceSdkId = (await h.claudeStore.read(source.threadId)).sdkSessionId!;

      // Create two forks while source exists.
      const unstartedFork = await h.registry.forkThread({
        backend: "claude",
        sourceThreadId: source.threadId,
        directoryPath: h.root,
      });
      const startedFork = await h.registry.forkThread({
        backend: "claude",
        sourceThreadId: source.threadId,
        directoryPath: h.root,
      });

      // Run a turn on startedFork so it obtains its own SDK session.
      const beforeForkTurn = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId: startedFork.threadId,
        input: [{ type: "text", text: "Fork's own turn" }],
      });
      expect((await h.waitForTerminal(startedFork.threadId, beforeForkTurn)).notification.method).toBe("turn/completed");
      const startedForkSdkId = (await h.claudeStore.read(startedFork.threadId)).sdkSessionId!;
      expect(startedForkSdkId).not.toBe(sourceSdkId);

      // Delete only the source session.
      h.liveUpstreamSessions.delete(sourceSdkId);

      // Unstarted fork hits CLAUDE_FORK_SOURCE_GONE_MESSAGE and stays unarchived.
      const beforeUnstarted = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId: unstartedFork.threadId,
        input: [{ type: "text", text: "Try unstarted fork" }],
      });
      const unstartedTerminal = await h.waitForTerminal(unstartedFork.threadId, beforeUnstarted);
      expect(unstartedTerminal.notification).toMatchObject({
        method: "turn/failed",
        params: { turn: { error: { message: CLAUDE_FORK_SOURCE_GONE_MESSAGE, recovery: "claudeSessionGone" } } },
      });
      // Give any accidental async archive time to fire.
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      expect((await h.claudeStore.read(unstartedFork.threadId)).thread.archivedAt).toBeUndefined();

      // Started fork still has its own session and completes turns normally.
      const beforeStartedForkAgain = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId: startedFork.threadId,
        input: [{ type: "text", text: "Started fork continues" }],
      });
      expect((await h.waitForTerminal(startedFork.threadId, beforeStartedForkAgain)).notification.method).toBe("turn/completed");
      expect((await h.claudeStore.read(startedFork.threadId)).thread.archivedAt).toBeUndefined();

      // Once startedFork's OWN session is deleted, it IS auto-archived.
      h.liveUpstreamSessions.delete(startedForkSdkId);
      const beforeOwnGone = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId: startedFork.threadId,
        input: [{ type: "text", text: "After own session gone" }],
      });
      await h.waitForTerminal(startedFork.threadId, beforeOwnGone);
      await h.waitForSettled(
        async () => (await h.claudeStore.read(startedFork.threadId)).thread.archivedAt !== undefined,
        "started fork archived once its own session is gone",
      );
    } finally {
      await h.close();
    }
  });

  it("never auto-archives on transient errors, mismatched session IDs, reader errors, or federated remote events", async () => {
    const h = await createHarness();
    try {
      const { threadId } = await h.registry.startThread({ backend: "claude", cwd: h.root });
      const beforeFirst = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: "First turn" }],
      });
      await h.waitForTerminal(threadId, beforeFirst);
      const { replay } = await h.registry.readThread({ backend: "claude", threadId });
      const userMsg = replay.entries.find((entry) => entry.type === "message" && entry.role === "user")!;

      for (const fault of ["transient", "otherSessionMissing"] as const) {
        h.nextFault = fault;
        const before = h.events.length;
        await h.registry.startTurn({
          backend: "claude",
          threadId,
          input: [{ type: "text", text: `Fault ${fault}` }],
        });
        expect((await h.waitForTerminal(threadId, before)).notification.method).toBe("turn/failed");
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
        expect((await h.claudeStore.read(threadId)).thread.archivedAt).toBeUndefined();
      }

      // Reader errors on rewind preview must never archive, even if session messages are empty.
      const sdkSessionId = (await h.claudeStore.read(threadId)).sdkSessionId!;
      h.liveUpstreamSessions.delete(sdkSessionId);
      for (const fault of ["readerError", "readerThrows"] as const) {
        h.nextFault = fault;
        await h.registry.previewThreadRewind({
          backend: "claude",
          threadId,
          target: { messageId: userMsg.id, turnId: userMsg.turn?.id },
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
        expect((await h.claudeStore.read(threadId)).thread.archivedAt).toBeUndefined();
      }

      // Federated remote turn/failed with claudeSessionGone must never archive a local thread.
      h.liveUpstreamSessions.add(sdkSessionId);
      await h.registry.publishLocalEvent({
        backend: "claude",
        federationTarget: { scope: "remote", instanceId: "peer-m5" },
        notification: {
          method: "turn/failed",
          params: {
            threadId,
            turnId: "remote-turn",
            turn: {
              id: "remote-turn",
              status: "failed",
              error: { message: CLAUDE_SESSION_GONE_MESSAGE, recovery: "claudeSessionGone" },
            },
          },
        },
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      expect((await h.claudeStore.read(threadId)).thread.archivedAt).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it("never leaves a thread stuck archived when continueClaudeThreadInNewSession races with auto-archive", async () => {
    const archiveGate = Promise.withResolvers<void>();
    const archiveEntered = Promise.withResolvers<void>();
    const h = await createHarness({
      beforeArchive: async () => {
        archiveEntered.resolve();
        await archiveGate.promise;
      },
    });
    try {
      const { threadId } = await h.registry.startThread({ backend: "claude", cwd: h.root });
      const beforeFirst = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: "Turn before race" }],
      });
      await h.waitForTerminal(threadId, beforeFirst);
      const sdkSessionId = (await h.claudeStore.read(threadId)).sdkSessionId!;
      h.liveUpstreamSessions.delete(sdkSessionId);

      const beforeResume = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: "Trigger auto-archive" }],
      });
      await h.waitForTerminal(threadId, beforeResume);
      await archiveEntered.promise;

      // Operator clicks Continue in a new session while auto-archive is in flight.
      const recovery = h.registry.continueClaudeThreadInNewSession({ threadId });
      archiveGate.resolve();
      await recovery;

      const finalSession = await h.claudeStore.read(threadId);
      expect(finalSession.thread.archivedAt).toBeUndefined();
      expect(finalSession.sdkSessionId).toBeUndefined();
      expect(finalSession.primerPending).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("prevents ELOCKED race when late-starting orphan auto-archive arrives while continueClaudeThreadInNewSession checks the session reader", async () => {
    const readerEntered = Promise.withResolvers<void>();
    const readerGate = Promise.withResolvers<void>();
    let gateNextInfo = false;
    const h = await createHarness({
      beforeGetSessionInfo: async () => {
        if (!gateNextInfo) return;
        gateNextInfo = false;
        readerEntered.resolve();
        await readerGate.promise;
      },
    });
    try {
      const { threadId } = await h.registry.startThread({ backend: "claude", cwd: h.root });
      const beforeFirst = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: "Seed session before recovery race" }],
      });
      await h.waitForTerminal(threadId, beforeFirst);
      const oldSdkId = (await h.claudeStore.read(threadId)).sdkSessionId!;
      h.liveUpstreamSessions.delete(oldSdkId);

      // Start operator recovery first (simulating the window before
      // notifyOwnSessionGone registers orphanClaudeArchives) and pause it
      // inside withSessionReader before store.withMetadataMutation runs.
      gateNextInfo = true;
      const beforeRecovery = h.events.length;
      const recovery = h.registry.continueClaudeThreadInNewSession({ threadId });
      await readerEntered.promise;

      // Late-starting orphan auto-archive and direct guarded archive must both
      // yield instead of acquiring store.withMutation and causing ELOCKED.
      const archived = await h.registry.archiveOrphanedClaudeThread({
        threadId,
        sdkSessionId: oldSdkId,
        source: "resume",
      });
      expect(archived).toBe(false);
      await expect(h.registry.archiveThread({
        backend: "claude",
        threadId,
        preserveWorktrees: true,
        expectedClaudeSdkSessionId: oldSdkId,
      })).rejects.toBeInstanceOf(ClaudeOrphanArchiveStaleError);

      readerGate.resolve();
      await expect(recovery).resolves.toEqual({ threadId });

      const session = await h.claudeStore.read(threadId);
      expect(session.thread.archivedAt).toBeUndefined();
      expect(session.sdkSessionId).toBeUndefined();
      expect(session.primerPending).toBe(true);
      expect(
        h.events.slice(beforeRecovery).filter((event) =>
          event.backend === "claude" && event.notification.method === "thread/archived",
        ),
      ).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it("rejects stale expectedClaudeSdkSessionId archives after recovery clears or replaces sdkSessionId", async () => {
    const h = await createHarness();
    try {
      const { threadId } = await h.registry.startThread({ backend: "claude", cwd: h.root });
      const beforeFirst = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: "Original session turn" }],
      });
      await h.waitForTerminal(threadId, beforeFirst);
      const oldSdkId = (await h.claudeStore.read(threadId)).sdkSessionId!;
      h.liveUpstreamSessions.delete(oldSdkId);

      // Case 1: recovery cleared sdkSessionId before a delayed orphan archive runs.
      await h.registry.continueClaudeThreadInNewSession({ threadId });
      expect((await h.claudeStore.read(threadId)).sdkSessionId).toBeUndefined();

      const beforeClearedCheck = h.events.length;
      await expect(h.registry.archiveOrphanedClaudeThread({
        threadId,
        sdkSessionId: oldSdkId,
        source: "resume",
      })).resolves.toBe(false);
      await expect(h.registry.archiveThread({
        backend: "claude",
        threadId,
        preserveWorktrees: true,
        expectedClaudeSdkSessionId: oldSdkId,
      })).rejects.toBeInstanceOf(ClaudeOrphanArchiveStaleError);
      expect((await h.claudeStore.read(threadId)).thread.archivedAt).toBeUndefined();
      expect(
        h.events.slice(beforeClearedCheck).filter((event) =>
          event.backend === "claude" && event.notification.method === "thread/archived",
        ),
      ).toHaveLength(0);

      // Case 2: a fresh turn replaced sdkSessionId with a new live session ID.
      const beforeNewTurn = h.events.length;
      await h.registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: "Recovered session turn" }],
      });
      await h.waitForTerminal(threadId, beforeNewTurn);
      const newSdkId = (await h.claudeStore.read(threadId)).sdkSessionId!;
      expect(newSdkId).not.toBe(oldSdkId);

      const beforeReplacedCheck = h.events.length;
      await expect(h.registry.archiveOrphanedClaudeThread({
        threadId,
        sdkSessionId: oldSdkId,
        source: "rewind",
      })).resolves.toBe(false);
      await expect(h.registry.archiveThread({
        backend: "claude",
        threadId,
        preserveWorktrees: true,
        expectedClaudeSdkSessionId: oldSdkId,
      })).rejects.toBeInstanceOf(ClaudeOrphanArchiveStaleError);
      expect((await h.claudeStore.read(threadId)).thread.archivedAt).toBeUndefined();
      expect(
        h.events.slice(beforeReplacedCheck).filter((event) =>
          event.backend === "claude" && event.notification.method === "thread/archived",
        ),
      ).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it("cancels queued, held, and >100 scheduled actions on archive without cancelling operator notifications and rescans the timer at most once", async () => {
    const h = await createHarness();
    try {
      // Stop the harness's default scheduler so this test measures one
      // service instance deterministically with controlled spies and clock.
      h.scheduledActions.dispose();
      const store = new ScheduledThreadActionStore(h.db);
      const nextScheduledAtSpy = vi.spyOn(store, "nextScheduledAt");
      const listPendingWakesSpy = vi.spyOn(store, "listPendingWakes");
      const cancelQueuedTurnSpy = vi.spyOn(h.registry, "cancelQueuedTurn");
      const cancelPendingReviewSpy = vi.spyOn(h.registry, "cancelPendingReview");
      const service = new ScheduledThreadActionService({
        store,
        registry: h.registry,
        now: () => 10_000,
      });
      service.start();
      await Promise.resolve();
      await service.evaluateDueActions();
      try {
        // Seed 105 scheduled turns, 1 held turn, 1 live queued turn, 1 live
        // queued review, 1 orphaned queued turn, and 1 operator notification.
        const now = 10_000;
        for (let i = 0; i < 105; i += 1) {
          store.create({
            id: `sched-${i}`,
            backend: "claude",
            threadId: "bulk-thread",
            kind: "turn",
            origin: "desktop",
            scheduledFor: now + 60_000 + i,
            displayText: `Scheduled ${i}`,
            turn: { input: [{ type: "text", text: `Scheduled ${i}` }] },
            now,
          });
        }
        store.create({
          id: "held-turn",
          backend: "claude",
          threadId: "bulk-thread",
          kind: "turn",
          origin: "desktop",
          scheduledFor: now + 60_000,
          displayText: "Held turn",
          turn: { input: [{ type: "text", text: "Held turn" }] },
          now,
        });
        store.claim("held-turn", { now, ownerId: "test-owner", leaseExpiresAt: now + 30_000 });
        store.markQueued("held-turn", "scheduled-turn:held-turn", now, "test-owner");
        store.markHeld("held-turn", "scheduled-turn:held-turn", "Previous turn failed", now + 1, "test-owner");

        store.create({
          id: "queued-live-turn",
          backend: "claude",
          threadId: "bulk-thread",
          kind: "turn",
          origin: "desktop",
          scheduledFor: now + 60_000,
          displayText: "Live queued turn",
          turn: { input: [{ type: "text", text: "Live queued turn" }] },
          now,
        });
        store.claim("queued-live-turn", { now, ownerId: "test-owner", leaseExpiresAt: now + 30_000 });
        store.markQueued("queued-live-turn", "scheduled-turn:queued-live-turn", now, "test-owner");

        store.create({
          id: "queued-live-review",
          backend: "claude",
          threadId: "bulk-thread",
          kind: "review",
          origin: "desktop",
          scheduledFor: now + 60_000,
          displayText: "Live queued review",
          review: { target: { type: "uncommittedChanges" } },
          now,
        });
        store.claim("queued-live-review", { now, ownerId: "test-owner", leaseExpiresAt: now + 30_000 });
        store.markQueued("queued-live-review", "pending-review:queued-live-review", now, "test-owner");

        store.create({
          id: "queued-orphaned",
          backend: "claude",
          threadId: "bulk-thread",
          kind: "turn",
          origin: "desktop",
          scheduledFor: now + 60_000,
          displayText: "Queued turn",
          turn: { input: [{ type: "text", text: "Queued turn" }] },
          now,
        });
        store.claim("queued-orphaned", { now, ownerId: "test-owner", leaseExpiresAt: now + 30_000 });
        store.markQueued("queued-orphaned", "scheduled-turn:queued-orphaned", now, "test-owner");

        store.create({
          id: "operator-notice",
          backend: "claude",
          threadId: "bulk-thread",
          kind: "notification",
          origin: "agent",
          scheduledFor: now + 60_000,
          displayText: "Operator reminder",
          notification: { title: "Reminder", body: "Check deployment", urgency: "normal" },
          now,
        });

        nextScheduledAtSpy.mockClear();
        listPendingWakesSpy.mockClear();
        cancelQueuedTurnSpy.mockClear();
        cancelPendingReviewSpy.mockClear();

        await h.registry.publishLocalEvent({
          backend: "claude",
          notification: { method: "thread/archived", params: { threadId: "bulk-thread" } },
        });
        await h.waitForSettled(
          () => store.get("sched-104")?.status === "cancelled"
            && store.get("held-turn")?.status === "cancelled"
            && store.get("queued-live-turn")?.status === "cancelled"
            && store.get("queued-live-review")?.status === "cancelled"
            && store.get("queued-orphaned")?.status === "cancelled"
            && nextScheduledAtSpy.mock.calls.length >= 1,
          "all >100 scheduled, held, and queued actions cancelled on archive",
        );

        // All 105 scheduled turns, the held turn, and all queued turn/review
        // actions are cancelled; the operator notification stays scheduled.
        for (let i = 0; i < 105; i += 1) {
          expect(store.get(`sched-${i}`)?.status).toBe("cancelled");
        }
        expect(store.get("held-turn")?.status).toBe("cancelled");
        expect(store.get("queued-live-turn")?.status).toBe("cancelled");
        expect(store.get("queued-live-review")?.status).toBe("cancelled");
        expect(store.get("queued-orphaned")?.status).toBe("cancelled");
        expect(store.get("operator-notice")?.status).toBe("scheduled");

        // Live queue and review registry entries receive cancellation calls.
        expect(cancelQueuedTurnSpy).toHaveBeenCalledWith(
          "scheduled-turn:held-turn",
          "Scheduled action cancelled.",
        );
        expect(cancelQueuedTurnSpy).toHaveBeenCalledWith(
          "scheduled-turn:queued-live-turn",
          "Scheduled action cancelled.",
        );
        expect(cancelQueuedTurnSpy).toHaveBeenCalledWith(
          "scheduled-turn:queued-orphaned",
          "Scheduled action cancelled.",
        );
        expect(cancelPendingReviewSpy).toHaveBeenCalledWith(
          "pending-review:queued-live-review",
          "Scheduled review cancelled.",
        );

        // Scaling budget: O(1) timer rescan for the whole batch and 0 listPendingWakes payload scans.
        expect(nextScheduledAtSpy).toHaveBeenCalledTimes(1);
        expect(listPendingWakesSpy).not.toHaveBeenCalled();

        // Scaling budget on a thread with 0 scheduled actions: 0 timer rescans, 0 listPendingWakes calls.
        nextScheduledAtSpy.mockClear();
        await h.registry.publishLocalEvent({
          backend: "claude",
          notification: { method: "thread/archived", params: { threadId: "empty-thread" } },
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        expect(nextScheduledAtSpy).not.toHaveBeenCalled();
        expect(listPendingWakesSpy).not.toHaveBeenCalled();
      } finally {
        service.dispose();
      }
    } finally {
      await h.close();
    }
  });

  it("scales linearly (O(N) archives, zero duplicate events) across a burst of N orphaned Claude threads", async () => {
    const h = await createHarness();
    try {
      const count = 8;
      const threadIds: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const { threadId } = await h.registry.startThread({ backend: "claude", cwd: h.root });
        const before = h.events.length;
        await h.registry.startTurn({
          backend: "claude",
          threadId,
          input: [{ type: "text", text: `Seed ${i}` }],
        });
        await h.waitForTerminal(threadId, before);
        const sdkSessionId = (await h.claudeStore.read(threadId)).sdkSessionId!;
        h.liveUpstreamSessions.delete(sdkSessionId);
        threadIds.push(threadId);
      }

      const beforeBurst = h.events.length;
      await Promise.all(threadIds.map((threadId, i) => h.registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: `Resume burst ${i}` }],
      })));
      const collectArchivedThreadIds = (): string[] =>
        h.events.slice(beforeBurst).flatMap((event) =>
          event.backend === "claude"
          && event.notification.method === "thread/archived"
          && "threadId" in event.notification.params
          && typeof event.notification.params.threadId === "string"
            ? [event.notification.params.threadId]
            : [],
        );
      await h.waitForSettled(
        () => collectArchivedThreadIds().length >= count,
        `all ${count} burst thread/archived events emitted`,
      );
      for (const threadId of threadIds) {
        expect((await h.claudeStore.read(threadId)).thread.archivedAt).toBeDefined();
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      const archivedThreadIds = collectArchivedThreadIds();
      expect(archivedThreadIds).toHaveLength(count);
      expect(new Set(archivedThreadIds)).toEqual(new Set(threadIds));
    } finally {
      await h.close();
    }
  });

  it("preserves archive and transcript invariants across generated lifecycle sequences", async () => {
    type Step =
      | { kind: "deleteUpstream" }
      | { kind: "resume"; fault: "none" | "transient" | "otherSessionMissing" }
      | { kind: "rewindPreview"; fault: "none" | "readerError" | "readerThrows" }
      | { kind: "remoteGone" }
      | { kind: "continueNewSession" }
      | { kind: "restore" };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.constant({ kind: "deleteUpstream" as const }),
      fc.record({
        kind: fc.constant("resume" as const),
        fault: fc.constantFrom("none" as const, "transient" as const, "otherSessionMissing" as const),
      }),
      fc.record({
        kind: fc.constant("rewindPreview" as const),
        fault: fc.constantFrom("none" as const, "readerError" as const, "readerThrows" as const),
      }),
      fc.constant({ kind: "remoteGone" as const }),
      fc.constant({ kind: "continueNewSession" as const }),
      fc.constant({ kind: "restore" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 2, maxLength: 10, size: "max" }),
        async (steps) => {
          const h = await createHarness();
          try {
            const { threadId } = await h.registry.startThread({ backend: "claude", cwd: h.root });
            const beforeInit = h.events.length;
            await h.registry.startTurn({
              backend: "claude",
              threadId,
              input: [{ type: "text", text: "Seed prompt" }],
            });
            await h.waitForTerminal(threadId, beforeInit);
            const { replay: firstReplay } = await h.registry.readThread({ backend: "claude", threadId });
            const seedUserMsg = firstReplay.entries.find((entry) => entry.type === "message" && entry.role === "user")!;

            let modelArchived = false;
            let modelSdkSessionId: string | undefined = (await h.claudeStore.read(threadId)).sdkSessionId;
            let modelUpstreamAlive = true;

            for (const step of steps) {
              if (step.kind === "deleteUpstream") {
                if (modelSdkSessionId) {
                  h.liveUpstreamSessions.delete(modelSdkSessionId);
                  modelUpstreamAlive = false;
                }
              } else if (step.kind === "resume") {
                if (modelArchived) {
                  await expect(h.registry.startTurn({
                    backend: "claude",
                    threadId,
                    input: [{ type: "text", text: "Blocked while archived" }],
                  })).rejects.toThrow(/Restore this Claude thread/i);
                } else {
                  h.nextFault = step.fault;
                  const before = h.events.length;
                  await h.registry.startTurn({
                    backend: "claude",
                    threadId,
                    input: [{ type: "text", text: `Resume (${step.fault})` }],
                  });
                  const terminal = await h.waitForTerminal(threadId, before);
                  if (step.fault === "none" && modelSdkSessionId && !modelUpstreamAlive) {
                    expect(terminal.notification.method).toBe("turn/failed");
                    modelArchived = true;
                    await h.waitForSettled(
                      async () => (await h.claudeStore.read(threadId)).thread.archivedAt !== undefined,
                      "model expected auto-archive on resume",
                    );
                  } else if (step.fault === "none") {
                    expect(terminal.notification.method).toBe("turn/completed");
                    modelSdkSessionId = (await h.claudeStore.read(threadId)).sdkSessionId;
                    modelUpstreamAlive = true;
                  } else {
                    expect(terminal.notification.method).toBe("turn/failed");
                  }
                }
              } else if (step.kind === "rewindPreview") {
                if (!modelSdkSessionId) continue;
                h.nextFault = step.fault;
                try {
                  await h.registry.previewThreadRewind({
                    backend: "claude",
                    threadId,
                    target: { messageId: seedUserMsg.id, turnId: seedUserMsg.turn?.id },
                  });
                } finally {
                  h.nextFault = "none";
                }
                if (step.fault === "none" && !modelUpstreamAlive && !modelArchived) {
                  modelArchived = true;
                  await h.waitForSettled(
                    async () => (await h.claudeStore.read(threadId)).thread.archivedAt !== undefined,
                    "model expected auto-archive on rewind preview",
                  );
                }
              } else if (step.kind === "remoteGone") {
                await h.registry.publishLocalEvent({
                  backend: "claude",
                  federationTarget: { scope: "remote", instanceId: "peer-m5" },
                  notification: {
                    method: "turn/failed",
                    params: {
                      threadId,
                      turnId: "remote-turn",
                      turn: {
                        id: "remote-turn",
                        status: "failed",
                        error: { message: CLAUDE_SESSION_GONE_MESSAGE, recovery: "claudeSessionGone" },
                      },
                    },
                  },
                });
              } else if (step.kind === "continueNewSession") {
                if (modelSdkSessionId && !modelUpstreamAlive) {
                  await h.registry.continueClaudeThreadInNewSession({ threadId });
                  modelArchived = false;
                  modelSdkSessionId = undefined;
                } else {
                  await expect(h.registry.continueClaudeThreadInNewSession({ threadId })).rejects.toThrow();
                }
              } else if (step.kind === "restore") {
                if (modelArchived) {
                  await h.registry.restoreThread({ backend: "claude", threadId });
                  modelArchived = false;
                }
              }

              // Check oracle invariants after every step.
              const stored = await h.claudeStore.read(threadId);
              expect(stored.thread.archivedAt !== undefined).toBe(modelArchived);
              const { replay: transcript } = await h.registry.readThread({ backend: "claude", threadId });
              expect(transcript.messages.map((m) => m.text)).toContain("Seed prompt");
            }
          } finally {
            await h.close();
          }
        },
      ),
      { numRuns: 5 },
    );
  });
});
