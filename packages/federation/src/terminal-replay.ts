import { randomUUID } from "node:crypto";
import { TerminalControlTail } from "./terminal-control-tail";
import { appendTerminalFrameRestoreSequences } from "./terminal-frame-restore";
import headless from "@xterm/headless";
import serialize from "@xterm/addon-serialize";
import unicode11 from "@xterm/addon-unicode11";
import type { Terminal } from "@xterm/headless";
import type { TerminalSnapshot } from "./terminal-types";
import { clampTerminalColumns, clampTerminalRows } from "./pty-resize";

export const TERMINAL_SNAPSHOT_LIMIT = 512 * 1024;
const RAW_LIMIT = 256 * 1024;

export type TerminalOutputFrame = { seq: number; timestamp: number; data: string };

/**
 * What a resumed terminal's replay starts with: the saved screen, then a dim
 * divider, so the new shell's first prompt lands under the old history and
 * nobody mistakes the old output for the new shell's.
 */
const CSI_SCROLL_REGION_PATTERN = new RegExp("\\x1b\\[\\d+;\\d+r");

export function restoredHistoryPrelude(snapshot: { data: string }): string {
  // The serializer replays the saved program's state: an alternate screen
  // (vim, less), scroll regions, origin mode, open OSC-8 links, and terminal
  // modes such as mouse reporting. The new shell starts in a plain terminal,
  // so leave all of that without homing the cursor over restored lines.
  const leaveAltScreen = snapshot.data.includes("\x1b[?1049h") ? "\x1b[?1049l" : "";
  const hasOriginOrScrollRegion = snapshot.data.includes("\x1b[?6h")
    || CSI_SCROLL_REGION_PATTERN.test(snapshot.data);
  const resetRegionAndOrigin = hasOriginOrScrollRegion
    ? "\x1b[?6l\x1b[r\x1b[999;1H"
    : "\x1b7\x1b[r\x1b8";
  return `${snapshot.data}${leaveAltScreen}${resetRegionAndOrigin}${PLAIN_TERMINAL_MODES}\r\n`
    + "\x1b[2m── restored history · new shell ──\x1b[0m\r\n";
}

/** Attributes off, dangling OSC-8 closed, cursor shown, and every non-homing
 *  mode the serializer can restore returned to its default. */
const PLAIN_TERMINAL_MODES = "\x1b[0m\x1b]8;;\x07\x1b[?25h\x1b[?1l\x1b[?66l\x1b[?2004l\x1b[4l\x1b[?45l"
  + "\x1b[?1004l\x1b[?7h\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l";

/**
 * Strip any residual ANSI/OSC/CSI/DCS/APC/PM/SOS escape sequences and unsafe
 * C0/C1 control characters from rendered plain terminal text while preserving
 * printable text, tabs, and newlines.
 */
export function sanitizePlainTerminalText(text: string): string {
  return text
    // OSC sequences (BEL or ST terminated)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    // DCS, SOS, PM, APC sequences (ST terminated)
    .replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|$)/g, "")
    // CSI sequences
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    // 2-byte ESC sequences
    .replace(/\x1b[@-Z\\-_]/g, "")
    // Any remaining bare ESC
    .replace(/\x1b/g, "")
    // C0 controls except \t (0x09) and \n (0x0A), DEL (0x7F), and C1 (0x80-0x9F)
    .replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

/** Authoritative screen and bounded raw output, independent of renderer lifetime.
 * Never wire headless onData to a PTY: parsing output can generate replies. */
export class TerminalReplay {
  /** A resumed shell can reuse its terminal id, but starts a new raw sequence. */
  readonly generation = randomUUID();
  private readonly terminal: Terminal;
  private readonly serializer = new serialize.SerializeAddon();
  private queue: Promise<void> = Promise.resolve();
  private frames: TerminalOutputFrame[] = [];
  private framesHead = 0;
  private rawChars = 0;
  private parsedSeq = 0;
  private readonly controlTail = new TerminalControlTail();
  private parsedTail = "";
  private seq = 0;
  private updatedAt = 0;
  /** The last serialized screen, until a write or resize changes it. A thread
   *  view remount attaches every pane at once, and most panes are idle. */
  private serialized: TerminalSnapshot | undefined;
  pendingCharacters = 0;

  geometry() {
    return { cols: this.terminal.cols, rows: this.terminal.rows, seq: this.parsedSeq };
  }

  whenDrained(): Promise<void> { return this.queue; }

  constructor(cols: number, rows: number) {
    // These packages ship CommonJS. Default imports also work in the externalized
    // production ESM bundle; named imports only worked through Vitest's loader.
    this.terminal = new headless.Terminal({
      cols: clampTerminalColumns(cols),
      rows: clampTerminalRows(rows),
      scrollback: 2_000,
      allowProposedApi: true,
    });
    this.terminal.loadAddon(this.serializer);
    this.terminal.loadAddon(new unicode11.Unicode11Addon());
    this.terminal.unicode.activeVersion = "11";
  }

  append(data: string, timestamp = Date.now()): TerminalOutputFrame {
    const frame = { seq: ++this.seq, timestamp, data };
    const tail = this.controlTail.append(data);
    this.pendingCharacters += data.length;
    // Drop whole frames, never slice through ANSI or a surrogate pair.
    if (data.length <= RAW_LIMIT) {
      this.frames.push(frame);
      this.rawChars += data.length;
    } else {
      this.frames = [];
      this.framesHead = 0;
      this.rawChars = 0;
    }
    while (this.rawChars > RAW_LIMIT || this.frames.length - this.framesHead > 4096) {
      this.rawChars -= this.frames[this.framesHead++]!.data.length;
    }
    if (this.framesHead >= this.frames.length) {
      this.frames = [];
      this.framesHead = 0;
    } else if (this.framesHead >= 1024 && this.framesHead * 2 >= this.frames.length) {
      this.frames = this.frames.slice(this.framesHead);
      this.framesHead = 0;
    }
    this.queue = this.queue.then(() => new Promise<void>((resolve) => {
      this.terminal.write(data, () => {
        this.serialized = undefined;
        this.pendingCharacters -= data.length;
        this.parsedTail = tail;
        this.parsedSeq = frame.seq;
        this.updatedAt = timestamp;
        resolve();
      });
    }));
    return frame;
  }

