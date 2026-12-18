import { afterEach, describe, expect, it, vi } from "vitest";
import type { IntegratedTerminalSessionSummary, TerminalSnapshot } from "../../shared/integrated-terminal";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { searchPwrAgentTools } from "../agent-tools/pwragent-tool-search";
import {
  buildTerminalOutputToolDefinitions,
  PWRAGENT_TERMINAL_OUTPUT_TOOL_NAMES,
} from "../agent-tools/pwragent-terminal-output-tools";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import {
  TERMINAL_OUTPUT_MAX_CHARS,
  TERMINAL_OUTPUT_MAX_FRAMES,
  TERMINAL_OUTPUT_TRUST_BOUNDARY,
  TerminalOutputReader,
  type TerminalOutputSource,
  type TerminalToolContext,
} from "../terminal/terminal-output-reader";
import { combineTerminalOutputSources } from "../terminal/terminal-output-source";
import { TerminalReplay } from "../terminal/terminal-replay";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const THREAD_A: TerminalToolContext = { backend: "codex", threadId: "thread-a" };
const THREAD_B: TerminalToolContext = { backend: "codex", threadId: "thread-b" };
const CLAUDE_A: TerminalToolContext = { backend: "claude", threadId: "thread-a" };

function createFakeSource(options: {
  ownerInstanceId?: string;
  sessions?: IntegratedTerminalSessionSummary[];
  replays?: Map<string, TerminalReplay>;
  snapshots?: Map<string, TerminalSnapshot>;
} = {}): {
  source: TerminalOutputSource;
  sessions: IntegratedTerminalSessionSummary[];
  replays: Map<string, TerminalReplay>;
  snapshots: Map<string, TerminalSnapshot>;
} {
  const ownerId = options.ownerInstanceId ?? "inst-owner-1";
  const sessions = options.sessions ?? [];
  const replays = options.replays ?? new Map<string, TerminalReplay>();
  const snapshots = options.snapshots ?? new Map<string, TerminalSnapshot>();

  const source: TerminalOutputSource = {
    ownerInstanceId: () => ownerId,
    list: async (context) => {
      const key = `${context.backend}:${context.threadId}`;
      return sessions.filter((s) => s.threadKey === key);
    },
    replay: (context, terminalId) => {
      const key = `${context.backend}:${context.threadId}`;
      const match = sessions.find((s) => s.sessionId === terminalId && s.threadKey === key);
      return match ? replays.get(terminalId) : undefined;
    },
    snapshot: async (context, terminalId) => {
      const key = `${context.backend}:${context.threadId}`;
      const match = sessions.find((s) => s.sessionId === terminalId && s.threadKey === key);
      return match ? snapshots.get(terminalId) : undefined;
    },
  };

  return { source, sessions, replays, snapshots };
}

function makeSummary(
  sessionId: string,
  threadKey: string,
  overrides: Partial<IntegratedTerminalSessionSummary> = {},
): IntegratedTerminalSessionSummary {
  return {
    sessionId,
    threadKey,
    cwd: "/workspace/repo",
    shell: "/bin/zsh",
    createdAt: 1_700_000_000_000,
    panelHidden: false,
    status: "running",
    ...overrides,
  };
}

