import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import type { CodexExecutableIdentity } from "../codex-app-server/executable-identity";
import {
  DEFAULT_CODEX_APP_SERVER_MAX_OWN_RSS_BYTES,
  DEFAULT_CODEX_APP_SERVER_RECYCLE_SETTINGS,
} from "../codex-app-server/app-server-recycle-policy";
import { poolFixture, settle } from "./helpers/codex-generation-pool-fixture";

describe("Codex app server generations", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts and validates a new generation from the upgraded installation, then routes new threads to it", async () => {
    const fixture = poolFixture();
    const first = await fixture.pool.startThread({});
    expect(first.threadId).toBe("g1-thread-1");

    fixture.upgrade("0.161.0");
    const second = await fixture.pool.startThread({});

    expect(fixture.generations).toHaveLength(2);
    // The handshake finished before the generation took any work.
    expect(fixture.gen(2).raw.getInitializeResult.mock.invocationCallOrder[0])
      .toBeLessThan(fixture.gen(2).raw.startThread.mock.invocationCallOrder[0]!);
    expect(fixture.gen(2).launchedFrom.version).toBe("0.161.0");
    expect(second.threadId).toBe("g2-thread-1");
    expect(fixture.promotions).toEqual([2]);
    expect(fixture.pool.readAppServerGenerationStatus()).toEqual(expect.objectContaining({
      current: 2,
      lastRollover: expect.objectContaining({ generation: 2, reason: "executable-moved" }),
    }));
    // Nothing was running on the old process: it retires at once.
    await settle();
    expect(fixture.gen(1).state.retired).toBe(true);
    expect(fixture.live().map((generation) => generation.id)).toEqual([2]);
  });

  it("lets a running turn drain on the old generation, then resumes the thread on the new one", async () => {
    const fixture = poolFixture();
    const { threadId } = await fixture.pool.startThread({});
    await fixture.pool.startTurn({ threadId, input: [] });
    fixture.upgrade("0.161.0");
    await fixture.pool.checkAppServerInstallation();
    await settle(5_000);

    // The turn keeps its process: steering, interrupting and its events stay there.
    await fixture.pool.steerTurn({ threadId, input: [], expectedTurnId: "g1-turn-2" } as never);
    await fixture.pool.interruptTurn({ threadId, turnId: "g1-turn-2" });
    expect(fixture.gen(1).calls.filter((entry) => entry.threadId === threadId).map((entry) => entry.method))
      .toEqual(["startTurn", "steerTurn", "interruptTurn"]);
    expect(fixture.gen(2).calls).toEqual([]);
    expect(fixture.gen(1).state.retired).toBe(false);

    fixture.gen(1).emit("item/agentMessage/delta", { threadId, delta: "still running" });
    fixture.gen(1).completeTurn(threadId);
    expect(fixture.delivered.filter((entry) => entry.threadId === threadId).map((entry) => entry.method))
      .toEqual(["item/agentMessage/delta", "turn/completed"]);

    await settle();
    expect(fixture.gen(1).state.retired).toBe(true);
    // The next turn resumes the same thread on the current generation.
    await fixture.pool.startTurn({ threadId, input: [] });
    expect(fixture.gen(2).calls).toEqual([{ method: "startTurn", threadId }]);
  });

  it("a passive tail never moves, releases or claims a thread on process rotation", async () => {
    const fixture = poolFixture();
    const idle = (await fixture.pool.startThread({})).threadId;
    const busy = (await fixture.pool.startThread({})).threadId;
    await fixture.pool.startTurn({ threadId: busy, input: [] });
    fixture.upgrade("0.161.0");
    await fixture.pool.checkAppServerInstallation();
    const read = (threadId: string) => fixture.pool.readHistoryTail({
      backend: "codex", threadId, signal: new AbortController().signal, items: 1, bytes: 32,
    });
    await read(busy);
    await read(idle);
    expect(fixture.gen(1).released).toEqual([]);
    expect(fixture.gen(1).raw.readHistoryTail.mock.calls.map(([p]) => p.threadId)).toEqual([busy, idle]);
    const late = Promise.withResolvers<{ kind: string }>();
    fixture.gen(1).raw.readHistoryTail.mockImplementationOnce(() => late.promise);
    const stale = read(idle);
    await fixture.pool.startTurn({ threadId: idle, input: [] });
    expect(fixture.gen(1).released).toEqual([idle]);
    late.resolve({ kind: "page" });
    expect(await stale).toEqual({ kind: "unavailable", reason: "changed" });
    await read(idle);
    expect(fixture.gen(2).raw.readHistoryTail).toHaveBeenCalledOnce();
    await fixture.pool.close();
  });

  it("moves an idle thread on its next turn and stops delivering the old process's events for it", async () => {
    const fixture = poolFixture();
    const idle = (await fixture.pool.startThread({})).threadId;
    const busy = (await fixture.pool.startThread({})).threadId;
    await fixture.pool.startTurn({ threadId: busy, input: [] });
    fixture.upgrade("0.161.0");
    await fixture.pool.checkAppServerInstallation();

    await fixture.pool.startTurn({ threadId: idle, input: [] });

    expect(fixture.gen(2).calls).toEqual([{ method: "startTurn", threadId: idle }]);
    expect(fixture.gen(1).released).toEqual([idle]);
    // The old process no longer speaks for it; only the owner does.
    fixture.gen(1).emit("thread/closed", { threadId: idle });
    fixture.gen(2).emit("turn/started", { threadId: idle, turn: { id: "g2-turn-1" } });
    expect(fixture.delivered.filter((entry) => entry.threadId === idle).map((entry) => entry.method))
      .toEqual(["turn/started"]);
    // The busy thread still pins the old generation.
    await settle(5_000);
    expect(fixture.gen(1).state.retired).toBe(false);
  });

  async function expectQuietThreadMigration(threadCount: number): Promise<void> {
    const info = vi.fn();
    const fixture = poolFixture({ logger: { info, warn: vi.fn() } });
    try {
      const busy = (await fixture.pool.startThread({})).threadId;
      await fixture.pool.startTurn({ threadId: busy, input: [] });
      const idle = [];
      for (let index = 0; index < threadCount; index += 1) {
        idle.push((await fixture.pool.startThread({})).threadId);
      }

      fixture.select("/selected/codex");
      await fixture.pool.rolloverAppServer({ selection: 1 });
      for (const threadId of idle) {
        await fixture.pool.readThread({ threadId });
      }

      expect(fixture.gen(2).calls.map((entry) => entry.threadId)).toEqual(idle);
      expect(fixture.gen(1).released).toEqual(idle);
      // Info describes the generation replacement once, independent of its inventory.
      expect(info.mock.calls.map(([message]) => message)).toEqual(["Codex app server generation replaced"]);
    } finally {
      await fixture.pool.close();
    }
  }

  it.each([1, 626])("keeps generation info logging bounded when %i idle threads move", expectQuietThreadMigration);

  it("emits the same info records for different draining inventories", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 30 }), expectQuietThreadMigration), {
      numRuns: 5,
    });
  });

  it("keeps a thread with process-bound owner work on the old process, but not one with only queued input", async () => {
    const fixture = poolFixture();
    const terminal = (await fixture.pool.startThread({})).threadId;
    const queued = (await fixture.pool.startThread({})).threadId;
    fixture.pinned.add(terminal);
    fixture.busy.add(queued);
    fixture.upgrade("0.161.0");
    await fixture.pool.checkAppServerInstallation();

    await fixture.pool.readThread({ threadId: terminal });
    await fixture.pool.startTurn({ threadId: queued, input: [] });
    expect(fixture.gen(1).calls.at(-1)).toEqual({ method: "readThread", threadId: terminal });
    expect(fixture.gen(2).calls).toEqual([{ method: "startTurn", threadId: queued }]);

    await settle(5_000);
    expect(fixture.gen(1).state.retired).toBe(false);
    fixture.pinned.delete(terminal);
    await settle(5_000);
    expect(fixture.gen(1).state.retired).toBe(true);
  });

  it("does not retire while a call into the old process is still in flight", async () => {
    const fixture = poolFixture();
    const { threadId } = await fixture.pool.startThread({});
    let finish!: () => void;
    fixture.gen(1).raw.readThread.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return { entries: [] };
    });
    const read = fixture.pool.readThread({ threadId });
    fixture.upgrade("0.161.0");
    await fixture.pool.checkAppServerInstallation();
    await settle(5_000);
    expect(fixture.gen(1).state.retired).toBe(false);
    finish();
    await read;
    await settle();
    expect(fixture.gen(1).state.retired).toBe(true);
  });

  it("keeps the running generation in service when the new one cannot start, and retries later", async () => {
    const fixture = poolFixture();
    await fixture.pool.startThread({});
    fixture.upgrade("0.161.0");
    fixture.launchFailures.push(new Error("codex app server stdio pipes unavailable"));

    const during = await fixture.pool.startThread({});
    expect(during.threadId).toBe("g1-thread-2");
    expect(fixture.gen(2).state.closed).toBe(true);
    expect(fixture.pool.readAppServerGenerationStatus()).toEqual(expect.objectContaining({
      current: 1,
      lastFailure: expect.objectContaining({ reason: "executable-moved" }),
    }));
    // Inside the backoff, new work does not relaunch.
    await fixture.pool.startThread({});
    expect(fixture.generations).toHaveLength(2);

    await settle(30_000);
    const after = await fixture.pool.startThread({});
    expect(fixture.generations).toHaveLength(3);
    expect(after.threadId).toBe("g3-thread-1");
    expect(fixture.live().map((generation) => generation.id)).toEqual([3]);
  });

  it("starts one generation for concurrent new threads during a rollover", async () => {
    const fixture = poolFixture();
    await fixture.pool.startThread({});
    fixture.upgrade("0.161.0");
    const started = await Promise.all([1, 2, 3].map(() => fixture.pool.startThread({})));
    expect(fixture.generations).toHaveLength(2);
    expect(started.map((result) => result.threadId).sort())
      .toEqual(["g2-thread-1", "g2-thread-2", "g2-thread-3"]);
  });

  it("drains repeated upgrades independently", async () => {
    const fixture = poolFixture();
    const onFirst = (await fixture.pool.startThread({})).threadId;
    await fixture.pool.startTurn({ threadId: onFirst, input: [] });
    fixture.upgrade("0.161.0");
    const onSecond = (await fixture.pool.startThread({})).threadId;
    await fixture.pool.startTurn({ threadId: onSecond, input: [] });
    fixture.upgrade("0.162.0");
    const onThird = (await fixture.pool.startThread({})).threadId;

    expect([onFirst, onSecond, onThird]).toEqual(["g1-thread-1", "g2-thread-1", "g3-thread-1"]);
    fixture.gen(2).completeTurn(onSecond);
    await settle(5_000);
    expect(fixture.gen(2).state.retired).toBe(true);
    expect(fixture.gen(1).state.retired).toBe(false);
    fixture.gen(1).completeTurn(onFirst);
    await settle(5_000);
    expect(fixture.live().map((generation) => generation.id)).toEqual([3]);
  });

  it("scopes an old generation's crash to its own threads and does not restart it", async () => {
    const fixture = poolFixture();
    const old = (await fixture.pool.startThread({})).threadId;
    await fixture.pool.startTurn({ threadId: old, input: [] });
    fixture.upgrade("0.161.0");
    const fresh = (await fixture.pool.startThread({})).threadId;

    fixture.gen(1).exit();

    expect(fixture.exits).toEqual([new Set([old])]);
    // The turn that died with it is reported, so nothing shows it running.
    expect(fixture.delivered.filter((entry) => entry.threadId === old).map((entry) => entry.method))
      .toEqual(["turn/failed"]);
    await fixture.pool.startTurn({ threadId: old, input: [] });
    expect(fixture.gen(2).calls.map((entry) => entry.threadId)).toEqual([undefined, old]);
    expect(fresh).toBe("g2-thread-1");
    // Fan-out never reaches the dead client, which would start it again.
    await fixture.pool.unsubscribeIdleThreads({ idleMs: 0, isThreadBusy: () => false });
    expect(fixture.gen(1).raw.unsubscribeIdleThreads).not.toHaveBeenCalled();
    await settle(1_000);
    expect(fixture.gen(1).raw.close).toHaveBeenCalled();
    expect(fixture.pool.readAppServerGenerationStatus().draining).toEqual([]);
  });

  it("namespaces approval request IDs from later generations", async () => {
    const fixture = poolFixture();
    const seen: string[] = [];
    fixture.pool.onRequest(async (request) => {
      seen.push(String((request.params as { requestId?: string }).requestId));
      return { decision: "accept" };
    });
    const first = (await fixture.pool.startThread({})).threadId;
    // A turn keeps the first generation draining, so it still speaks.
    await fixture.pool.startTurn({ threadId: first, input: [] });
    fixture.upgrade("0.161.0");
    const { threadId } = await fixture.pool.startThread({});
    await fixture.gen(2).request({ threadId, requestId: "0" });
    expect(seen).toEqual(["g2:0"]);
    // Its resolution must name the same ID, or the pending entry never clears.
    const resolutions: unknown[] = [];
    fixture.pool.onNotification((event) => {
      if (event.method === "serverRequest/resolved") resolutions.push((event.params as { requestId?: unknown }).requestId);
    });
    fixture.gen(2).emit("serverRequest/resolved", { threadId, requestId: "0" });
    fixture.gen(1).emit("serverRequest/resolved", { threadId: "g1-thread-1", requestId: "0" });
    expect(resolutions).toEqual(["g2:0", "0"]);
  });

  it("does not replace a process with one running the very same file", async () => {
    let misread = false;
    const fixture = poolFixture({
      readExecutable: async (launched) => misread ? { command: launched.command } : launched,
    });
    await fixture.pool.startThread({});
    // A transient stat failure looks like a deleted executable.
    misread = true;
    const during = await fixture.pool.startThread({});
    expect(fixture.generations).toHaveLength(2);
    expect(fixture.gen(2).state.closed).toBe(true);
    expect(during.threadId).toBe("g1-thread-2");
    expect(fixture.promotions).toEqual([]);
    expect(fixture.pool.readAppServerGenerationStatus()).toEqual(expect.objectContaining({
      current: 1,
      lastFailure: expect.objectContaining({ reason: "executable-missing" }),
    }));
    // The backoff keeps a persistent misread from launching on every call.
    await fixture.pool.startThread({});
    expect(fixture.generations).toHaveLength(2);
  });

  it("closes replaced generations and abandons a rollover still starting", async () => {
    const fixture = poolFixture();
    const old = (await fixture.pool.startThread({})).threadId;
    await fixture.pool.startTurn({ threadId: old, input: [] });
    fixture.upgrade("0.161.0");
    await fixture.pool.checkAppServerInstallation();
    let release!: () => void;
    // Hold the third generation's handshake open across close().
    fixture.handshakes.push(new Promise<void>((resolve) => { release = resolve; }));
    fixture.upgrade("0.162.0");
    const starting = fixture.pool.checkAppServerInstallation();
    await vi.waitFor(() => expect(fixture.generations).toHaveLength(3));
    await fixture.pool.close();
    release();
    await starting;
    await settle();

    expect(fixture.gen(1).state.closed).toBe(true);
    expect(fixture.gen(3).state.closed).toBe(true);
    // The current generation is closed but reconnects on its next request.
    expect(fixture.gen(2).raw.close).toHaveBeenCalled();
    expect(fixture.pool.readAppServerGenerationStatus().current).toBe(2);
    expect(fixture.pool.readAppServerGenerationStatus().draining).toEqual([]);
  });

  it("never checks the disk while Codex is not running", async () => {
    const readExecutable = vi.fn(async (launched: CodexExecutableIdentity) => launched);
    const fixture = poolFixture({ readExecutable });
    await fixture.pool.checkAppServerInstallation();
    expect(readExecutable).not.toHaveBeenCalled();
    expect(fixture.generations).toHaveLength(1);
  });
});

