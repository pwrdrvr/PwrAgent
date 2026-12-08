import type { CodexMcpAuthStatus } from "./contracts/agent";
import {
  isSandboxerAccountLimited,
  type McpConnectionStatus,
} from "./contracts/mcp-connections";
import { isMcpIpcUrl } from "./mcp-ipc-url";
import {
  describeGithubMcpAccount,
  githubMcpAccountHeadline,
  githubMcpHost,
} from "./github-mcp";

/**
 * One wording for the Codex MCP sign-in enum, shared by every surface that
 * renders it: the Settings → Plugins & MCPs pane and the thread rail's MCP
 * inventory panel.
 *
 * Two rules the previous per-surface copies broke:
 *
 * - Each label names the **state the operator is in**, never the protocol
 *   mechanism. `oAuth` used to render as "OAuth", which answers a question
 *   nobody asked; it means Codex holds OAuth credentials, so it reads
 *   "Signed in".
 * - `unsupported` means the server authenticates nobody. It used to render as
 *   "No login", which scans as *not logged in* — the opposite of the truth,
 *   and the majority state on a typical profile.
 */
export type McpAuthStatusPresentation = {
  /** Chip text. */
  label: string;
  /** Longer sentence for a title/tooltip. */
  description: string;
  /**
   * Chip tone. `notLoggedIn` is the only state that needs the operator, so it
   * is the only one that earns a warning; the rest are healthy or neutral. A
   * failed *startup* is a separate axis and owns the danger tone.
   */
  tone: "ok" | "warn" | "neutral";
  /** Whether this state can start an interactive sign-in. */
  canSignIn: boolean;
};

const PRESENTATIONS: Record<CodexMcpAuthStatus, McpAuthStatusPresentation> = {
  oAuth: {
    label: "Signed in",
    description:
      "Signed in with OAuth. PwrAgent proves the credential when the server next starts.",
    tone: "ok",
    canSignIn: true,
  },
  bearerToken: {
    label: "Signed in · token",
    description:
      "A bearer token is configured for this server. It is a working credential, just not an interactive one.",
    tone: "ok",
    canSignIn: false,
  },
  notLoggedIn: {
    label: "Sign-in required",
    description: "This server needs an interactive sign-in before it can publish tools.",
    tone: "warn",
    canSignIn: true,
  },
  unsupported: {
    label: "No sign-in needed",
    description: "This server does not authenticate. Nothing to sign in to.",
    tone: "neutral",
    canSignIn: false,
  },
  unknown: {
    label: "Sign-in state unknown",
    description:
      "The running Codex build did not report a sign-in state for this server.",
    tone: "neutral",
    canSignIn: false,
  },
};

export function describeMcpAuthStatus(
  status: CodexMcpAuthStatus,
): McpAuthStatusPresentation {
  return PRESENTATIONS[status];
}

export function formatMcpAuthStatus(status: CodexMcpAuthStatus): string {
  return describeMcpAuthStatus(status).label;
}

/**
 * The same chip for a PwrAgent-managed connection.
 *
 * Settings → Plugins & MCPs lists both kinds of server one above the other, and they
 * used to describe one state in two dialects: a Codex server with no
 * credentials read `Sign-in required` while a managed one in the same position
 * read `Not set up`, and a working one read `Signed in` in one list and
 * `Ready` in the other. A managed connection is always OAuth, so it maps onto
 * two of the Codex states and takes their label and tone verbatim.
 *
 * Only the description differs, because it names who holds the credential:
 * PwrAgent here, Codex there.
 */
