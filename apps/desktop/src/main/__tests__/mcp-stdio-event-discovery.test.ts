import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { McpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import { McpConnectionRegistry } from "../mcp-connections/mcp-connection-registry";
import { ConnectionRpcClient } from "../mcp-connections/mcp-connection-rpc-client";
import { McpGatewayToolService } from "../mcp-connections/mcp-gateway-tool-service";
import { SKILLS_INDEX_INCOMPLETE } from "../mcp-connections/mcp-skills-relay";
import type { StdioSpawn } from "../mcp-connections/mcp-stdio-launch";
import { McpStdioSecretVault } from "../mcp-connections/mcp-stdio-secret-vault";
import { FakeMcpStdioChild } from "./helpers/fake-mcp-stdio-child";

// A dual-era server can still be starting when the host sends initialize.
// Release both answers in request order on a virtual clock.
function server() {
  let waiting: { start: () => void; delay: number; modernOnly: boolean } | undefined;
  let withSkills = false;
  const wire: string[][] = [];
  const spawn = () => {
    const hold = waiting;
    waiting = undefined;
    const sent: string[] = [];
    wire.push(sent);
    let initialize: (() => void) | undefined;
    let ready = !hold;
    const child = new FakeMcpStdioChild((message) => {
      if (!("method" in message)) return;
      sent.push(message.method);
      if (!("id" in message)) return;
      const reply = (result: unknown) => queueMicrotask(() => child.reply({ jsonrpc: "2.0", id: message.id, result }));
      switch (message.method) {
        case "server/discover": {
          const answer = () => reply({
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } },
          });
          if (!hold) return answer();
          setTimeout(() => {
            ready = true;
            answer();
            initialize?.();
          }, hold.delay);
          hold.start();
          return;
        }
        case "initialize": {
          initialize = () => {
            if (hold?.modernOnly) {
              queueMicrotask(() => child.reply({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "private text" } }));
            } else {
              reply({
                protocolVersion: message.params?.protocolVersion,
                capabilities: { tools: {}, ...(withSkills ? { resources: {}, extensions: { "io.modelcontextprotocol/skills": {} } } : {}) },
                serverInfo: { name: "Game", version: "1" }, instructions: withSkills ? undefined : "Server guide.",
              });
            }
          };
          if (ready) initialize();
          return;
        }
        case "skills/list":
          return reply({ skills: Array.from({ length: 24 }, (_, i) => ({
            uri: `skill://game/action-${i}/SKILL.md`, frontmatter: { name: `action-${i}`, description: "read ".repeat(23) },
          })) });
        case "tools/list":
          return reply({ tools: [{ name: "look", inputSchema: { type: "object" } }] });
      }
    });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  };
  return {
    wire, spawn: spawn as unknown as StdioSpawn,
    offerSkills() { withSkills = true; },
    async slow<T>(start: () => Promise<T>, deadline = 2_000, delay = 3_000, modernOnly = false) {
      const probe = Promise.withResolvers<void>();
      waiting = { start: probe.resolve, delay, modernOnly };
      const result = start();
      await Promise.race([probe.promise, result]);
      const boundary = Math.min(deadline, delay) - 1;
      await vi.advanceTimersByTimeAsync(boundary);
      expect(wire.at(-1)).toEqual(["server/discover"]);
      await vi.advanceTimersByTimeAsync(delay - boundary);
      return await result;
    },
  };
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-event-discovery-"));
  const fixture = server();
  let id = "";
  const service = new McpConnectionGatewayService({
    registry: new McpConnectionRegistry({ configPath: path.join(root, "config.toml") }),
    leaseManager: null, gatewayEnabled: () => true, readGatewaySelection: async () => [id],
    bridgeEntryPath: "fixture.cjs", stdioSpawn: fixture.spawn, resolveStdioSearchEnv: async () => ({}),
    stdioSecrets: new McpStdioSecretVault({ settings: {
      resolveMcpStdioConnectionSecrets: async () => undefined,
      saveMcpStdioConnectionSecrets: async () => undefined,
      clearMcpStdioConnectionSecrets: async () => undefined,
    } }),
    settings: {
      clearMcpConnectionCredentials: async () => undefined, saveMcpConnectionCredentials: async () => undefined,
      resolveMcpConnectionCredentials: async () => undefined, resolvePwrSnapMcpCredential: async () => undefined,
      resolvePwrGitMcpCredential: async () => undefined, clearPwrSnapMcpCredential: async () => undefined,
      clearPwrGitMcpCredential: async () => undefined, savePwrSnapMcpCredential: async () => undefined,
    },
  });
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  onTestFinished(async () => {
    vi.useRealTimers();
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const stdio = { command: process.execPath, args: [], env: [], mcpEvents: true };
  const save = async () => {
    id = (await service.createConnection({ displayName: "Game", stdio })).id;
    return id;
  };
  const bridge = async () => {
    const { env } = (await service.registerBridge(id, "one", undefined, "codex")).server;
    return new ConnectionRpcClient(env.PWRAGENT_MCP_CONNECTION_SOCKET, env.PWRAGENT_MCP_CONNECTION_TOKEN);
  };
  const observe = async (threadId = "one") => (await service.readThreadSessionStates(threadId, "codex"))[id];
  return { fixture, service, stdio, save, bridge, observe };
}

it("renews a proven delay across Test, Add and the first use without sharing a catalog", async () => {
  const { fixture, service, stdio, save, bridge } = setup();
  const test = () => service.testStdioConnection({ stdio });
  expect(await fixture.slow(test)).toMatchObject({ ok: true, eventDiscovery: "legacy", eventDiscoveryDelay: "late", toolCount: 1 });
  await vi.advanceTimersByTimeAsync(50 * 60_000);
  expect(await fixture.slow(test, 10_000)).toMatchObject({ ok: true, eventDiscovery: "available", toolCount: 3 });
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  await save();
  const native = await bridge();
  expect(fixture.wire).toHaveLength(2);
  expect(await fixture.slow(() => native.request("tools/list"), 10_000)).toMatchObject({
    tools: expect.arrayContaining([expect.objectContaining({ name: "pwragent_events_list" })]),
  });
  expect(fixture.wire[2]).toEqual(["server/discover", "tools/list"]);
});

it("expires a longer probe by elapsed time even when the wall clock moves back", async () => {
  const { fixture, service, stdio } = setup();
  const test = () => service.testStdioConnection({ stdio });
  expect(await test()).toMatchObject({ eventDiscovery: "available" });
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  vi.setSystemTime(Date.now() - 2 * 60 * 60_000);
  expect(await fixture.slow(test)).toMatchObject({ eventDiscovery: "legacy", eventDiscoveryDelay: "late" });
});

it("keeps the full skills index alongside a late Events notice", async () => {
  const { fixture, save, bridge } = setup();
  fixture.offerSkills();
  await save();
  const native = await bridge();
  const result = await fixture.slow(() => native.request("describe")) as { instructions: string };
  expect(result.instructions).toContain("Reconnect");
  expect(result.instructions).toContain("skill://game/action-12/SKILL.md");
  expect(result.instructions.endsWith(SKILLS_INDEX_INCOMPLETE)).toBe(true);
});

it("keeps timed-out probes local to their session and retries only on discovery after Reconnect", async () => {
  const { fixture, service, save, bridge, observe } = setup();
  const id = await save();
  expect(await observe()).toEqual({ native: "not_started", gateway: "not_started" });
  expect(fixture.wire).toEqual([]);
  const native = await bridge();
  const description = await fixture.slow(() => native.request("describe"));
  expect(description).toMatchObject({ instructions: expect.stringMatching(/Events.*Reconnect.*Server guide\./s) });
  const search = new McpGatewayToolService({
    connections: service, selectedConnections: async () => [id], approve: async () => true,
  });
  const events = (threadId: string, query = "pwragent_events_poll") => search.search({ connectionId: id, query }, {
    backend: "codex", threadId, turnId: "turn", callId: "search", transport: "codex_dynamic_tool",
  });
  expect((await events("one")).tools).toMatchObject([{ toolName: "pwragent_events_poll" }]);
  expect(await observe()).toMatchObject({ eventDiscovery: { native: "late", gateway: "available" } });
  const missed = await fixture.slow(() => events("two"), 10_000, 11_000);
  expect(missed.tools).toEqual([]);
  expect(missed.unavailable).toEqual([{
    connectionId: id, toolName: "pwragent_events_poll", message: expect.stringMatching(/Events.*late.*Reconnect/),
  }]);
  expect((await events("two", "look")).unavailable).toEqual([]);
  expect((await events("two", "events")).unavailable).toMatchObject([{
    toolName: "pwragent_events_list", message: expect.stringContaining("Reconnect"),
  }]);
  expect(await observe("two")).toMatchObject({ eventDiscovery: { gateway: "late" } });
  await service.reconnectThreadConnection(id, "two", "codex");
  expect(await observe("two")).toEqual({ native: "not_started", gateway: "not_started" });
  expect(fixture.wire).toHaveLength(3);
  const retry = await fixture.slow(() => events("two"), 10_000);
  expect(retry.tools).toMatchObject([{ toolName: "pwragent_events_poll" }]);
  expect((await observe("two")).eventDiscovery).toEqual({ gateway: "available" });
  expect((await observe()).eventDiscovery).toEqual({ native: "late", gateway: "available" });
  await service.reconnectThreadConnection(id, "one", "codex");
  expect(await observe()).toEqual({ native: "not_started", gateway: "not_started" });
  const reopened = await bridge();
  expect(fixture.wire).toHaveLength(4);
  expect(await fixture.slow(() => reopened.request("tools/list"), 10_000)).toMatchObject({
    tools: expect.arrayContaining([expect.objectContaining({ name: "pwragent_events_poll" })]),
  });
  expect((await observe()).eventDiscovery).toEqual({ native: "available" });
  expect(fixture.wire.flat().filter((method) => method.startsWith("events/") || method === "tools/call")).toEqual([]);
});

it("allows a modern-only command more time on explicit retry without affecting another launch", async () => {
  const { fixture, service, save, stdio } = setup();
  const id = await save();
  expect(await fixture.slow(() => service.testStdioConnection({ stdio, connectionId: id })))
    .toMatchObject({ eventDiscoveryDelay: "late" });
  // A different launch gets the short deadline. Rejection of initialize
  // after a late Events offer is actionable even without a ready session.
  const changed = () => service.testStdioConnection({ stdio: { ...stdio, args: ["changed"] }, connectionId: id });
  const refused = await fixture.slow(changed, 2_000, 3_000, true);
  expect(refused).toMatchObject({ ok: false, problem: "no_handshake", message: expect.stringMatching(/Events.*too late.*[Tt]est again/) });
  expect(JSON.stringify(refused)).not.toContain("private text");
  expect(await fixture.slow(changed, 10_000, 3_000, true)).toMatchObject({ ok: true, eventDiscovery: "available" });
  expect(await fixture.slow(() => service.listConnectionTools({ connectionId: id, refresh: true }), 10_000))
    .toMatchObject({ eventDiscovery: "available" });
  expect(fixture.wire.flat().filter((method) => method.startsWith("events/") || method === "tools/call")).toEqual([]);
});
