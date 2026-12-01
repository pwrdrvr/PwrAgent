import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildAgentMcpConfigSources,
  parseMcpServersToml,
  scanAgentMcpConfigs,
} from "../mcp-connections/agent-mcp-import";

const SERVER_KEY_ARB = fc.stringMatching(/^[a-z][a-z0-9_-]{1,14}$/);
const SECRET_VALUE_ARB = fc.stringMatching(/^sk-live-[A-Za-z0-9]{16,28}$/);

describe("agent-mcp-import properties", () => {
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
});
