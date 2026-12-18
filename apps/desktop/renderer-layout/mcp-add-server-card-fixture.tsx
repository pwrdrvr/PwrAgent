import { createRoot, type Root } from "react-dom/client";
import type {
  McpConnectionStatus,
  ProbeMcpConnectionResponse,
} from "@pwragent/shared/contracts/mcp-connections";
import {
  McpAddServerCard,
  type McpAddRequest,
} from "../src/renderer/src/features/settings/McpAddServerCard";
import { SettingsSection } from "../src/renderer/src/features/settings/SettingsLayout";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import {
  checkFocusRingContainment,
  checkInteractiveHitTests,
  checkNoHorizontalOverflow,
  type InvariantViolation,
} from "./ui-invariants";
import "../src/renderer/src/styles/app.css";

export type McpAddCardScenario =
  | "collapsed"
  | "remote-oauth-multi"
  | "remote-401-headers"
  | "remote-custom-oauth"
  | "remote-ipc-token"
  | "local-command"
  | "batch-paste";

export type McpAddCardFixtureConfig = {
  theme: "dark" | "light";
  scenario: McpAddCardScenario;
  scrollContainerHeight?: number;
};

declare global {
  interface Window {
    mcpAddCardAuditFixture?: {
      mount: (config: McpAddCardFixtureConfig) => Promise<void>;
      checkInvariants: () => {
        violations: InvariantViolation[];
        checkedControls: number;
        hitTestedControls: number;
      };
      checkActiveFocusRing: () => {
        checked: boolean;
        violations: InvariantViolation[];
      };
    };
  }
}

const ATLASSIAN_URL = "https://mcp.atlassian.com/v2/mcp";
const LONG_URL =
  "https://very-long-internal-mcp-gateway.engineering.corp.example.com/api/v2/workspace-endpoint/mcp";

const EXISTING_CONNECTIONS: McpConnectionStatus[] = [
  {
    id: "atlassian-work",
    displayName: "Atlassian Rovo - Work",
    serverUrl: ATLASSIAN_URL,
    authMode: "oauth",
    kind: "remote",
    enabled: true,
    configured: true,
    state: "ready",
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "atlassian-client",
    displayName: "Atlassian Rovo - Client",
    serverUrl: ATLASSIAN_URL,
    authMode: "oauth",
    kind: "remote",
    enabled: true,
    configured: true,
    state: "ready",
    createdAt: 2,
    updatedAt: 2,
  },
  {
    id: "corp-primary",
    displayName: "Corp Gateway",
    serverUrl: LONG_URL,
    authMode: "oauth",
    kind: "remote",
    enabled: true,
    configured: true,
    state: "ready",
    createdAt: 3,
    updatedAt: 3,
  },
];

function buildDesktopApi(scenario: McpAddCardScenario): DesktopApi {
  const probeMcpConnection = async ({
    serverUrl,
  }: {
    serverUrl: string;
  }): Promise<ProbeMcpConnectionResponse> => {
    if (scenario === "remote-401-headers") {
      return {
        ok: true,
        serverUrl,
        authMode: "none",
        requiresHeaders: true,
        httpStatus: 401,
      };
    }
    if (scenario === "remote-custom-oauth") {
      return {
        ok: true,
        serverUrl,
        authMode: "oauth",
        requiresCustomOAuthClient: true,
        issuer: "https://sso.identity-provider.corp.example.com",
      };
    }
    if (scenario === "remote-ipc-token") {
      return {
        ok: true,
        serverUrl,
        authMode: "none",
        needsIpcBearer: true,
      };
    }
    return {
      ok: true,
      serverUrl,
      authMode: "oauth",
      serverName: "Atlassian Rovo",
      toolCount: 18,
    };
  };

  return {
    probeMcpConnection,
    testMcpStdioConnection: async () => ({
      ok: false,
      problem: "exited",
      message: "Server exited with code 1 before responding to initialize.",
      stderr: "Error: ENOENT config missing",
    }),
    createMcpConnection: async () => ({
      connectionId: "created-1",
      connection: EXISTING_CONNECTIONS[0]!,
    }),
  } as unknown as DesktopApi;
}

