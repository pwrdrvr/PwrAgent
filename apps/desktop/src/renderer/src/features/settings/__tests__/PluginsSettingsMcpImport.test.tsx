import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "../../../test/phase-probes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  McpConnectionStatus,
  ScanAgentMcpConfigsResponse,
} from "@pwragent/shared/contracts/mcp-connections";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../../lib/desktop-api";
import { PluginsSettings } from "../PluginsSettings";
import { pressEscape, tabEscapes } from "../../../test/tab-walk";

beforeEach(() => {
  vi.stubGlobal("__pwragentHomeDir", "/Users/operator");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const CODEX_HOME = "/Users/operator/.codex/profiles/work";
const DEFAULT_CODEX_HOME = "/Users/operator/.codex";

function createSnapshot(): DesktopSettingsSnapshot {
  return {
    general: {
      mcpGatewayEnabled: { value: true, source: "default" },
    },
    runtime: {
      messaging: { disabled: false },
      tokenMiser: {
        managedCodex: {
          state: "ready",
          version: "pwragent-v0.149.0",
        },
      },
    },
    models: {
      codex: {
        profiles: {
          profileRoot: `${DEFAULT_CODEX_HOME}/profiles`,
          effectiveCodexHome: CODEX_HOME,
          profiles: [
            {
              name: "work",
              displayName: "work",
              codexHome: CODEX_HOME,
              source: "directory",
              exists: true,
              selected: true,
              hasAuthFile: true,
              hasConfigFile: true,
            },
          ],
        },
      },
    },
  } as unknown as DesktopSettingsSnapshot;
}

function createApi(overrides: Partial<DesktopApi> = {}): DesktopApi {
  return {
    listCodexMcpServers: vi.fn(async () => ({
      codexHome: CODEX_HOME,
      detail: "toolsAndAuthOnly" as const,
      servers: [],
    })),
    listMcpConnections: vi.fn(async () => ({
      connections: [],
    })),
    createMcpConnection: vi.fn(async (request) => ({
      connection: {
        id: request.displayName.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        displayName: request.displayName,
        serverUrl: request.serverUrl ?? `stdio:${request.displayName}`,
        authMode: request.stdio ? "none" : "oauth",
        kind: request.stdio ? "stdio" : "remote",
        enabled: true,
        configured: Boolean(request.stdio),
        state: request.stdio ? "ready" : "disconnected",
        createdAt: 1,
        updatedAt: 1,
      } satisfies McpConnectionStatus,
    })),
    probeMcpConnection: vi.fn(async ({ serverUrl }) => ({
      ok: true as const,
      serverUrl,
      authMode: "oauth" as const,
      serverName: "Linear",
    })),
    scanAgentMcpConfigs: vi.fn(async () => ({
      candidates: [],
      sources: [],
      warnings: [],
    })),
    copyAgentMcpConfig: vi.fn(async ({ displayName }) => ({
      connection: {
        id: "copied-server",
        displayName: displayName ?? "Copied",
        serverUrl: "stdio:copied-server",
        authMode: "none" as const,
        kind: "stdio" as const,
        enabled: true,
        configured: true,
        state: "ready" as const,
        createdAt: 1,
        updatedAt: 1,
      } satisfies McpConnectionStatus,
    })),
    ...overrides,
  };
}

function pasteInto(element: HTMLElement, text: string) {
  fireEvent.paste(element, {
    clipboardData: {
      getData: (type: string) => (type === "text/plain" ? text : ""),
    },
  });
}

describe("PluginsSettings Quick Paste and Agent CLI Import", () => {
  it("parses claude mcp add on paste and separates secret env vars into password secret fields", async () => {
    const api = createApi();
    render(
      <PluginsSettings
        desktopApi={api}
        snapshot={createSnapshot()}
        onMcpGatewayEnabledChange={vi.fn(async () => undefined)}
      />,
    );

    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "Plugin store" }));
    const store = screen.getByRole("dialog", { name: "Plugin store" });
    fireEvent.click(within(store).getByRole("button", { name: "Add server" }));

    const dialog = screen.getByRole("dialog", { name: "Custom server" });
    const pasteBox = within(dialog).getByLabelText("Quick paste");

    pasteInto(
      pasteBox,
      "claude mcp add -e GITHUB_TOKEN=ghp_1234567890abcdef1234 -e LOG_LEVEL=info github -- npx -y @modelcontextprotocol/server-github",
    );

    expect(within(dialog).getByRole("status")).toHaveTextContent(
      /Filled from claude mcp add.*1 secret field routed to encrypted vault/i,
    );

    // Automatically switched to Local command with Name, Command line, and split env vars
    expect(within(dialog).getByDisplayValue("github")).toBeInTheDocument();
    expect(
      within(dialog).getByDisplayValue("npx -y @modelcontextprotocol/server-github"),
    ).toBeInTheDocument();

    const secretInput = within(dialog).getByLabelText("GITHUB_TOKEN value") as HTMLInputElement;
    expect(secretInput.type).toBe("password");
    expect(secretInput.value).toBe("ghp_1234567890abcdef1234");
    expect(within(dialog).getByRole("button", { name: "Keep GITHUB_TOKEN secret" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    const plainInput = within(dialog).getByLabelText("LOG_LEVEL value") as HTMLInputElement;
    expect(plainInput.type).toBe("text");
    expect(plainInput.value).toBe("info");
    expect(within(dialog).getByRole("button", { name: "Keep LOG_LEVEL secret" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    expect(tabEscapes(dialog)).toEqual({ forward: [], backward: [] });
  });

  it("parses remote URL paste into Server URL form and supports multi-server JSONC batch add", async () => {
    const api = createApi();
    render(
      <PluginsSettings
        desktopApi={api}
        snapshot={createSnapshot()}
        onMcpGatewayEnabledChange={vi.fn(async () => undefined)}
      />,
    );
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "Plugin store" }));
    fireEvent.click(screen.getByRole("button", { name: "Add server" }));
    const dialog = screen.getByRole("dialog", { name: "Custom server" });
    const pasteBox = within(dialog).getByLabelText("Quick paste");

    // 1. Remote URL paste
    pasteInto(pasteBox, "https://mcp.linear.app/mcp");
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Linear");
    expect(within(dialog).getByLabelText("MCP server URL")).toHaveValue("https://mcp.linear.app/mcp");

    // 2. Multi-server JSONC paste with one placeholder server and two ready servers
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear" }));
    pasteInto(
      pasteBox,
      `{
        // Multi-server config
        "mcpServers": {
          "fetch": { "command": "uvx", "args": ["mcp-server-fetch"], },
          "linear": { "url": "https://mcp.linear.app/mcp", },
          "needs-key": { "command": "npx", "args": ["-y", "demo"], "env": { "API_KEY": "YOUR_API_KEY" } },
        },
      }`,
    );

    const multiRegion = within(dialog).getByRole("region", { name: "Parsed MCP servers" });
    expect(within(multiRegion).getByText("fetch")).toBeInTheDocument();
    expect(within(multiRegion).getByText("linear")).toBeInTheDocument();
    expect(within(multiRegion).getByText("needs-key")).toBeInTheDocument();
    expect(within(multiRegion).getByText("Placeholder value")).toBeInTheDocument();

    // Placeholder server is unchecked by default; ready servers (2) are pre-selected
    expect(within(multiRegion).getByRole("button", { name: "Add selected (2)" })).toBeInTheDocument();
    fireEvent.click(within(multiRegion).getByRole("button", { name: "Add selected (2)" }));

    await waitFor(() => expect(api.createMcpConnection).toHaveBeenCalledTimes(2));
    expect(api.createMcpConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: "fetch",
        stdio: expect.objectContaining({ command: "uvx", args: ["mcp-server-fetch"] }),
      }),
    );
    expect(api.createMcpConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: "linear",
        serverUrl: "https://mcp.linear.app/mcp",
      }),
    );
  });

  it("opens Import from Agent CLIs, renders redacted previews grouped by CLI, and copies into PwrAgent", async () => {
    const scanResponse: ScanAgentMcpConfigsResponse = {
      candidates: [
        {
          importId: "imp-claude-github",
          sourceId: "claude_code",
          sourceLabel: "Claude Code",
          scope: "user",
          configPath: "/Users/operator/.claude.json",
          serverName: "github",
          suggestedName: "github",
          kind: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: [
            { name: "GITHUB_TOKEN", secret: true, hasValue: true, placeholder: false, maskedHint: "••••" },
            { name: "LOG_LEVEL", secret: false, value: "info", hasValue: true, placeholder: false },
          ],
          secretCount: 1,
          hasPlaceholders: false,
          canDirectImport: true,
          conflict: "none",
          warnings: [],
        },
        {
          importId: "imp-codex-linear",
          sourceId: "codex",
          sourceLabel: "Codex",
          scope: "user",
          configPath: "/Users/operator/.codex/config.toml",
          serverName: "linear",
          suggestedName: "linear",
          kind: "remote",
          serverUrl: "https://mcp.linear.app/mcp",
          transport: "http",
          headers: [],
          secretCount: 0,
          hasPlaceholders: false,
          canDirectImport: false,
          conflict: "duplicate",
          existingConnectionId: "linear",
          existingConnectionName: "Linear",
          warnings: [],
        },
      ],
      sources: [
        {
          sourceId: "claude_code",
          sourceLabel: "Claude Code",
          scope: "user",
          configPath: "/Users/operator/.claude.json",
          found: true,
          serverCount: 1,
        },
        {
          sourceId: "codex",
          sourceLabel: "Codex",
          scope: "user",
          configPath: "/Users/operator/.codex/config.toml",
          found: true,
          serverCount: 1,
        },
      ],
      warnings: [],
    };

    const api = createApi({
      scanAgentMcpConfigs: vi.fn(async () => scanResponse),
    });

    render(
      <PluginsSettings
        desktopApi={api}
        snapshot={createSnapshot()}
        onMcpGatewayEnabledChange={vi.fn(async () => undefined)}
      />,
    );
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "Import from Agent CLIs" }));
    const dialog = screen.getByRole("dialog", { name: "Import from Agent CLIs" });

    await waitFor(() => expect(api.scanAgentMcpConfigs).toHaveBeenCalledTimes(1));

    const claudeGroup = within(dialog).getByRole("region", { name: "Claude Code" });
    expect(within(claudeGroup).getByText("github")).toBeInTheDocument();
    expect(within(claudeGroup).getByText("1 secret · vault")).toBeInTheDocument();
    expect(within(claudeGroup).getByText("••••")).toBeInTheDocument();

    const codexGroup = within(dialog).getByRole("region", { name: "Codex" });
    expect(within(codexGroup).getByText("Already in PwrAgent")).toBeInTheDocument();
    expect(within(codexGroup).getByRole("button", { name: "Show" })).toBeInTheDocument();

    fireEvent.click(within(claudeGroup).getByRole("button", { name: "Copy into PwrAgent" }));
    await waitFor(() =>
      expect(api.copyAgentMcpConfig).toHaveBeenCalledWith({
        importId: "imp-claude-github",
        displayName: "github",
        configPath: "/Users/operator/.claude.json",
      }),
    );

    expect(tabEscapes(dialog)).toEqual({ forward: [], backward: [] });
    pressEscape();
    expect(screen.queryByRole("dialog", { name: "Import from Agent CLIs" })).not.toBeInTheDocument();
  });

  it("does not report discarded HTTP headers as vault secrets, shows multi-server warnings, and prevents double-adding", async () => {
    let resolveCreate!: () => void;
    const api = createApi({
      createMcpConnection: vi.fn(async (request) => {
        await new Promise<void>((resolve) => {
          resolveCreate = resolve;
        });
        return {
          connection: {
            id: request.displayName.toLowerCase(),
            displayName: request.displayName,
            serverUrl: request.serverUrl ?? `stdio:${request.displayName}`,
            authMode: request.stdio ? "none" : "oauth",
            kind: request.stdio ? "stdio" : "remote",
            enabled: true,
            configured: Boolean(request.stdio),
            state: request.stdio ? "ready" : "disconnected",
            createdAt: 1,
            updatedAt: 1,
          } satisfies McpConnectionStatus,
        };
      }),
    });

    render(
      <PluginsSettings
        desktopApi={api}
        snapshot={createSnapshot()}
        onMcpGatewayEnabledChange={vi.fn(async () => undefined)}
      />,
    );
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "Plugin store" }));
    fireEvent.click(screen.getByRole("button", { name: "Add server" }));
    const dialog = screen.getByRole("dialog", { name: "Custom server" });
    const pasteBox = within(dialog).getByLabelText("Quick paste");

    // Single remote paste with static HTTP secret header routes secret to encrypted vault
    pasteInto(pasteBox, "https://mcp.example.com/mcp\nAuthorization: Bearer static-tok-123456");
    expect(within(dialog).getByRole("status")).toHaveTextContent(/1 header.*1 secret field routed to encrypted vault/i);

    // Multi-server paste: placeholder remote server is unchecked; ready stdio server is selected
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear" }));
    pasteInto(
      pasteBox,
      JSON.stringify({
        mcpServers: {
          fetch: { command: "uvx", args: ["mcp-server-fetch"] },
          authed: { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer YOUR_API_KEY" } },
        },
      }),
    );

    const multiRegion = within(dialog).getByRole("region", { name: "Parsed MCP servers" });
    expect(within(multiRegion).getByText("Placeholder value")).toBeInTheDocument();
    expect(within(multiRegion).getByText(/1 secret · vault/i)).toBeInTheDocument();
    expect(within(multiRegion).getByRole("button", { name: "Add selected (1)" })).toBeInTheDocument();

    // While batch add is in flight, dialog Close button is disabled via connectionPending
    fireEvent.click(within(multiRegion).getByRole("button", { name: "Add selected (1)" }));
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeDisabled();

    resolveCreate();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Close" })).not.toBeDisabled());

    // Added server is deselected, marked Added, and Add selected (0) is disabled to prevent duplicate creation
    expect(within(multiRegion).getByText("Added")).toBeInTheDocument();
    expect(within(multiRegion).getByRole("checkbox", { name: "Select fetch" })).toBeDisabled();
    expect(within(multiRegion).getByRole("button", { name: "Add selected (0)" })).toBeDisabled();
  });

  it("authorizes the new remote connection when the operator chooses Copy & authorize", async () => {
    const remote = {
      id: "copied-remote", displayName: "Atlas", kind: "remote", serverUrl: "https://atlas.example/mcp",
      enabled: true, authMode: "oauth", configured: false, state: "disconnected", createdAt: 1, updatedAt: 1,
    } satisfies McpConnectionStatus;
    const scanResponse: ScanAgentMcpConfigsResponse = {
      candidates: [{
        importId: "codex-atlas", sourceId: "codex", sourceLabel: "Codex", scope: "user",
        configPath: "/Users/operator/.codex/config.toml", serverName: "Atlas", suggestedName: "Atlas",
        kind: "remote", serverUrl: remote.serverUrl, transport: "http", headers: [], secretCount: 0,
        hasPlaceholders: false, canDirectImport: true, conflict: "none", warnings: [],
      }],
      sources: [], warnings: [],
    };
    const api = createApi({
      scanAgentMcpConfigs: vi.fn(async () => scanResponse),
      copyAgentMcpConfig: vi.fn(async () => ({ connection: remote })),
      authorizeMcpConnection: vi.fn(async () => ({ connection: remote })),
    });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Import from Agent CLIs" }));
    fireEvent.click(await screen.findByRole("button", { name: "Copy & authorize" }));
    await waitFor(() => expect(api.authorizeMcpConnection).toHaveBeenCalledWith({ connectionId: remote.id }));
    expect(api.copyAgentMcpConfig).toHaveBeenCalledWith({
      importId: "codex-atlas",
      displayName: "Atlas",
      configPath: "/Users/operator/.codex/config.toml",
    });
  });

  it("deduplicates equivalent servers across CLIs in Copy all ready", async () => {
    const scanResponse: ScanAgentMcpConfigsResponse = {
      candidates: [
        {
          importId: "imp-claude-fetch",
          sourceId: "claude_code",
          sourceLabel: "Claude Code",
          scope: "user",
          configPath: "/Users/operator/.claude.json",
          serverName: "fetch",
          suggestedName: "fetch",
          kind: "stdio",
          command: "uvx",
          args: ["mcp-server-fetch"],
          env: [],
          secretCount: 0,
          hasPlaceholders: false,
          canDirectImport: true,
          conflict: "none",
          warnings: [],
        },
        {
          importId: "imp-cursor-fetch",
          sourceId: "cursor",
          sourceLabel: "Cursor",
          scope: "user",
          configPath: "/Users/operator/.cursor/mcp.json",
          serverName: "fetch-copy",
          suggestedName: "fetch-copy",
          kind: "stdio",
          command: "/opt/homebrew/bin/uvx",
          args: ["mcp-server-fetch"],
          env: [],
          secretCount: 0,
          hasPlaceholders: false,
          canDirectImport: true,
          conflict: "none",
          warnings: [],
        },
        {
          importId: "imp-codex-linear",
          sourceId: "codex",
          sourceLabel: "Codex",
          scope: "user",
          configPath: "/Users/operator/.codex/config.toml",
          serverName: "linear",
          suggestedName: "linear",
          kind: "remote",
          serverUrl: "https://mcp.linear.app/mcp",
          transport: "http",
          headers: [],
          secretCount: 0,
          hasPlaceholders: false,
          canDirectImport: true,
          conflict: "none",
          warnings: [],
        },
      ],
      sources: [],
      warnings: [],
    };

    const api = createApi({
      scanAgentMcpConfigs: vi.fn(async () => scanResponse),
    });

    render(
      <PluginsSettings
        desktopApi={api}
        snapshot={createSnapshot()}
        onMcpGatewayEnabledChange={vi.fn(async () => undefined)}
      />,
    );
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "Import from Agent CLIs" }));
    const dialog = screen.getByRole("dialog", { name: "Import from Agent CLIs" });

    // 3 candidates, but Claude + Cursor declare the same uvx fetch server -> Copy all ready (2)
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Copy all ready (2)" })).toBeInTheDocument(),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy all ready (2)" }));

    await waitFor(() => expect(api.copyAgentMcpConfig).toHaveBeenCalledTimes(2));
    expect(api.copyAgentMcpConfig).toHaveBeenCalledWith({
      importId: "imp-claude-fetch",
      displayName: "fetch",
      configPath: "/Users/operator/.claude.json",
    });
    expect(api.copyAgentMcpConfig).toHaveBeenCalledWith({
      importId: "imp-codex-linear",
      displayName: "linear",
      configPath: "/Users/operator/.codex/config.toml",
    });
  });

  it("uses single-scan copyAgentMcpConfigs for bulk copy, skips disabled candidates, and ignores stale scan responses", async () => {
    let resolveInitialScan!: (value: ScanAgentMcpConfigsResponse) => void;
    let scanCallCount = 0;

    const freshScan: ScanAgentMcpConfigsResponse = {
      candidates: [
        {
          importId: "imp-fresh-a",
          sourceId: "claude_code",
          sourceLabel: "Claude Code",
          scope: "user",
          configPath: "/Users/alice/.claude.json",
          serverName: "alpha",
          suggestedName: "alpha",
          kind: "remote",
          serverUrl: "https://alpha.example.com/mcp",
          transport: "http",
          headers: [],
          secretCount: 0,
          hasPlaceholders: false,
          canDirectImport: true,
          conflict: "none",
          warnings: [],
        },
        {
          importId: "imp-fresh-b",
          sourceId: "codex",
          sourceLabel: "Codex",
          scope: "user",
          configPath: "/Users/alice/.codex/config.toml",
          serverName: "beta",
          suggestedName: "beta",
          kind: "remote",
          serverUrl: "https://beta.example.com/mcp",
          transport: "http",
          headers: [],
          secretCount: 0,
          hasPlaceholders: false,
          canDirectImport: true,
          conflict: "none",
          warnings: [],
        },
        {
          importId: "imp-disabled",
          sourceId: "cursor",
          sourceLabel: "Cursor",
          scope: "user",
          configPath: "/Users/alice/.cursor/mcp.json",
          serverName: "muted",
          suggestedName: "muted",
          kind: "remote",
          serverUrl: "https://muted.example.com/mcp",
          transport: "http",
          headers: [],
          disabled: true,
          secretCount: 0,
          hasPlaceholders: false,
          canDirectImport: true,
          conflict: "none",
          warnings: [],
        },
      ],
      sources: [],
      warnings: [],
    };

    const staleScan: ScanAgentMcpConfigsResponse = {
      candidates: [
        {
          importId: "imp-stale",
          sourceId: "claude_code",
          sourceLabel: "Claude Code",
          scope: "user",
          configPath: "/Users/alice/.claude.json",
          serverName: "stale-server",
          suggestedName: "stale-server",
          kind: "remote",
          serverUrl: "https://stale.example.com/mcp",
          transport: "http",
          headers: [],
          secretCount: 0,
          hasPlaceholders: false,
          canDirectImport: true,
          conflict: "none",
          warnings: [],
        },
      ],
      sources: [],
      warnings: [],
    };

    const copyAgentMcpConfigs = vi.fn(async ({ items }) => ({
      copied: items.map((item: { importId: string }) => ({
        importId: item.importId,
        connection: {
          id: item.importId,
          displayName: item.importId,
          serverUrl: "https://example.com/mcp",
          authMode: "oauth" as const,
          kind: "remote" as const,
          enabled: true,
          toolApproval: "auto" as const,
          state: "disconnected" as const,
          hasStoredCredentials: false,
          toolCount: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      })),
      failed: [] as Array<{ importId: string; error: string }>,
    }));

    const api = createApi({
      scanAgentMcpConfigs: vi.fn(async () => {
        scanCallCount += 1;
        if (scanCallCount === 1) {
          return await new Promise<ScanAgentMcpConfigsResponse>((resolve) => {
            resolveInitialScan = resolve;
          });
        }
        return freshScan;
      }),
      copyAgentMcpConfigs,
      pickDirectoryFromDisk: vi.fn(async () => ({ canceled: false, path: "/work/repo" })),
    });

    const onMcpGatewayEnabledChange = vi.fn(async () => undefined);
    const snapshot = createSnapshot();
    const { rerender } = render(
      <PluginsSettings
        desktopApi={api}
        snapshot={snapshot}
        onMcpGatewayEnabledChange={onMcpGatewayEnabledChange}
      />,
    );
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Import from Agent CLIs" }));
    const dialog = screen.getByRole("dialog", { name: "Import from Agent CLIs" });
    await waitFor(() => expect(scanCallCount).toBe(1));

    // Trigger scan #2 while scan #1 is still in flight by passing a fresh desktopApi reference.
    const api2 = { ...api };
    rerender(
      <PluginsSettings
        desktopApi={api2}
        snapshot={snapshot}
        onMcpGatewayEnabledChange={onMcpGatewayEnabledChange}
      />,
    );
    await waitFor(() => expect(scanCallCount).toBe(2));
    // Scan #2 resolves immediately with freshScan before scan #1 finishes.
    await waitFor(() => expect(within(dialog).getByText("alpha")).toBeInTheDocument());

    // Now resolve the older scan #1 out of order; staleScan must NOT overwrite freshScan.
    resolveInitialScan(staleScan);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(within(dialog).getByText("alpha")).toBeInTheDocument();
    expect(within(dialog).queryByText("stale-server")).not.toBeInTheDocument();

    // Disabled candidate ("muted") is excluded from "Copy all ready (2)"
    expect(within(dialog).getByText("Disabled in source")).toBeInTheDocument();

    // Verify uncaught IPC rejection in bulk copy surfaces an error banner cleanly.
    copyAgentMcpConfigs.mockRejectedValueOnce(new Error("Only local owner windows can import."));
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy all ready (2)" }));
    await waitFor(() =>
      expect(within(dialog).getByRole("alert")).toHaveTextContent("Only local owner windows can import."),
    );

    // Partial/per-row failure records row errors, and a subsequent successful bulk copy clears them.
    copyAgentMcpConfigs.mockResolvedValueOnce({
      copied: [],
      failed: [
        { importId: "imp-fresh-a", error: "Transient A" },
        { importId: "imp-fresh-b", error: "Transient B" },
      ],
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy all ready (2)" }));
    await waitFor(() => expect(within(dialog).getByText("Transient A")).toBeInTheDocument());
    expect(within(dialog).getByText("Transient B")).toBeInTheDocument();

    const listCallsBefore = (api.listMcpConnections as ReturnType<typeof vi.fn>).mock.calls.length;
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy all ready (2)" }));

    await waitFor(() => expect(within(dialog).queryByText("Transient A")).not.toBeInTheDocument());
    expect(within(dialog).queryByText("Transient B")).not.toBeInTheDocument();
    expect(copyAgentMcpConfigs).toHaveBeenLastCalledWith({
      items: [
        { importId: "imp-fresh-a", configPath: "/Users/alice/.claude.json" },
        { importId: "imp-fresh-b", configPath: "/Users/alice/.codex/config.toml" },
      ],
    });
    // Batch copy refreshes connections ONCE instead of once per copied item.
    await waitFor(() =>
      expect((api.listMcpConnections as ReturnType<typeof vi.fn>).mock.calls.length).toBe(listCallsBefore + 1),
    );
  });

  it("preserves HTTP headers for SSE remote servers in batch quick-paste import", async () => {
    const api = createApi();
    render(
      <PluginsSettings
        desktopApi={api}
        onMcpGatewayEnabledChange={vi.fn(async () => undefined)}
        snapshot={createSnapshot()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Plugin store" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add server" }));

    const quickPaste = await screen.findByLabelText(/Quick paste/i);
    fireEvent.change(quickPaste, {
      target: {
        value: JSON.stringify({
          mcpServers: {
            "sse-acme": {
              type: "sse",
              url: "https://sse.acme.example/sse",
              headers: {
                "X-API-Key": "sse-live-secret-999",
                "X-Tenant": "acme",
              },
            },
            "http-acme": {
              url: "https://http.acme.example/mcp",
            },
          },
        }),
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Parse" }));

    const multiRegion = await screen.findByRole("region", { name: "Parsed MCP servers" });
    fireEvent.click(within(multiRegion).getByRole("button", { name: "Add selected (2)" }));

    await waitFor(() => expect(api.createMcpConnection).toHaveBeenCalledTimes(2));
    expect(api.createMcpConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: "sse-acme",
        serverUrl: "https://sse.acme.example/sse",
        headers: [
          { name: "X-API-Key", secret: true, value: "sse-live-secret-999" },
          { name: "X-Tenant", secret: false, value: "acme" },
        ],
      }),
    );
  });
});