describe("Codex app server selection changes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("awaits the selected generation before a restricted Factory turn enters its worker", async () => {
    const fixture = poolFixture();
    const { threadId } = await fixture.pool.startThread({});
    let release!: () => void;
    fixture.handshakes.push(new Promise<void>((resolve) => { release = resolve; }));
    fixture.select("/opt/codex-factory");
    const switching = fixture.pool.rolloverAppServer({ selection: 1 });
    await vi.waitFor(() => expect(fixture.generations).toHaveLength(2));
    const start = fixture.pool.startFactoryBuilderTurn({
      threadId, cwd: "/fixture", permissionProfile: "workspace", input: [], onBeforeStart: async () => true,
    });
    release();
    await switching;
    await expect(start).resolves.toMatchObject({ threadId, turnId: "g2-builder" });
    expect(fixture.gen(1).calls.some(({ method }) => method === "startFactoryBuilderTurn")).toBe(false);
  });

  it("moves new work to a newly selected command while a turn drains on the old one", async () => {
    const fixture = poolFixture();
    const running = (await fixture.pool.startThread({})).threadId;
    await fixture.pool.startTurn({ threadId: running, input: [] });
    const idle = (await fixture.pool.startThread({})).threadId;
    fixture.select("/Users/fixture/.pwragent/codex/versions/0.170.0-pwragent.1/codex");

    expect(await fixture.pool.rolloverAppServer({ selection: 1 })).toEqual({ kind: "promoted", generation: 2 });
    expect(fixture.gen(2).launchedFrom.command).toBe("/Users/fixture/.pwragent/codex/versions/0.170.0-pwragent.1/codex");
    expect((await fixture.pool.startThread({})).threadId).toBe("g2-thread-1");
    await fixture.pool.startTurn({ threadId: idle, input: [] });
    expect(fixture.gen(2).calls.map((entry) => entry.threadId)).toEqual([undefined, idle]);
    await fixture.pool.steerTurn({ threadId: running, input: [], expectedTurnId: "" } as never);
    expect(fixture.gen(1).calls.at(-1)).toEqual({ method: "steerTurn", threadId: running });
    await settle(5_000);
    expect(fixture.gen(1).state.retired).toBe(false);
    expect(fixture.gen(1).raw.close).not.toHaveBeenCalled();

    fixture.gen(1).completeTurn(running);
    await settle(5_000);
    expect(fixture.gen(1).state.retired).toBe(true);
    // A retry of the same selection does not start another generation.
    expect(await fixture.pool.rolloverAppServer({ selection: 1 })).toEqual({ kind: "current" });
    expect(fixture.generations).toHaveLength(2);
  });

  it("starts the new selection lazily when no Codex process is running", async () => {
    const fixture = poolFixture();
    fixture.select("/opt/codex-b");
    expect(await fixture.pool.rolloverAppServer({ selection: 1 })).toEqual({ kind: "restarted-lazily" });
    expect(fixture.generations).toHaveLength(1);
    expect(fixture.gen(1).raw.close).toHaveBeenCalledOnce();
    expect(fixture.gen(1).raw.getInitializeResult).not.toHaveBeenCalled();
  });

  it("keeps the old generation serving when the selected Codex cannot start, until a newer selection", async () => {
    const fixture = poolFixture();
    const { threadId } = await fixture.pool.startThread({});
    await fixture.pool.startTurn({ threadId, input: [] });
    fixture.select("/opt/broken-codex");
    fixture.launchFailures.push(new Error("spawn /opt/broken-codex ENOENT"));

    expect(await fixture.pool.rolloverAppServer({ selection: 1 })).toEqual({
      kind: "failed",
      error: "spawn /opt/broken-codex ENOENT",
    });
    expect(fixture.pool.readAppServerGenerationStatus().current).toBe(1);
    expect((await fixture.pool.startThread({})).threadId).toMatch(/^g1-/);
    // The same selection waits out its backoff instead of launching again.
    expect(await fixture.pool.rolloverAppServer({ selection: 1 })).toEqual(expect.objectContaining({ kind: "deferred" }));
    expect(fixture.generations).toHaveLength(2);

    // The operator picks another executable: that one is tried at once.
    fixture.select("/opt/codex-c");
    expect(await fixture.pool.rolloverAppServer({ selection: 2 })).toEqual({ kind: "promoted", generation: 3 });
    expect(fixture.gen(3).launchedFrom.command).toBe("/opt/codex-c");
  });

  it("replaces a process running the same file when the selection changed", async () => {
    const fixture = poolFixture();
    await fixture.pool.startThread({});
    // A model provider key or config override changed; the executable did not.
    expect(await fixture.pool.rolloverAppServer({ selection: 1 })).toEqual({ kind: "promoted", generation: 2 });
    expect(fixture.promotions).toEqual([2]);
    expect(fixture.pool.readAppServerGenerationStatus().lastRollover).toEqual(
      expect.objectContaining({ reason: "selection-changed" }),
    );
  });

  it("holds new work for a selection change still waiting behind another rollover", async () => {
    const fixture = poolFixture();
    await fixture.pool.startThread({});
    let release!: () => void;
    fixture.handshakes.push(new Promise<void>((resolve) => { release = resolve; }));
    fixture.upgrade("0.161.0");
    const upgrading = fixture.pool.checkAppServerInstallation();
    await vi.waitFor(() => expect(fixture.generations).toHaveLength(2));
    fixture.select("/opt/codex-b");
    const selecting = fixture.pool.rolloverAppServer({ selection: 1 });
    // Started after the selection changed: it must not land on the upgrade's
    // generation, which still runs the old selection.
    const started = fixture.pool.startThread({});
    release();
    await upgrading;
    await selecting;
    const { threadId } = await started;
    expect(threadId).toMatch(/^g3-/);
    expect(fixture.gen(3).launchedFrom.command).toBe("/opt/codex-b");
  });

  it("rolls again after an installation rollover that started before the selection changed", async () => {
    const fixture = poolFixture();
    await fixture.pool.startThread({});
    let release!: () => void;
    fixture.handshakes.push(new Promise<void>((resolve) => { release = resolve; }));
    fixture.upgrade("0.161.0");
    const upgrading = fixture.pool.checkAppServerInstallation();
    await vi.waitFor(() => expect(fixture.generations).toHaveLength(2));
    // The candidate already resolved the old selection.
    fixture.select("/opt/codex-b");
    const selecting = fixture.pool.rolloverAppServer({ selection: 1 });
    release();
    await upgrading;
    expect(await selecting).toEqual({ kind: "promoted", generation: 3 });
    expect(fixture.gen(3).launchedFrom.command).toBe("/opt/codex-b");
  });
});

