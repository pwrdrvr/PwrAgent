import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Terminal } from "@xterm/headless";
import { afterEach, describe, expect, it, vi } from "vitest";
import { restoredHistoryPrelude, TerminalReplay, TERMINAL_SNAPSHOT_LIMIT } from "../terminal/terminal-replay";
import { TerminalHistoryStore, type TerminalHistoryRecord } from "../terminal/terminal-history-store";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
function text(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) ?? "").join("\n").trimEnd();
}

describe("TerminalReplay", () => {
  it("resumes saved history in a plain terminal, out of a saved full-screen program", async () => {
    const saved = new TerminalReplay(40, 6);
    saved.append("$ less notes.txt\r\n");
    saved.append("\x1b[?1049h\x1b[?1000h\x1b[?25lLESS SCREEN");
    const snapshot = await saved.snapshot();
    expect(snapshot.data).toContain("\x1b[?1049h");
    await saved.dispose();

    const terminal = new Terminal({ cols: 40, rows: 6, allowProposedApi: true });
    await new Promise<void>((resolve) => terminal.write(`${restoredHistoryPrelude(snapshot)}$ `, resolve));
    expect(terminal.buffer.active.type).toBe("normal");
    expect(terminal.modes.mouseTrackingMode).toBe("none");
    expect(text(terminal)).toContain("less notes.txt");
    expect(text(terminal)).toContain("restored history");
    expect(text(terminal)).not.toContain("LESS SCREEN");
    terminal.dispose();
  });

  it("serializes parsed cells across split escapes, carriage returns and Unicode without replaying queries", async () => {
    const replay = new TerminalReplay(40, 4);
    replay.append("stale\r\x1b[", 1);
    replay.append("2K\x1b[31mready 😀\x1b[0m\r\nnext\x1b[6n\x1b]52;c;c2VjcmV0\x07", 2);
    const snapshot = await replay.snapshot();
    expect(snapshot.seq).toBe(2);
    expect(snapshot.timestamp).toBe(2);
    expect(snapshot.data).not.toContain("52;c;");
    expect(snapshot.data).not.toContain("[6n");
    const restored = new Terminal({ cols: snapshot.cols, rows: snapshot.rows, allowProposedApi: true });
    const replies: string[] = [];
    restored.onData((data) => replies.push(data));
    await new Promise<void>((resolve) => restored.write(snapshot.data, resolve));
    expect(text(restored)).toBe("ready 😀\nnext");
    expect(replies).toEqual([]);
    restored.dispose();
    await replay.dispose();
  });

  it("restores an incomplete CSI parser prefix without leaking OSC payloads into the snapshot", async () => {
    const replay = new TerminalReplay(40, 4);
    replay.append("prefix\x1b[3");
    const snapshot = await replay.snapshot();
    expect(snapshot.pendingEscape).toBe("\x1b[3");
    const restored = new Terminal({ cols: 40, rows: 4, allowProposedApi: true });
    await new Promise<void>((resolve) => restored.write(snapshot.data + snapshot.pendingEscape, resolve));
    replay.append("1mred");
    await new Promise<void>((resolve) => restored.write("1mred", resolve));
    expect(text(restored)).toBe("prefixred");
    replay.append("\x1b]52;c;PRIVATE");
    const partialOsc = await replay.snapshot();
    expect(partialOsc.pendingEscape).toBe("\x1b]");
    expect(partialOsc.data).not.toContain("PRIVATE");
    restored.dispose();
    await replay.dispose();
  });

  it("takes an atomic watermark before output appended while the snapshot waits", async () => {
    const replay = new TerminalReplay(80, 4);
    replay.append("before", 10);
    const first = replay.snapshot();
    replay.append("after", 20);
    expect(await first).toMatchObject({ seq: 1, data: "before", timestamp: 10 });
    expect(await replay.snapshot()).toMatchObject({ seq: 2, data: "beforeafter", timestamp: 20 });
    expect(replay.read(1)).toMatchObject({ frames: [{ seq: 2, timestamp: 20, data: "after" }], nextSeq: 2, hasMore: false });
    await replay.dispose();
  });

  it("bounds raw reads, reports evicted cursors and always makes progress", async () => {
    const replay = new TerminalReplay(80, 4);
    replay.append("x".repeat(300 * 1024), 1);
    expect(replay.read(0, 8)).toEqual({ frames: [], nextSeq: 1, truncated: true, hasMore: false });
    replay.append("123456789", 2);
    expect(replay.read(1, 8)).toEqual({ frames: [], nextSeq: 2, truncated: true, hasMore: false });
    expect(() => replay.read(999)).toThrow("Invalid terminal cursor");
    expect(Buffer.byteLength((await replay.snapshot()).data)).toBeLessThanOrEqual(TERMINAL_SNAPSHOT_LIMIT);
    await replay.dispose();
  });

  it("normalizes progress updates and distinguishes screen text from event deltas", async () => {
    const replay = new TerminalReplay(80, 4);
    replay.append("step 1\rstep 2\r\n\x1b[32mDone\x1b[0m", 42);
    expect(await replay.readPlain()).toEqual({ data: "step 2\nDone", seq: 1, timestamp: 42, truncated: false });
    expect(replay.read().frames[0]?.data).toContain("\x1b[32m");
    await replay.dispose();
  });

  it("does not mark an untruncated plain screen as truncated when it starts with a lone low surrogate", async () => {
    const replay = new TerminalReplay(80, 4);
    vi.spyOn(replay as unknown as { plainText: () => string }, "plainText").mockReturnValue("\uDC00hello");
    const plain = await replay.readPlain();
    expect(plain.data).toBe("\uDC00hello");
    expect(plain.truncated).toBe(false);
    await replay.dispose();
  });
});

