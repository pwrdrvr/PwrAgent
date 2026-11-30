import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/headless";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { restoredHistoryPrelude, TerminalReplay, TERMINAL_SNAPSHOT_LIMIT } from "../terminal/terminal-replay";
import { TerminalHistoryStore, type TerminalHistoryRecord } from "../terminal/terminal-history-store";

type InternalTerminalCore = {
  buffer: { scrollTop: number; scrollBottom: number };
  coreService: { decPrivateModes: { origin: boolean } };
  _inputHandler: {
    _curAttrData: {
      fg: number;
      bg: number;
      extended: { urlId: number };
    };
  };
  _oscLinkService: {
    getLinkData(linkId: number): { id?: string; uri: string } | undefined;
  };
};

type InternalCell = {
  getChars(): string;
  getWidth(): number;
  fg: number;
  bg: number;
  extended?: { urlId: number };
};

function createUnicodeTerminal(cols: number, rows: number): Terminal {
  const terminal = new Terminal({ cols, rows, allowProposedApi: true });
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = "11";
  return terminal;
}

function terminalCore(terminal: Terminal): InternalTerminalCore {
  return (terminal as unknown as { _core: InternalTerminalCore })._core;
}

function viewportOsc8Links(terminal: Terminal): Array<{ row: number; col: number; text: string; uri: string; id?: string }> {
  const core = terminalCore(terminal);
  const buffer = terminal.buffer.active;
  const cell = buffer.getNullCell() as unknown as InternalCell;
  const links: Array<{ row: number; col: number; text: string; uri: string; id?: string }> = [];
  for (let row = 0; row < terminal.rows; row += 1) {
    const line = buffer.getLine(buffer.baseY + row);
    if (!line) continue;
    let col = 0;
    while (col < terminal.cols) {
      line.getCell(col, cell as never);
      const urlId = cell.extended?.urlId ?? 0;
      const width = Math.max(1, cell.getWidth());
      if (urlId === 0) {
        col += width;
        continue;
      }
      const data = core._oscLinkService.getLinkData(urlId);
      const startCol = col;
      let spanText = "";
      while (col < terminal.cols) {
        line.getCell(col, cell as never);
        if ((cell.extended?.urlId ?? 0) !== urlId) break;
        const w = cell.getWidth();
        if (w > 0) spanText += cell.getChars() || " ";
        col += Math.max(1, w);
      }
      if (data) links.push({ row, col: startCol, text: spanText, uri: data.uri, id: data.id });
    }
  }
  return links;
}

