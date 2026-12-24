import { describe, expect, it, vi } from "vitest";
import { TerminalOutputReader, type TerminalToolContext } from "../terminal/terminal-output-reader";
import { combineTerminalOutputSources } from "../terminal/terminal-output-source";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TerminalHistoryStore } from "../terminal/terminal-history-store";
import type { FederationRequestEnvelope } from "@pwragent/shared/contracts/federation";
import { FEDERATION_PROTOCOL_VERSION } from "@pwragent/shared/contracts/federation";
import {
  FEDERATION_PTY_HIGH_WATER_BYTES,
  FEDERATION_PTY_LOW_WATER_BYTES,
  FEDERATION_PTY_MAX_SESSIONS_PER_PEER,
  FEDERATION_PTY_METHOD_CAPABILITIES,
  FEDERATION_PTY_METHODS,
  FEDERATION_PTY_OUTPUT_CHUNK_CHARS,
  FederationPtyService,
  registerFederationPtyHandlers,
  type FederationPtyOutputParams,
  type FederationPtyProcess,
  type RawOutput,
} from "../federation/federation-pty-service";
import { FederationRouter } from "../federation/federation-router";
import { PTY_RESIZE_INTERVAL_MS } from "../terminal/pty-resize";

class FakePty implements FederationPtyProcess {
  pid = 4242;
  /** node-pty's foreground-process getter. Equal to the shell means idle. */
  process = "/bin/zsh";
  written: string[] = [];
  resizes: { cols: number; rows: number }[] = [];
  killed = false;
  paused = false;
  pauseCount = 0;
  resumeCount = 0;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<
    (event: { exitCode: number; signal?: number }) => void
  >();

  write(data: string): void {
    this.written.push(data);
  }

  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows });
  }

  kill(): void {
    this.killed = true;
    this.emitExit(0);
  }

  pause(): void {
    this.paused = true;
    this.pauseCount += 1;
  }

  resume(): void {
    this.paused = false;
    this.resumeCount += 1;
  }

  onData(listener: (data: string) => void): { dispose(): void } {
    this.dataListeners.add(listener);
    return { dispose: () => this.dataListeners.delete(listener) };
  }

  onExit(
    listener: (event: { exitCode: number; signal?: number }) => void,
  ): { dispose(): void } {
    this.exitListeners.add(listener);
    return { dispose: () => this.exitListeners.delete(listener) };
  }

  emitData(data: string): void {
    for (const listener of Array.from(this.dataListeners)) {
      listener(data);
    }
  }

  emitExit(exitCode: number): void {
    for (const listener of Array.from(this.exitListeners)) {
      listener({ exitCode });
    }
  }
}

type SentNotification = {
  peerId: string;
  method: string;
  params: unknown;
};

function createHarness(options?: {
  historyStore?: TerminalHistoryStore;
  allowOpen?: () => boolean;
  graceMs?: number;
  deliverable?: () => boolean;
  spawnPty?: () => Promise<{
    pty: FederationPtyProcess;
    cwd: string;
    shell: { file: string; args: string[] };
  }>;
  resolveThreadCwd?: () => Promise<string | undefined>;
  platform?: NodeJS.Platform;
  readLinuxProcessStat?: (pid: number) => string;
}) {
  const pty = new FakePty();
  const sent: SentNotification[] = [];
  const audits: { peerId: string; kind: string; detail: string }[] = [];
  const service = new FederationPtyService({
    historyStore: options?.historyStore,
    allowOpen: options?.allowOpen,
    spawnPty:
      options?.spawnPty ??
      (async () => ({
        pty,
        cwd: "/owner/worktree",
        shell: { file: "/bin/zsh", args: ["-l"] },
      })),
    resolveThreadCwd:
      options?.resolveThreadCwd ?? (async () => "/owner/worktree"),
    sendNotification: (peerId, method, params) => {
      if (options?.deliverable && !options.deliverable()) return false;
      sent.push({ peerId, method, params });
      return true;
    },
    onAudit: (entry) =>
      audits.push({
        peerId: entry.peerId,
        kind: entry.kind,
        detail: entry.detail,
      }),
    graceMs: options?.graceMs ?? 10_000,
    platform: options?.platform ?? "darwin",
    ...(options?.readLinuxProcessStat
      ? { readLinuxProcessStat: options.readLinuxProcessStat }
      : {}),
  });
  return { audits, pty, sent, service };
}

const OPEN_REQUEST = {
  backend: "codex" as const,
  threadId: "thread-1",
  cols: 80,
  rows: 24,
};

