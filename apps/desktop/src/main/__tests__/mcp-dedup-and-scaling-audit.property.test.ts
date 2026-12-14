import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canSeedNewThreadMcpConnection,
  MCP_DISCOVERY_AUTH_FAILURE_COOLDOWN_MS,
  SANDBOXER_MCP_CONNECTION_ID,
} from "@pwragent/shared/contracts/mcp-connections";
import { readProviderConfiguredMcpServers } from "../mcp-connections/agent-mcp-import";
import {
  CodexAuthFailedMcpTracker,
  isMcpAuthFailureMessage,
} from "../mcp-connections/codex-auth-failed-mcp-tracker";
import {
  directServerMatchesManagedConnection,
  findClaudeDuplicateManagedConnections,
  findCodexDuplicateInheritedServerNames,
  type DirectMcpServerTarget,
  type ManagedMcpConnectionTarget,
} from "../mcp-connections/mcp-connection-dedup";

describe("MCP model-based bug hunt and scaling audit regressions", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  it("keeps expired OAuth servers gated across listMcpServers inventory refreshes until startupStatus is ready", () => {
    let now = 1_000_000;
    const tracker = new CodexAuthFailedMcpTracker({ now: () => now });

    // Case 1a: inventory reports stale OAuth token AND failed auth startup.
    tracker.observeInventory([{
      name: "rovo",
      authStatus: "oAuth",
      startupStatus: "failed",
      startupError: "OAuth token expired (401 Unauthorized)",
    }]);
    expect(tracker.disabledServerNames()).toEqual(["rovo"]);

    // Case 1b: startup notification fails with auth error, then listMcpServers
    // (detail: "toolsAndAuthOnly") returns authStatus: "oAuth" without startupStatus.
    tracker.observeStartupStatus("cloudflare-code-mode", "failed", "OAuth reauthorization required");
    tracker.observeInventory([
      { name: "rovo", authStatus: "oAuth" },
      { name: "cloudflare-code-mode", authStatus: "oAuth" },
    ]);
    expect(tracker.disabledServerNames()).toEqual(["cloudflare-code-mode", "rovo"]);

    // Only a ready startup (or explicit login completion) clears the gate.
    tracker.observeInventory([{ name: "rovo", authStatus: "oAuth", startupStatus: "ready" }]);
    expect(tracker.disabledServerNames()).toEqual(["cloudflare-code-mode"]);

    now += 1_000;
    tracker.observeOAuthLoginCompleted("cloudflare-code-mode", true);
    expect(tracker.disabledServerNames()).toEqual([]);
  });

  it("bounds CodexAuthFailedMcpTracker memory when many distinct servers fail", () => {
    let now = 1_000_000;
    const tracker = new CodexAuthFailedMcpTracker({ now: () => now });
    for (let i = 0; i < 700; i++) {
      now += 1;
      tracker.observeStartupStatus(`ephemeral-server-${i}`, "failed", "401 Unauthorized");
    }
    expect(tracker.disabledServerNames().length).toBeLessThanOrEqual(512);
  });

  it("respects disabled direct entries and Sandboxer guard consistently in Codex dedup", () => {
    const connections: ManagedMcpConnectionTarget[] = [
      {
        id: "linear",
        displayName: "Linear",
        kind: "remote",
        serverUrl: "https://mcp.linear.app/mcp",
        authMode: "oauth",
      },
      {
        id: SANDBOXER_MCP_CONNECTION_ID,
        displayName: "Boat",
        kind: "sandboxer",
        serverUrl: "",
        authMode: "oauth",
      },
    ];
    const directServers: DirectMcpServerTarget[] = [
      {
        serverName: "linear",
        draft: {
          kind: "remote",
          suggestedName: "linear",
          serverUrl: "https://mcp.linear.app/mcp",
          headers: [],
          disabled: true,
          warnings: [],
        },
      },
    ];

    // Disabled direct server must not be flagged as an active duplicate, and
    // builtin:sandboxer must not collide with unrelated "boat" or "builtin_sandboxer" slugs.
    expect(
      findCodexDuplicateInheritedServerNames(
        connections,
        directServers,
        ["linear", "boat", "builtin_sandboxer"],
      ),
    ).toEqual([]);
  });

  it("lets a project-scoped disabled entry shadow a user-scoped active server of the same name", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-mcp-shadow-home-"));
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-mcp-shadow-proj-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    cleanups.push(() => fs.rmSync(projectDir, { recursive: true, force: true }));

    fs.writeFileSync(path.join(homeDir, ".claude.json"), JSON.stringify({
      mcpServers: {
        "pwrlab-control": { type: "http", url: "https://lab.example/mcp" },
        "keep-active": { type: "http", url: "https://active.example/mcp" },
      },
    }));
    fs.writeFileSync(path.join(projectDir, ".mcp.json"), JSON.stringify({
      mcpServers: {
        "pwrlab-control": { type: "http", url: "https://lab.example/mcp", disabled: true },
      },
    }));

    const active = await readProviderConfiguredMcpServers({
      sourceId: "claude_code",
      homeDir,
      env: {},
      projectDirectories: [projectDir],
    });
    expect(active.map((entry) => entry.serverName)).toEqual(["keep-active"]);
  });

  it("deduplicates managed vs direct MCP servers in linear O(N + M) work instead of quadratic O(N * M)", () => {
    const measureWork = (n: number) => {
      let directReads = 0;
      const connections: ManagedMcpConnectionTarget[] = Array.from({ length: n }, (_, i) => ({
        id: `managed_${i}`,
        displayName: `Managed ${i}`,
        kind: "remote",
        serverUrl: `https://managed-${i}.example/mcp`,
        authMode: "oauth",
      }));
      const directServers: DirectMcpServerTarget[] = Array.from({ length: n }, (_, i) => {
        const draft = {
          kind: "remote" as const,
          suggestedName: `direct-${i}`,
          serverUrl: `https://direct-${i}.example/mcp`,
          headers: [],
          warnings: [],
        };
        return {
          get serverName() {
            directReads++;
            return `direct-${i}`;
          },
          get draft() {
            directReads++;
            return draft;
          },
        };
      });
      // Match only the last entry so a quadratic loop scans the entire directServers array N times.
      connections[n - 1] = {
        ...connections[n - 1]!,
        serverUrl: `https://direct-${n - 1}.example/mcp/`,
      };
      const inheritedNames = Array.from({ length: n }, (_, i) => `direct-${i}`);

      const claudeMatches = findClaudeDuplicateManagedConnections(connections, directServers);
      const readsAfterClaude = directReads;
      const codexMatches = findCodexDuplicateInheritedServerNames(connections, directServers, inheritedNames);
      const readsForCodex = directReads - readsAfterClaude;
      return { claudeMatches, codexMatches, readsAfterClaude, readsForCodex };
    };

    const small = measureWork(20);
    const large = measureWork(80);
    expect(small.claudeMatches.get("managed_19")).toBe("direct-19");
    expect(small.codexMatches).toEqual(["direct-19"]);
    expect(large.claudeMatches.get("managed_79")).toBe("direct-79");
    expect(large.codexMatches).toEqual(["direct-79"]);

    // Linear O(N + M) indexing inspects each direct entry a small constant number of times,
    // never O(N * M) (= 6,400+ reads at n = 80).
    expect(large.readsAfterClaude).toBeLessThanOrEqual(80 * 6);
    expect(large.readsForCodex).toBeLessThanOrEqual(80 * 6);
  });

  it("matches indexed linear dedup against a direct reference oracle across random configs", () => {
    const slugArb = fc.constantFrom("pwrlab-control", "pwrsuitelab", "linear", "pwrsnap", "other-a", "other-b");
    const urlArb = fc.constantFrom(
      "https://lab.example/mcp",
      "https://Lab.Example/mcp/",
      "https://mcp.linear.app/mcp",
      "https://other.example/mcp",
    );
    const managedArb: fc.Arbitrary<ManagedMcpConnectionTarget> = fc.record({
      id: slugArb,
      displayName: slugArb,
      kind: fc.constant("remote" as const),
      serverUrl: urlArb,
      authMode: fc.constant("oauth" as const),
    });
    const directArb: fc.Arbitrary<DirectMcpServerTarget> = fc.record({
      serverName: slugArb,
      draft: fc.record({
        kind: fc.constant("remote" as const),
        suggestedName: slugArb,
        serverUrl: urlArb,
        headers: fc.constant([]),
        disabled: fc.boolean(),
        warnings: fc.constant([]),
      }),
    });

    fc.assert(
      fc.property(
        fc.array(managedArb, { maxLength: 8 }),
        fc.array(directArb, { maxLength: 8 }),
        fc.array(slugArb, { maxLength: 8 }),
        (connections, directServers, inheritedNames) => {
          const claude = findClaudeDuplicateManagedConnections(connections, directServers);
          // Differential oracle: indexed matcher must match the exact pairwise matcher.
          const oracleClaude = new Map<string, string>();
          for (const connection of connections) {
            const found = directServers.find((direct) => directServerMatchesManagedConnection(direct, connection));
            if (found) oracleClaude.set(connection.id, found.serverName);
          }
          expect(claude).toEqual(oracleClaude);

          const codex = findCodexDuplicateInheritedServerNames(connections, directServers, inheritedNames);
          const inheritedSet = new Set<string>(inheritedNames);
          for (const name of codex) {
            expect(inheritedSet.has(name)).toBe(true);
          }
        },
      ),
      { numRuns: 32 },
    );
  });

  it("caches unchanged provider MCP config reads across turns via stat and invalidates immediately on edits", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-mcp-cache-home-"));
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-mcp-cache-proj-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    cleanups.push(() => fs.rmSync(projectDir, { recursive: true, force: true }));

    const claudeJson = path.join(homeDir, ".claude.json");
    const projectMcp = path.join(projectDir, ".mcp.json");
    fs.writeFileSync(claudeJson, JSON.stringify({
      mcpServers: {
        "pwrlab-control": { type: "http", url: "https://lab.example/mcp" },
      },
    }));
    fs.writeFileSync(projectMcp, JSON.stringify({
      mcpServers: {
        "proj-a": { type: "http", url: "https://a.example/mcp" },
      },
    }));

    const readPaths: string[] = [];
    for (let turn = 0; turn < 20; turn++) {
      const servers = await readProviderConfiguredMcpServers({
        sourceId: "claude_code",
        homeDir,
        env: {},
        projectDirectories: [projectDir],
        onConfigFileRead: (filePath) => { readPaths.push(filePath); },
      });
      expect(servers.map((s) => s.serverName).sort()).toEqual(["proj-a", "pwrlab-control"]);
    }
    // Across 20 turns on unchanged files, each existing config file is read only once (2 reads total vs 40 uncached).
    expect(readPaths.sort()).toEqual([claudeJson, projectMcp].sort());

    // Edit project .mcp.json (different content length and newer mtime) -> cache invalidates immediately.
    fs.writeFileSync(projectMcp, JSON.stringify({
      mcpServers: {
        "proj-a": { type: "http", url: "https://a.example/mcp" },
        "proj-b": { type: "http", url: "https://b.example/mcp" },
      },
    }));
    const updatedReads: string[] = [];
    const updated = await readProviderConfiguredMcpServers({
      sourceId: "claude_code",
      homeDir,
      env: {},
      projectDirectories: [projectDir],
      onConfigFileRead: (filePath) => { updatedReads.push(filePath); },
    });
    expect(updated.map((s) => s.serverName).sort()).toEqual(["proj-a", "proj-b", "pwrlab-control"]);
    expect(updatedReads).toEqual([projectMcp]);
  });

  it("expires discovery.authFailed after the cooldown so external auth recovery is not permanently locked out", () => {
    const failedAt = 1_000_000;
    const connection = {
      enabled: true,
      configured: true,
      state: "ready" as const,
      autoReauthorize: false,
      discovery: {
        state: "failed" as const,
        authFailed: true,
        lastFailure: { at: failedAt, message: "401 Unauthorized" },
      },
    };
    expect(canSeedNewThreadMcpConnection(connection, failedAt + 1_000)).toBe(false);
    expect(canSeedNewThreadMcpConnection(connection, failedAt + MCP_DISCOVERY_AUTH_FAILURE_COOLDOWN_MS)).toBe(true);
  });

  it("does not misclassify transient OAuth network errors or benign stderr as auth failures", () => {
    for (const benign of [
      "OAuth metadata request timed out",
      "connect ECONNREFUSED to oauth endpoint",
      "HTTP 503 from oauth server",
      "Starting MCP server with OAuth support",
    ]) {
      expect(isMcpAuthFailureMessage(benign), benign).toBe(false);
    }
    for (const realAuthFailure of [
      "Rovo needs OAuth again",
      "OAuth login required",
      "OAuth token expired",
      "OAuth error: invalid_grant",
      "401 Unauthorized",
      "runpod is not logged in",
    ]) {
      expect(isMcpAuthFailureMessage(realAuthFailure), realAuthFailure).toBe(true);
    }
  });

  it("replaces ~/.claude.json with $CLAUDE_CONFIG_DIR/.claude.json instead of reading both", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-claude-cfg-home-"));
    const customConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-claude-cfg-custom-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    cleanups.push(() => fs.rmSync(customConfigDir, { recursive: true, force: true }));

    fs.writeFileSync(path.join(homeDir, ".claude.json"), JSON.stringify({
      mcpServers: {
        "home-only-server": { type: "http", url: "https://home-only.example/mcp" },
      },
    }));
    fs.writeFileSync(path.join(customConfigDir, ".claude.json"), JSON.stringify({
      mcpServers: {
        "custom-dir-server": { type: "http", url: "https://custom.example/mcp" },
      },
    }));

    const servers = await readProviderConfiguredMcpServers({
      sourceId: "claude_code",
      homeDir,
      env: { CLAUDE_CONFIG_DIR: customConfigDir },
    });
    expect(servers.map((s) => s.serverName)).toEqual(["custom-dir-server"]);
  });

  it("preserves disabled Codex entries across the readProviderConfiguredMcpServers -> dedup boundary", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-codex-disabled-home-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".codex", "config.toml"), [
      "[mcp_servers.linear]",
      'url = "https://mcp.linear.app/mcp"',
      "enabled = false",
      "",
      "[mcp_servers.pwrlab-control]",
      'url = "https://lab.example/mcp"',
      "",
    ].join("\n"));

    const directServers = await readProviderConfiguredMcpServers({
      sourceId: "codex",
      homeDir,
      env: {},
      includeDisabled: true,
    });
    const managed: ManagedMcpConnectionTarget[] = [
      {
        id: "linear",
        displayName: "Linear",
        kind: "remote",
        serverUrl: "https://mcp.linear.app/mcp",
        authMode: "oauth",
      },
      {
        id: "pwrsuitelab_123",
        displayName: "PwrSuiteLab",
        kind: "remote",
        serverUrl: "https://lab.example/mcp",
        authMode: "oauth",
      },
    ];
    expect(
      findCodexDuplicateInheritedServerNames(managed, directServers, ["linear", "pwrlab-control"]),
    ).toEqual(["pwrlab-control"]);
  });
});
