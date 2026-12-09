import { createRoot, type Root } from "react-dom/client";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import type { InspectGithubMcpSetupRequest, InspectGithubMcpSetupResponse } from "@pwragent/shared/github-mcp";
import { PluginsSettings } from "../src/renderer/src/features/settings/PluginsSettings";
import {
  resetCachedGithubEnterpriseHosts,
  writeCachedGithubEnterpriseHosts,
} from "../src/renderer/src/features/settings/github-enterprise-discovery-cache";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import {
  checkInteractiveHitTests,
  checkNoHorizontalOverflow,
  type InvariantViolation,
} from "./ui-invariants";
import "../src/renderer/src/styles/app.css";

export type GithubMcpGheScenario =
  | "list-suggested"
  | "list-installed"
  | "ghe-missing-binary";

export type GithubMcpGheFixtureConfig = {
  theme: "dark" | "light";
  scenario: GithubMcpGheScenario;
};

declare global {
  interface Window {
    githubMcpGheFixture?: {
      mount: (config: GithubMcpGheFixtureConfig) => Promise<void>;
      checkInvariants: (selector?: string) => {
        violations: InvariantViolation[];
        checkedControls: number;
        hitTestedControls: number;
      };
    };
  }
}

function createSnapshot(): DesktopSettingsSnapshot {
  const codexHome = "/Users/fixture/.codex";
  return {
    configPath: "/Users/fixture/.pwragent/profiles/default/config.toml",
    general: {
      mcpGatewayEnabled: { value: true, source: "config" },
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
          profileRoot: `${codexHome}/profiles`,
          effectiveCodexHome: codexHome,
          profiles: [
            {
              name: "",
              displayName: "System default",
              codexHome,
              source: "default",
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

function makeConnection(overrides: Partial<McpConnectionStatus>): McpConnectionStatus {
  return {
    id: "github-public",
    displayName: "GitHub",
    serverUrl: "github:github-public",
    authMode: "none",
    kind: "github",
    enabled: true,
    configured: true,
    state: "ready",
    toolApproval: "auto",
    createdAt: 0,
    updatedAt: 0,
    github: {
      account: "gh_cli",
      server: "hosted",
      toolsets: ["context", "repos", "issues", "users"],
      readOnly: false,
      skills: true,
    },
    githubAccount: {
      source: "gh_cli",
      state: "ready",
      login: "slee",
      scopes: ["repo", "read:org"],
    },
    discovery: {
      state: "ready",
      lastSuccessAt: 1700000000000,
    },
    ...overrides,
  };
}

function buildScenario(scenario: GithubMcpGheScenario): {
  connections: McpConnectionStatus[];
  toolCounts: Record<string, number>;
  cachedHosts?: string[];
  inspect: (request?: InspectGithubMcpSetupRequest) => Promise<InspectGithubMcpSetupResponse>;
} {
  const localCommand = scenario === "ghe-missing-binary"
    ? undefined
    : "/opt/homebrew/bin/github-mcp-server";

  const inspect = async (request?: InspectGithubMcpSetupRequest): Promise<InspectGithubMcpSetupResponse> => {
    const enterpriseHosts: InspectGithubMcpSetupResponse["enterpriseHosts"] = [
      { host: "acme.ghe.com", deployment: "tenant", login: "slee_acme", accounts: ["slee_acme"] },
      { host: "github.acme.com", deployment: "server", login: "slee", accounts: ["slee"] },
    ];
    if (request?.discoverOnly) {
      return {
        ...(localCommand ? { localCommand } : {}),
        enterpriseHosts,
        discovery: "ready",
      };
    }
    const host = request?.host ?? "github.com";
    const cli = host === "signed-out.acme.com"
      ? { source: "gh_cli" as const, state: "signed_out" as const }
      : {
        source: "gh_cli" as const,
        state: "ready" as const,
        login: host === "acme.ghe.com" ? "slee_acme" : "slee",
        scopes: ["repo", "read:org"],
      };
    return {
      cli,
      ...(localCommand ? { localCommand } : {}),
      enterpriseHosts,
      discovery: "ready",
    };
  };

  if (scenario === "list-suggested") {
    return {
      connections: [
        makeConnection({
          id: "builtin:sandboxer",
          displayName: "Sandboxer",
          serverUrl: "https://sandboxer.example/mcp",
          kind: "sandboxer",
          authMode: "oauth",
          configured: false,
          state: "disconnected",
          github: undefined,
          githubAccount: undefined,
          discovery: { state: "untested" },
        }),
      ],
      toolCounts: {},
      cachedHosts: ["acme.ghe.com", "github.acme.com"],
      inspect,
    };
  }

  if (scenario === "list-installed") {
    return {
      connections: [
        makeConnection({
          id: "github-public",
          displayName: "GitHub",
        }),
        makeConnection({
          id: "github-tenant",
          displayName: "Acme GitHub",
          serverUrl: "github:github-tenant",
          github: {
            host: "acme.ghe.com",
            account: "token",
            server: "hosted",
            toolsets: ["context", "repos", "issues", "users"],
            readOnly: true,
            skills: true,
          },
          githubAccount: {
            source: "token",
            state: "ready",
            login: "slee_acme",
          },
          discovery: {
            state: "ready",
            lastSuccessAt: 1700000000000,
          },
        }),
        makeConnection({
          id: "github-ghes-signed-out",
          displayName: "GitHub · github.acme.com",
          serverUrl: "github:github-ghes-signed-out",
          configured: false,
          github: {
            host: "github.acme.com",
            account: "gh_cli",
            server: "local",
            command: "/opt/homebrew/bin/github-mcp-server",
            toolsets: ["context", "repos", "issues", "users"],
            readOnly: false,
            skills: false,
          },
          githubAccount: {
            source: "gh_cli",
            state: "signed_out",
          },
          discovery: { state: "untested" },
        }),
        makeConnection({
          id: "github-ghes-missing",
          displayName: "GHES staging",
          serverUrl: "github:github-ghes-missing",
          configured: false,
          githubSetupProblem: "server_missing",
          github: {
            host: "ghes-staging.acme.com",
            account: "gh_cli",
            server: "local",
            command: "/opt/homebrew/bin/github-mcp-server",
            toolsets: ["context", "repos", "issues", "users"],
            readOnly: false,
            skills: false,
          },
          githubAccount: {
            source: "gh_cli",
            state: "ready",
            login: "slee",
          },
          discovery: { state: "untested" },
        }),
      ],
      toolCounts: {
        "github-public": 38,
        "github-tenant": 41,
      },
      inspect,
    };
  }

  return {
    connections: [],
    toolCounts: {},
    inspect,
  };
}

let root: Root | undefined;

async function waitTwoFrames(): Promise<void> {
  await document.fonts.ready;
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

window.githubMcpGheFixture = {
  async mount(config: GithubMcpGheFixtureConfig) {
    if (config.theme === "light") {
      document.documentElement.setAttribute("data-theme", "light");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    document.documentElement.setAttribute("data-platform", "darwin");

    resetCachedGithubEnterpriseHosts();
    const scenarioData = buildScenario(config.scenario);
    if (scenarioData.cachedHosts) {
      writeCachedGithubEnterpriseHosts(scenarioData.cachedHosts);
    }

    const desktopApi = {
      listMcpConnections: async () => ({ connections: scenarioData.connections }),
      listMcpConnectionTools: async (req: { connectionId: string }) => {
        const count = scenarioData.toolCounts[req.connectionId] ?? 0;
        return {
          tools: Array.from({ length: count }, (_, i) => ({
            name: `tool_${i}`,
            description: `Fixture tool ${i}`,
          })),
          toolCount: count,
        };
      },
      listCodexMcpServers: async () => ({
        servers: [],
        codexHome: "/Users/fixture/.codex",
        detail: "toolsAndAuthOnly",
      }),
      reloadCodexMcpServers: async () => ({ codexHome: "/Users/fixture/.codex", queued: true }),
      removeCodexMcpServer: async () => undefined,
      startCodexMcpServerLogin: async () => undefined,
      onAgentEvent: () => () => undefined,
      inspectGithubMcpSetup: scenarioData.inspect,
      testGithubMcpConnection: async (req: { github: { host?: string } }) => ({
        ok: true as const,
        account: {
          source: "gh_cli" as const,
          state: "ready" as const,
          login: req.github.host === "acme.ghe.com" ? "slee_acme" : "slee",
          scopes: ["repo", "read:org"],
        },
        toolCount: req.github.host === "acme.ghe.com" ? 41 : 38,
        skillCount: 6,
        elapsedMs: 140,
      }),
      createMcpConnection: async () => ({ connection: makeConnection({}) }),
      updateMcpConnection: async () => ({ connection: makeConnection({}) }),
      probeMcpConnection: async (req: { serverUrl: string }) => {
        if (req.serverUrl.includes("copilot-api.acme.ghe.com")) {
          return {
            ok: false as const,
            problem: "github_server" as const,
            githubHost: "acme.ghe.com",
            message: "That is GitHub's MCP server for acme.ghe.com. Set it up as GitHub Enterprise, which signs in with gh for acme.ghe.com or a token.",
          };
        }
        return {
          ok: true as const,
          serverUrl: req.serverUrl,
          authMode: "oauth" as const,
          issuer: "https://auth.example.com",
        };
      },
      onMcpConnectionsChanged: () => () => undefined,
      copyText: async () => undefined,
    } as unknown as DesktopApi;

    const container = document.getElementById("root")!;
    if (root) root.unmount();
    root = createRoot(container);
    root.render(
      <div className="settings-screen" style={{ display: "flex", minHeight: "100vh", background: "var(--bg)" }}>
        <main className="settings-main" style={{ flex: 1, minWidth: 0 }}>
          <div className="settings-content" style={{ maxWidth: 880, margin: "0 auto", padding: "24px 20px" }}>
            <PluginsSettings
              desktopApi={desktopApi}
              snapshot={createSnapshot()}
              onMcpGatewayEnabledChange={async () => undefined}
            />
          </div>
        </main>
      </div>,
    );
    await waitTwoFrames();
  },

  checkInvariants(selector?: string) {
    const surface = selector
      ? document.querySelector<HTMLElement>(selector)
      : document.querySelector<HTMLElement>(".settings-content");
    if (!surface) {
      throw new Error(`Surface not found for selector: ${selector ?? ".settings-content"}`);
    }
    const overflow = checkNoHorizontalOverflow(surface, {
      surface: "github-mcp-ghe",
    });
    const hitTests = checkInteractiveHitTests(surface, {
      surface: "github-mcp-ghe",
      clipElement: surface,
      probeCorners: true,
    });
    return {
      violations: [...overflow.violations, ...hitTests.violations],
      checkedControls: overflow.checkedControls,
      hitTestedControls: hitTests.checked,
    };
  },
};

document.body.dataset.fixtureReady = "true";