// Operation budget for attach. A thread view remount attaches every pane of
// every thread at once, and each attach asks main for a snapshot. Serializing
// a 2,000-line scrollback costs main 10-25 ms, so an idle pane must not pay it
// again. `serializeCalls` counts SerializeAddon passes.
describe("TerminalReplay snapshot budget", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("serializes an idle terminal once across repeated attaches", async () => {
    const serializeCalls = vi.spyOn(SerializeAddon.prototype, "serialize");
    const replay = new TerminalReplay(80, 6);
    for (let line = 0; line < 40; line += 1) {
      replay.append(`\x1b[90m12:00:${String(line).padStart(2, "0")}\x1b[0m \x1b[32mINFO\x1b[0m request ${line} ok\r\n`, line + 1);
    }

    // Three remounts of an idle pane.
    const attaches = [await replay.snapshot(), await replay.snapshot(), await replay.snapshot()];
    expect(serializeCalls).toHaveBeenCalledTimes(1);
    expect(attaches[1]).toEqual(attaches[0]);
    expect(attaches[2]).toEqual(attaches[0]);
    // Each caller gets its own object.
    attaches[0]!.data = "changed by a caller";
    expect((await replay.snapshot()).data).toContain("request 39 ok");
    expect(serializeCalls).toHaveBeenCalledTimes(1);

    // New output changes the screen.
    replay.append("request 40 ok\r\n", 100);
    const afterOutput = await replay.snapshot();
    expect(afterOutput).toMatchObject({ seq: 41, timestamp: 100 });
    expect(afterOutput.data).toContain("request 40 ok");
    expect(serializeCalls).toHaveBeenCalledTimes(2);

    // A resize to the same grid changes nothing; a new grid does.
    replay.resize(80, 6);
    await replay.snapshot();
    expect(serializeCalls).toHaveBeenCalledTimes(2);
    replay.resize(100, 6);
    expect(await replay.snapshot()).toMatchObject({ cols: 100, rows: 6 });
    expect(serializeCalls).toHaveBeenCalledTimes(3);
    await replay.dispose();
  });

  it("keeps parsing output after a snapshot fails", async () => {
    vi.spyOn(SerializeAddon.prototype, "serialize").mockImplementationOnce(() => {
      throw new Error("serialize failed");
    });
    const replay = new TerminalReplay(80, 4);
    replay.append("before\r\n", 1);
    await expect(replay.snapshot()).rejects.toThrow("serialize failed");

    replay.append("after", 2);
    const snapshot = await replay.snapshot();
    expect(snapshot).toMatchObject({ seq: 2, timestamp: 2 });
    expect(snapshot.data).toContain("after");
    expect(await replay.readPlain()).toMatchObject({ data: "before\nafter", seq: 2 });
    await replay.dispose();
  });
});