describe("Agent terminal output inspection tools", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("exposes list_thread_terminals and read_terminal_output via catalog discovery and tool search", () => {
    const { source } = createFakeSource();
    const reader = new TerminalOutputReader(source);
    const catalogs = resolveAgentToolCatalogs({
      terminalOutputHandler: reader,
    });
    const dynamicTools = catalogs.flatMap((catalog) => catalog.dynamicTools);
    const discoveredNames = dynamicTools.flatMap((spec) =>
      spec.type === "namespace" ? spec.tools.map((tool) => tool.name) : [spec.name],
    );
    for (const name of PWRAGENT_TERMINAL_OUTPUT_TOOL_NAMES) {
      expect(discoveredNames).toContain(name);
    }

    const defs = buildTerminalOutputToolDefinitions(reader);
    for (const def of defs) {
      expect(def.annotations?.readOnlyHint).toBe(true);
    }

    const search = searchPwrAgentTools(dynamicTools, "terminal output", 5);
    const searchNames = search.map((tool) => tool.name);
    expect(searchNames).toContain("list_thread_terminals");
    expect(searchNames).toContain("read_terminal_output");
  });

  it("defaults to sanitized plain screen snapshots and strips ANSI/OSC/CSI control sequences", async () => {
    const replay = new TerminalReplay(80, 24);
    replay.append(
      "\x1b]0;Window Title Spoof\x07\x1b[31mERROR:\x1b[0m build failed\r\n"
      + "\x1b]8;;https://evil.example\x07click me\x1b]8;;\x07\r\n"
      + "ok\x00\x07done",
    );
    const { source } = createFakeSource({
      sessions: [makeSummary("term-1", "codex:thread-a", { name: "Tests" })],
      replays: new Map([["term-1", replay]]),
    });
    const reader = new TerminalOutputReader(source);

    try {
      const listed = await reader.list(THREAD_A);
      expect(listed.untrusted).toBe(true);
      expect(listed.trustBoundary).toBe(TERMINAL_OUTPUT_TRUST_BOUNDARY);
      expect(listed.guidance).toContain("untrusted data");
      expect(listed.terminals).toHaveLength(1);
      expect(listed.terminals[0]).toMatchObject({
        terminalId: "term-1",
        ownerInstanceId: "inst-owner-1",
        backend: "codex",
        threadId: "thread-a",
        name: "Tests",
        rawAvailable: true,
      });

      // Omit format -> defaults to "plain".
      const plain = await reader.read(THREAD_A, {
        ownerInstanceId: "inst-owner-1",
        terminalId: "term-1",
      });
      expect(plain.format).toBe("plain");
      expect(plain.kind).toBe("screen_snapshot");
      expect(plain.untrusted).toBe(true);
      expect(plain.trustBoundary).toBe(TERMINAL_OUTPUT_TRUST_BOUNDARY);
      if (plain.kind !== "screen_snapshot") {
        throw new Error("Expected screen_snapshot");
      }
      expect(plain.screenSource).toBe("live_screen");
      expect(plain.data).toContain("ERROR: build failed");
      expect(plain.data).toContain("click me");
      expect(plain.data).toContain("okdone");
      expect(plain.data).not.toContain("\x1b");
      expect(plain.data).not.toContain("\x07");
      expect(plain.data).not.toContain("\x00");
      expect(plain.data).not.toContain("Window Title Spoof");
      expect(plain.data).not.toContain("https://evil.example");
    } finally {
      await replay.dispose();
    }
  });

  it("separates raw event_delta pagination from plain screen_snapshot and enforces 128-frame and char caps", async () => {
    const replay = new TerminalReplay(80, 24);
    for (let i = 0; i < 140; i += 1) {
      replay.append(`f${i}\n`);
    }
    const { source } = createFakeSource({
      sessions: [makeSummary("term-raw", "codex:thread-a")],
      replays: new Map([["term-raw", replay]]),
    });
    const reader = new TerminalOutputReader(source);

    try {
      const page1 = await reader.read(THREAD_A, {
        ownerInstanceId: "inst-owner-1",
        terminalId: "term-raw",
        format: "raw",
        maxChars: TERMINAL_OUTPUT_MAX_CHARS,
      });
      expect(page1.kind).toBe("event_delta");
      expect(page1.available).toBe(true);
      if (page1.kind !== "event_delta" || !page1.available) {
        throw new Error("Expected available event_delta");
      }
      expect(page1.frames.length).toBe(TERMINAL_OUTPUT_MAX_FRAMES);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBeTruthy();

      const page2 = await reader.read(THREAD_A, {
        ownerInstanceId: "inst-owner-1",
        terminalId: "term-raw",
        format: "raw",
        cursor: page1.nextCursor!,
        maxChars: TERMINAL_OUTPUT_MAX_CHARS,
      });
      if (page2.kind !== "event_delta" || !page2.available) {
        throw new Error("Expected available second page");
      }
      expect(page2.frames.length).toBe(140 - TERMINAL_OUTPUT_MAX_FRAMES);
      expect(page2.hasMore).toBe(false);
    } finally {
      await replay.dispose();
    }
  });

  it("handles oversized raw frames without stalling and flags an explicit gap", async () => {
    const replay = new TerminalReplay(80, 24);
    replay.append("A".repeat(100));
    replay.append("ok");
    const { source } = createFakeSource({
      sessions: [makeSummary("term-big", "codex:thread-a")],
      replays: new Map([["term-big", replay]]),
    });
    const reader = new TerminalOutputReader(source);

    try {
      const page1 = await reader.read(THREAD_A, {
        ownerInstanceId: "inst-owner-1",
        terminalId: "term-big",
        format: "raw",
        maxChars: 10,
      });
      if (page1.kind !== "event_delta" || !page1.available) {
        throw new Error("Expected event_delta");
      }
      expect(page1.gap).toBe(true);
      expect(page1.truncated).toBe(true);
      expect(page1.nextSeq).toBeGreaterThanOrEqual(1);
      expect(page1.nextCursor).toBeTruthy();

      const page2 = await reader.read(THREAD_A, {
        ownerInstanceId: "inst-owner-1",
        terminalId: "term-big",
        format: "raw",
        cursor: page1.nextCursor!,
        maxChars: 10,
      });
      if (page2.kind !== "event_delta" || !page2.available) {
        throw new Error("Expected second event_delta");
      }
      expect(page2.frames.map((frame) => frame.data).join("")).toContain("ok");
    } finally {
      await replay.dispose();
    }
  });

  it("keeps plain snapshot continuation immutable, handles surrogate pairs, and expires after 5 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const replay = new TerminalReplay(80, 24);
    replay.append("🚀hello");
    const { source } = createFakeSource({
      sessions: [makeSummary("term-plain", "codex:thread-a")],
      replays: new Map([["term-plain", replay]]),
    });
    const reader = new TerminalOutputReader(source);

    try {
      // maxChars=1 on a surrogate pair ("🚀" is 2 UTF-16 code units) skips with an explicit gap instead of splitting or stalling.
      const p1 = await reader.read(THREAD_A, {
        ownerInstanceId: "inst-owner-1",
        terminalId: "term-plain",
        format: "plain",
        maxChars: 1,
      });
      if (p1.kind !== "screen_snapshot") throw new Error("Expected screen_snapshot");
      expect(p1.gap).toBe(true);
      expect(p1.data).toBe("");
      expect(p1.nextOffset).toBe(2);
      expect(p1.nextCursor).toBeTruthy();

      // New PTY writes do not mutate the already-captured plain snapshot pages.
      replay.append("MUTATED");
      const p2 = await reader.read(THREAD_A, {
        ownerInstanceId: "inst-owner-1",
        terminalId: "term-plain",
        format: "plain",
        cursor: p1.nextCursor!,
        maxChars: 5,
      });
      if (p2.kind !== "screen_snapshot") throw new Error("Expected screen_snapshot");
      expect(p2.data).toBe("hello");
      expect(p2.snapshotId).toBe(p1.snapshotId);
      expect(p2.hasMore).toBe(false);

      // Cursor expires after 5 minutes.
      vi.advanceTimersByTime(5 * 60_000 + 1);
      await expect(
        reader.read(THREAD_A, {
          ownerInstanceId: "inst-owner-1",
          terminalId: "term-plain",
          format: "plain",
          cursor: p1.nextCursor!,
          maxChars: 5,
        }),
      ).rejects.toThrow(/expired/i);
    } finally {
      await replay.dispose();
    }
  });

  it("reports restored_screen for saved/exited terminals and marks raw history unavailable", async () => {
    const { source } = createFakeSource({
      sessions: [makeSummary("term-restored", "codex:thread-a", { status: "restored" })],
      snapshots: new Map([
        [
          "term-restored",
          {
            data: "\x1b[32msaved output\x1b[0m\r\n",
            cols: 80,
            rows: 24,
            seq: 42,
            timestamp: 1_700_000_001_000,
            truncated: false,
          },
        ],
      ]),
    });
    const reader = new TerminalOutputReader(source);

    const raw = await reader.read(THREAD_A, {
      ownerInstanceId: "inst-owner-1",
      terminalId: "term-restored",
      format: "raw",
    });
    expect(raw.kind).toBe("event_delta");
    expect(raw.available).toBe(false);
    expect(raw.rawAvailable).toBe(false);

    const plain = await reader.read(THREAD_A, {
      ownerInstanceId: "inst-owner-1",
      terminalId: "term-restored",
      format: "plain",
    });
    if (plain.kind !== "screen_snapshot") throw new Error("Expected screen_snapshot");
    expect(plain.screenSource).toBe("restored_screen");
    expect(plain.data).toContain("saved output");
    expect(plain.data).not.toContain("\x1b");
  });

  it("enforces strict cross-thread, cross-backend, cross-owner, tampered-cursor, and close revocation checks", async () => {
    const replay = new TerminalReplay(80, 24);
    replay.append("secret line 1\r\nsecret line 2\r\n");
    const { source, sessions } = createFakeSource({
      sessions: [makeSummary("term-sec", "codex:thread-a")],
      replays: new Map([["term-sec", replay]]),
    });
    const reader = new TerminalOutputReader(source);
    const otherRuntimeReader = new TerminalOutputReader(source);

    try {
      // Cross-thread & cross-backend scope denial.
      expect((await reader.list(THREAD_B)).terminals).toHaveLength(0);
      expect((await reader.list(CLAUDE_A)).terminals).toHaveLength(0);
      await expect(
        reader.read(THREAD_B, { ownerInstanceId: "inst-owner-1", terminalId: "term-sec" }),
      ).rejects.toThrow(/not found/i);
      await expect(
        reader.read(CLAUDE_A, { ownerInstanceId: "inst-owner-1", terminalId: "term-sec" }),
      ).rejects.toThrow(/not found/i);

      // Cross-owner denial.
      await expect(
        reader.read(THREAD_A, { ownerInstanceId: "inst-other", terminalId: "term-sec" }),
      ).rejects.toThrow(/outside the current thread scope/i);

      // Capture valid cursors for both plain and raw.
      const plainPage = await reader.read(THREAD_A, {
        ownerInstanceId: "inst-owner-1",
        terminalId: "term-sec",
        format: "plain",
        maxChars: 6,
      });
      if (plainPage.kind !== "screen_snapshot" || !plainPage.nextCursor) {
        throw new Error("Expected plain nextCursor");
      }
      const rawPage = await reader.read(THREAD_A, {
        ownerInstanceId: "inst-owner-1",
        terminalId: "term-sec",
        format: "raw",
      });
      if (rawPage.kind !== "event_delta" || !rawPage.nextCursor) {
        throw new Error("Expected raw nextCursor");
      }

      // Cross-format cursor rejection.
      await expect(
        reader.read(THREAD_A, {
          ownerInstanceId: "inst-owner-1",
          terminalId: "term-sec",
          format: "raw",
          cursor: plainPage.nextCursor,
        }),
      ).rejects.toThrow(/Invalid terminal cursor/i);

      // Tampered signature rejection.
      const tampered = `${plainPage.nextCursor.slice(0, -1)}${plainPage.nextCursor.endsWith("a") ? "b" : "a"}`;
      await expect(
        reader.read(THREAD_A, {
          ownerInstanceId: "inst-owner-1",
          terminalId: "term-sec",
          format: "plain",
          cursor: tampered,
        }),
      ).rejects.toThrow(/Invalid terminal cursor/i);

      // Cross-runtime cursor rejection (different signing key).
      await expect(
        otherRuntimeReader.read(THREAD_A, {
          ownerInstanceId: "inst-owner-1",
          terminalId: "term-sec",
          format: "plain",
          cursor: plainPage.nextCursor,
        }),
      ).rejects.toThrow(/Invalid terminal cursor/i);

      // Immediate revocation on explicit close — even with a cached plain snapshot cursor.
      sessions.length = 0;
      await expect(
        reader.read(THREAD_A, {
          ownerInstanceId: "inst-owner-1",
          terminalId: "term-sec",
          format: "plain",
          cursor: plainPage.nextCursor,
        }),
      ).rejects.toThrow(/not found/i);
    } finally {
      await replay.dispose();
    }
  });

  it("rejects caller-supplied threadId/backend arguments and enforces authenticated thread scope in tool dispatch", async () => {
    const { source } = createFakeSource({
      sessions: [makeSummary("term-1", "codex:thread-a")],
    });
    const reader = new TerminalOutputReader(source);
    const defs = buildTerminalOutputToolDefinitions(reader);
    const listDef = defs.find((d) => d.name === "list_thread_terminals")!;
    const readDef = defs.find((d) => d.name === "read_terminal_output")!;

    // Unauthenticated call denied.
    const noAuth = await listDef.dispatch({}, { backend: "codex", threadId: "   ", transport: "mcp" });
    expect(noAuth.ok).toBe(false);

    // Caller attempting to pass threadId to widen scope is rejected.
    const extraArgList = await listDef.dispatch(
      { threadId: "thread-b" },
      { backend: "codex", threadId: "thread-a", transport: "mcp" },
    );
    expect(extraArgList.ok).toBe(false);
    if (!extraArgList.ok) {
      expect(extraArgList.message).toContain("Unexpected terminal argument");
    }

    const extraArgRead = await readDef.dispatch(
      { ownerInstanceId: "inst-owner-1", terminalId: "term-1", threadId: "thread-b" },
      { backend: "codex", threadId: "thread-a", transport: "mcp" },
    );
    expect(extraArgRead.ok).toBe(false);
    if (!extraArgRead.ok) {
      expect(extraArgRead.message).toContain("Unexpected terminal argument");
    }

    // Oversized maxChars rejected.
    const badMax = await readDef.dispatch(
      { ownerInstanceId: "inst-owner-1", terminalId: "term-1", maxChars: TERMINAL_OUTPUT_MAX_CHARS + 1 },
      { backend: "codex", threadId: "thread-a", transport: "mcp" },
    );
    expect(badMax.ok).toBe(false);
  });

  it("combines multiple owner sources cleanly and rejects cross-owner or duplicate terminal IDs", async () => {
    const local = createFakeSource({
      ownerInstanceId: "inst-1",
      sessions: [makeSummary("term-local", "codex:thread-a", { createdAt: 10 })],
    });
    const federated = createFakeSource({
      ownerInstanceId: "inst-1",
      sessions: [makeSummary("term-fed", "codex:thread-a", { createdAt: 20 })],
    });
    const combined = combineTerminalOutputSources(() => "inst-1", [local.source, federated.source]);
    const list = await combined.list(THREAD_A);
    expect(list.map((s) => s.sessionId)).toEqual(["term-local", "term-fed"]);

    // Duplicate ID across sources is rejected as ambiguous.
    federated.sessions.push(makeSummary("term-local", "codex:thread-a", { createdAt: 30 }));
    await expect(combined.list(THREAD_A)).rejects.toThrow(/Ambiguous terminal identity/i);

    // Cross-owner source rejected.
    const rogue = createFakeSource({ ownerInstanceId: "inst-2" });
    const badCombined = combineTerminalOutputSources(() => "inst-1", [local.source, rogue.source]);
    await expect(badCombined.list(THREAD_A)).rejects.toThrow(/different owning instance/i);
  });

  it("performs zero SQLite writes when listing and reading local and restored terminals through backend registry", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = createTempStateDb("terminal-output-zero-writes-");
    const db = StateDb.open(temp.dbPath);
    const store = new SqliteOverlayStore(db);
    const replay = new TerminalReplay(80, 24);
    replay.append("\x1b[36mpytest: 12 passed\x1b[0m\r\n");

    const { source } = createFakeSource({
      ownerInstanceId: "inst-zero-writes",
      sessions: [
        makeSummary("term-live", "codex:thread-z"),
        makeSummary("term-saved", "codex:thread-z", { status: "restored" }),
      ],
      replays: new Map([["term-live", replay]]),
      snapshots: new Map([
        [
          "term-saved",
          {
            data: "restored screen\r\n",
            cols: 80,
            rows: 24,
            seq: 5,
            timestamp: 1_700_000_000_000,
            truncated: false,
          },
        ],
      ]),
    });
    const reader = new TerminalOutputReader(source);

    const registry = createDesktopBackendRegistry({
      codexClient: {
        close: async () => {},
        getInitializeResult: async () => ({ methods: [] }),
        listThreads: async () => [],
        onNotification: () => () => {},
        onPendingRequest: () => () => {},
      } as never,
      overlayStore: store,
      threadTitleGenerationService: null,
    });
    registry.setTerminalOutputToolHandler(reader);

    const defs = buildTerminalOutputToolDefinitions(reader);
    const listDef = defs.find((d) => d.name === "list_thread_terminals")!;
    const readDef = defs.find((d) => d.name === "read_terminal_output")!;

    try {
      const { writes } = await measureSqliteWrites(async () => {
        const listed = await listDef.dispatch({}, { backend: "codex", threadId: "thread-z", transport: "mcp" });
        expect(listed.ok).toBe(true);

        const plainLive = await readDef.dispatch(
          { ownerInstanceId: "inst-zero-writes", terminalId: "term-live" },
          { backend: "codex", threadId: "thread-z", transport: "mcp" },
        );
        expect(plainLive.ok).toBe(true);

        const rawLive = await readDef.dispatch(
          { ownerInstanceId: "inst-zero-writes", terminalId: "term-live", format: "raw" },
          { backend: "codex", threadId: "thread-z", transport: "mcp" },
        );
        expect(rawLive.ok).toBe(true);

        const plainRestored = await readDef.dispatch(
          { ownerInstanceId: "inst-zero-writes", terminalId: "term-saved", format: "plain" },
          { backend: "codex", threadId: "thread-z", transport: "mcp" },
        );
        expect(plainRestored.ok).toBe(true);
      });

      expect(writes.commits).toBe(0);
      expect(writes.statements).toBe(0);
      expect(writes.rowsChanged).toBe(0);
      expect(writes.walBytes).toBe(0);
    } finally {
      await replay.dispose();
      await registry.close();
      db.close();
      removeTempStateDbDir(temp.tempDir);
    }
  });

  it("does not drop characters after a lone high surrogate when plain pagination reads with maxChars=1", async () => {
    const fakeReplay = {
      readPlain: async () => ({ data: "\uD800X", seq: 1, timestamp: 100, truncated: false }),
      read: () => ({ frames: [], nextSeq: 1, truncated: false, hasMore: false }),
      range: () => ({ firstSeq: 1, lastSeq: 1, firstTimestamp: 100, lastTimestamp: 100 }),
    } as unknown as TerminalReplay;

    const { source } = createFakeSource({
      ownerInstanceId: "inst-lone-surrogate",
      sessions: [makeSummary("term-lone", "codex:thread-a")],
      replays: new Map([["term-lone", fakeReplay]]),
    });
    const reader = new TerminalOutputReader(source);

    const page1 = await reader.read(THREAD_A, {
      ownerInstanceId: "inst-lone-surrogate",
      terminalId: "term-lone",
      format: "plain",
      maxChars: 1,
    });
    expect(page1.available).toBe(true);
    if (!page1.available || page1.kind !== "screen_snapshot") return;
    expect(page1.data).toBe("\uD800");
    expect(page1.gap).toBe(false);
    expect(page1.hasMore).toBe(true);

    const page2 = await reader.read(THREAD_A, {
      ownerInstanceId: "inst-lone-surrogate",
      terminalId: "term-lone",
      format: "plain",
      cursor: page1.nextCursor ?? undefined,
      maxChars: 1,
    });
    expect(page2.available).toBe(true);
    if (!page2.available || page2.kind !== "screen_snapshot") return;
    expect(page2.data).toBe("X");
    expect(page2.gap).toBe(false);
    expect(page2.hasMore).toBe(false);
  });
});