/**
 * Model: each thread's turn runs on the generation it started on, and only
 * that generation. Commands interleave starts, turns, completions, process-
 * bound owner work, upgrades, checks and time.
 */
describe("Codex app server generation model", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  type Command =
    | { kind: "start" }
    | { kind: "turn"; thread: number }
    | { kind: "steer"; thread: number }
    | { kind: "complete"; thread: number }
    | { kind: "pin"; thread: number }
    | { kind: "unpin"; thread: number }
    | { kind: "upgrade" }
    | { kind: "check" }
    | { kind: "tick" }
    | { kind: "crash-old" };

  const command: fc.Arbitrary<Command> = fc.oneof(
    fc.constant({ kind: "start" as const }),
    fc.record({ kind: fc.constant("turn" as const), thread: fc.nat(7) }),
    fc.record({ kind: fc.constant("steer" as const), thread: fc.nat(7) }),
    fc.record({ kind: fc.constant("complete" as const), thread: fc.nat(7) }),
    fc.record({ kind: fc.constant("pin" as const), thread: fc.nat(7) }),
    fc.record({ kind: fc.constant("unpin" as const), thread: fc.nat(7) }),
    fc.constant({ kind: "upgrade" as const }),
    fc.constant({ kind: "check" as const }),
    fc.constant({ kind: "tick" as const }),
    fc.constant({ kind: "crash-old" as const }),
  );

  it("never moves or stops a thread's running work, retires every idle replaced process, and leaks none", async () => {
    await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 40 }), async (commands) => {
      const fixture = poolFixture();
      const threads: string[] = [];
      // Model: the generation a thread's live work belongs to.
      const runningOn = new Map<string, number>();
      // Process-bound owner work (a background terminal) and where it runs.
      const pinnedOn = new Map<string, number>();
      let version = 160;
      const generationOf = (id: number) => fixture.gen(id);
      const assertSafe = () => {
        for (const [threadId, id] of pinnedOn) {
          expect(generationOf(id).state.retired, `${threadId} has owner work on ${id}`).toBe(false);
        }
        for (const [threadId, id] of runningOn) {
          expect(generationOf(id).state.retired, `${threadId} still runs on ${id}`).toBe(false);
          expect(generationOf(id).running.has(threadId)).toBe(true);
        }
        for (const threadId of threads) {
          const owners = fixture.generations.filter((generation) => generation.loaded.has(threadId) && !generation.state.closed);
          expect(owners.length).toBeLessThanOrEqual(1);
        }
      };
      for (const step of commands) {
        const threadId = threads.length ? threads[("thread" in step ? step.thread : 0) % threads.length] : undefined;
        switch (step.kind) {
          case "start": {
            const result = await fixture.pool.startThread({});
            threads.push(result.threadId);
            const id = Number(result.threadId.slice(1, result.threadId.indexOf("-")));
            // Every new thread goes to the newest generation, which already
            // replaced an upgraded installation before the thread started.
            expect(id).toBe(fixture.pool.readAppServerGenerationStatus().current);
            expect(generationOf(id).launchedFrom.version).toBe(`0.${version}.0`);
            break;
          }
          case "turn":
            if (!threadId || runningOn.has(threadId)) break;
            {
              const result = await fixture.pool.startTurn({ threadId, input: [] });
              const id = Number(result.turnId.slice(1, result.turnId.indexOf("-")));
              const holder = pinnedOn.get(threadId);
              if (holder !== undefined) expect(id).toBe(holder);
              // An idle thread's next turn runs on the current generation
              // unless owner work pins it to the process that holds it.
              if (!fixture.pinned.has(threadId)) {
                expect(id).toBe(fixture.pool.readAppServerGenerationStatus().current);
              }
              runningOn.set(threadId, id);
            }
            break;
          case "steer":
            if (!threadId || !runningOn.has(threadId)) break;
            {
              const id = runningOn.get(threadId)!;
              const before = generationOf(id).raw.steerTurn.mock.calls.length;
              await fixture.pool.steerTurn({ threadId, input: [], expectedTurnId: "" } as never);
              expect(generationOf(id).raw.steerTurn.mock.calls.length).toBe(before + 1);
            }
            break;
          case "complete":
            if (!threadId || !runningOn.has(threadId)) break;
            {
              const id = runningOn.get(threadId)!;
              const before = fixture.delivered.length;
              generationOf(id).completeTurn(threadId);
              runningOn.delete(threadId);
              expect(fixture.delivered.slice(before)).toEqual([{ method: "turn/completed", threadId }]);
            }
            break;
          case "pin": {
            if (!threadId || fixture.pinned.has(threadId)) break;
            const holder = fixture.live().find((generation) => generation.loaded.has(threadId));
            fixture.pinned.add(threadId);
            if (holder) pinnedOn.set(threadId, holder.id);
            break;
          }
          case "unpin":
            if (threadId) fixture.pinned.delete(threadId);
            if (threadId) pinnedOn.delete(threadId);
            break;
          case "upgrade":
            version += 1;
            fixture.upgrade(`0.${version}.0`);
            break;
          case "check":
            await fixture.pool.checkAppServerInstallation();
            break;
          case "tick":
            await settle(2_000);
            break;
          case "crash-old": {
            const old = fixture.live().find((generation) => generation.id !== fixture.pool.readAppServerGenerationStatus().current);
            if (!old) break;
            old.exit();
            for (const [running, id] of runningOn) if (id === old.id) runningOn.delete(running);
            for (const [pinnedThread, id] of pinnedOn) if (id === old.id) pinnedOn.delete(pinnedThread);
            break;
          }
        }
        assertSafe();
      }
      // Drain: finish every turn, release owner work, let retirement run.
      for (const [threadId, id] of runningOn) generationOf(id).completeTurn(threadId);
      runningOn.clear();
      fixture.pinned.clear();
      pinnedOn.clear();
      await settle(5_000);
      const current = fixture.pool.readAppServerGenerationStatus().current;
      expect(fixture.live().map((generation) => generation.id).filter((id) => id !== current)).toEqual([]);
      expect(fixture.pool.readAppServerGenerationStatus().draining).toEqual([]);
      // No retired process was asked to do anything afterwards (the fake throws).
    }), { numRuns: 150 });
  });

  it("drains a generation whose own RSS crosses 1.5 GiB without interrupting active turns", async () => {
    const settings = { ...DEFAULT_CODEX_APP_SERVER_RECYCLE_SETTINGS };
    const fixture = poolFixture({ resolveRecycleSettings: () => settings });
    const { threadId: activeThread } = await fixture.pool.startThread({});
    await fixture.pool.startTurn({ threadId: activeThread, input: [] });

    // Cross the 1.5 GiB own-RSS ceiling after minUptimeMs.
    fixture.gen(1).state.sample = {
      pid: 1001,
      startedAt: 0,
      sampledAt: 60 * 60_000,
      uptimeMs: 60 * 60_000,
      ownRssBytes: DEFAULT_CODEX_APP_SERVER_MAX_OWN_RSS_BYTES + 1024,
    };

    await fixture.pool.checkAppServerHealth();

    expect(fixture.generations).toHaveLength(2);
    expect(fixture.pool.readAppServerGenerationStatus()).toEqual(expect.objectContaining({
      current: 2,
      lastRollover: expect.objectContaining({ generation: 2, reason: "own-rss" }),
    }));
    // The active turn stays uninterrupted on generation 1 while new work routes to generation 2.
    expect(fixture.gen(1).state.retired).toBe(false);
    const { threadId: freshThread } = await fixture.pool.startThread({});
    expect(freshThread).toBe("g2-thread-1");
    await fixture.pool.steerTurn({ threadId: activeThread, input: [], expectedTurnId: "g1-turn-2" } as never);
    expect(fixture.gen(1).calls.filter((call) => call.method === "steerTurn")).toHaveLength(1);

    // Once the active turn completes, generation 1 retires and reclaims its RSS.
    fixture.gen(1).completeTurn(activeThread);
    await settle();
    expect(fixture.gen(1).state.retired).toBe(true);
    expect(fixture.pool.readAppServerGenerationStatus().draining).toEqual([]);
  });

  it("rolls over and retires a silently hung generation while failing its wedged turn", async () => {
    const settings = { ...DEFAULT_CODEX_APP_SERVER_RECYCLE_SETTINGS };
    const fixture = poolFixture({ resolveRecycleSettings: () => settings });
    const { threadId } = await fixture.pool.startThread({});
    await fixture.pool.startTurn({ threadId, input: [] });

    // Watchdog reports active progress first: must NOT roll over or interrupt.
    fixture.gen(1).state.watchdogDecision = { kind: "blocked", reason: "active-progress" };
    await fixture.pool.checkAppServerHealth();
    expect(fixture.generations).toHaveLength(1);
    expect(fixture.gen(1).state.retired).toBe(false);

    // Watchdog reports a 120s accepted-turn silent hang: roll over and retire the wedged process.
    fixture.gen(1).state.watchdogDecision = {
      kind: "silent-hang",
      silentMs: 120_000,
      hungTurns: [{ threadId, turnId: "g1-turn-2", silentMs: 120_000 }],
    };
    await fixture.pool.checkAppServerHealth();

    expect(fixture.generations).toHaveLength(2);
    expect(fixture.pool.readAppServerGenerationStatus()).toEqual(expect.objectContaining({
      current: 2,
      lastRollover: expect.objectContaining({ generation: 2, reason: "silent-hang" }),
      draining: [],
    }));
    expect(fixture.gen(1).state.retired).toBe(true);
    expect(fixture.gen(1).state.hungRetirements).toBe(1);
    // Counterexample F6: silent-hang rollover must not send a doomed retireAppServerWhenIdle RPC to the hung process.
    expect(fixture.gen(1).state.retireAttempts).toBe(0);
    expect(fixture.delivered.some((event) => event.method === "turn/failed" && event.threadId === threadId)).toBe(true);
  });

  // Scaling bound F8: periodic health checks throttle own-RSS sampling to the recycle cadence and skip descendant scans.
  it("throttles periodic own-RSS sampling and requests lightweight own-RSS-only samples", async () => {
    let now = 0;
    const settings = { ...DEFAULT_CODEX_APP_SERVER_RECYCLE_SETTINGS };
    const fixture = poolFixture({
      resolveRecycleSettings: () => settings,
      now: () => now,
    });
    await fixture.pool.startThread({});
    fixture.gen(1).state.sample = {
      pid: 1001,
      startedAt: 0,
      sampledAt: 60 * 60_000,
      uptimeMs: 60 * 60_000,
      ownRssBytes: 256 * 1024 * 1024,
    };

    // Simulate 10 consecutive 1-minute periodic health ticks without explicit override.
    for (let minute = 0; minute < 10; minute += 1) {
      now = minute * 60_000;
      await fixture.pool.checkAppServerHealth();
    }
    // 5-minute recycle cadence => sampled at minute 0 and minute 5 (2 times, not 10).
    expect(fixture.gen(1).raw.readAppServerProcessSample).toHaveBeenCalledTimes(2);
    expect(fixture.gen(1).raw.readAppServerProcessSample).toHaveBeenCalledWith({
      includeDescendants: false,
      minUptimeMs: settings.minUptimeMs,
    });
  });

  // Counterexample F6: if a silent-hang generation wakes up during candidate startup, drain normally instead of killing it.
  it("falls back to normal draining when a replaced silent-hang generation resumes during candidate handshake", async () => {
    const settings = { ...DEFAULT_CODEX_APP_SERVER_RECYCLE_SETTINGS };
    const fixture = poolFixture({ resolveRecycleSettings: () => settings });
    const { threadId } = await fixture.pool.startThread({});
    await fixture.pool.startTurn({ threadId, input: [] });
    fixture.gen(1).state.watchdogDecision = {
      kind: "silent-hang",
      silentMs: 120_000,
      hungTurns: [{ threadId, turnId: "g1-turn-2", silentMs: 120_000 }],
    };
    // Simulate generation 1 waking up while generation 2 completes its handshake.
    let resolveHandshake!: () => void;
    fixture.handshakes.push(new Promise<void>((resolve) => { resolveHandshake = resolve; }));
    const checking = fixture.pool.checkAppServerHealth();
    fixture.gen(1).state.watchdogDecision = { kind: "blocked", reason: "active-progress" };
    resolveHandshake();
    await checking;

    expect(fixture.pool.readAppServerGenerationStatus().current).toBe(2);
    expect(fixture.gen(1).state.hungRetirements).toBe(0);
    expect(fixture.gen(1).state.retired).toBe(false);
    // Completing the turn lets generation 1 retire normally.
    fixture.gen(1).completeTurn(threadId);
    await settle();
    expect(fixture.gen(1).state.retired).toBe(true);
  });

  it("retires a draining generation if its remaining accepted turn silently hangs", async () => {
    const settings = { ...DEFAULT_CODEX_APP_SERVER_RECYCLE_SETTINGS };
    const fixture = poolFixture({ resolveRecycleSettings: () => settings });
    const { threadId } = await fixture.pool.startThread({});
    await fixture.pool.startTurn({ threadId, input: [] });

    // Trigger an own-RSS drain first; generation 1 enters draining.
    fixture.gen(1).state.sample = {
      pid: 1001,
      startedAt: 0,
      sampledAt: 60 * 60_000,
      uptimeMs: 60 * 60_000,
      ownRssBytes: DEFAULT_CODEX_APP_SERVER_MAX_OWN_RSS_BYTES,
    };
    await fixture.pool.checkAppServerHealth();
    expect(fixture.pool.readAppServerGenerationStatus().current).toBe(2);
    expect(fixture.gen(1).state.retired).toBe(false);

    // Now generation 1's accepted turn silently wedges for 120s -> retired cleanly.
    fixture.gen(1).state.watchdogDecision = {
      kind: "silent-hang",
      silentMs: 120_000,
      hungTurns: [{ threadId, turnId: "g1-turn-2", silentMs: 120_000 }],
    };
    await fixture.pool.checkAppServerHealth();

    expect(fixture.gen(1).state.retired).toBe(true);
    expect(fixture.pool.readAppServerGenerationStatus().draining).toEqual([]);
  });

  // Counterexample (review P2): passing explicit settingsOverride still respects the 5m RSS throttle,
  // and a healthy maybeRecycleIdleAppServer check suppresses redundant immediate RSS resampling while
  // still retiring a silently hung draining generation.
  it("shares the RSS throttle between maybeRecycleIdleAppServer and checkAppServerHealth(settings) without skipping draining watchdogs", async () => {
    let now = 0;
    const settings = { ...DEFAULT_CODEX_APP_SERVER_RECYCLE_SETTINGS };
    const fixture = poolFixture({
      resolveRecycleSettings: () => settings,
      now: () => now,
    });
    const { threadId } = await fixture.pool.startThread({});
    await fixture.pool.startTurn({ threadId, input: [] });

    // Drain generation 1 onto generation 2 via own-RSS.
    fixture.gen(1).state.sample = {
      pid: 1001,
      startedAt: 0,
      sampledAt: 60 * 60_000,
      uptimeMs: 60 * 60_000,
      ownRssBytes: DEFAULT_CODEX_APP_SERVER_MAX_OWN_RSS_BYTES,
    };
    await fixture.pool.checkAppServerHealth(settings);
    expect(fixture.pool.readAppServerGenerationStatus().current).toBe(2);

    // Generation 2 is idle & healthy; maybeRecycleIdleAppServer samples it once.
    fixture.gen(2).state.sample = {
      pid: 1002,
      startedAt: 0,
      sampledAt: 60 * 60_000,
      uptimeMs: 60 * 60_000,
      ownRssBytes: 256 * 1024 * 1024,
    };
    expect(await fixture.pool.maybeRecycleIdleAppServer({ settings, isQuiescent: () => true }))
      .toMatchObject({ kind: "healthy" });

    // Draining generation 1 silently hangs while generation 2 is healthy.
    fixture.gen(1).state.watchdogDecision = {
      kind: "silent-hang",
      silentMs: 120_000,
      hungTurns: [{ threadId, turnId: "g1-turn-2", silentMs: 120_000 }],
    };

    // Immediate checkAppServerHealth(settings) must retire draining gen 1 AND skip redundant RSS sample on gen 2.
    await fixture.pool.checkAppServerHealth(settings);
    expect(fixture.gen(1).state.retired).toBe(true);
    expect(fixture.gen(2).raw.readAppServerProcessSample).toHaveBeenCalledTimes(0);

    // Calling checkAppServerHealth(settings) again inside the 5m window still respects the throttle.
    now = 4 * 60_000;
    await fixture.pool.checkAppServerHealth(settings);
    expect(fixture.gen(2).raw.readAppServerProcessSample).toHaveBeenCalledTimes(0);

    // After 5m, checkAppServerHealth(settings) samples gen 2 again.
    now = 5 * 60_000;
    await fixture.pool.checkAppServerHealth(settings);
    expect(fixture.gen(2).raw.readAppServerProcessSample).toHaveBeenCalledTimes(1);
  });
});
