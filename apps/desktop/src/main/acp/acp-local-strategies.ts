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
    helpMatches: /^Usage: (?:agy|antigravity)(?:\.exe)? acp \[flags\]$/m,
    fallbackCommands: [
      path.join(os.homedir(), ".local", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
    ],
  },
  spawn: {
    command: "agy",
    // One plain ACP process serves every session in its access mode. It
    // calls client HTTP MCP servers without advertising them, so the
    // Antigravity dialect opts in. `--process-per-session` started a worker
    // per loaded session, each spending ~0.7 s on account and model fetches.
    // See protocol-captures.md.
    args: ["acp"],
  },
  quirks: { surfaceThoughts: true, titleFrom: "topic-update" },
};

export const ACP_LOCAL_AGENT_STRATEGIES: readonly AcpAgentStrategy[] = [
  ...BUILT_IN_ACP_STRATEGIES,
  ANTIGRAVITY_ACP_STRATEGY,
];