describe("TerminalHistoryStore", () => {
  async function setup() {
    const root = await mkdtemp(path.join(os.tmpdir(), "terminal-history-"));
    roots.push(root);
    const directory = path.join(root, "history");
    return { directory, store: new TerminalHistoryStore(directory) };
  }
  function record(id = "../untrusted-id"): TerminalHistoryRecord {
    return { version: 1, savedAt: Date.now(), summary: {
      sessionId: id, threadKey: "codex:one", cwd: "/work", shell: "/bin/sh", createdAt: 1,
      panelHidden: true, name: "Build", status: "restored",
    }, snapshot: { data: "safe", seq: 3, timestamp: 4, cols: 80, rows: 24, truncated: false } };
  }
  it("does not materialize a missing profile when reading history during onboarding", async () => {
    const { directory } = await setup();
    const profile = path.join(directory, "profiles", "default");
    const history = path.join(profile, "state", "terminal-history", "local");
    const store = new TerminalHistoryStore(history);
    expect(await store.load()).toEqual([]);
    await expect(stat(profile)).rejects.toMatchObject({ code: "ENOENT" });
    await store.save(record());
    expect(await store.load()).toHaveLength(1);
  });
  it("round trips bounded metadata in private atomic files and removes only the named record", async () => {
    const { directory, store } = await setup();
    await store.save(record());
    await store.save(record("second"));
    const files = await readdir(directory);
    expect(files).toHaveLength(2);
    expect(files.every((file) => /^[a-f0-9]{64}\.json$/.test(file))).toBe(true);
    if (process.platform !== "win32") expect((await stat(path.join(directory, files[0]!))).mode & 0o777).toBe(0o600);
    expect(await new TerminalHistoryStore(directory).load()).toHaveLength(2);
    await store.remove("../untrusted-id");
    expect((await store.load()).map((item) => item.summary.sessionId)).toEqual(["second"]);
  });
  it("does not present another live profile instance's checkpoint as a restored process", async () => {
    const { directory } = await setup();
    const runtime = { instanceId: "runtime-one", processId: 42, startedAt: 100 };
    await new TerminalHistoryStore(directory, { runtime }).save(record());
    const live = new TerminalHistoryStore(directory, { isRuntimeLive: (identity) => identity.instanceId === "runtime-one" });
    expect(await live.load()).toEqual([]);
    const restarted = new TerminalHistoryStore(directory, { isRuntimeLive: () => false });
    expect(await restarted.load()).toHaveLength(1);
  });

  it("rejects invalid/oversized snapshots and limits retention while running", async () => {
    const { directory, store } = await setup();
    for (let i = 0; i < 66; i++) await store.save(record(String(i)));
    expect(await readdir(directory)).toHaveLength(64);
    await writeFile(path.join(directory, `${"a".repeat(64)}.json`), JSON.stringify({ ...record(), snapshot: { data: "bad" } }));
    expect(await store.load()).toHaveLength(64);
    await expect(store.save({ ...record(), snapshot: { ...record().snapshot, data: "x".repeat(2 * 1024 * 1024) } })).rejects.toThrow("byte budget");
  });
});