export function describeMcpConnectionAuth(
  connection: Pick<McpConnectionStatus, "configured" | "state"> & Partial<Pick<McpConnectionStatus, "authMode" | "kind" | "serverUrl" | "headers" | "oauthClient" | "sandboxerCliState" | "detail" | "github" | "githubAccount" | "githubSetupProblem">>,
): McpAuthStatusPresentation {
  if (connection.kind === "pwrsnap" || connection.kind === "pwrgit") {
    // PwrAgent starts the app's bundled relay, and the app asks the operator
    // to approve each session in its own window.
    const app = connection.kind === "pwrsnap" ? "PwrSnap" : "PwrGit";
    return connection.configured
      ? {
          // Nothing is approved ahead of time; each session asks again.
          label: `Approves in ${app}`,
          description: `PwrAgent starts ${app}'s local relay for each thread. ${app} asks you to approve each session.`,
          tone: "ok",
          canSignIn: false,
        }
      : {
          label: "Update needed",
          description: connection.detail ?? `Update ${app}, then turn on Local Agent Access.`,
          tone: "warn",
          canSignIn: false,
        };
  }
  if (connection.kind === "github") {
    // PwrAgent signs in to nothing itself: the GitHub CLI holds the login,
    // or the operator pasted a token.
    const cli = connection.github?.account !== "token";
    const host = githubMcpHost(connection.github);
    if (connection.githubSetupProblem === "needs_local_server") {
      return {
        label: "Needs a local server",
        description: connection.detail ?? `GitHub hosts no MCP server for ${host}. Edit this connection to run github-mcp-server on this computer.`,
        tone: "warn",
        canSignIn: false,
      };
    }
    if (connection.githubSetupProblem === "server_missing") {
      return {
        label: "Server missing",
        description: connection.detail ?? "github-mcp-server isn't installed on this computer. Install it, or Edit to point at your copy.",
        tone: "warn",
        canSignIn: false,
      };
    }
    return connection.configured
      ? {
          label: cli ? "GitHub CLI sign-in" : "Personal access token",
          description: cli
            ? "PwrAgent asks gh for its token each time the server connects and never stores it."
            : "The token is stored encrypted in this profile and never shown again.",
          tone: "ok",
          canSignIn: false,
        }
      : {
          label: connection.githubAccount ? githubMcpAccountHeadline(connection.githubAccount) : "Not signed in",
          description: connection.detail
            ?? (connection.githubAccount ? describeGithubMcpAccount(connection.githubAccount, host) : "Check this connection's GitHub account."),
          tone: "warn",
          canSignIn: false,
        };
  }
  if (connection.kind === "boat") {
    // PwrAgent holds the pasted key; no agent, sandbox or peer ever sees it.
    return connection.configured
      ? {
          label: "API key",
          description: "The Boat API key is stored encrypted in this profile. Only PwrAgent's Boat server reads it.",
          tone: "ok",
          canSignIn: false,
        }
      : {
          label: connection.state === "reauthorization_required" ? "Key rejected" : "Not connected",
          description: connection.detail ?? "Paste a Boat API key to connect.",
          tone: "warn",
          canSignIn: false,
        };
  }
  if (connection.authMode === "none") {
    if (connection.kind === "remote") {
      if (connection.serverUrl && isMcpIpcUrl(connection.serverUrl)) {
        return {
          label: "Local IPC",
          description: "Connects over a local socket or named pipe on this computer. Access is approved in the server app.",
          tone: "ok",
          canSignIn: false,
        };
      }
      const hasHeaders = Boolean(connection.headers?.length);
      if (hasHeaders) {
        return connection.configured
          ? {
              label: "HTTP headers",
              description: "PwrAgent sends this server's configured HTTP headers on each request. Secret headers are stored encrypted and never exposed to agents.",
              tone: "ok",
              canSignIn: false,
            }
          : {
              label: "Secret missing",
              description: connection.detail ?? "A stored secret header for this server could not be read. Edit it and enter the header value again.",
              tone: "warn",
              canSignIn: false,
            };
      }
      return {
        label: "No sign-in",
        description: "This remote MCP server connects over HTTP without authentication.",
        tone: "ok",
        canSignIn: false,
      };
    }
    // A local command signs in to nothing. What it can be missing is a
    // stored secret that encrypted storage no longer gives back.
    return connection.configured
      ? {
          label: "Local command",
          description: "PwrAgent starts this command on this computer. Its secrets are stored encrypted in this profile and passed as environment variables.",
          tone: "ok",
          canSignIn: false,
        }
      : {
          label: "Secret missing",
          description: connection.detail ?? "A stored secret for this server could not be read. Edit it and enter the secret again.",
          tone: "warn",
          canSignIn: false,
        };
  }
  if (connection.authMode === "local_cli") {
    // An account that can't start a machine is still signed in. Its own
    // chip names what the account lacks; this one says the login is fine.
    const cliState = connection.sandboxerCliState;
    const signedIn = connection.configured || isSandboxerAccountLimited(cliState);
    return {
      label: cliState === "cli_missing" ? "CLI missing"
        : cliState === "unavailable" ? "Status unavailable"
        : signedIn ? "Signed in" : "Not signed in",
      description: connection.detail ?? "Uses the Sandboxer CLI login on this machine.",
      tone: signedIn ? "ok" : "warn",
      canSignIn: false,
    };
  }
  const signedIn =
    connection.configured
    && connection.state !== "disconnected"
    && connection.state !== "reauthorization_required";
  if (signedIn) {
    return {
      ...PRESENTATIONS.oAuth,
      description: connection.oauthClient?.clientId
        ? "PwrAgent holds OAuth credentials for this server using your configured OAuth client, encrypted in this profile, and refreshes them itself."
        : "PwrAgent holds OAuth credentials for this server, encrypted in this profile, and refreshes them itself.",
    };
  }
  return {
    ...PRESENTATIONS.notLoggedIn,
    description: connection.configured
      ? "The credentials PwrAgent holds stopped working. Authorize this connection again."
      : "PwrAgent holds no credentials for this server yet. Authorize it to sign in.",
  };
}
