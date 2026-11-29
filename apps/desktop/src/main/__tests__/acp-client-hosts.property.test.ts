import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AcpBoundedUtf8Buffer } from "../acp/acp-client-terminals";
import { resolveCanonicalWorkspacePath } from "../acp/acp-client-request-handler";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";
import { checkThreadReplayGrammar } from "./parity/cross-provider-replay-harness";

describe("ACP client hosts and normalizer properties", () => {
  let rootDir: string;
  let workspaceDir: string;
  let outsideDir: string;

  beforeAll(() => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "pwragent-acp-prop-"));
    workspaceDir = path.join(rootDir, "workspace");
    outsideDir = path.join(rootDir, "outside");
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret", "utf8");
    symlinkSync(outsideDir, path.join(workspaceDir, "escape-link"));
    symlinkSync(
      path.join(outsideDir, "does-not-exist.txt"),
      path.join(workspaceDir, "dangling-escape"),
    );
  });

  afterAll(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("AcpBoundedUtf8Buffer never exceeds byteLimit and never starts with U+FFFD on valid UTF-8", () => {
    const utf8Pieces = fc.constantFrom(
      "a",
      "hello\n",
      "é",
      "π",
      "日本語",
      "🚀",
      "👨‍👩‍👧‍👦",
      "line-1234567890\n",
    );
    fc.assert(
      fc.property(
        fc.integer({ min: 8, max: 96 }),
        fc.array(utf8Pieces, { minLength: 1, maxLength: 32, size: "max" }),
        (byteLimit, chunks) => {
          const buffer = new AcpBoundedUtf8Buffer(byteLimit);
          let totalInputBytes = 0;
          for (const piece of chunks) {
            totalInputBytes += Buffer.byteLength(piece, "utf8");
            buffer.append(piece);
            expect(buffer.byteLength).toBeLessThanOrEqual(byteLimit);
          }
          const { output, truncated } = buffer.readText();
          expect(truncated).toBe(totalInputBytes > byteLimit);
          expect(output.startsWith("\uFFFD")).toBe(false);
          expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(byteLimit);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("AcpBoundedUtf8Buffer does not mark exact-fit single chunks as truncated", () => {
    const exactUtf8 = new AcpBoundedUtf8Buffer(9);
    exactUtf8.append("日本語");
    expect(exactUtf8.readText()).toEqual({ output: "日本語", truncated: false });

    const exactAscii = new AcpBoundedUtf8Buffer(16);
    exactAscii.append("line-1234567890\n");
    expect(exactAscii.readText()).toEqual({ output: "line-1234567890\n", truncated: false });

    // A second exact-fit chunk overwrites earlier bytes and must mark truncated.
    exactUtf8.append("日本語");
    expect(exactUtf8.readText()).toEqual({ output: "日本語", truncated: true });

    // Multi-byte UTF-8 split mid-character across chunks yields zero U+FFFD when
    // reading with dropIncompleteTrailingSequence: true, and decodes completely once completed.
    const splitBuf = new AcpBoundedUtf8Buffer(64);
    const fullBytes = Buffer.from("hello 🚀 world", "utf8");
    splitBuf.append(fullBytes.subarray(0, 8));
    expect(splitBuf.readText({ dropIncompleteTrailingSequence: true })).toEqual({
      output: "hello ",
      truncated: false,
    });
    splitBuf.append(fullBytes.subarray(8));
    expect(splitBuf.readText({ dropIncompleteTrailingSequence: true })).toEqual({
      output: "hello 🚀 world",
      truncated: false,
    });
  });

  it("AcpBoundedUtf8Buffer stays consistent with a reference byte ring across append and trimTo", () => {
    const pieceArb = fc.constantFrom("a", "hi\n", "é", "日本語", "🚀", "12345678");
    const opArb = fc.oneof(
      fc.record({ kind: fc.constant("append" as const), text: pieceArb }),
      fc.record({ kind: fc.constant("trim" as const), maxBytes: fc.integer({ min: 0, max: 48 }) }),
    );
    fc.assert(
      fc.property(
        fc.integer({ min: 4, max: 48 }),
        fc.array(opArb, { minLength: 1, maxLength: 32, size: "max" }),
        (byteLimit, ops) => {
          const buf = new AcpBoundedUtf8Buffer(byteLimit);
          let refBytes: Buffer = Buffer.alloc(0);
          let refTruncated = false;
          for (const op of ops) {
            if (op.kind === "append") {
              const b = Buffer.from(op.text, "utf8");
              const prev = buf.byteLength;
              const delta = buf.append(b);
              expect(buf.byteLength - prev).toBe(delta);
              refBytes = Buffer.concat([refBytes, b]);
              if (refBytes.length > byteLimit) {
                refBytes = refBytes.subarray(refBytes.length - byteLimit);
                refTruncated = true;
              }
            } else {
              const prev = buf.byteLength;
              const dropped = buf.trimTo(op.maxBytes);
              expect(prev - buf.byteLength).toBe(dropped);
              if (refBytes.length > op.maxBytes) {
                refBytes = refBytes.subarray(refBytes.length - op.maxBytes);
                refTruncated = true;
              }
            }
            expect(buf.byteLength).toBe(refBytes.length);
            const { output, truncated } = buf.readText();
            expect(truncated).toBe(refTruncated);
            expect(output.startsWith("\uFFFD")).toBe(false);
          }
        },
      ),
      { numRuns: 25 },
    );
  });

  it("resolveCanonicalWorkspacePath blocks traversal and symlink escapes outside workspace roots", () => {
    const safeSegment = fc.stringMatching(/^[a-z0-9_-]{1,8}$/);
    fc.assert(
      fc.property(
        fc.array(safeSegment, { minLength: 1, maxLength: 4 }),
        (segments) => {
          const insideCandidate = path.join(workspaceDir, ...segments);
          const inside = resolveCanonicalWorkspacePath(insideCandidate, [workspaceDir]);
          expect(inside.allowed).toBe(true);

          const traversalCandidate = path.join(workspaceDir, "..", "outside", ...segments);
          const traversal = resolveCanonicalWorkspacePath(traversalCandidate, [workspaceDir]);
          expect(traversal.allowed).toBe(false);

          const symlinkCandidate = path.join(workspaceDir, "escape-link", ...segments);
          const symlinked = resolveCanonicalWorkspacePath(symlinkCandidate, [workspaceDir]);
          expect(symlinked.allowed).toBe(false);

          const danglingCandidate = path.join(workspaceDir, "dangling-escape");
          const dangling = resolveCanonicalWorkspacePath(danglingCandidate, [workspaceDir]);
          expect(dangling.allowed).toBe(false);
        },
      ),
      { numRuns: 25 },
    );
  });

  it("AcpSessionReplayNormalizer maintains replay grammar invariants across v1 and v2 update streams", () => {
    const updateArb = fc.oneof(
      fc.constant({ sessionUpdate: "state_update", state: "running" }),
      fc.string({ minLength: 1, maxLength: 24 }).map((text) => ({
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text },
      })),
      fc.string({ minLength: 1, maxLength: 24 }).map((text) => ({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      })),
      fc.record({
        id: fc.constantFrom("tc-1", "tc-2"),
        title: fc.constantFrom("Run tests", "Read config"),
        status: fc.constantFrom("in_progress", "completed"),
      }).map(({ id, title, status }) => ({
        sessionUpdate: "tool_call",
        toolCallId: id,
        kind: "execute",
        title,
        status,
      })),
      fc.constant({
        sessionUpdate: "compaction_update",
        compactionId: "cmp-1",
        status: "completed",
        summary: [{ type: "text", text: "Compacted" }],
      }),
      fc.constant({
        sessionUpdate: "notice",
        severity: "warning",
        title: "Rate limit approaching",
      }),
      fc.constant({
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "p-1",
          entries: [{ content: "Verify", status: "completed" }],
        },
      }),
      fc.constant({
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
      }),
    );

    fc.assert(
      fc.property(
        fc.array(updateArb, { minLength: 1, maxLength: 20 }),
        (updates) => {
          const normalizer = new AcpSessionReplayNormalizer();
          let replay = normalizer.replay();
          updates.forEach((update, index) => {
            replay = normalizer.apply({
              sessionId: "prop-session",
              update: update as Record<string, unknown>,
              receivedAt: 1_700_000_000_000 + index * 10,
            });
          });
          const violations = checkThreadReplayGrammar(replay, { requireNonEmpty: false });
          expect(violations).toEqual([]);
        },
      ),
      { numRuns: 40 },
    );
  });
});
