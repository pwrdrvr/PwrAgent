import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, inject, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { supportsMcpStdioRelayTests } from "../../../scripts/mcp-stdio-relay-test-fixture.mjs";
import { AgentToolMcpServer, type CodexAgentToolMcpRegistration } from "../agent-tools/agent-tool-mcp-server";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import { bindCodexAgentToolRuntime, CODEX_AGENT_TOOL_GRANT, CodexAgentToolIpc } from "../agent-tools/codex-agent-tool-ipc";
import { buildCurrentTurnInputSourceTool } from "../agent-tools/current-turn-input-source-tool";
import { buildPwrAgentToolGuideDefinition } from "../agent-tools/pwragent-tool-guide";
import { buildCodexAgentToolsMcpConfig } from "../app-server/codex-thread-config";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { StdioJsonRpcTransport } from "../codex-app-server/stdio-transport";

const supported = supportsMcpStdioRelayTests();

it.skipIf(!supported).each([true, false])("binds before desktop thread/start and requires proof (valid: %s)", async (valid) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-mcp-"));
  const command = join(directory, "fixture");
  const relay = inject("nativeHelperFixtures").mcpStdio!;
  const owner = new AgentToolMcpServer({
    resolveCatalogs: () => [], resolveCallContext: () => undefined,
    codexRelayExecutable: () => valid ? relay : "/usr/bin/false",
  });
  const client = new CodexAppServerClient({
    resolveCommand: async () => ({ command, source: "path", version: "0.144.0" }),
  });
  try {
    await writeFile(command, `#!/usr/bin/env node
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { id, method } = JSON.parse(line);
        if (id === undefined) return;
        const result = method === "initialize"
          ? { userAgent: "codex_cli_rs/0.144.0", codexHome: __dirname, platformFamily: "unix", platformOs: process.platform }
          : { thread: { id: "fixture", cwd: process.cwd() }, model: "fixture" };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    `, { mode: 0o700 });
    const registration = await owner.registerCodexClient({ backend: "codex" });
    const token = registration.server.env[CODEX_AGENT_TOOL_GRANT]!;
    const bindings: boolean[] = [];
    const send = StdioJsonRpcTransport.prototype.send;
    using _wire = vi.spyOn(StdioJsonRpcTransport.prototype, "send").mockImplementation(function (this: StdioJsonRpcTransport, message) {
      if (JSON.parse(message).method === "thread/start") {
        const bound = owner["codexIpc"]["grants"].get(token)?.runtime?.process;
        bindings.push(!!bound && bound.child === this.ownedProcess()?.child && bound.isCurrent());
      }
      return send.call(this, message);
    });
    const start = client.startThread({ config: buildCodexAgentToolsMcpConfig(registration) });
    if (valid) await expect(start).resolves.toMatchObject({ threadId: "fixture" });
    else await expect(start).rejects.toThrow("could not verify the local Codex App Server process");
    expect(bindings).toEqual(valid ? [true] : []);
  } finally {
    await client.close();
    await owner.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.skipIf(!supported)("releases a failed binding and retries after the missing relay is installed", async () => {
  const helper = inject("nativeHelperFixtures").mcpStdio!;
  let executable = helper + ".missing";
  const ipc = new CodexAgentToolIpc(async () => {}, () => executable);
  const { child } = fixtureLauncher();
  const owned = { child, isCurrent: () => child.exitCode === null && child.signalCode === null };
  try {
    await ipc.configuration("fixture");
    const listeners = child.listenerCount("exit");
    await expect.soft(ipc.bindRuntime("fixture", owned)).rejects.toThrow(/could not start the native MCP relay/);
    expect.soft(child.listenerCount("exit")).toBe(listeners);
    expect.soft(ipc["grants"].get("fixture")).toEqual({});
    executable = helper;
    await ipc.bindRuntime("fixture", owned);
    expect(ipc["grants"].get("fixture")?.runtime?.process.child).toBe(child);
  } finally {
    await ipc.close();
    child.kill();
  }
});

it.skipIf(!supported)("releases a retired process from dormant grants and reuses them on resume", async () => {
  const executable = inject("nativeHelperFixtures").mcpStdio!;
  const ipc = new CodexAgentToolIpc(async () => {}, () => executable);
  const retired = fixtureLauncher();
  const replacement = fixtureLauncher();
  const owned = (child: typeof retired.child) => ({
    child, isCurrent: () => child.exitCode === null && child.signalCode === null,
  });
  try {
    for (const grant of ["dormant", "resumed"]) {
      await ipc.configuration(grant);
      await ipc.bindRuntime(grant, owned(retired.child));
    }
    await ipc.bindRuntime("resumed", owned(replacement.child));
    const stopped = once(retired.child, "exit");
    retired.child.kill();
    await stopped;
    expect(ipc["grants"].get("dormant")).toEqual({});
    expect(ipc["grants"].get("resumed")?.runtime?.process.child).toBe(replacement.child);
    await ipc.bindRuntime("dormant", owned(replacement.child));
    expect(ipc["grants"].get("dormant")?.runtime?.process.child).toBe(replacement.child);
  } finally {
    await ipc.close();
    retired.child.kill();
    replacement.child.kill();
  }
});

it.skipIf(!supported)("uses the native socket and preserves owner dispatch across a fork and runtime replacement", async () => {
  const executable = inject("nativeHelperFixtures").mcpStdio!;
  const toolName = "get_current_turn_input_source";
  const dispatch = vi.fn(() => "desktop" as const);
  let activeThread: string | undefined = "parent";
  const router = new AgentToolRouter([buildCurrentTurnInputSourceTool(dispatch), buildPwrAgentToolGuideDefinition()]);
  const createOwner = () => new AgentToolMcpServer({
    codexRelayExecutable: () => executable,
    verifyCodexThreadId: true,
    resolveCatalogs: () => [{ id: "app_management", router }],
    resolveCallContext: ({ threadId }) => threadId && threadId === activeThread
      ? { threadId, turnId: "active-turn", backend: "codex" }
      : undefined,
  });
  const children: Array<ReturnType<typeof fixtureLauncher>> = [];
  const owner = createOwner();
  const restartedOwner = createOwner();
  const launch = async (registration: CodexAgentToolMcpRegistration) => {
    const runtime = fixtureLauncher();
    children.push(runtime);
    await bindCodexAgentToolRuntime({ config: buildCodexAgentToolsMcpConfig(registration) }, () => ({
      child: runtime.child,
      isCurrent: () => runtime.child.exitCode === null && runtime.child.signalCode === null,
    }));
    await runtime.connect(registration.server);
    return runtime;
  };
  const context = { backend: "codex" } as const;
  try {
    const parent = await owner.registerCodexClient(context);
    const endpoint = parent.server.args[1];
    expect((await lstat(endpoint)).mode & 0o777).toBe(0o600);
    expect((await lstat(dirname(endpoint))).mode & 0o777).toBe(0o700);
    const unowned = fixtureLauncher();
    children.push(unowned);
    // This is a working relay and it has the exact grant. Its parent is
    // outside the selected Codex runtime, so there is no MCP response.
    const parentRuntime = await launch(parent);
    await expect(unowned.connect(parent.server)).rejects.toThrow();
    expect(parent.readListedCheckoutTools?.()).toBeUndefined();
    expect((await parentRuntime.client.listTools()).tools.map(({ name }) => name)).toEqual([toolName, "read_tool_guide"]);
    expect((await parentRuntime.client.listResources()).resources.map(({ uri }) => uri))
      .toContain("skill://tool-guide/SKILL.md");
    expect(parent.readListedCheckoutTools?.()).toEqual([]);
    const call = (runtime: typeof parentRuntime, threadId: string) =>
      runtime.client.callTool({ name: toolName, _meta: { threadId } });
    await expect(call(parentRuntime, "parent")).resolves.toMatchObject({ isError: true });
    expect(dispatch).not.toHaveBeenCalled();
    parent.bindThread("parent");
    await expect(call(parentRuntime, "fork")).resolves.toMatchObject({ isError: true });
    await expect(call(parentRuntime, "parent")).resolves.toMatchObject({ structuredContent: { source: "desktop" } });
    expect(dispatch).toHaveBeenCalledTimes(1);
    activeThread = undefined;
    await expect(call(parentRuntime, "parent")).resolves.toMatchObject({ isError: true });
    expect(dispatch).toHaveBeenCalledTimes(1);

    const fork = await owner.registerCodexClient(context);
    fork.bindThread("fork");
    const forkRuntime = await launch(fork);
    activeThread = "fork";
    await expect(call(parentRuntime, "fork")).resolves.toMatchObject({ isError: true });
    await expect(call(forkRuntime, "fork")).resolves.toMatchObject({ structuredContent: { source: "desktop" } });

    // Rebinding a loaded thread to a replacement App Server revokes the old
    // stream even when the old App Server process is still live.
    const oldForkClosed = once(forkRuntime.child, "exit");
    const replacement = await launch(await owner.registerCodexClient({ ...context, threadId: "fork" }));
    await oldForkClosed;
    await expect(call(replacement, "fork")).resolves.toMatchObject({ structuredContent: { source: "desktop" } });
    await owner.close();
    await expect(lstat(dirname(endpoint))).rejects.toMatchObject({ code: "ENOENT" });
    const fresh = await restartedOwner.registerCodexClient({ ...context, threadId: "fork" });
    expect(fresh.server.args[1]).not.toBe(endpoint);
    expect(fresh.server.env).not.toEqual(fork.server.env);
    await expect(call(await launch(fresh), "fork")).resolves.toMatchObject({ structuredContent: { source: "desktop" } });
    expect(dispatch).toHaveBeenCalledTimes(4);
  } finally {
    await Promise.all([owner.close(), restartedOwner.close()]);
    for (const { child } of children) child.kill();
  }
}, 20_000);

function fixtureLauncher() {
  // Keep a real intermediate launcher in the tree, waiting for the owner to
  // pin its incarnation before the relay gets its stdio and registration.
  const child = spawn(process.execPath, ["-e", `
    process.once("message", ({ command, args, env }) => {
      const { spawn } = require("node:child_process");
      const relay = spawn(command, args, { env, stdio: "inherit" });
      relay.once("close", () => process.exit());
      relay.once("error", () => process.exit(1));
    });
  `], { stdio: ["pipe", "pipe", "ignore", "ipc"] });
  const client = new Client({ name: "fixture", version: "1" });
  return {
    child,
    client,
    async connect(config: CodexAgentToolMcpRegistration["server"]) {
      // The SDK's stdio framing is symmetric. Its server transport accepts
      // inherited streams and lets the fixture launch the relay itself.
      const transport = new StdioServerTransport(child.stdout!, child.stdin!);
      child.once("exit", () => { void transport.close(); });
      child.send(config);
      await client.connect(transport, { timeout: 3000 });
    },
  };
}

it.skipIf(!supported || process.platform !== "darwin").each([
  ["claude", false],
  ["acp:antigravity", false],
  ["acp:antigravity", true],
] as const)(
  "keeps the owned %s relay scoped to its catalog and bound active turn (task monitor: %s)",
  async (backend, taskMonitor) => {
    const executable = inject("nativeHelperFixtures").mcpStdio!;
    const dispatch = vi.fn(() => "desktop" as const);
    const router = new AgentToolRouter([buildCurrentTurnInputSourceTool(dispatch)]);
    let active = false;
    const owner = new AgentToolMcpServer({
      codexRelayExecutable: () => executable,
      verifyCodexThreadId: true,
      resolveCatalogs: async () => [{ id: "app_management", router }],
      resolveCallContext: (context) => active && context.backend === backend && context.threadId === "owned-thread"
        ? { backend, threadId: "owned-thread", turnId: "active-turn" } : undefined,
    });
    const runtime = fixtureLauncher();
    const process = {
      child: runtime.child,
      isCurrent: () => runtime.child.exitCode === null && runtime.child.signalCode === null && !runtime.child.killed,
    };
    try {
      const registration = await owner.registerOwnedClient({ backend, ...(taskMonitor ? { taskMonitor } : {}) }, process);
      expect(registration?.server.type).toBe("stdio");
      await runtime.connect(registration!.server);
      const toolName = "get_current_turn_input_source";
      expect((await runtime.client.listTools()).tools.map(({ name }) => name)).toEqual(backend === "acp:antigravity" && !taskMonitor
        ? [toolName, "tool_search", "call_pwragent_tool"] : [toolName]);
      active = true;
      await expect(runtime.client.callTool({ name: toolName })).resolves.toMatchObject({ isError: true });
      registration!.bindThread("owned-thread");
      await expect(runtime.client.callTool({ name: toolName })).resolves.toMatchObject({ structuredContent: { source: "desktop" } });
      active = false;
      await expect(runtime.client.callTool({ name: toolName })).resolves.toMatchObject({ isError: true });
      expect(dispatch).toHaveBeenCalledTimes(1);
      const closed = once(runtime.child, "exit");
      registration!.revoke();
      await closed;
      await expect(runtime.client.listTools()).rejects.toThrow();
    } finally {
      await owner.close();
      runtime.child.kill();
    }
  },
);