describe("FederationPtyService worktree removal", () => {
  it("collects remote shells through aliases and blocks new alias shells during removal", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "remote-pty-alias-"));
    const worktree = path.join(root, "worktree");
    const alias = path.join(root, "alias");
    await mkdir(worktree);
    await symlink(worktree, alias, process.platform === "win32" ? "junction" : "dir");
    const pty = new FakePty();
    const { service } = createHarness({
      platform: process.platform,
      resolveThreadCwd: async () => alias,
      spawnPty: async () => ({ pty, cwd: alias, shell: { file: "/bin/zsh", args: [] } }),
    });
    try {
      await service.open("viewer", OPEN_REQUEST);
      await service.withWorktreeClosed(worktree, async () => {
        await expect(service.open("viewer", OPEN_REQUEST)).rejects.toThrow("worktree");
        expect(pty.killed).toBe(true);
      });
    } finally {
      await service.disposeAll();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a late cwd resolution before it can spawn in a removing worktree", async () => {
    let finishResolve!: (cwd: string) => void;
    const resolveThreadCwd = vi.fn(() => new Promise<string>((resolve) => { finishResolve = resolve; }));
    const spawnPty = vi.fn();
    const { service } = createHarness({ resolveThreadCwd, spawnPty });
    const opening = service.open("viewer", OPEN_REQUEST);
    await vi.waitFor(() => expect(resolveThreadCwd).toHaveBeenCalledOnce());
    await service.withWorktreeClosed("/owner/worktree", async () => {
      finishResolve("/owner/worktree");
      await expect(opening).rejects.toThrow("worktree");
      expect(spawnPty).not.toHaveBeenCalled();
    });
    await service.disposeAll();
  });

  it("waits for remote shells to exit and blocks new shells until removal settles", async () => {
    const { pty, service } = createHarness();
    pty.kill = vi.fn(() => { pty.killed = true; });
    await service.open("viewer", OPEN_REQUEST);
    let finishRemoval!: () => void;
    const remove = vi.fn(() => new Promise<void>((resolve) => { finishRemoval = resolve; }));
    const removing = service.withWorktreeClosed("/owner/worktree", remove);
    await vi.waitFor(() => expect(pty.killed).toBe(true));
    expect(remove).not.toHaveBeenCalled();
    await expect(service.open("viewer", OPEN_REQUEST)).rejects.toThrow("worktree");
    pty.emitExit(0);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
    await expect(service.open("viewer", OPEN_REQUEST)).rejects.toThrow("worktree");
    finishRemoval();
    await removing;
    await service.disposeAll();
  });

  it("spawns a remote shell for the thread that was asked for", async () => {
    const pty = new FakePty();
    const spawnPty = vi.fn(async (_params: unknown) => ({ pty, cwd: "/owner/worktree", shell: { file: "/bin/zsh", args: [] } }));
    const { service } = createHarness({ spawnPty: spawnPty as never });
    await service.open("viewer", OPEN_REQUEST);
    expect(spawnPty.mock.calls[0]![0]).toMatchObject({ thread: { backend: OPEN_REQUEST.backend, threadId: OPEN_REQUEST.threadId } });
    await service.disposeAll();
  });

  it("drains an in-flight remote spawn before removing its worktree", async () => {
    const pty = new FakePty();
    let finishSpawn!: (value: { pty: FakePty; cwd: string; shell: { file: string; args: string[] } }) => void;
    const spawnPty = vi.fn(() => new Promise<{ pty: FakePty; cwd: string; shell: { file: string; args: string[] } }>((resolve) => { finishSpawn = resolve; }));
    const { service } = createHarness({ spawnPty });
    const opening = service.open("viewer", OPEN_REQUEST);
    await vi.waitFor(() => expect(spawnPty).toHaveBeenCalledOnce());
    const remove = vi.fn(async () => 42);
    const removing = service.withWorktreeClosed("/owner/worktree", remove);
    expect(remove).not.toHaveBeenCalled();
    finishSpawn({ pty, cwd: "/owner/worktree", shell: { file: "/bin/zsh", args: [] } });
    await opening;
    await expect(removing).resolves.toBe(42);
    expect(pty.killed).toBe(true);
    expect(service.sessionCountForPeer("viewer")).toBe(0);
    await service.disposeAll();
  });
});

describe("FederationPtyService capability map", () => {
  it("requires remote_pty for every control method", () => {
    const methods = Object.values(FEDERATION_PTY_METHODS);
    expect(methods).toHaveLength(8);
    for (const method of methods) {
      expect(FEDERATION_PTY_METHOD_CAPABILITIES[method]).toBe("remote_pty");
    }
  });
});

