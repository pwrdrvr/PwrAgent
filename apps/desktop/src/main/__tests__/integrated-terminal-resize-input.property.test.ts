import os from "node:os";
import type { WebContents } from "electron";
import fc from "fast-check";
import type { IPty } from "node-pty";
import { afterEach, expect, it, vi } from "vitest";
import { IntegratedTerminalService } from "../terminal/integrated-terminal-service";
import { PTY_RESIZE_INTERVAL_MS } from "../terminal/pty-resize";
import { dstRunCount } from "./helpers/dst-kit";

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({
    resolveIntegratedTerminalWindowsShell: () => "auto",
    resolveIntegratedTerminalCommands: () => [],
    resolveTerminalSpawnEnvAsync: async () => ({ SHELL: "/bin/sh" }),
  }),
}));
vi.mock("../claude/claude-executable", () => ({
  resolveClaudeExecutable: async () => undefined,
}));
vi.mock("../claude/claude-bundled-executable", () => ({
  resolveBundledClaudeExecutable: async () => undefined,
}));

// The rule: input reaches the shell at the size the owner last gave the PTY,
// whatever size the shell wrote back since, and that size is never one the
// viewer replaced more than a pacing interval ago. Input does not hurry a
// paced resize: see `IntegratedTerminalService.write`.

type Size = { cols: number; rows: number };
const SPAWNED: Size = { cols: 80, rows: 25 };

afterEach(() => {
  vi.useRealTimers();
});

/**
 * A PTY that records the kernel's grid at each write. `read` and `writeBack`
 * are the shell's side: GNU readline reads the size and sets it again before
 * each line it reads, and a resize that lands in between is undone.
 */
class SizedPty {
  readonly pid = 123;
  size: Size = SPAWNED;
  /** The size the owner last set, which the shell cannot change. */
  owned: Size = SPAWNED;
  resizes: Size[] = [];
  writes: { size: Size; owned: Size }[] = [];
  private seen?: Size;
  private exit?: (event: { exitCode: number }) => void;
  read() { this.seen = this.size; }
  writeBack() {
    if (this.seen) this.size = this.seen;
    this.seen = undefined;
  }
  write() { this.writes.push({ size: this.size, owned: this.owned }); }
  resize(cols: number, rows: number) {
    this.size = this.owned = { cols, rows };
    this.resizes.push(this.size);
  }
  kill() { this.exit?.({ exitCode: 0 }); }
  onData() { return { dispose() {} }; }
  onExit(listener: (event: { exitCode: number }) => void) {
    this.exit = listener;
    return { dispose() {} };
  }
}

async function fixture(platform: NodeJS.Platform = "linux") {
  const pty = new SizedPty();
  const service = new IntegratedTerminalService({
    loadNodePty: async () => ({ spawn: () => pty as unknown as IPty }),
    platform,
  });
  const { sessionId } = await service.createOrAttach(
    { threadKey: "codex:resize-input", cwd: os.tmpdir(), ...SPAWNED },
    { isDestroyed: () => false, once() {}, send() {} } as unknown as WebContents,
  );
  vi.useFakeTimers();
  return {
    pty,
    resize: (size: Size) => service.resize({ sessionId, ...size }),
    input: () => service.write({ sessionId, data: "a" }),
    dispose: async () => {
      vi.useRealTimers();
      pty.kill();
      await service.dispose();
    },
  };
}

type Step = { kind: "resize"; size: Size; raced: boolean } | { kind: "input" } | { kind: "wait"; ms: number }
  | { kind: "shell"; action: "read" | "writeBack" };

it("writes local input at the size the owner last applied", async () => {
  const size = fc.record({ cols: fc.integer({ min: 2, max: 200 }), rows: fc.integer({ min: 2, max: 200 }) });
  const step: fc.Arbitrary<Step> = fc.oneof(
    // A raced resize lands between the shell's read and its write-back.
    fc.record({ size, raced: fc.boolean() }).map(next => ({ kind: "resize" as const, ...next })),
    fc.constant({ kind: "input" as const }),
    fc.integer({ min: 0, max: PTY_RESIZE_INTERVAL_MS * 2 }).map(ms => ({ kind: "wait" as const, ms })),
    fc.constantFrom("read" as const, "writeBack" as const).map(action => ({ kind: "shell" as const, action })),
  );
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 12 }), async steps => {
    const { pty, resize, input, dispose } = await fixture();
    try {
      let now = 0;
      const requested: { at: number; size: Size }[] = [{ at: Number.NEGATIVE_INFINITY, size: SPAWNED }];
      for (const next of steps) {
        if (next.kind === "resize") {
          if (next.raced) pty.read();
          resize(next.size);
          if (next.raced) pty.writeBack();
          requested.push({ at: now, size: next.size });
        } else if (next.kind === "input") {
          input();
          const written = pty.writes.at(-1)!;
          expect(written.size).toEqual(written.owned);
          // Pacing may hold back only sizes requested within one interval.
          const due = requested.findLastIndex(({ at }) => at <= now - PTY_RESIZE_INTERVAL_MS);
          expect(requested.slice(due).map(request => request.size)).toContainEqual(written.size);
        } else if (next.kind === "shell") {
          pty[next.action]();
        } else {
          vi.advanceTimersByTime(next.ms);
          now += next.ms;
        }
      }
    } finally {
      await dispose();
    }
  }), { numRuns: dstRunCount(60) });
});

it("restores a size the shell wrote back before the input that follows it", async () => {
  const { pty, resize, input, dispose } = await fixture();
  pty.read();
  resize({ cols: 71, rows: 19 });
  pty.writeBack();
  input();
  expect(pty.writes.map(write => write.size)).toEqual([{ cols: 71, rows: 19 }]);
  await dispose();
});

it("keeps a resize paced when input arrives during a window drag", async () => {
  const { pty, resize, input, dispose } = await fixture();
  resize({ cols: 90, rows: 30 });
  for (let cols = 91; cols <= 100; cols += 1) {
    resize({ cols, rows: 30 });
    input();
  }
  // Setting the size it already has raises no SIGWINCH, so only a change counts.
  expect(pty.resizes.every(size => size.cols === 90)).toBe(true);
  vi.advanceTimersByTime(PTY_RESIZE_INTERVAL_MS);
  expect(pty.size).toEqual({ cols: 100, rows: 30 });
  await dispose();
});

it("still writes input when setting the size again fails", async () => {
  const { pty, input, dispose } = await fixture();
  pty.resize = () => { throw new Error("ioctl(2) failed, EBADF"); };
  expect(input).not.toThrow();
  expect(pty.writes).toHaveLength(1);
  await dispose();
});

it("does not set the size again on Windows, where ConPTY owns it", async () => {
  const { pty, resize, input, dispose } = await fixture("win32");
  resize({ cols: 71, rows: 19 });
  input();
  expect(pty.resizes).toEqual([{ cols: 71, rows: 19 }]);
  await dispose();
});