  resize(cols: number, rows: number): void {
    this.queue = this.queue.then(() => {
      const { cols: beforeCols, rows: beforeRows } = this.terminal;
      this.terminal.resize(clampTerminalColumns(cols), clampTerminalRows(rows));
      if (this.terminal.cols !== beforeCols || this.terminal.rows !== beforeRows) this.serialized = undefined;
    });
  }

  snapshot(): Promise<TerminalSnapshot> {
    // Insert serialization into the same queue as parsing. Later writes must
    // not advance the screen past the watermark while serialization awaits.
    const result = this.queue.then(() => {
      // Serializing a full scrollback costs main 10-25 ms. Reuse it while the
      // screen is unchanged.
      this.serialized ??= this.serialize();
      return { ...this.serialized };
    });
    // A failed snapshot must not stop later output from being parsed.
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private serialize(): TerminalSnapshot {
    let scrollback = 2_000;
    let data = this.serializer.serialize({ scrollback });
    let bytes = Buffer.byteLength(data);
    while (bytes > TERMINAL_SNAPSHOT_LIMIT && scrollback > 0) {
      scrollback = Math.floor(scrollback / 2);
      data = this.serializer.serialize({ scrollback });
      bytes = Buffer.byteLength(data);
    }
    const truncated = scrollback < 2_000;
    if (bytes > TERMINAL_SNAPSHOT_LIMIT) {
      // A pathological screen with an SGR change per cell can exceed the
      // byte cap even without scrollback. Keep safe text, never cut ANSI.
      data = this.plainText().slice(-64 * 1024).replace(/\n/g, "\r\n");
    } else {
      data = appendTerminalFrameRestoreSequences(this.terminal, data, TERMINAL_SNAPSHOT_LIMIT);
    }
    return {
      data, pendingEscape: this.parsedTail || undefined, seq: this.parsedSeq, timestamp: this.updatedAt,
      cols: this.terminal.cols, rows: this.terminal.rows, truncated,
    };
  }

  /** Raw reads are event deltas. Plain reads are screen snapshots, not deltas. */
  read(afterSeq = 0, maxChars = 16_384, maxFrames = Number.POSITIVE_INFINITY): {
    frames: TerminalOutputFrame[]; nextSeq: number; truncated: boolean; hasMore: boolean;
  } {
    const limit = Math.max(1, Math.min(64 * 1024, Math.floor(maxChars) || 16_384));
    const frameLimit = Number.isFinite(maxFrames) ? Math.max(1, Math.floor(maxFrames)) : Number.POSITIVE_INFINITY;
    const frames: TerminalOutputFrame[] = [];
    let chars = 0;
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || afterSeq > this.seq) throw new Error("Invalid terminal cursor.");
    const firstFrame = this.frames[this.framesHead];
    const firstSeq = firstFrame?.seq ?? this.seq + 1;
    let nextSeq = Math.max(afterSeq, firstSeq - 1);
    let truncated = afterSeq < firstSeq - 1;
    // Retained frames have strictly consecutive seq numbers, so jump directly in O(1).
    const startIndex = firstFrame
      ? Math.max(this.framesHead, this.framesHead + (afterSeq - firstSeq + 1))
      : this.frames.length;
    for (let index = startIndex; index < this.frames.length; index++) {
      const frame = this.frames[index]!;
      if (frame.seq <= afterSeq) continue;
      if (frames.length >= frameLimit) break;
      if (chars + frame.data.length > limit) {
        if (frames.length) break;
        // Oversize frames explicitly report loss and advance, rather than
        // producing an unbounded tool result or a cursor that never progresses.
        truncated = true;
        nextSeq = frame.seq;
        break;
      }
      frames.push({ ...frame });
      chars += frame.data.length;
      nextSeq = frame.seq;
    }
    return { frames, nextSeq, truncated, hasMore: nextSeq < this.seq };
  }

  range(): { firstSeq: number; lastSeq: number; firstTimestamp: number | null; lastTimestamp: number | null } {
    const first = this.frames[this.framesHead];
    return {
      firstSeq: first?.seq ?? this.seq + 1,
      lastSeq: this.seq,
      firstTimestamp: first?.timestamp ?? null,
      lastTimestamp: this.frames.length > this.framesHead ? this.frames[this.frames.length - 1]!.timestamp : null,
    };
  }

  async readPlain(): Promise<{ data: string; seq: number; timestamp: number; truncated: boolean }> {
    const result = this.queue.then(() => {
      const text = sanitizePlainTerminalText(this.plainText());
      let start = Math.max(0, text.length - 64 * 1024);
      if (
        start > 0
        && /[\uDC00-\uDFFF]/.test(text[start] ?? "")
        && /[\uD800-\uDBFF]/.test(text[start - 1] ?? "")
      ) {
        start++;
      }
      return { data: text.slice(start), seq: this.parsedSeq, timestamp: this.updatedAt, truncated: start > 0 };
    });
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private plainText(): string {
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let index = 0; index < buffer.length; index++) {
      const line = buffer.getLine(index);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    return lines.join("\n").trimEnd();
  }

  async dispose(): Promise<void> {
    await this.queue;
    this.terminal.dispose();
  }
}
