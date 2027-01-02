import os from "node:os";
import path from "node:path";
import {
  BUILT_IN_ACP_STRATEGIES,
  type AcpAgentStrategy,
} from "@pwrdrvr/agent-acp/strategies";

export const ANTIGRAVITY_ACP_STRATEGY: AcpAgentStrategy = {
  id: "antigravity",
  backendId: "acp:antigravity",
  displayName: "Antigravity",
  authors: ["Google LLC"],
  repositoryUrl: "https://github.com/google-antigravity/antigravity-cli",
  discoveryProbe: {
    command: "agy",
    versionArgs: ["--version"],
    helpArgs: ["acp", "--help"],
    // Earlier versions and unrelated executables can exit successfully after
    // printing global help. Require the ACP subcommand's own usage line.
    // Windows PATH discovery can pass agy.EXE, which the CLI echoes verbatim.
    helpMatches: /^Usage: (?:agy|antigravity)(?:\.exe)? acp \[flags\]$/im,
    fallbackCommands: process.platform === "win32"
      ? [path.join(
          process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
          "agy", "bin", "agy.exe",
        )]
      : [
          path.join(os.homedir(), ".local", "bin", "agy"),
          "/opt/homebrew/bin/agy",
          "/usr/local/bin/agy",
        ],
  },
  spawn: {
    command: "agy",
    // Plain ACP retains workspace customizations after close and renames
    // same-named HTTP MCP registrations with distinct URLs or headers.
    // Keep the worker boundary for workspace scope and MCP tool identity.
    // See apps/desktop/docs/protocol-captures.md.
    args: ["acp", "--process-per-session"],
  },
  quirks: { surfaceThoughts: true, titleFrom: "topic-update" },
};

export const OPENCODE_ACP_STRATEGY: AcpAgentStrategy = {
  id: "opencode",
  backendId: "acp:opencode",
  displayName: "OpenCode",
  authors: ["Anomaly"],
  license: "MIT",
  repositoryUrl: "https://github.com/anomalyco/opencode",
  discoveryProbe: {
    command: "opencode",
    versionArgs: ["--version"],
    helpArgs: ["acp", "--help"],
    helpMatches: /\bacp\b|Agent Client Protocol/i,
    fallbackCommands: [
      path.join(os.homedir(), ".opencode", "bin", "opencode"),
      path.join(os.homedir(), ".local", "bin", "opencode"),
      "/opt/homebrew/bin/opencode",
      "/usr/local/bin/opencode",
    ],
  },
  spawn: {
    command: "opencode",
    args: ["acp"],
  },
  quirks: { surfaceThoughts: true, titleFrom: "topic-update" },
};

export const ACP_LOCAL_AGENT_STRATEGIES: readonly AcpAgentStrategy[] = [
  ...BUILT_IN_ACP_STRATEGIES,
  ANTIGRAVITY_ACP_STRATEGY,
  OPENCODE_ACP_STRATEGY,
];