function activePenLink(terminal: Terminal): { uri: string; id?: string } | undefined {
  const core = terminalCore(terminal);
  const curAttr = core._inputHandler._curAttrData;
  if ((curAttr.bg & (1 << 28)) === 0) return undefined;
  const urlId = curAttr.extended.urlId;
  if (!urlId) return undefined;
  return core._oscLinkService.getLinkData(urlId);
}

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

  it("preserves cursor position, active pen state, and OSC-8 links across snapshot restore", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          top: fc.integer({ min: 1, max: 3 }),
          bottom: fc.integer({ min: 5, max: 8 }),
          origin: fc.boolean(),
          rowOffset: fc.integer({ min: 1, max: 3 }),
          col: fc.integer({ min: 1, max: 18 }),
          fg: fc.constantFrom("31", "32", "38;5;208", "38;2;12;34;56"),
          bold: fc.boolean(),
          linkText: fc.constantFrom("docs", "file.ts", "PR #12"),
          linkId: fc.constantFrom("", "lnk1", "row-a"),
          keepLinkOpen: fc.boolean(),
        }),
        async (sample) => {
          const cols = 48;
          const rows = 8;
          const uri = `https://example.com/${sample.linkText.replace(/[^a-z0-9]/gi, "")}`;
          const openLink = `\x1b]8;${sample.linkId ? `id=${sample.linkId}` : ""};${uri}\x07`;
          const sgr = `\x1b[${sample.bold ? "1;" : ""}${sample.fg}m`;
          const payload = [
            `\x1b[${sample.top};${sample.bottom}r`,
            sample.origin ? "\x1b[?6h" : "",
            `\x1b[${sample.rowOffset};${sample.col}H`,
            sgr,
            openLink,
            sample.linkText,
            sample.keepLinkOpen ? "" : "\x1b]8;;\x07",
          ].join("");

          const replay = new TerminalReplay(cols, rows);
          const oracle = createUnicodeTerminal(cols, rows);
          const restored = createUnicodeTerminal(cols, rows);
          try {
            replay.append(payload, 1);
            const snapshot = await replay.snapshot();
            expect(Buffer.byteLength(snapshot.data)).toBeLessThanOrEqual(TERMINAL_SNAPSHOT_LIMIT);

            await new Promise<void>((resolve) => oracle.write(payload, resolve));
            await new Promise<void>((resolve) => restored.write(snapshot.data, resolve));

            expect(text(restored)).toBe(text(oracle));
            expect(restored.buffer.active.cursorX).toBe(oracle.buffer.active.cursorX);
            expect(restored.buffer.active.cursorY).toBe(oracle.buffer.active.cursorY);
            expect(terminalCore(restored).buffer.scrollTop).toBe(terminalCore(oracle).buffer.scrollTop);
            expect(terminalCore(restored).buffer.scrollBottom).toBe(terminalCore(oracle).buffer.scrollBottom);
            expect(terminalCore(restored).coreService.decPrivateModes.origin)
              .toBe(terminalCore(oracle).coreService.decPrivateModes.origin);
            expect(viewportOsc8Links(restored)).toEqual(viewportOsc8Links(oracle));
            expect(activePenLink(restored)).toEqual(activePenLink(oracle));
            expect(terminalCore(restored)._inputHandler._curAttrData.fg)
              .toBe(terminalCore(oracle)._inputHandler._curAttrData.fg);
            expect(terminalCore(restored)._inputHandler._curAttrData.bg)
              .toBe(terminalCore(oracle)._inputHandler._curAttrData.bg);
          } finally {
            oracle.dispose();
            restored.dispose();
            await replay.dispose();
          }
        },
      ),
      { numRuns: 24 },
    );
  });

  it("restores multi-line history without overwriting lines and closes dangling OSC-8 and scroll regions", async () => {
    const saved = new TerminalReplay(48, 8);
    saved.append("line 1\r\nline 2\r\n\x1b[2;6r\x1b[4;1Hline 4 \x1b]8;;https://example.com/open\x07open-link");
    const snapshot = await saved.snapshot();
    await saved.dispose();

    const restored = createUnicodeTerminal(48, 8);
    try {
      await new Promise<void>((resolve) => restored.write(`${restoredHistoryPrelude(snapshot)}$ `, resolve));
      const output = text(restored);
      expect(output).toContain("line 1");
      expect(output).toContain("line 2");
      expect(output).toContain("line 4 open-link");
      expect(output).toContain("restored history");
      expect(output).toContain("$");
      expect(terminalCore(restored).buffer.scrollTop).toBe(0);
      expect(terminalCore(restored).buffer.scrollBottom).toBe(7);
      expect(terminalCore(restored).coreService.decPrivateModes.origin).toBe(false);
      expect(activePenLink(restored)).toBeUndefined();
    } finally {
      restored.dispose();
    }
  });

  it("uses Unicode 11 character widths in headless replay to match renderer width", async () => {
    const replay = new TerminalReplay(20, 4);
    replay.append(`${"😀".repeat(10)}X\r\n😀ok`, 1);
    const snapshot = await replay.snapshot();
    const restored = createUnicodeTerminal(20, 4);
    try {
      await new Promise<void>((resolve) => restored.write(snapshot.data, resolve));
      expect(restored.buffer.active.cursorY).toBe(2);
      expect(restored.buffer.active.cursorX).toBe(4);
      expect(text(restored)).toBe(`${"😀".repeat(10)}\nX\n😀ok`);
    } finally {
      restored.dispose();
      await replay.dispose();
    }
  });

  // Pinned MBT counterexamples from 500-run VT100/OSC-8/DECSTBM differential search.
  it("preserves pending-wrap cursor state and relative CUB cursor accuracy after a full-width row", async () => {
    const cases = [
      // DECSTBM + full-width row leaves cursorX === cols (pending wrap)
      "\x1b[1;4r12345678901234567890\x1b]8;;\x07",
      // Non-default SGR + full-width row causes SerializeAddon to emit CUF clamping to cols - 1
      "\x1b[38;2;10;20;30;48;5;200m12345678901234567890",
      // Full-width row + CUP + colon-subparameter SGR causes SerializeAddon CUB to land 1 column early
      "12345678901234567890\x1b[1;2H\x1b[4:3;58:5:196m",
    ];
    for (const payload of cases) {
      const replay = new TerminalReplay(20, 6);
      const oracle = createUnicodeTerminal(20, 6);
      const restored = createUnicodeTerminal(20, 6);
      try {
        replay.append(payload, 1);
        const snapshot = await replay.snapshot();
        await new Promise<void>((resolve) => oracle.write(payload, resolve));
        await new Promise<void>((resolve) => restored.write(snapshot.data, resolve));
        expect({
          payload,
          cursorX: restored.buffer.active.cursorX,
          cursorY: restored.buffer.active.cursorY,
        }).toEqual({
          payload,
          cursorX: oracle.buffer.active.cursorX,
          cursorY: oracle.buffer.active.cursorY,
        });
        await new Promise<void>((resolve) => oracle.write("Z", resolve));
        await new Promise<void>((resolve) => restored.write("Z", resolve));
        expect(text(restored)).toBe(text(oracle));
      } finally {
        oracle.dispose();
        restored.dispose();
        await replay.dispose();
      }
    }
  });

  it("does not resurrect stale OSC-8 links after DECRC or leak underline across alt-screen or wide wrap padding", async () => {
    const replay = new TerminalReplay(20, 6);
    const oracle = createUnicodeTerminal(20, 6);
    const restored = createUnicodeTerminal(20, 6);
    try {
      // Alt-screen with open OSC-8 link must not leak SGR underline onto alt-screen text.
      const altPayload = "\x1b[?1049habc\x1b]8;;https://example.com/a\x07\x1b[1;1H";
      replay.append(altPayload, 1);
      const altSnap = await replay.snapshot();
      await new Promise<void>((resolve) => oracle.write(altPayload, resolve));
      await new Promise<void>((resolve) => restored.write(altSnap.data, resolve));
      const restoredCell = restored.buffer.active.getNullCell() as unknown as InternalCell;
      restored.buffer.active.getLine(0)?.getCell(0, restoredCell as never);
      expect((restoredCell.fg & (1 << 28)) !== 0).toBe(false);

      // Wide glyph wrapping at right margin inside OSC-8 must not invent a trailing space.
      const wideReplay = new TerminalReplay(20, 6);
      const wideRestored = createUnicodeTerminal(20, 6);
      try {
        wideReplay.append("\x1b]8;;https://example.com/a\x07\x1b[1;16H✅ok✅ok", 1);
        const wideSnap = await wideReplay.snapshot();
        await new Promise<void>((resolve) => wideRestored.write(wideSnap.data, resolve));
        expect(wideRestored.buffer.active.getLine(0)?.translateToString(true)).toBe("               ✅ok");
      } finally {
        wideRestored.dispose();
        await wideReplay.dispose();
      }
    } finally {
      oracle.dispose();
      restored.dispose();
      await replay.dispose();
    }
  });

  it("preserves prior lines when restoredHistoryPrelude resets a scroll region that homed the cursor", async () => {
    const saved = new TerminalReplay(40, 8);
    saved.append("line-1\r\nline-2\x1b[2;5r", 1);
    const snapshot = await saved.snapshot();
    await saved.dispose();

    const resumed = createUnicodeTerminal(40, 8);
    try {
      await new Promise<void>((resolve) => resumed.write(`${restoredHistoryPrelude(snapshot)}PROMPT>`, resolve));
      const allLines = Array.from(
        { length: resumed.buffer.active.length },
        (_, idx) => resumed.buffer.active.getLine(idx)?.translateToString(true) ?? "",
      ).join("\n");
      expect(allLines).toContain("line-1");
      expect(allLines).toContain("line-2");
      expect(allLines).toContain("restored history");
      expect(allLines).toContain("PROMPT>");
    } finally {
      resumed.dispose();
    }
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
