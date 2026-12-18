import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { IntegratedTerminalSessionSummary, TerminalSnapshot } from "../../shared/integrated-terminal";
import {
  TERMINAL_OUTPUT_MAX_CHARS,
  TERMINAL_OUTPUT_MAX_FRAMES,
  TERMINAL_OUTPUT_TRUST_BOUNDARY,
  TerminalOutputReader,
  type TerminalOutputSource,
  type TerminalToolContext,
} from "../terminal/terminal-output-reader";
import { sanitizePlainTerminalText, TerminalReplay } from "../terminal/terminal-replay";

const THREAD_A: TerminalToolContext = { backend: "codex", threadId: "thread-prop-a" };
const THREAD_B: TerminalToolContext = { backend: "codex", threadId: "thread-prop-b" };

describe("Terminal output inspection properties", () => {
  it("sanitizePlainTerminalText always removes ESC, OSC, CSI, DCS, and unsafe C0/C1 controls", () => {
    const tokenArb = fc.oneof(
      fc.string({ minLength: 0, maxLength: 16 }),
      fc.constantFrom(
        "\x1b[31mred\x1b[0m",
        "\x1b[2J\x1b[H",
        "\x1b]0;spoofed title\x07",
        "\x1b]8;;https://evil.invalid\x1b\\link\x1b]8;;\x1b\\",
        "\x1bP1+r544e\x1b\\",
        "\x1b_application\x1b\\",
        "\x1b^privacy\x1b\\",
        "\x1bXstart\x1b\\",
        "\x00\x01\x07\x08\x0b\x0c\x1b\x7f\x80\x8f\x9b31m\x9f",
        "safe\ttext\nnext line 🚀",
      ),
    );

    fc.assert(
      fc.property(
        fc.array(tokenArb, { minLength: 1, maxLength: 20, size: "max" }),
        (parts) => {
          const sanitized = sanitizePlainTerminalText(parts.join(""));
          expect(sanitized).not.toContain("\x1b");
          expect(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f]/.test(sanitized)).toBe(false);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("raw pagination strictly respects 128-frame and maxChars caps, advances monotonically, and labels output untrusted", async () => {
    const chunkArb = fc.oneof(
      fc.constantFrom("a", "hi\n", "\x1b[32mok\x1b[0m\n", "🚀"),
      fc.string({ minLength: 1, maxLength: 32 }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(chunkArb, { minLength: 1, maxLength: 160, size: "max" }),
        fc.integer({ min: 4, max: 64 }),
        async (chunks, maxChars) => {
          const replay = new TerminalReplay(80, 24);
          for (const chunk of chunks) {
            replay.append(chunk);
          }
          const summary: IntegratedTerminalSessionSummary = {
            sessionId: "term-prop-raw",
            threadKey: "codex:thread-prop-a",
            cwd: "/workspace",
            shell: "/bin/sh",
            createdAt: 1_700_000_000_000,
            panelHidden: false,
            status: "running",
          };
          const source: TerminalOutputSource = {
            ownerInstanceId: () => "inst-prop",
            list: async (ctx) =>
              `${ctx.backend}:${ctx.threadId}` === summary.threadKey ? [summary] : [],
            replay: (ctx, id) =>
              `${ctx.backend}:${ctx.threadId}` === summary.threadKey && id === summary.sessionId
                ? replay
                : undefined,
            snapshot: async () => undefined,
          };
          const reader = new TerminalOutputReader(source);

          try {
            let cursor: string | undefined;
            let lastSeq = 0;
            let pages = 0;
            while (pages < 40) {
              pages += 1;
              const page = await reader.read(THREAD_A, {
                ownerInstanceId: "inst-prop",
                terminalId: "term-prop-raw",
                format: "raw",
                cursor,
                maxChars,
              });
              expect(page.kind).toBe("event_delta");
              expect(page.untrusted).toBe(true);
              expect(page.trustBoundary).toBe(TERMINAL_OUTPUT_TRUST_BOUNDARY);
              if (page.kind !== "event_delta" || !page.available) {
                throw new Error("Expected available event_delta");
              }
              expect(page.frames.length).toBeLessThanOrEqual(TERMINAL_OUTPUT_MAX_FRAMES);
              const totalChars = page.frames.reduce((sum, frame) => sum + frame.data.length, 0);
              expect(totalChars).toBeLessThanOrEqual(maxChars);
              if (page.hasMore) {
                expect(page.nextSeq).toBeGreaterThan(lastSeq);
                lastSeq = page.nextSeq;
                cursor = page.nextCursor ?? undefined;
              } else {
                break;
              }
            }
          } finally {
            await replay.dispose();
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 8) },
    );
  });

  it("rejects arbitrary forged or tampered cursor strings across both plain and raw formats", async () => {
    const replay = new TerminalReplay(80, 24);
    replay.append("hello world\r\n");
    const summary: IntegratedTerminalSessionSummary = {
      sessionId: "term-cursor-prop",
      threadKey: "codex:thread-prop-a",
      cwd: "/workspace",
      shell: "/bin/sh",
      createdAt: 1_700_000_000_000,
      panelHidden: false,
      status: "running",
    };
    const source: TerminalOutputSource = {
      ownerInstanceId: () => "inst-prop",
      list: async (ctx) =>
        `${ctx.backend}:${ctx.threadId}` === summary.threadKey ? [summary] : [],
      replay: (ctx, id) =>
        `${ctx.backend}:${ctx.threadId}` === summary.threadKey && id === summary.sessionId
          ? replay
          : undefined,
      snapshot: async () => undefined,
    };
    const reader = new TerminalOutputReader(source);

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.string({ minLength: 1, maxLength: 200 }),
          fc.constantFrom<"plain" | "raw">("plain", "raw"),
          async (forgedCursor, format) => {
            await expect(
              reader.read(THREAD_A, {
                ownerInstanceId: "inst-prop",
                terminalId: "term-cursor-prop",
                format,
                cursor: forgedCursor,
              }),
            ).rejects.toThrow(/Invalid terminal cursor/i);
          },
        ),
        { numRuns: 30 },
      );
    } finally {
      await replay.dispose();
    }
  });

  it("paginates 1,024 small raw frames in O(n) total frame copies instead of O(n^2/128)", async () => {
    const replay = new TerminalReplay(80, 24);
    for (let i = 0; i < 1024; i += 1) {
      replay.append("x\n");
    }
    let replayFramesAllocated = 0;
    const origRead = replay.read.bind(replay);
    replay.read = ((afterSeq?: number, maxChars?: number, maxFrames?: number) => {
      const res = origRead(afterSeq, maxChars, maxFrames);
      replayFramesAllocated += res.frames.length;
      return res;
    }) as TerminalReplay["read"];

    const summary: IntegratedTerminalSessionSummary = {
      sessionId: "term-linear",
      threadKey: "codex:thread-prop-a",
      cwd: "/workspace",
      shell: "/bin/sh",
      createdAt: 1_700_000_000_000,
      panelHidden: false,
      status: "running",
    };
    const reader = new TerminalOutputReader({
      ownerInstanceId: () => "inst-prop",
      list: async (ctx) => (`${ctx.backend}:${ctx.threadId}` === summary.threadKey ? [summary] : []),
      replay: (ctx, id) =>
        `${ctx.backend}:${ctx.threadId}` === summary.threadKey && id === summary.sessionId
          ? replay
          : undefined,
      snapshot: async () => undefined,
    });

    let cursor: string | undefined;
    let totalReturned = 0;
    let pages = 0;
    while (pages < 20) {
      pages += 1;
      const page = await reader.read(THREAD_A, {
        ownerInstanceId: "inst-prop",
        terminalId: "term-linear",
        format: "raw",
        cursor,
        maxChars: TERMINAL_OUTPUT_MAX_CHARS,
      });
      if (page.kind !== "event_delta" || !page.available) {
        throw new Error("Expected available event_delta");
      }
      totalReturned += page.frames.length;
      if (!page.hasMore) break;
      cursor = page.nextCursor ?? undefined;
    }
    // Linear bound: 1,024 frames returned across 8 pages with zero wasted over-copies.
    expect(pages).toBe(8);
    expect(totalReturned).toBe(1024);
    expect(replayFramesAllocated).toBe(1024);
  });

  it("preserves eviction and cursor invariants across lifecycle transitions (append, raw/plain read, exit, restart, close, cross-thread)", async () => {
    type Op =
      | { kind: "append"; text: string }
      | { kind: "readRaw"; useCursor: boolean; maxChars: number }
      | { kind: "readPlain"; useCursor: boolean; maxChars: number }
      | { kind: "exit" }
      | { kind: "restart" }
      | { kind: "close" }
      | { kind: "crossThreadRead" };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("append" as const),
        text: fc.constantFrom("ok\r\n", "\x1b[31merr\x1b[0m\r\n", "\x1b]0;title\x07hi\r\n", "🚀\r\n", "A".repeat(40)),
      }),
      fc.record({
        kind: fc.constant("readRaw" as const),
        useCursor: fc.boolean(),
        maxChars: fc.constantFrom(16, 64, 1024),
      }),
      fc.record({
        kind: fc.constant("readPlain" as const),
        useCursor: fc.boolean(),
        maxChars: fc.constantFrom(1, 8, 64),
      }),
      fc.constant({ kind: "exit" as const }),
      fc.constant({ kind: "restart" as const }),
      fc.constant({ kind: "close" as const }),
      fc.constant({ kind: "crossThreadRead" as const }),
    );

    const runScenario = async (ops: Op[]) => {
      let state: "running" | "exited" | "closed" = "running";
      let replay: TerminalReplay | undefined = new TerminalReplay(80, 24);
      let savedSnapshot: TerminalSnapshot | undefined;
      let generation = replay.generation;
      let createdAt = 1_700_000_000_000;
      let rawCursor: { token: string; generation: string } | undefined;
      let plainCursor: { token: string; createdAt: number } | undefined;

      const reader = new TerminalOutputReader({
        ownerInstanceId: () => "inst-mbt",
        list: async (ctx) => {
          if (state === "closed" || `${ctx.backend}:${ctx.threadId}` !== "codex:thread-prop-a") {
            return [];
          }
          return [{
            sessionId: "term-mbt",
            threadKey: "codex:thread-prop-a",
            cwd: "/workspace",
            shell: "/bin/sh",
            createdAt,
            panelHidden: false,
            status: state,
          }];
        },
        replay: (ctx, id) =>
          state === "running" && `${ctx.backend}:${ctx.threadId}` === "codex:thread-prop-a" && id === "term-mbt"
            ? replay
            : undefined,
        snapshot: async (ctx, id) =>
          state !== "closed" && `${ctx.backend}:${ctx.threadId}` === "codex:thread-prop-a" && id === "term-mbt"
            ? savedSnapshot
            : undefined,
      });

      try {
        for (const op of ops) {
          if (op.kind === "append") {
            if (state !== "running" || !replay) continue;
            replay.append(op.text);
          } else if (op.kind === "exit") {
            if (state !== "running" || !replay) continue;
            savedSnapshot = await replay.snapshot();
            await replay.dispose();
            replay = undefined;
            state = "exited";
          } else if (op.kind === "restart") {
            if (state === "closed") continue;
            if (replay) await replay.dispose();
            replay = new TerminalReplay(80, 24);
            generation = replay.generation;
            createdAt += 1;
            savedSnapshot = undefined;
            state = "running";
          } else if (op.kind === "close") {
            if (replay) await replay.dispose();
            replay = undefined;
            savedSnapshot = undefined;
            state = "closed";
          } else if (op.kind === "crossThreadRead") {
            await expect(
              reader.read(THREAD_B, { ownerInstanceId: "inst-mbt", terminalId: "term-mbt" }),
            ).rejects.toThrow(/not found/i);
          } else if (op.kind === "readRaw") {
            const cursor = op.useCursor ? rawCursor?.token : undefined;
            const staleScope = Boolean(cursor && state !== "closed" && rawCursor && rawCursor.generation !== generation);
            if (state === "closed") {
              await expect(
                reader.read(THREAD_A, { ownerInstanceId: "inst-mbt", terminalId: "term-mbt", format: "raw", cursor, maxChars: op.maxChars }),
              ).rejects.toThrow(/not found/i);
            } else if (state === "exited") {
              if (cursor && rawCursor && rawCursor.generation !== generation) {
                await expect(
                  reader.read(THREAD_A, { ownerInstanceId: "inst-mbt", terminalId: "term-mbt", format: "raw", cursor, maxChars: op.maxChars }),
                ).rejects.toThrow(/Invalid terminal cursor/i);
              } else {
                const res = await reader.read(THREAD_A, { ownerInstanceId: "inst-mbt", terminalId: "term-mbt", format: "raw", cursor, maxChars: op.maxChars });
                expect(res.kind).toBe("event_delta");
                expect(res.available).toBe(false);
              }
            } else if (staleScope) {
              await expect(
                reader.read(THREAD_A, { ownerInstanceId: "inst-mbt", terminalId: "term-mbt", format: "raw", cursor, maxChars: op.maxChars }),
              ).rejects.toThrow(/Invalid terminal cursor|previous replay generation/i);
            } else {
              const res = await reader.read(THREAD_A, { ownerInstanceId: "inst-mbt", terminalId: "term-mbt", format: "raw", cursor, maxChars: op.maxChars });
              expect(res.kind).toBe("event_delta");
              expect(res.untrusted).toBe(true);
              if (res.kind === "event_delta" && res.available && res.nextCursor) {
                rawCursor = { token: res.nextCursor, generation };
              }
            }
          } else if (op.kind === "readPlain") {
            const cursor = op.useCursor ? plainCursor?.token : undefined;
            const staleScope = Boolean(cursor && plainCursor && plainCursor.createdAt !== createdAt);
            if (state === "closed") {
              await expect(
                reader.read(THREAD_A, { ownerInstanceId: "inst-mbt", terminalId: "term-mbt", format: "plain", cursor, maxChars: op.maxChars }),
              ).rejects.toThrow(/not found/i);
            } else if (staleScope) {
              await expect(
                reader.read(THREAD_A, { ownerInstanceId: "inst-mbt", terminalId: "term-mbt", format: "plain", cursor, maxChars: op.maxChars }),
              ).rejects.toThrow(/Invalid terminal cursor/i);
            } else {
              const res = await reader.read(THREAD_A, { ownerInstanceId: "inst-mbt", terminalId: "term-mbt", format: "plain", cursor, maxChars: op.maxChars });
              expect(res.kind).toBe("screen_snapshot");
              expect(res.untrusted).toBe(true);
              if (res.kind === "screen_snapshot") {
                expect(res.data).not.toContain("\x1b");
                expect(res.screenSource).toBe(state === "running" ? "live_screen" : "restored_screen");
                plainCursor = res.nextCursor ? { token: res.nextCursor, createdAt } : undefined;
              }
            }
          }
        }
      } finally {
        if (replay) await replay.dispose();
      }
    };

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 16, size: "max" }), runScenario),
      { numRuns: Number(process.env.MBT_RUNS ?? 6) },
    );
  });
});