describe("FederationPtyService sessions", () => {
  it("includes the owner's startup notice before the first shell output", async () => {
    const pty = new FakePty();
    const { service, sent } = createHarness({
      spawnPty: async () => ({
        pty, cwd: "/owner/home", shell: { file: "/bin/sh", args: [] },
        startupNotice: "Workspace unavailable.\r\n",
      }),
    });
    const { snapshot } = await service.open("peer-a", OPEN_REQUEST);
    expect(snapshot?.data).toContain("Workspace unavailable.");
    pty.emitData("$ ");
    expect(sent).toContainEqual(expect.objectContaining({
      method: "pty.output",
      params: expect.objectContaining({ seq: snapshot!.seq + 1 }),
    }));
  });

  it("opens with the owner-resolved cwd and audits the open", async () => {
    const { audits, service } = createHarness();
    const opened = await service.open("peer-a", OPEN_REQUEST);
    expect(opened.sessionId).toBeTruthy();
    expect(opened.cwd).toBe("/owner/worktree");
    expect(opened.shell).toBe("/bin/zsh");
    expect(audits).toEqual([
      {
        peerId: "peer-a",
        kind: "remote_pty_open",
        detail: "codex:thread-1",
      },
    ]);
  });

  it("never resizes a remote PTY to the grid it was spawned at", async () => {
    const { pty, service } = createHarness();
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
    // A remote viewer's first `fitAddon.fit()` after attach costs a network
    // round trip before it reaches the shell, so this is the one most worth
    // dropping.
    service.resize("peer-a", { sessionId, cols: 80, rows: 24 });
    expect(pty.resizes).toEqual([]);
  });

  it("collapses a remote viewer's resize burst into one per interval", async () => {
    const { pty, service } = createHarness();
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
    vi.useFakeTimers();
    try {
      for (let cols = 100; cols < 140; cols += 1) {
        service.resize("peer-a", { sessionId, cols, rows: 30 });
      }
      expect(pty.resizes).toEqual([{ cols: 100, rows: 30 }]);
      vi.advanceTimersByTime(PTY_RESIZE_INTERVAL_MS);
      expect(pty.resizes).toEqual([
        { cols: 100, rows: 30 },
        { cols: 139, rows: 30 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a queued remote resize when the session is torn down", async () => {
    const { pty, service } = createHarness();
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
    vi.useFakeTimers();
    try {
      service.resize("peer-a", { sessionId, cols: 100, rows: 30 });
      service.resize("peer-a", { sessionId, cols: 120, rows: 40 });
      pty.emitExit(0);
      vi.advanceTimersByTime(PTY_RESIZE_INTERVAL_MS * 4);
      expect(pty.resizes).toEqual([{ cols: 100, rows: 30 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects input, resize, ack, and close from a non-opener peer", async () => {
    const { pty, service } = createHarness();
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
    const dataBase64 = Buffer.from("whoami\r").toString("base64");

    expect(() => service.input("peer-b", { sessionId, dataBase64 })).toThrow(
      /not found for this peer/,
    );
    expect(() =>
      service.resize("peer-b", { sessionId, cols: 100, rows: 30 }),
    ).toThrow(/not found for this peer/);
    expect(() => service.ack("peer-b", { sessionId, bytes: 1 })).toThrow(
      /not found for this peer/,
    );
    expect(() => service.close("peer-b", { sessionId })).toThrow(
      /not found for this peer/,
    );
    expect(pty.written).toEqual([]);

    service.input("peer-a", { sessionId, dataBase64 });
    expect(pty.written).toEqual(["whoami\r"]);
  });

  it("streams output as gapless chunked frames and applies ack-window flow control", async () => {
    const { pty, sent, service } = createHarness();
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST);

    // 2 MiB of ASCII: crosses the 1 MiB high-water mark in one burst.
    const burst = "x".repeat(2 * 1024 * 1024);
    pty.emitData(burst);

    const outputs = sent.filter((entry) => entry.method === "pty.output");
    expect(outputs.length).toBe(
      Math.ceil(burst.length / FEDERATION_PTY_OUTPUT_CHUNK_CHARS),
    );
    const seqs = outputs.map(
      (entry) => (entry.params as FederationPtyOutputParams).seq,
    );
    expect(seqs).toEqual(outputs.map((_, index) => index + 1));
    const totalBytes = outputs.reduce(
      (sum, entry) =>
        sum +
        Buffer.from(
          (entry.params as FederationPtyOutputParams).dataBase64,
          "base64",
        ).length,
      0,
    );
    expect(totalBytes).toBe(burst.length);

    // Above high water: paused exactly once.
    expect(pty.pauseCount).toBe(1);
    expect(pty.paused).toBe(true);

    // Ack down to (but not below) the low-water mark: still paused.
    service.ack("peer-a", {
      sessionId,
      bytes: burst.length - FEDERATION_PTY_LOW_WATER_BYTES - 1,
    });
    expect(pty.resumeCount).toBe(0);

    // Cross the low-water mark: resumed.
    service.ack("peer-a", { sessionId, bytes: 1 });
    expect(pty.resumeCount).toBe(1);
    expect(pty.paused).toBe(false);
    expect(FEDERATION_PTY_HIGH_WATER_BYTES).toBeGreaterThan(
      FEDERATION_PTY_LOW_WATER_BYTES,
    );
  });

  it("keeps counting undeliverable output toward the pause threshold", async () => {
    let deliverable = true;
    const { pty, sent, service } = createHarness({
      deliverable: () => deliverable,
    });
    await service.open("peer-a", OPEN_REQUEST);
    deliverable = false;
    pty.emitData("y".repeat(FEDERATION_PTY_HIGH_WATER_BYTES + 1));
    expect(sent.filter((entry) => entry.method === "pty.output")).toHaveLength(0);
    expect(pty.paused).toBe(true);
  });

  it("does not spawn when the owner cannot resolve the thread", async () => {
    const spawnPty = vi.fn();
    const service = new FederationPtyService({
      spawnPty: spawnPty as never,
      resolveThreadCwd: async () => {
        throw new Error(
          "Remote terminal thread was not found on the owning instance.",
        );
      },
      sendNotification: () => true,
    });
    await expect(service.open("peer-a", OPEN_REQUEST)).rejects.toThrow(
      /not found on the owning instance/,
    );
    expect(spawnPty).not.toHaveBeenCalled();
    expect(service.sessionCountForPeer("peer-a")).toBe(0);
  });

  it("caps live and spawning sessions per peer", async () => {
    const { service } = createHarness();
    for (let index = 0; index < FEDERATION_PTY_MAX_SESSIONS_PER_PEER; index += 1) {
      await service.open("peer-a", OPEN_REQUEST);
    }
    await expect(service.open("peer-a", OPEN_REQUEST)).rejects.toThrow(
      /session limit reached/,
    );
    // The cap is per peer, not global.
    await expect(service.open("peer-b", OPEN_REQUEST)).resolves.toMatchObject({
      cwd: "/owner/worktree",
    });
  });

  it("notifies exit and forgets the session", async () => {
    const { pty, sent, service } = createHarness();
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
    pty.emitExit(3);
    expect(sent.at(-1)).toEqual({
      peerId: "peer-a",
      method: "pty.exit",
      params: { sessionId, exitCode: 3, signal: null },
    });
    expect(() =>
      service.input("peer-a", { sessionId, dataBase64: "" }),
    ).toThrow(/not found for this peer/);
  });
});

describe("FederationPtyService foreground reporting", () => {
  it("reports a freshly opened shell as idle in the open response", async () => {
    const { service } = createHarness();
    const opened = await service.open("peer-a", OPEN_REQUEST);
    expect(opened.foregroundCommand).toBe(false);
  });

  it("pushes pty.state when a command takes and releases the foreground", async () => {
    vi.useFakeTimers();
    try {
      const { pty, sent, service } = createHarness();
      await service.open("peer-a", OPEN_REQUEST);

      // The newline echo is the output that says "something just happened".
      pty.process = "/usr/bin/sleep";
      pty.emitData("\r\n");
      vi.advanceTimersByTime(250);
      expect(
        sent.filter((entry) => entry.method === "pty.state"),
      ).toEqual([
        {
          peerId: "peer-a",
          method: "pty.state",
          params: {
            sessionId: expect.any(String),
            foregroundCommand: true,
          },
        },
      ]);

      // The prompt coming back is the transition that releases the quit.
      pty.process = "/bin/zsh";
      pty.emitData("$ ");
      vi.advanceTimersByTime(250);
      expect(
        sent
          .filter((entry) => entry.method === "pty.state")
          .map((entry) => (entry.params as { foregroundCommand: boolean })
            .foregroundCommand),
      ).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing while the state is unchanged", async () => {
    vi.useFakeTimers();
    try {
      const { pty, sent, service } = createHarness();
      await service.open("peer-a", OPEN_REQUEST);
      for (let index = 0; index < 5; index += 1) {
        pty.emitData(`line ${index}\r\n`);
        vi.advanceTimersByTime(250);
      }
      expect(sent.filter((entry) => entry.method === "pty.state")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-sends a state change the peer never received", async () => {
    vi.useFakeTimers();
    try {
      let deliverable = false;
      const { pty, sent, service } = createHarness({
        deliverable: () => deliverable,
      });
      await service.open("peer-a", OPEN_REQUEST);

      pty.process = "/usr/bin/sleep";
      pty.emitData("\r\n");
      vi.advanceTimersByTime(250);
      expect(sent.filter((entry) => entry.method === "pty.state")).toEqual([]);

      // The link comes back, but the shell's state never changes again. An
      // owner that had committed the undelivered value would stay silent on
      // this send-on-change stream, leaving the viewer sure the shell is idle
      // and free to quit out from under a running command.
      deliverable = true;
      pty.emitData("still running\r\n");
      vi.advanceTimersByTime(250);
      expect(
        sent
          .filter((entry) => entry.method === "pty.state")
          .map((entry) => (entry.params as { foregroundCommand: boolean })
            .foregroundCommand),
      ).toEqual([true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the Linux foreground process group for a remote shell", async () => {
    // After "(zsh)": state ppid pgrp session tty_nr tpgid.
    const { service } = createHarness({
      platform: "linux",
      readLinuxProcessStat: () => "4242 (zsh) S 1 4242 4242 34816 5000 0 0",
    });
    expect((await service.open("peer-a", OPEN_REQUEST)).foregroundCommand)
      .toBe(true);
  });

  it("reports a Linux shell owning its own terminal as idle", async () => {
    const { service } = createHarness({
      platform: "linux",
      readLinuxProcessStat: () => "4242 (zsh) S 1 4242 4242 34816 4242 0 0",
    });
    expect((await service.open("peer-a", OPEN_REQUEST)).foregroundCommand)
      .toBe(false);
  });

  it("keeps the conservative answer where the platform has no signal", async () => {
    const { service } = createHarness({ platform: "win32" });
    const opened = await service.open("peer-a", OPEN_REQUEST);
    expect(opened.foregroundCommand).toBe(true);
  });
});

describe("FederationPtyService reaping", () => {
  it("kills the session after the grace period on peer disconnect", async () => {
    vi.useFakeTimers();
    try {
      const { audits, pty, service } = createHarness({ graceMs: 10_000 });
      await service.open("peer-a", OPEN_REQUEST);
      service.notifyPeerDisconnected("peer-a");
      vi.advanceTimersByTime(9_999);
      expect(pty.killed).toBe(false);
      vi.advanceTimersByTime(1);
      expect(pty.killed).toBe(true);
      expect(audits.at(-1)).toMatchObject({
        kind: "remote_pty_close",
        detail: "disconnect",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels the disconnect reap when the peer reconnects inside the grace", async () => {
    vi.useFakeTimers();
    try {
      const { pty, service } = createHarness({ graceMs: 10_000 });
      const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
      service.notifyPeerDisconnected("peer-a");
      vi.advanceTimersByTime(5_000);
      service.notifyPeerConnected("peer-a");
      vi.advanceTimersByTime(60_000);
      expect(pty.killed).toBe(false);
      // The renderer still holds the sessionId and keeps typing into it.
      service.input("peer-a", {
        sessionId,
        dataBase64: Buffer.from("ls\r").toString("base64"),
      });
      expect(pty.written).toEqual(["ls\r"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends output printed during recovery after the recovery snapshot", async () => {
    const { pty, sent, service } = createHarness();
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
    service.notifyPeerDisconnected("peer-a");
    pty.emitData("offline");
    sent.length = 0;
    service.notifyPeerConnected("peer-a");
    pty.emitData("back");
    expect(sent).toEqual([]);
    await service.snapshot("peer-a", { sessionId });
    expect(sent.map(({ params }) => params)).toEqual([
      expect.objectContaining({ seq: 1, snapshot: expect.objectContaining({ data: expect.stringContaining("offline") }) }),
      { sessionId, seq: 2, dataBase64: Buffer.from("back").toString("base64") },
    ]);
    await service.disposeAll();
  });

  it("sends an exit during recovery after everything the shell printed", async () => {
    const { pty, sent, service } = createHarness();
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
    service.notifyPeerDisconnected("peer-a");
    pty.emitData("offline");
    service.notifyPeerConnected("peer-a");
    sent.length = 0;
    pty.emitData("done");
    pty.emitExit(0);
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(sent.map(({ params }) => params)).toEqual([
      expect.objectContaining({ seq: 1, snapshot: expect.objectContaining({ data: expect.stringContaining("offline") }) }),
      { sessionId, seq: 2, dataBase64: Buffer.from("done").toString("base64") },
      expect.objectContaining({ sessionId, exitCode: 0 }),
    ]);
    expect(service.sessionCountForPeer("peer-a")).toBe(0);
  });

  it("sends the last output when a shell is killed during recovery", async () => {
    const { sent, pty, service } = createHarness();
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
    service.notifyPeerDisconnected("peer-a");
    service.notifyPeerConnected("peer-a");
    pty.emitData("done");
    await service.disposeAll();
    expect(sent.map(({ params }) => params)).toEqual([
      { sessionId, seq: 1, dataBase64: Buffer.from("done").toString("base64") },
      expect.objectContaining({ sessionId, exitCode: null }),
    ]);
  });

  it("leaves an ended shell alone while its exit waits for the viewer", async () => {
    const { pty, sent, service } = createHarness();
    const drain = Promise.withResolvers<void>();
    let outstanding = true;
    const output: RawOutput = () => {};
    output.drained = () => outstanding ? drain.promise : undefined;
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST, output);
    pty.emitData("done");
    const writes = pty.written.length;
    const resizes = pty.resizes.length;
    pty.emitExit(3);
    service.input("peer-a", { sessionId, dataBase64: Buffer.from("late").toString("base64") });
    service.resize("peer-a", { sessionId, cols: 100, rows: 40 });
    expect([pty.written.length, pty.resizes.length]).toEqual([writes, resizes]);
    await expect(service.snapshot("peer-a", { sessionId })).resolves.toMatchObject({ status: "exited" });
    expect(sent).toEqual([]);
    outstanding = false;
    drain.resolve();
    await vi.waitFor(() => expect(sent.map(({ params }) => params)).toEqual([{ sessionId, exitCode: 3, signal: null }]));
  });

  it("holds an exit for a viewer that left, until it asks for the shell again", async () => {
    const { pty, sent, service } = createHarness();
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
    // A closed window keeps its connection, so no reconnect notice follows.
    service.close("peer-a", { sessionId, retainHistory: true });
    pty.emitExit(3);
    expect(sent).toEqual([]);
    await expect(service.snapshot("peer-a", { sessionId })).resolves.toMatchObject({ status: "exited" });
    expect(sent.map(({ params }) => params)).toEqual([{ sessionId, exitCode: 3, signal: null }]);
    expect(service.sessionCountForPeer("peer-a")).toBe(0);
  });

  it.each([
    ["its stream closed", true, true],
    ["its exit could not be sent", false, false],
  ])("holds an exit when %s, before any notice of the lost link", async (_name, closed, reachable) => {
    let deliverable = reachable;
    const { pty, sent, service } = createHarness({ deliverable: () => deliverable });
    const output: RawOutput = () => {};
    output.closed = () => closed;
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST, output);
    pty.emitExit(3);
    expect(sent).toEqual([]);
    expect(service.sessionCountForPeer("peer-a")).toBe(1);
    deliverable = true;
    await expect(service.snapshot("peer-a", { sessionId })).resolves.toMatchObject({ status: "exited" });
    expect(sent.map(({ params }) => params)).toEqual([{ sessionId, exitCode: 3, signal: null }]);
    expect(service.sessionCountForPeer("peer-a")).toBe(0);
  });

  it("does not wait for a viewer, or kill a finished shell, at shutdown", async () => {
    const { pty, sent, service } = createHarness();
    const output: RawOutput = () => {};
    output.drained = () => new Promise(() => {});
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST, output);
    pty.emitExit(3);
    await service.disposeAll();
    expect(pty.killed).toBe(false);
    expect(sent.map(({ params }) => params)).toEqual([{ sessionId, exitCode: 3, signal: null }]);
  });

  it("keeps a chatty shell running after recovery", async () => {
    const { pty, sent, service } = createHarness();
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
    service.notifyPeerDisconnected("peer-a");
    service.notifyPeerConnected("peer-a");
    pty.emitData("x".repeat(1024 * 1024));
    expect(pty.pauseCount).toBeGreaterThan(pty.resumeCount);
    await service.snapshot("peer-a", { sessionId });
    await vi.waitFor(() => expect(pty.resumeCount).toBe(pty.pauseCount));
    expect(sent.length).toBeGreaterThan(1);
    await service.disposeAll();
  });

  it("does not report a shell as running when it exits while its screen is read", async () => {
    const { pty, service } = createHarness();
    const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
    // The parser has this to read before it can answer.
    pty.emitData("last words");
    const reading = service.snapshot("peer-a", { sessionId });
    for (let step = 0; step < 4; step++) await Promise.resolve();
    pty.emitExit(0);
    await expect(reading).resolves.toMatchObject({ sessionId, status: "exited" });
  });

  it("applies the grace to explicit closes and does not let a reconnect cancel them", async () => {
    vi.useFakeTimers();
    try {
      const { pty, service } = createHarness({ graceMs: 10_000 });
      const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
      service.close("peer-a", { sessionId });
      service.notifyPeerConnected("peer-a");
      vi.advanceTimersByTime(10_000);
      expect(pty.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not rediscover or reattach an explicitly closed shell during its reap grace", async () => {
    vi.useFakeTimers();
    const processes: FakePty[] = [];
    const { service } = createHarness({
      graceMs: 10_000,
      spawnPty: async () => {
        const pty = new FakePty();
        processes.push(pty);
        return { pty, cwd: "/owner/worktree", shell: { file: "/bin/zsh", args: ["-l"] } };
      },
    });
    try {
      const first = await service.open("peer-a", OPEN_REQUEST);
      expect(await service.list("peer-a", OPEN_REQUEST)).toHaveLength(1);
      service.close("peer-a", { sessionId: first.sessionId });
      expect(processes[0]!.killed).toBe(false);
      expect(await service.list("peer-a", OPEN_REQUEST)).toEqual([]);
      await expect(service.snapshot("peer-a", { sessionId: first.sessionId })).rejects.toThrow("not found");
      service.notifyPeerConnected("peer-a");
      expect(await service.list("peer-a", OPEN_REQUEST)).toEqual([]);
      const next = await service.open("peer-a", OPEN_REQUEST);
      expect(next.sessionId).not.toBe(first.sessionId);
      expect((await service.list("peer-a", OPEN_REQUEST)).map((session) => session.sessionId)).toEqual([next.sessionId]);
      vi.advanceTimersByTime(10_000);
      expect(processes[0]!.killed).toBe(true);
      expect(processes[1]!.killed).toBe(false);
    } finally {
      await service.disposeAll();
      vi.useRealTimers();
    }
  });

  it("does not leak a shell when the peer disconnects during spawn", async () => {
    const pty = new FakePty();
    let releaseSpawn: (() => void) | undefined;
    const { service } = createHarness({
      spawnPty: async () => {
        await new Promise<void>((resolve) => {
          releaseSpawn = resolve;
        });
        return {
          pty,
          cwd: "/owner/worktree",
          shell: { file: "/bin/zsh", args: ["-l"] },
        };
      },
    });
    const openPromise = service.open("peer-a", OPEN_REQUEST);
    // Let open() progress through resolveThreadCwd into the pending spawn.
    await vi.waitFor(() => {
      expect(releaseSpawn).toBeTypeOf("function");
    });
    service.notifyPeerDisconnected("peer-a");
    releaseSpawn!();
    await expect(openPromise).rejects.toThrow(/disconnected while the terminal/);
    expect(pty.killed).toBe(true);
    expect(service.sessionCountForPeer("peer-a")).toBe(0);
  });

  it("kills every session immediately on owner shutdown", async () => {
    const { pty, service } = createHarness();
    await service.open("peer-a", OPEN_REQUEST);
    service.disposeAll();
    expect(pty.killed).toBe(true);
  });

  it("reaps a paused session when no ack arrives within the timeout", async () => {
    vi.useFakeTimers();
    try {
      const { audits, pty, sent, service } = createHarness();
      const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
      // Park the session at the high-water mark, then go silent: the ssh
      // ClientAlive analogue for a link that died without a disconnect.
      pty.emitData("x".repeat(FEDERATION_PTY_HIGH_WATER_BYTES + 1));
      expect(pty.paused).toBe(true);

      vi.advanceTimersByTime(59_999);
      expect(pty.killed).toBe(false);
      vi.advanceTimersByTime(1);
      expect(pty.killed).toBe(true);
      expect(audits.at(-1)).toMatchObject({
        kind: "remote_pty_close",
        detail: "ack_timeout",
      });
      // A still-connected viewer is told the session ended.
      expect(
        sent.filter(
          (entry) =>
            entry.method === "pty.exit" &&
            (entry.params as { sessionId: string }).sessionId === sessionId,
        ),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a slowly draining session alive while acks continue", async () => {
    vi.useFakeTimers();
    try {
      const { pty, service } = createHarness();
      const { sessionId } = await service.open("peer-a", OPEN_REQUEST);
      const burst = FEDERATION_PTY_HIGH_WATER_BYTES + 1;
      pty.emitData("x".repeat(burst));
      expect(pty.paused).toBe(true);

      // Trickling acks re-arm the watchdog each time — slow is not dead.
      vi.advanceTimersByTime(45_000);
      service.ack("peer-a", { sessionId, bytes: 1 });
      vi.advanceTimersByTime(45_000);
      service.ack("peer-a", { sessionId, bytes: 1 });
      vi.advanceTimersByTime(45_000);
      expect(pty.killed).toBe(false);

      // Draining below the low-water mark resumes and stands the watchdog
      // down entirely.
      service.ack("peer-a", { sessionId, bytes: burst });
      expect(pty.paused).toBe(false);
      vi.advanceTimersByTime(600_000);
      expect(pty.killed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("federation pty router integration", () => {
  function buildEnvelope(
    method: string,
    params: unknown,
    sourceInstanceId: string,
    hopCount?: number,
  ): FederationRequestEnvelope {
    return {
      id: `req-${method}-${sourceInstanceId}`,
      kind: "request",
      method,
      params,
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId,
      targetInstanceId: "owner",
      createdAt: Date.now(),
      hopCount,
    };
  }

  function createRouterHarness() {
    const { pty, service, sent } = createHarness();
    const router = new FederationRouter({
      localInstanceId: "owner",
      trustedRelayPeerId: "gateway",
      methodCapabilities: { ...FEDERATION_PTY_METHOD_CAPABILITIES },
    });
    registerFederationPtyHandlers({ router, service });
    return { pty, router, sent, service };
  }

  it("rejects pty methods from a peer without remote_pty", async () => {
    const { router } = createRouterHarness();
    router.registerConnection({
      peerId: "viewer",
      capabilities: ["thread_detail"],
      sendEnvelope: () => undefined,
    });
    const result = await router.routeEnvelope({
      envelope: buildEnvelope(FEDERATION_PTY_METHODS.open, OPEN_REQUEST, "viewer"),
      sourcePeerId: "viewer",
    });
    expect(result).toMatchObject({
      status: "rejected",
      code: "capability_denied",
    });
  });

  it("keeps a gateway-relayed session bound to its originating viewer", async () => {
    const { pty, router, service } = createRouterHarness();
    router.registerConnection({
      peerId: "gateway",
      capabilities: ["remote_pty", "gateway_relay"],
      sendEnvelope: () => undefined,
    });
    const opened = await router.routeEnvelope({
      envelope: buildEnvelope(
        FEDERATION_PTY_METHODS.open,
        OPEN_REQUEST,
        "viewer",
        1,
      ),
      sourcePeerId: "gateway",
    });
    expect(opened).toMatchObject({ status: "handled" });
    expect(service.sessionCountForPeer("viewer")).toBe(1);
    expect(service.sessionCountForPeer("gateway")).toBe(0);
    const sessionId = (
      opened as { response: { result: { sessionId: string } } }
    ).response.result.sessionId;

    await expect(router.routeEnvelope({
      envelope: buildEnvelope(
        FEDERATION_PTY_METHODS.input,
        {
          sessionId,
          dataBase64: Buffer.from("pwd\r").toString("base64"),
        },
        "viewer",
        1,
      ),
      sourcePeerId: "gateway",
    })).resolves.toMatchObject({ status: "handled" });
    expect(pty.written).toEqual(["pwd\r"]);

    await expect(router.routeEnvelope({
      envelope: buildEnvelope(
        FEDERATION_PTY_METHODS.input,
        { sessionId, dataBase64: "" },
        "other_viewer",
        1,
      ),
      sourcePeerId: "gateway",
    })).resolves.toMatchObject({ status: "rejected" });
  });

  it("rejects a claimed relayed origin without a relay hop", async () => {
    const { router } = createRouterHarness();
    router.registerConnection({
      peerId: "gateway",
      capabilities: ["remote_pty", "gateway_relay"],
      sendEnvelope: () => undefined,
    });
    const result = await router.routeEnvelope({
      envelope: buildEnvelope(FEDERATION_PTY_METHODS.open, OPEN_REQUEST, "viewer"),
      sourcePeerId: "gateway",
    });
    expect(result).toMatchObject({
      status: "rejected",
      code: "relay_origin_mismatch",
    });
  });

  it("rejects a fabricated origin from a non-gateway peer", async () => {
    const { router } = createRouterHarness();
    router.registerConnection({
      peerId: "other_peer",
      capabilities: ["remote_pty", "gateway_relay"],
      sendEnvelope: () => undefined,
    });
    const result = await router.routeEnvelope({
      envelope: buildEnvelope(
        FEDERATION_PTY_METHODS.open,
        OPEN_REQUEST,
        "fabricated_viewer",
        1,
      ),
      sourcePeerId: "other_peer",
    });
    expect(result).toMatchObject({
      status: "rejected",
      code: "relay_origin_mismatch",
    });
  });

  it("opens a session for a directly connected peer with remote_pty", async () => {
    const { router, service } = createRouterHarness();
    router.registerConnection({
      peerId: "viewer",
      capabilities: ["remote_pty"],
      sendEnvelope: () => undefined,
    });
    const result = await router.routeEnvelope({
      envelope: buildEnvelope(FEDERATION_PTY_METHODS.open, OPEN_REQUEST, "viewer"),
      sourcePeerId: "viewer",
    });
    expect(result.status).toBe("handled");
    expect(service.sessionCountForPeer("viewer")).toBe(1);
  });
});


describe("remote shell receiver permission", () => {
  it("refuses shell creation before resolving a thread or spawning", async () => {
    const spawnPty = vi.fn();
    const resolveThreadCwd = vi.fn();
    const { service } = createHarness({ allowOpen: () => false, spawnPty, resolveThreadCwd });
    await expect(service.open("pwr_peer", { backend: "codex", threadId: "thread", cols: 80, rows: 24 })).rejects.toThrow("does not allow remote shells");
    expect(spawnPty).not.toHaveBeenCalled();
    expect(resolveThreadCwd).not.toHaveBeenCalled();
    service.disposeAll();
  });
});

describe("remote terminal snapshots and ownership", () => {
  it("retains exited history on viewer shutdown, but removes it on explicit close", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "remote-terminal-history-"));
    const historyStore = new TerminalHistoryStore(directory);
    const { service, pty } = createHarness({ historyStore });
    try {
      const opened = await service.open("peer-a", OPEN_REQUEST);
      pty.emitData("finished output");
      pty.emitExit(0);
      await service.snapshot("peer-a", { sessionId: opened.sessionId });
      service.close("peer-a", { sessionId: opened.sessionId, retainHistory: true });
      expect(await service.list("peer-a", OPEN_REQUEST)).toHaveLength(1);
      expect((await service.snapshot("peer-a", { sessionId: opened.sessionId })).snapshot?.data).toContain("finished output");
      expect(await new TerminalHistoryStore(directory).load()).toHaveLength(1);
      service.close("peer-a", { sessionId: opened.sessionId });
      expect(await service.list("peer-a", OPEN_REQUEST)).toEqual([]);
      await vi.waitFor(async () => expect(await new TerminalHistoryStore(directory).load()).toEqual([]));
    } finally {
      await service.disposeAll();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("resumes the opener's saved history under its own id, and only for that peer", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "remote-terminal-resume-"));
    const historyStore = new TerminalHistoryStore(directory);
    const ptys = [new FakePty(), new FakePty()];
    let spawned = 0;
    const { service } = createHarness({
      historyStore,
      spawnPty: async () => ({ pty: ptys[spawned++]!, cwd: "/owner/worktree", shell: { file: "/bin/zsh", args: ["-l"] } }),
    });
    try {
      const opened = await service.open("peer-a", OPEN_REQUEST);
      service.rename("peer-a", { sessionId: opened.sessionId, name: "Build" });
      ptys[0]!.emitData("earlier output\r\n");
      ptys[0]!.emitExit(0);
      await vi.waitFor(async () => expect((await service.list("peer-a", OPEN_REQUEST))[0]?.status).toBe("exited"));

      await expect(service.open("peer-b", { ...OPEN_REQUEST, resumeSessionId: opened.sessionId }))
        .rejects.toThrow("not found");
      await expect(service.open("peer-a", { ...OPEN_REQUEST, threadId: "thread-2", resumeSessionId: opened.sessionId }))
        .rejects.toThrow("not found");
      expect(spawned).toBe(1);

      const resumed = await service.open("peer-a", { ...OPEN_REQUEST, resumeSessionId: opened.sessionId });
      expect(resumed.sessionId).toBe(opened.sessionId);
      expect(resumed.snapshot?.data).toContain("earlier output");
      expect(resumed.snapshot?.data).toContain("restored history");
      const listed = await service.list("peer-a", OPEN_REQUEST);
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ sessionId: opened.sessionId, name: "Build", status: "running" });
      await expect(service.open("peer-a", { ...OPEN_REQUEST, resumeSessionId: opened.sessionId }))
        .rejects.toThrow("not found");
    } finally {
      await service.disposeAll();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not archive a deliberately closed shell that exits before its reap timer", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "remote-terminal-history-"));
    const historyStore = new TerminalHistoryStore(directory);
    const save = vi.spyOn(historyStore, "save");
    const { service, pty } = createHarness({ historyStore });
    try {
      const opened = await service.open("peer-a", OPEN_REQUEST);
      pty.emitData("closed output");
      // Queue a checkpoint before close as well as a natural exit after it.
      service.rename("peer-a", { sessionId: opened.sessionId, name: "Closing" });
      service.close("peer-a", { sessionId: opened.sessionId });
      pty.emitExit(0);
      await service.disposeAll();
      expect(await service.list("peer-a", OPEN_REQUEST)).toEqual([]);
      await expect(service.snapshot("peer-a", { sessionId: opened.sessionId })).rejects.toThrow("not found");
      expect(save).not.toHaveBeenCalled();
      expect(await new TerminalHistoryStore(directory).load()).toEqual([]);
    } finally {
      await service.disposeAll();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("lists only the authenticated peer's current thread and rejects foreign IDs", async () => {
    const { service, pty } = createHarness();
    const opened = await service.open("peer-a", OPEN_REQUEST);
    pty.emitData("owner output\r\n");
    expect(await service.list("peer-a", OPEN_REQUEST)).toHaveLength(1);
    expect(await service.list("peer-b", OPEN_REQUEST)).toEqual([]);
    expect(await service.list("peer-a", { ...OPEN_REQUEST, threadId: "other" })).toEqual([]);
    await expect(service.snapshot("peer-b", { sessionId: opened.sessionId })).rejects.toThrow("not found");
    expect((await service.snapshot("peer-a", { sessionId: opened.sessionId })).snapshot).toMatchObject({ seq: 1, data: expect.stringContaining("owner output") });
    pty.emitExit(7);
    const saved = await service.snapshot("peer-a", { sessionId: opened.sessionId });
    expect(saved.status).toBe("exited");
    expect(saved.snapshot?.data).toContain("owner output");
    expect(pty.written).toEqual([]);
    service.close("peer-a", { sessionId: opened.sessionId });
    expect(await service.list("peer-a", OPEN_REQUEST)).toEqual([]);
  });

  it("recovers missed output from its owner on reconnect without spawning or replaying commands", async () => {
    let connected = true;
    const { service, pty, sent } = createHarness({ deliverable: () => connected });
    const opened = await service.open("peer-a", OPEN_REQUEST);
    pty.emitData("before\r\n");
    connected = false;
    service.notifyPeerDisconnected("peer-a");
    pty.emitData("while disconnected\r\n");
    connected = true;
    service.notifyPeerConnected("peer-a");
    await vi.waitFor(() => expect(sent.some((frame) => (frame.params as FederationPtyOutputParams).snapshot?.seq === 2)).toBe(true));
    const snapshot = sent.find((frame) => (frame.params as FederationPtyOutputParams).snapshot)?.params as FederationPtyOutputParams;
    expect(snapshot.snapshot?.data).toContain("while disconnected");
    expect((await service.snapshot("peer-a", { sessionId: opened.sessionId })).status).toBe("running");
    expect(pty.killed).toBe(false);
    expect(pty.written).toEqual([]);
    await service.disposeAll();
  });
});

describe("Federation owner-thread read facade", () => {
  it("waits for the final checkpoint before discovering or reading an exited shell", async () => {
    const { service, pty } = createHarness();
    const context = { backend: "codex" as const, threadId: "thread-1" };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      const opened = await service.open("peer-a", OPEN_REQUEST);
      const replay = service.outputForOwnerThread(context, opened.sessionId)!;
      const snapshot = replay.snapshot.bind(replay);
      vi.spyOn(replay, "snapshot").mockImplementationOnce(async () => {
        await gate;
        return snapshot();
      });
      pty.emitData("final output");
      pty.emitExit(7);
      expect(service.outputForOwnerThread(context, opened.sessionId)).toBeUndefined();
      let listed = false;
      let read = false;
      const listing = service.listForOwnerThread(context).then((result) => { listed = true; return result; });
      const reading = service.snapshotForOwnerThread(context, opened.sessionId).then((result) => { read = true; return result; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(listed).toBe(false);
      expect(read).toBe(false);
      release();
      expect(await listing).toMatchObject([{ sessionId: opened.sessionId, status: "exited", exitCode: 7 }]);
      expect(await reading).toMatchObject({ data: expect.stringContaining("final output"), seq: 1 });
    } finally {
      release();
      await service.disposeAll();
    }
  });

  it("lets the owning agent read viewer-opened output without granting another peer access", async () => {
    const { service, pty } = createHarness();
    try {
      const opened = await service.open("peer-a", OPEN_REQUEST);
      pty.emitData("\x1b[32mOwner output\x1b[0m");
      const context = { backend: "codex" as const, threadId: "thread-1" };
      const remoteSource = {
        ownerInstanceId: () => "owner",
        list: (ctx: TerminalToolContext) => service.listForOwnerThread(ctx),
        replay: (ctx: TerminalToolContext, id: string) => service.outputForOwnerThread(ctx, id),
        snapshot: (ctx: TerminalToolContext, id: string) => service.snapshotForOwnerThread(ctx, id),
      };
      const reader = new TerminalOutputReader(combineTerminalOutputSources(() => "owner", [remoteSource]));
      const list = await reader.list(context);
      expect(list.terminals.map((terminal) => terminal.terminalId)).toEqual([opened.sessionId]);
      expect(await reader.read(context, { ownerInstanceId: "owner", terminalId: opened.sessionId }))
        .toMatchObject({ data: "Owner output", ownerInstanceId: "owner", kind: "screen_snapshot", format: "plain" });
      await expect(reader.read(context, { ownerInstanceId: "viewer", terminalId: opened.sessionId, format: "raw" }))
        .rejects.toThrow("owner");
      expect(await service.listForOwnerThread({ ...context, threadId: "other" })).toEqual([]);
      expect(service.outputForOwnerThread({ ...context, backend: "acp:claude" }, opened.sessionId)).toBeUndefined();
      expect(await service.snapshotForOwnerThread({ ...context, threadId: "other" }, opened.sessionId)).toBeUndefined();
      expect(await service.list("peer-b", OPEN_REQUEST)).toEqual([]);
      await expect(service.snapshot("peer-b", { sessionId: opened.sessionId })).rejects.toThrow();
      expect(() => service.outputForThread("peer-b", "codex", "thread-1", opened.sessionId)).toThrow();
      expect(() => service.input("peer-b", { sessionId: opened.sessionId, dataBase64: Buffer.from("input").toString("base64") })).toThrow();
      expect(pty.written).toEqual([]);
    } finally {
      await service.disposeAll();
    }
  });

  it("revokes owner discovery and all output reads immediately on explicit close", async () => {
    const { service, pty } = createHarness({ graceMs: 50 });
    try {
      const opened = await service.open("peer-a", OPEN_REQUEST);
      pty.emitData("retained screen");
      const context = { backend: "codex" as const, threadId: "thread-1" };
      const reader = new TerminalOutputReader({
        ownerInstanceId: () => "owner",
        list: (ctx) => service.listForOwnerThread(ctx),
        replay: (ctx, id) => service.outputForOwnerThread(ctx, id),
        snapshot: (ctx, id) => service.snapshotForOwnerThread(ctx, id),
      });
      const address = { ownerInstanceId: "owner", terminalId: opened.sessionId };
      const page = await reader.read(context, { ...address, format: "plain", maxChars: 3 });
      expect(page.hasMore).toBe(true);
      vi.useFakeTimers();
      service.close("peer-a", { sessionId: opened.sessionId });
      expect(pty.killed).toBe(false);
      expect((await reader.list(context)).terminals).toEqual([]);
      expect(service.outputForOwnerThread(context, opened.sessionId)).toBeUndefined();
      expect(await service.snapshotForOwnerThread(context, opened.sessionId)).toBeUndefined();
      await expect(reader.read(context, { ...address, format: "raw" })).rejects.toThrow("scope");
      await expect(reader.read(context, { ...address, format: "plain", cursor: page.nextCursor! })).rejects.toThrow("scope");
      await vi.advanceTimersByTimeAsync(51);
      expect(pty.killed).toBe(true);
      expect(pty.written).toEqual([]);
    } finally {
      vi.useRealTimers();
      await service.disposeAll();
    }
  });

  it("does not cancel disconnect reaping, ack output or extend terminal lifetime", async () => {
    const { service, pty, sent } = createHarness({ graceMs: 50 });
    try {
      const opened = await service.open("peer-a", OPEN_REQUEST);
      pty.emitData("read me");
      const context = { backend: "codex" as const, threadId: "thread-1" };
      await service.snapshotForOwnerThread(context, opened.sessionId);
      vi.useFakeTimers();
      service.notifyPeerDisconnected("peer-a");
      const notifications = sent.length;
      const resumes = pty.resumeCount;
      await service.listForOwnerThread(context);
      expect((await service.snapshotForOwnerThread(context, opened.sessionId))?.data).toContain("read me");
      expect(service.outputForOwnerThread(context, opened.sessionId)?.read().frames).toHaveLength(1);
      expect(sent).toHaveLength(notifications);
      expect(pty.resumeCount).toBe(resumes);
      expect(pty.written).toEqual([]);
      await vi.advanceTimersByTimeAsync(51);
      expect(pty.killed).toBe(true);
      expect(service.sessionCountForPeer("peer-a")).toBe(0);
    } finally {
      vi.useRealTimers();
      await service.disposeAll();
    }
  });

  it("retains the remote-shell policy gate for owner reads after permission revocation", async () => {
    let allowed = true;
    const { service } = createHarness({ allowOpen: () => allowed });
    try {
      const opened = await service.open("peer-a", OPEN_REQUEST);
      const context = { backend: "codex" as const, threadId: "thread-1" };
      allowed = false;
      expect(await service.listForOwnerThread(context)).toEqual([]);
      expect(service.outputForOwnerThread(context, opened.sessionId)).toBeUndefined();
      expect(await service.snapshotForOwnerThread(context, opened.sessionId)).toBeUndefined();
      await expect(service.list("peer-a", OPEN_REQUEST)).rejects.toThrow("disabled");
      await expect(service.snapshot("peer-a", { sessionId: opened.sessionId })).rejects.toThrow("disabled");
    } finally {
      await service.disposeAll();
    }
  });
});

it("keeps raw PTY output separate and decodes split UTF-8 only for the opener", async () => {
  const { service, pty, sent } = createHarness();
  const output = vi.fn();
  const { sessionId } = await service.open("peer-a", OPEN_REQUEST, output);
  const bytes = Buffer.from("雪");
  service.inputBytes("peer-a", sessionId, bytes.subarray(0, 1));
  expect(() => service.inputBytes("peer-b", sessionId, bytes)).toThrow();
  service.inputBytes("peer-a", sessionId, bytes.subarray(1));
  expect(pty.written).toEqual(["雪"]);
  pty.emitData("雪");
  expect(output).toHaveBeenCalledWith(sessionId, expect.any(Number), bytes);
  expect(sent.some(item => item.method === "pty.output")).toBe(false);
  service.close("peer-a", { sessionId });
});

it("resumes notification delivery when the opening raw transport disconnects", async () => {
  const { service, pty, sent } = createHarness();
  const raw = vi.fn();
  const { sessionId } = await service.open("peer-a", OPEN_REQUEST, raw);
  try {
    pty.emitData("before");
    service.notifyPeerDisconnected("peer-a");
    service.notifyPeerConnected("peer-a");
    await vi.waitFor(() => expect(sent.some(item => item.method === "pty.output")).toBe(true));
    pty.emitData("after");
    expect(raw).toHaveBeenCalledTimes(1);
    expect(sent).toContainEqual(expect.objectContaining({
      method: "pty.output", params: { sessionId, seq: 2, dataBase64: Buffer.from("after").toString("base64") },
    }));
  } finally {
    await service.disposeAll();
  }
});
