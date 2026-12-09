import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseMcpPaste } from "@pwragent/shared/mcp-paste-parser";
import {
  buildAgentMcpConfigSources,
  parseMcpServersToml,
  resolveAgentMcpCopyRequests,
  scanAgentMcpConfigs,
} from "../mcp-connections/agent-mcp-import";
import { McpConnectionRegistry } from "../mcp-connections/mcp-connection-registry";

const SERVER_KEY_ARB = fc.stringMatching(/^[a-z][a-z0-9_-]{1,14}$/);
const SECRET_VALUE_ARB = fc.stringMatching(/^sk-live-[A-Za-z0-9]{16,28}$/);

describe("agent-mcp-import properties", () => {
  it("parseMcpPaste never emits a non-IPC remote serverUrl that Node's WHATWG URL parser rejects", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.stringMatching(/^https?:\/\/[A-Za-z0-9!@#$%^&*()+=\[\]{}|;:'",.<>/?~_-]{1,40}$/),
          fc.stringMatching(/^[a-z0-9.-]{1,20}(?::\d{1,5})?(?:\/[A-Za-z0-9 _.-]{0,20})?$/),
        ),
        (raw) => {
          const parsed = parseMcpPaste(raw);
          if (!parsed.ok) return;
          for (const draft of parsed.drafts) {
            if (draft.kind === "remote" && draft.transport !== "ipc") {
              expect(() => new URL(draft.serverUrl)).not.toThrow();
            }
          }
        },
      ),
    );
  });

  it("parseMcpServersToml never throws on arbitrary text and ignores unrelated sections", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (source) => {
        const parsed = parseMcpServersToml(source);
        expect(typeof parsed).toBe("object");
        expect(parsed).not.toBeNull();
      }),
    );
  });

  it("parseMcpServersToml extracts generated [mcp_servers.*] tables while ignoring non-MCP tables", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(SERVER_KEY_ARB, { minLength: 1, maxLength: 5, size: "max" }),
        SECRET_VALUE_ARB,
        (names, secretVal) => {
          const blocks: string[] = [
            "[auth]",
            `token = "${secretVal}"`,
            "",
          ];
          for (const name of names) {
            blocks.push(
              `[mcp_servers.${name}]`,
              'command = "npx"',
              `args = ["-y", "@org/${name}"]`,
              `[mcp_servers.${name}.env]`,
              `SERVICE_TOKEN = "${secretVal}"`,
              "",
            );
          }
          const parsed = parseMcpServersToml(blocks.join("\n"));
          expect(Object.keys(parsed)).toEqual(names);
          for (const name of names) {
            expect(parsed[name]?.command).toBe("npx");
            expect(parsed[name]?.args).toEqual(["-y", `@org/${name}`]);
            expect((parsed[name]?.env as Record<string, unknown>)?.SERVICE_TOKEN).toBe(secretVal);
          }
        },
      ),
    );
  });

  it("buildAgentMcpConfigSources never targets auth files or foreign session/database stores", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("darwin" as const, "linux" as const, "win32" as const),
        fc.stringMatching(/^\/[a-z]{2,8}\/[a-z]{2,8}$/),
        fc.array(fc.stringMatching(/^\/work\/[a-z0-9_-]{2,12}$/), { maxLength: 3 }),
        (platform, homeDir, projectDirectories) => {
          const sources = buildAgentMcpConfigSources({
            homeDir,
            env: {},
            platform,
            projectDirectories,
          });
          expect(sources.length).toBeGreaterThan(0);
          for (const source of sources) {
            expect(source.configPath).not.toMatch(
              /auth\.json|credentials|oauth|sessions|history|rollout|\.db$|sqlite|\.jsonl$/i,
            );
          }
        },
      ),
    );
  });

  it("never leaks any secret env or header value in scanAgentMcpConfigs IPC previews", async () => {
    const tempHome = await mkdtemp(path.join(tmpdir(), "pwragent-import-prop-"));
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom("API_KEY", "AUTH_TOKEN", "CLIENT_SECRET", "DB_PASSWORD", "CUSTOM_OPT"),
          SECRET_VALUE_ARB,
          async (envName, secretVal) => {
            await writeFile(
              path.join(tempHome, ".claude.json"),
              JSON.stringify({
                mcpServers: {
                  demo: {
                    command: "npx",
                    args: ["-y", "demo-mcp"],
                    env: { [envName]: secretVal, PLAIN_FLAG: "ok" },
                  },
                },
              }),
              "utf8",
            );
            const scan = await scanAgentMcpConfigs({
              homeDir: tempHome,
              env: {},
              platform: "darwin",
            });
            expect(scan.candidates).toHaveLength(1);
            expect(JSON.stringify(scan)).not.toContain(secretVal);
            expect(scan.candidates[0]?.secretCount).toBe(1);
          },
        ),
        // File I/O property capped at 5 runs per docs/property-model-oracle-testing.md
        { numRuns: 5 },
      );
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  it("stateful import + real McpConnectionRegistry model maintains unique names, zero duplicates, and read-only source files", async () => {
    type Step =
      | { kind: "batch_copy_ready" }
      | { kind: "manual_create"; name: string; urlIndex: number }
      | { kind: "remove_first" };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.constant({ kind: "batch_copy_ready" as const }),
      fc.record({
        kind: fc.constant("manual_create" as const),
        name: fc.constantFrom("shared", "shared (Claude Code)", "Linear"),
        urlIndex: fc.integer({ min: 0, max: 3 }),
      }),
      fc.constant({ kind: "remove_first" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 2, maxLength: 8, size: "max" }),
        async (steps) => {
          const dir = await mkdtemp(path.join(tmpdir(), "pwragent-import-mbt-"));
          try {
            const homeDir = path.join(dir, "home");
            const projDir = path.join(dir, "proj");
            await mkdir(path.join(homeDir, ".cursor"), { recursive: true });
            await mkdir(projDir, { recursive: true });

            const secret = ["sk", "live", "MbT9876543210abcdef1234"].join("-");
            const claudePath = path.join(homeDir, ".claude.json");
            const projPath = path.join(projDir, ".mcp.json");
            const cursorPath = path.join(homeDir, ".cursor", "mcp.json");

            const claudeBytes = JSON.stringify({
              mcpServers: {
                shared: { url: "https://one.example.com/mcp" },
                localCmd: { command: "npx", args: ["-y", "demo-mcp"], env: { API_KEY: secret } },
              },
            });
            const projBytes = JSON.stringify({
              mcpServers: {
                shared: { url: "https://two.example.com/mcp" },
              },
            });
            const cursorBytes = JSON.stringify({
              mcpServers: {
                dupOfOne: { url: "https://ONE.EXAMPLE.COM:443/mcp" },
              },
            });

            await writeFile(claudePath, claudeBytes, "utf8");
            await writeFile(projPath, projBytes, "utf8");
            await writeFile(cursorPath, cursorBytes, "utf8");

            const registry = new McpConnectionRegistry({ configPath: path.join(dir, "config.toml") });
            const scanOpts = {
              homeDir,
              env: {},
              platform: process.platform,
              projectDirectories: [projDir],
            };

            for (const step of steps) {
              if (step.kind === "manual_create") {
                try {
                  registry.create({
                    displayName: step.name,
                    serverUrl: `https://manual-${step.urlIndex}.example.com/mcp`,
                  });
                } catch {
                  // Duplicate (address, name) is an expected registry rejection.
                }
              } else if (step.kind === "remove_first") {
                const removable = registry.list().find((c) => c.kind === "remote" || c.kind === "stdio");
                if (removable) registry.remove(removable.id);
              } else {
                const scan = await scanAgentMcpConfigs({
                  ...scanOpts,
                  existingConnections: registry.list(),
                });
                expect(JSON.stringify(scan)).not.toContain(secret);

                const ready = scan.candidates.filter((c) => c.canDirectImport && !c.hasPlaceholders && !c.disabled);
                const resolved = await resolveAgentMcpCopyRequests(
                  ready.map((c) => ({ importId: c.importId, configPath: c.configPath })),
                  { ...scanOpts, existingConnections: registry.list() },
                );
                const preExistingNames = new Set(
                  registry.list().map((c) => c.displayName.trim().toLowerCase()),
                );
                const preExistingRemoteUrls = new Set(
                  registry.list().filter((c) => c.kind === "remote").map((c) => c.serverUrl),
                );
                const batchAddedNames = new Set<string>();
                const batchAddedRemoteUrls = new Set<string>();
                for (const item of resolved) {
                  if (!item.ok) continue;
                  const lowerName = item.request.displayName.trim().toLowerCase();
                  expect(preExistingNames.has(lowerName)).toBe(false);
                  expect(batchAddedNames.has(lowerName)).toBe(false);
                  batchAddedNames.add(lowerName);
                  if (item.request.stdio) {
                    const resolvedCommand = path.isAbsolute(item.request.stdio.command)
                      ? item.request.stdio.command
                      : path.resolve("/usr/local/bin", item.request.stdio.command);
                    registry.createStdio({
                      displayName: item.request.displayName,
                      launch: {
                        command: resolvedCommand,
                        args: item.request.stdio.args,
                        ...(item.request.stdio.cwd ? { cwd: item.request.stdio.cwd } : {}),
                        env: item.request.stdio.env.map((e) => ({
                          name: e.name,
                          secret: e.secret,
                          ...(e.secret ? {} : { value: e.value }),
                        })),
                      },
                    });
                  } else {
                    const created = registry.create({
                      displayName: item.request.displayName,
                      serverUrl: item.request.serverUrl!,
                    });
                    expect(preExistingRemoteUrls.has(created.serverUrl)).toBe(false);
                    expect(batchAddedRemoteUrls.has(created.serverUrl)).toBe(false);
                    batchAddedRemoteUrls.add(created.serverUrl);
                  }
                }

                // After a full batch copy, rescanning must have zero remaining ready candidates.
                const afterScan = await scanAgentMcpConfigs({
                  ...scanOpts,
                  existingConnections: registry.list(),
                });
                const remainingReady = afterScan.candidates
                  .filter((c) => c.canDirectImport && !c.hasPlaceholders && !c.disabled)
                  .map((c) => ({
                    serverName: c.serverName,
                    sourceId: c.sourceId,
                    conflict: c.conflict,
                    target: c.serverUrl ?? c.command,
                  }));
                expect({
                  remainingReady,
                  registryCount: registry.list().length,
                  resolvedSummary: resolved.map((r) => (r.ok ? { ok: true, name: r.request.displayName } : { ok: false, error: r.error })),
                }).toEqual({
                  remainingReady: [],
                  registryCount: registry.list().length,
                  resolvedSummary: resolved.map((r) => (r.ok ? { ok: true, name: r.request.displayName } : { ok: false, error: r.error })),
                });
              }

              // Registry invariant: unique (serverUrl, normalized displayName) pairs at all times.
              const userConnections = registry.list().filter((c) => c.kind === "remote" || c.kind === "stdio");
              const remoteKeys = userConnections
                .filter((c) => c.kind === "remote")
                .map((c) => `${c.serverUrl}\u0000${c.displayName.trim().replace(/\s+/g, " ").toLowerCase()}`);
              expect(new Set(remoteKeys).size).toBe(remoteKeys.length);
            }

            // External CLI config files must remain byte-for-byte untouched.
            expect(await readFile(claudePath, "utf8")).toBe(claudeBytes);
            expect(await readFile(projPath, "utf8")).toBe(projBytes);
            expect(await readFile(cursorPath, "utf8")).toBe(cursorBytes);
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 5) },
    );
  });
});
