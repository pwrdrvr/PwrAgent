import fc from "fast-check";
import { expect, it } from "vitest";
import { formatToolIdentifier } from "../../shared/tool-activity";
import {
  buildClaudeConnectionMcpServerName,
  buildCodexConnectionMcpServerName,
} from "../app-server/codex-thread-config";

it("preserves the connection ID through Codex namespace normalization and activity formatting", () => {
  const connectionId = fc.stringMatching(/^[a-z][a-z0-9_-]{0,63}$/);
  fc.assert(fc.property(connectionId, (name) => {
    const alias = buildCodexConnectionMcpServerName({
      name,
      command: "fixture",
      args: [],
      env: { PWRAGENT_MCP_CONNECTION_NAME: name },
    });
    // The tool namespace replaces hyphens, while resource RPCs look up the
    // exact configured server name. A managed name must round-trip unchanged.
    expect(alias.replaceAll("-", "_")).toBe(alias);
    expect(formatToolIdentifier(alias, "probe")).toBe(`${name}/probe`);
  }));
});

it("keeps Claude's managed MCP server alias stable across per-session token, socket, and launch path rotations", () => {
  const connectionId = fc.oneof(
    fc.constantFrom("builtin:boat", "builtin:pwrsnap", "builtin:pwrgit"),
    fc.stringMatching(/^[a-z][a-z0-9_-]{0,63}$/),
  );
  const opaque = fc.string({ minLength: 1, maxLength: 64 });
  fc.assert(fc.property(
    connectionId,
    connectionId,
    opaque,
    opaque,
    opaque,
    opaque,
    opaque,
    opaque,
    (name, otherName, tokenA, tokenB, socketA, socketB, commandA, commandB) => {
      const first = buildClaudeConnectionMcpServerName({
        name,
        command: commandA,
        args: [`/app/${tokenA}/mcp-connection-bridge.js`],
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          PWRAGENT_MCP_CONNECTION_NAME: name,
          PWRAGENT_MCP_CONNECTION_SOCKET: `/tmp/${socketA}/bridge.sock`,
          PWRAGENT_MCP_CONNECTION_TOKEN: tokenA,
        },
      });
      const next = buildClaudeConnectionMcpServerName({
        name,
        command: commandB,
        args: [`/app/${tokenB}/mcp-connection-bridge.js`],
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          PWRAGENT_MCP_CONNECTION_NAME: name,
          PWRAGENT_MCP_CONNECTION_SOCKET: `/tmp/${socketB}/bridge.sock`,
          PWRAGENT_MCP_CONNECTION_TOKEN: tokenB,
        },
      });
      expect(next).toBe(first);
      // Claude normalizes colons in server names to underscores in tool names.
      const expectedDisplay = name.replace(/^builtin:/u, "");
      expect(formatToolIdentifier(first.replaceAll(":", "_"), "exec")).toBe(`${expectedDisplay}/exec`);
      if (otherName !== name) {
        const other = buildClaudeConnectionMcpServerName({
          name: otherName,
          command: commandA,
          args: [],
          env: { PWRAGENT_MCP_CONNECTION_NAME: otherName, PWRAGENT_MCP_CONNECTION_TOKEN: tokenA },
        });
        expect(other).not.toBe(first);
      }
    },
  ));
});

it("keeps builtin:boat under one Claude MCP server name when a session restarts with a new bearer token", () => {
  const first = buildClaudeConnectionMcpServerName({
    name: "builtin:boat",
    command: "/Applications/PwrAgent.app/Contents/MacOS/PwrAgent",
    args: ["/Applications/PwrAgent.app/Contents/Resources/app.asar/out/main/mcp-connection-bridge.js"],
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      PWRAGENT_MCP_CONNECTION_NAME: "builtin:boat",
      PWRAGENT_MCP_CONNECTION_SOCKET: "/tmp/pwragent-mcp-a/bridge.sock",
      PWRAGENT_MCP_CONNECTION_TOKEN: "token-turn-1",
    },
  });
  const second = buildClaudeConnectionMcpServerName({
    name: "builtin:boat",
    command: "/Applications/PwrAgent.app/Contents/MacOS/PwrAgent",
    args: ["/Applications/PwrAgent.app/Contents/Resources/app.asar/out/main/mcp-connection-bridge.js"],
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      PWRAGENT_MCP_CONNECTION_NAME: "builtin:boat",
      PWRAGENT_MCP_CONNECTION_SOCKET: "/tmp/pwragent-mcp-b/bridge.sock",
      PWRAGENT_MCP_CONNECTION_TOKEN: "token-turn-2",
    },
  });
  expect(second).toBe(first);
  expect(formatToolIdentifier(first.replaceAll(":", "_"), "exec")).toBe("boat/exec");
});
