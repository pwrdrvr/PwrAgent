import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type {
  McpConnectionStatus,
  ProbeMcpConnectionResponse,
} from "@pwragent/shared/contracts/mcp-connections";
import type { McpPasteSourceFormat, ParsedMcpStdioDraft } from "@pwragent/shared/mcp-paste-parser";
import { parseMcpIpcUrl } from "@pwragent/shared/mcp-ipc-url";
import {
  connectionsAtAddress,
  createProbeWaiterQueue,
  deriveLocalConnectionName,
  deriveRemoteConnectionName,
  indexRemoteConnectionsByAddress,
  mcpAddressKey,
  normalizeConnectionNameKey,
  shouldAutoConvertTypedStdio,
  suggestDistinctConnectionName,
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

  it("ignores generic SDK placeholder serverInfo names (like rmcp) when deriving local or remote names", () => {
    const genericArb = fc.constantFrom("rmcp", "RMCP", "fastmcp", "mcp", "mcp-server", "mcp_server", "server", "default");
    fc.assert(
      fc.property(genericArb, (genericName) => {
        expect(deriveLocalConnectionName("/usr/local/bin/1password-mcp", [], genericName)).toBe("1Password");
        expect(deriveLocalConnectionName("/usr/local/bin/1password-mcp", [], genericName, "1Password")).toBe("1Password");
        expect(deriveRemoteConnectionName([], "https://mcp.example.com/mcp", genericName)).toBe("Example");
      }),
      { numRuns: 20 },
    );
    expect(deriveLocalConnectionName("/usr/local/bin/1password-mcp", [], "Project files", "1Password")).toBe("Project files");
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

  it("normalizes IPC addresses and bounds distinct suggested names to registry limits (parity)", () => {
    const existingLong = "A".repeat(80);
    const connections: McpConnectionStatus[] = [
      {
        id: "conn-long",
        displayName: existingLong,
        serverUrl: "https://mcp.atlassian.com/v2/mcp",
        authMode: "oauth",
        kind: "remote",
        enabled: true,
        configured: true,
        state: "ready",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "conn-spaces",
        displayName: "Atlassian Rovo",
        serverUrl: "https://mcp.atlassian.com/v2/mcp",
        authMode: "oauth",
        kind: "remote",
        enabled: true,
        configured: true,
        state: "ready",
        createdAt: 2,
        updatedAt: 2,
      },
    ];

    // IPC percent-encoding normalization parity with parseMcpIpcUrl (used by registry normalizeMcpServerUrl).
    expect(mcpAddressKey("unix:///tmp/my%61pp.sock#/mcp")).toBe(parseMcpIpcUrl("unix:///tmp/my%61pp.sock#/mcp").url);
    expect(mcpAddressKey("unix:///tmp/my%61pp.sock#/mcp")).toBe(mcpAddressKey("unix:///tmp/myapp.sock#/mcp"));

    // Collapsed internal whitespace and 80-char registry cap parity.
    const spaced = suggestDistinctConnectionName("Atlassian   Rovo", connections);
    expect(spaced).toBe("Atlassian Rovo 2");

    const bounded = suggestDistinctConnectionName(existingLong, connections);
    expect(bounded.length).toBeLessThanOrEqual(80);
    expect(bounded.toLowerCase()).not.toBe(existingLong.toLowerCase());

    const longNameArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{0,95}$/).filter((value) => value.trim().length > 0);
    fc.assert(
      fc.property(fc.array(longNameArb, { maxLength: 6 }), longNameArb, (existing, base) => {
        const list: McpConnectionStatus[] = existing.map((displayName, index) => ({
          id: `c-${index}`,
          displayName,
          serverUrl: "https://mcp.atlassian.com/v2/mcp",
          authMode: "oauth",
          kind: "remote",
          enabled: true,
          configured: true,
          state: "ready",
          createdAt: index + 1,
          updatedAt: index + 1,
        }));
        const suggested = suggestDistinctConnectionName(base, list);
        expect(suggested.length).toBeGreaterThan(0);
        expect(suggested.length).toBeLessThanOrEqual(80);
        expect(suggested).toBe(suggested.trim().replace(/\s+/g, " "));
        const normalizedTaken = new Set(existing.map((entry) => normalizeConnectionNameKey(entry)));
        expect(normalizedTaken.has(normalizeConnectionNameKey(suggested))).toBe(false);
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 25) },
    );
  });

  it("indexRemoteConnectionsByAddress matches connectionsAtAddress exactly and indexes once for O(B + C) lookups", () => {
    const urls = [
      "https://a.example.com/mcp",
      "https://A.example.com/mcp",
      "https://b.example.com/mcp",
      "unix:///tmp/my%61pp.sock#/mcp",
      "unix:///tmp/myapp.sock#/mcp",
    ];
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            kind: fc.constantFrom<"remote" | "stdio">("remote", "stdio"),
            url: fc.constantFrom(...urls),
            name: fc.constantFrom("Work", "Client", "Personal"),
          }),
          { maxLength: 16 },
        ),
        (entries) => {
          const connections: McpConnectionStatus[] = entries.map((entry, index) => ({
            id: `conn-${index}`,
            displayName: `${entry.name} ${index}`,
            serverUrl: entry.kind === "remote" ? entry.url : `stdio:conn-${index}`,
            authMode: "oauth",
            kind: entry.kind,
            enabled: true,
            configured: true,
            state: "ready",
            createdAt: index + 1,
            updatedAt: index + 1,
          }));
          const indexed = indexRemoteConnectionsByAddress(connections);
          for (const url of urls) {
            expect(indexed.get(mcpAddressKey(url)) ?? []).toEqual(connectionsAtAddress(connections, url));
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 20) },
    );
  });

  it("interleaves concurrent probes, waiters, completions, and cancels via fc.scheduler without hung or cross-generation deliveries (DST)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(fc.constantFrom("beginA", "beginB", "wait", "cancel"), { minLength: 2, maxLength: 10 }),
        async (scheduler, actions) => {
          const queue = createProbeWaiterQueue();
          const tracked: Array<{
            expectedSeq: number;
            settled: boolean;
            result: ProbeMcpConnectionResponse | undefined;
          }> = [];

          for (const [index, action] of actions.entries()) {
            if (action === "beginA" || action === "beginB") {
              const key = action === "beginA" ? "https://a.example/mcp" : "https://b.example/mcp";
              void scheduler.schedule(Promise.resolve(), `begin-${index}`).then(() => {
                const seq = queue.begin(key);
                void scheduler.schedule(Promise.resolve(), `complete-${seq}`).then(() => {
                  queue.complete(seq, probeResultFor(`seq-${seq}`));
                });
              });
            } else if (action === "wait") {
              void scheduler.schedule(Promise.resolve(), `wait-${index}`).then(() => {
                if (queue.inFlightKey === undefined) return;
                const entry: (typeof tracked)[number] = {
                  expectedSeq: queue.seq,
                  settled: false,
                  result: undefined,
                };
                tracked.push(entry);
                void queue.wait().then((result) => {
                  entry.settled = true;
                  entry.result = result;
                });
              });
            } else {
              void scheduler.schedule(Promise.resolve(), `cancel-${index}`).then(() => {
                queue.cancelAll();
              });
            }
          }

          await scheduler.waitAll();
          queue.cancelAll();
          await Promise.resolve();

          for (const entry of tracked) {
            expect(entry.settled).toBe(true);
            if (entry.result !== undefined && entry.result.ok) {
              expect(entry.result.serverName).toBe(`seq-${entry.expectedSeq}`);
            }
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 20) },
    );
  });
});