function buildRequest(scenario: McpAddCardScenario, seq: number): McpAddRequest {
  if (scenario === "collapsed") return { seq: 0 };
  if (scenario === "remote-oauth-multi") {
    return {
      seq,
      prefill: {
        kind: "remote",
        serverUrl: ATLASSIAN_URL,
        name: "Atlassian Rovo - Work",
        selectName: false,
      },
    };
  }
  if (scenario === "remote-401-headers") {
    return {
      seq,
      prefill: {
        kind: "remote",
        serverUrl: LONG_URL,
        name: "Private API",
      },
    };
  }
  if (scenario === "remote-custom-oauth") {
    return {
      seq,
      prefill: {
        kind: "remote",
        serverUrl: LONG_URL,
        name: "Enterprise OAuth",
        remoteDraft: {
          headers: [],
          oauthClient: {
            clientId: "",
            clientSecret: "top-secret",
            storedSecret: false,
            removeSecret: false,
            issuer: "",
            tokenEndpoint: "",
          },
        },
      },
    };
  }
  if (scenario === "remote-ipc-token") {
    return {
      seq,
      prefill: {
        kind: "remote",
        serverUrl: "unix:///tmp/pwragent-local-mcp-server.sock#/mcp",
        name: "Local IPC",
      },
    };
  }
  if (scenario === "local-command") {
    return {
      seq,
      prefill: {
        kind: "local",
        name: "Filesystem",
        localDraft: {
          commandLine: "npx -y @modelcontextprotocol/server-filesystem /Users/dev/workspace",
          cwd: "/Users/dev/workspace",
          env: [{ key: "env-1", name: "API_TOKEN", value: "tok-123", secret: true, stored: false }],
        },
      },
    };
  }
  return { seq };
}

let root: Root | null = null;
let mountSeq = 0;

function waitTwoFrames(): Promise<void> {
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

window.mcpAddCardAuditFixture = {
  async mount(config: McpAddCardFixtureConfig) {
    document.documentElement.setAttribute("data-theme", config.theme);
    document.documentElement.setAttribute("data-platform", "darwin");
    document.body.style.margin = "0";
    document.body.style.background = "var(--bg-app)";

    const container = document.getElementById("root")!;
    if (root) {
      root.unmount();
      root = null;
    }
    root = createRoot(container);
    mountSeq += 1;

    const desktopApi = buildDesktopApi(config.scenario);
    const request = buildRequest(config.scenario, mountSeq);

    root.render(
      <div className="settings-shell" style={{ minHeight: "100vh", display: "block" }}>
        <main
          className="settings-content"
          style={{
            margin: "0 auto",
            maxWidth: 860,
            padding: "20px 16px",
            ...(config.scrollContainerHeight
              ? { height: config.scrollContainerHeight, overflowY: "auto" }
              : {}),
          }}
        >
          <h1 className="settings-panel__title" style={{ margin: "0 0 12px" }}>
            Plugins &amp; MCPs
          </h1>
          <SettingsSection eyebrow="PwrAgent gateway" title="PwrAgent-managed connections">
            <div style={{ padding: "12px 16px" }}>
              <McpAddServerCard
                busy={false}
                connections={EXISTING_CONNECTIONS}
                desktopApi={desktopApi}
                githubAvailable={true}
                request={request}
                onAdded={async () => undefined}
                onBatchAdded={async () => undefined}
                onOpenGithub={() => undefined}
                onShowConnection={() => undefined}
              />
            </div>
          </SettingsSection>
        </main>
      </div>,
    );
    await waitTwoFrames();
  },

  checkInvariants() {
    const target = document.querySelector(".settings-content");
    if (!target) {
      throw new Error("Invariant target .settings-content not found");
    }
    const overflow = checkNoHorizontalOverflow(target, {
      surface: "mcp-add-server-card",
    });
    const hitTests = checkInteractiveHitTests(target, {
      surface: "mcp-add-server-card",
      clipElement: target,
      probeCorners: true,
    });
    return {
      violations: [...overflow.violations, ...hitTests.violations],
      checkedControls: overflow.checkedControls,
      hitTestedControls: hitTests.checked,
    };
  },

  checkActiveFocusRing() {
    const active = document.activeElement;
    const clipRoot = document.querySelector(".settings-content");
    const card = document.querySelector(".settings-mcp-add");
    if (!(active instanceof HTMLElement) || !clipRoot || !card || !card.contains(active)) {
      return { checked: false, violations: [] };
    }
    return {
      checked: true,
      violations: checkFocusRingContainment(active, clipRoot, {
        surface: "mcp-add-server-card",
        alreadyFocused: true,
      }),
    };
  },
};

document.body.dataset.fixtureReady = "true";
