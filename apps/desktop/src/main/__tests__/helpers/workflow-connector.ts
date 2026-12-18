import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { McpConnectionGatewayService } from "../../mcp-connections/mcp-connection-gateway-service";
import { McpConnectionRegistry } from "../../mcp-connections/mcp-connection-registry";
import { McpStdioSecretVault } from "../../mcp-connections/mcp-stdio-secret-vault";
import { McpGatewayToolService } from "../../mcp-connections/mcp-gateway-tool-service";

export function openProbe(root: string, selected: string[]) {
  const connections = new McpConnectionGatewayService({
    registry: new McpConnectionRegistry({ configPath: path.join(root, "config.toml") }),
    bridgeEntryPath: path.join(root, "unused.js"),
    leaseManager: null,
    gatewayEnabled: () => true,
    readGatewaySelection: async () => selected,
    resolveStdioSearchEnv: async () => ({}),
    stdioSecrets: new McpStdioSecretVault({ settings: {
      resolveMcpStdioConnectionSecrets: async () => undefined,
      saveMcpStdioConnectionSecrets: async () => { throw new Error("Unexpected probe secret"); },
      clearMcpStdioConnectionSecrets: async () => undefined,
    } }),
    settings: {
      clearMcpConnectionCredentials: async () => undefined,
      clearPwrSnapMcpCredential: async () => undefined,
      clearPwrGitMcpCredential: async () => undefined,
      resolveMcpConnectionCredentials: async () => undefined,
      resolvePwrSnapMcpCredential: async () => undefined,
      resolvePwrGitMcpCredential: async () => undefined,
      saveMcpConnectionCredentials: async () => undefined,
      savePwrSnapMcpCredential: async () => undefined,
    },
  });
  const calls = path.join(root, "calls.jsonl");
  const stdio = {
    command: process.execPath, cwd: root, env: [],
    args: [path.resolve(import.meta.dirname, "../../../../scripts/fixtures/workflow-connector-probe.mjs"), root],
  };
  return {
    connections,
    stdio,
    gateway: new McpGatewayToolService({
      connections,
      selectedConnections: async () => selected,
      approve: async (request) => selected.includes(request.connectionId) && request.toolName === "read_probe",
    }),
    async connect() {
      const connection = await connections.createConnection({ displayName: "Workflow probe", stdio });
      selected.push(connection.id);
      return connection.id;
    },
    calls: () => existsSync(calls)
      ? readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as { pid: number; ok: boolean }) : [],
    close: () => connections.close(),
  };
}
