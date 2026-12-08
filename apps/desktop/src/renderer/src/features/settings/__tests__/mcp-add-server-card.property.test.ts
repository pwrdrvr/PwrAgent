import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type {
  McpConnectionStatus,
  ProbeMcpConnectionResponse,
} from "@pwragent/shared/contracts/mcp-connections";
import type { McpPasteSourceFormat, ParsedMcpStdioDraft } from "@pwragent/shared/mcp-paste-parser";
import {
  createProbeWaiterQueue,
  deriveRemoteConnectionName,
  shouldAutoConvertTypedStdio,
} from "../McpAddServerCard";

function probeResultFor(tag: string): ProbeMcpConnectionResponse {
  return {
    ok: true,
    serverUrl: `https://${tag}.example.com/mcp`,
    authMode: "oauth",
    serverName: tag,
  };
}

describe("McpAddServerCard pure invariants", () => {
  it("probe waiter queue settles every waiter with its own generation's result or undefined on superseding/cancel", async () => {
    type Op =
      | { kind: "begin"; key: string }
      | { kind: "wait" }
      | { kind: "complete"; offset: number }
      | { kind: "cancel" };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({ kind: fc.constant("begin" as const), key: fc.constantFrom("a", "b", "c") }),
      fc.record({ kind: fc.constant("wait" as const) }),
      fc.record({ kind: fc.constant("complete" as const), offset: fc.integer({ min: 0, max: 4 }) }),
      fc.record({ kind: fc.constant("cancel" as const) }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 25 }), async (ops) => {
        const queue = createProbeWaiterQueue();
        const startedSeqs: number[] = [];
        const tracked: Array<{
          expectedSeq: number;
          settled: boolean;
          completedWhileActive: boolean;
          value: ProbeMcpConnectionResponse | undefined;
        }> = [];
        let activeSeq = 0;

        for (const op of ops) {
          if (op.kind === "begin") {
            const seq = queue.begin(op.key);
            startedSeqs.push(seq);
            activeSeq = seq;
            await Promise.resolve();
            for (const entry of tracked) {
              if (entry.expectedSeq !== activeSeq) {
                expect(entry.settled).toBe(true);
                if (!entry.completedWhileActive) {
                  expect(entry.value).toBeUndefined();
                }
              }
            }
          } else if (op.kind === "wait") {
            if (queue.inFlightKey === undefined) continue;
            const entry: (typeof tracked)[number] = {
              expectedSeq: activeSeq,
              settled: false,
              completedWhileActive: false,
              value: undefined,
            };
            tracked.push(entry);
            void queue.wait().then((value) => {
              entry.settled = true;
              entry.value = value;
            });
          } else if (op.kind === "complete") {
            if (startedSeqs.length === 0) continue;
            const targetSeq = startedSeqs[op.offset % startedSeqs.length]!;
            const expectedTag = `seq-${targetSeq}`;
            const accepted = queue.complete(targetSeq, probeResultFor(expectedTag));
            await Promise.resolve();
            if (targetSeq === activeSeq) {
              expect(accepted).toBe(true);
              for (const entry of tracked) {
                if (entry.expectedSeq === targetSeq) {
                  entry.completedWhileActive = true;
                  expect(entry.settled).toBe(true);
                  expect(entry.value).toEqual(probeResultFor(expectedTag));
                }
              }
            } else {
              expect(accepted).toBe(false);
            }
          } else {
            queue.cancelAll();
            activeSeq = queue.seq;
            await Promise.resolve();
            for (const entry of tracked) {
              expect(entry.settled).toBe(true);
              if (entry.completedWhileActive) {
                expect(entry.value).toEqual(probeResultFor(`seq-${entry.expectedSeq}`));
              } else {
                expect(entry.value).toBeUndefined();
              }
            }
          }
        }

        queue.cancelAll();
        await Promise.resolve();
        for (const entry of tracked) {
          expect(entry.settled).toBe(true);
        }
      }),
    );
  });

  it("derived remote name never clashes case-insensitively with existing connections at the same address", () => {
    const url = "https://mcp.atlassian.com/v2/mcp";
    const nameArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 -]{0,16}$/).filter((value) => value.trim().length > 0);
    fc.assert(
      fc.property(
        fc.array(nameArb, { maxLength: 8 }),
        fc.option(nameArb, { nil: undefined }),
        (existingNames, serverName) => {
          const connections: McpConnectionStatus[] = existingNames.map((displayName, index) => ({
            id: `conn-${index}`,
            displayName,
            serverUrl: url,
            authMode: "oauth",
            kind: "remote",
            enabled: true,
            configured: true,
            state: "ready",
            createdAt: 1,
            updatedAt: 1,
          }));
          const derived = deriveRemoteConnectionName(connections, url, serverName);
          expect(derived.trim().length).toBeGreaterThan(0);
          const taken = new Set(existingNames.map((entry) => entry.trim().toLowerCase()));
          expect(taken.has(derived.trim().toLowerCase())).toBe(false);
        },
      ),
    );
  });

  it("never auto-converts a single bare non-path token from stdio_command, while converting structured commands", () => {
    const bareTokenArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,20}$/);
    const structuredFormatArb = fc.constantFrom<McpPasteSourceFormat>(
      "cli_claude",
      "cli_codex",
      "cli_gemini",
      "json_single",
      "toml_single",
    );
    fc.assert(
      fc.property(bareTokenArb, structuredFormatArb, (token, structuredFormat) => {
        const bareDraft: ParsedMcpStdioDraft = {
          kind: "stdio",
          suggestedName: token,
          command: token,
          args: [],
          env: [],
          warnings: [],
        };
        expect(shouldAutoConvertTypedStdio(bareDraft, "stdio_command")).toBe(false);
        expect(shouldAutoConvertTypedStdio(bareDraft, structuredFormat)).toBe(true);
        expect(shouldAutoConvertTypedStdio({ ...bareDraft, args: ["--stdio"] }, "stdio_command")).toBe(true);
        expect(shouldAutoConvertTypedStdio({ ...bareDraft, command: `/usr/local/bin/${token}` }, "stdio_command")).toBe(true);
      }),
    );
  });
});
