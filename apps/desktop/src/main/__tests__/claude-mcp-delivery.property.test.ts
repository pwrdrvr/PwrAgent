import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { query, type Options, type SDKControlRequest, type SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { expect, it } from "vitest";
import { ClaudeBackend } from "../claude/claude-backend";
import { inspectClaudeInstallation } from "../claude/claude-executable";
import { ClaudeSessionStore } from "../claude/claude-session-store";

type Delivery = "initialize" | "mcp_set_servers";
type Fixture = {
  systemVersion?: string;
  bundled?: boolean;
  delivery: Delivery;
  reject?: boolean;
  refusal?: "remote" | "pwragent";
  pending?: "timeout" | "stop";
  strict?: boolean;
};

async function observeLaunch(fixture: Fixture, marker: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-mcp-delivery-"));
  const mcpServers = {
    remote: { type: "http", url: "https://mcp.invalid/fixture", headers: { Authorization: `Bearer ${marker}` } },
    helper: { type: "stdio", command: "fixture-helper", env: { TOKEN: marker } },
    ...(fixture.refusal === "pwragent" ? { pwragent: { type: "http" as const, url: "http://127.0.0.1:9/mcp" } } : {}),
  } satisfies Options["mcpServers"];
  const system = path.join(root, "system", "claude");
  const bundled = path.join(root, "bundle", "claude");
  const commands: SDKControlRequest["request"][] = [];
  const seen = Promise.withResolvers<"prompt" | "failed" | "cancelled">();
  const control = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  let launch: SpawnOptions | undefined;
  let stopFixture: (() => void) | undefined;
  let promptCount = 0;
  let commandsBeforePrompt = 0;
  let turnId: string | undefined;
  const backend = new ClaudeBackend({
    store: new ClaudeSessionStore(path.join(root, "sessions")),
    resolveEnv: async () => ({}),
    discoverModels: async () => [],
    mcpStartupTimeoutMs: fixture.pending === "timeout" ? 50 : undefined,
    inspectInstallation: async () => await inspectClaudeInstallation({
      env: {},
      resolveExecutable: async () => fixture.systemVersion ? system : undefined,
      resolveBundledExecutable: async () => fixture.bundled ? bundled : undefined,
      readVersion: async (file) => `${file === bundled ? "2.1.330" : fixture.systemVersion} (Claude Code)`,
      readAuthStatus: async () => JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
    }),
    request: async () => ({ decision: "accept" }),
    cancelRequest: async () => {},
    emit: async (event) => {
      if (event.notification.method === "turn/failed") seen.resolve("failed");
      if (event.notification.method === "turn/cancelled") seen.resolve("cancelled");
      if (event.notification.method === "turn/started") turnId = (event.notification.params.turn as { id: string }).id;
    },
    query: ({ prompt, options }) => query({ prompt, options: {
      ...options,
      spawnClaudeCodeProcess: (spawn) => {
        launch = spawn;
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const lines = createInterface({ input: stdin });
        const exit = (code: number | null, signal: NodeJS.Signals | null) => {
          stdout.end();
          queueMicrotask(() => {
            child.emit("exit", code, signal);
            stopped.resolve();
          });
        };
        const child = Object.assign(new EventEmitter(), {
          stdin, stdout, killed: false, exitCode: null as number | null,
          kill(signal: NodeJS.Signals = "SIGTERM") {
            if (child.killed || child.exitCode !== null) return false;
            child.killed = true;
            lines.close();
            stdin.end();
            exit(null, signal);
            return true;
          },
        });
        stopFixture = () => { child.kill(); };
        // Closing the query sends EOF. Let the fixture exit cleanly like the
        // CLI, so the SDK does not have to wait for its forced-kill fallback.
        lines.once("close", () => {
          if (child.killed) return;
          child.exitCode = 0;
          exit(0, null);
        });
        lines.on("line", (line) => {
          const message = JSON.parse(line) as SDKControlRequest | { type: "user" };
          if (message.type === "user") {
            promptCount += 1;
            commandsBeforePrompt = commands.length;
            seen.resolve("prompt");
            return;
          }
          if (message.type !== "control_request") return;
          const request = message.request;
          commands.push(request);
          if (request.subtype === fixture.delivery) {
            control.resolve();
            if (fixture.pending) return;
          }
          const reject = fixture.reject && request.subtype === fixture.delivery;
          const response = request.subtype === "initialize"
            ? { commands: [], models: [], mcp_servers_applied: Boolean(request.mcpServers) && !fixture.refusal }
            : { added: Object.keys(mcpServers), removed: [], errors: fixture.refusal ? { [fixture.refusal]: "fixture refusal" } : {} };
          stdout.write(JSON.stringify({ type: "control_response", response: {
            request_id: message.request_id,
            ...(reject ? { subtype: "error", error: "fixture refused MCP configuration" } : { subtype: "success", response }),
          } }) + "\n");
        });
        return child;
      },
    } }),
  });
  try {
    const { threadId } = await backend.startThread({ cwd: root, executionMode: "default" });
    let accepted = false;
    let startError: string | undefined;
    const start = backend.startTurn({ threadId, mcpServers, strictMcpConfig: fixture.strict,
      input: [{ type: "text", text: "Fixture prompt" }],
    }).then(() => { accepted = true; }, (error: unknown) => {
      startError = error instanceof Error ? error.message : String(error);
    });
    if (fixture.pending) {
      await control.promise;
      await setImmediate();
      const acceptedWhilePending = accepted;
      if (fixture.pending === "stop" || acceptedWhilePending) {
        await backend.interruptTurn({ threadId, turnId: turnId! });
      }
      expect(acceptedWhilePending).toBe(false);
    }
    const outcome = await seen.promise;
    await start;
    if (outcome !== "prompt") await stopped.promise;
    return { accepted, startError, launch, commands, commandsBeforePrompt, outcome, promptCount, mcpServers, bundled, system };
  } finally {
    stopFixture?.();
    await backend.close();
    await rm(root, { recursive: true, force: true });
  }
}

const launches: Array<Fixture & { name: string }> = [
  { name: "the bundled CLI", bundled: true, systemVersion: "2.1.329", delivery: "initialize", strict: true },
  { name: "a newer system CLI", bundled: true, systemVersion: "2.1.340", delivery: "initialize" },
  { name: "an older system-only CLI", systemVersion: "2.1.250", delivery: "mcp_set_servers", strict: true },
  { name: "an unversioned system-only CLI", systemVersion: "unknown", delivery: "mcp_set_servers" },
];

it.each(launches)("sends MCP config over stdin before prompting $name", async (fixture) => {
  const marker = "fixture-mcp-00000000-0000-1000-8000-000000000000";
  const { launch, commands, commandsBeforePrompt, outcome, mcpServers, bundled, system } = await observeLaunch(fixture, marker);
  expect(launch?.command).toBe(fixture.systemVersion === "2.1.329" ? bundled : system);
  expect(launch?.args.join(" ")).not.toContain(marker);
  expect(launch?.args.includes("--strict-mcp-config")).toBe(Boolean(fixture.strict));
  expect(outcome).toBe("prompt");
  expect(commands.slice(0, commandsBeforePrompt).find((command) => command.subtype === fixture.delivery)).toMatchObject(
    fixture.delivery === "initialize" ? { mcpServers } : { servers: mcpServers },
  );
  expect(commands.filter((command) => "mcpServers" in command || command.subtype === "mcp_set_servers")).toHaveLength(1);
});

it.each(launches)("closes the query when $name rejects MCP config before the prompt", async (fixture) => {
  const result = await observeLaunch({ ...fixture, reject: true }, "fixture-refused");
  expect(result.outcome).toBe("failed");
  expect(result.accepted).toBe(false);
  expect(result.promptCount).toBe(0);
  expect(result.launch?.args.join(" ")).not.toContain("fixture-refused");
});

it("refuses an unacknowledged MCP configuration at initialize", async () => {
  const result = await observeLaunch({ ...launches[0], refusal: "remote" }, "fixture-partial");
  expect(result).toMatchObject({ accepted: false, outcome: "failed", promptCount: 0 });
});

it("prompts once when an optional MCP server fails to connect", async () => {
  const result = await observeLaunch({ ...launches[2], refusal: "remote" }, "fixture-partial");
  expect(result).toMatchObject({ accepted: true, outcome: "prompt", promptCount: 1 });
  expect(result.commands.filter((command) => command.subtype === "mcp_set_servers")).toMatchObject([
    { servers: result.mcpServers },
  ]);
});

it("refuses startup when Claude rejects the PwrAgent MCP server", async () => {
  const result = await observeLaunch({ ...launches[2], refusal: "pwragent" }, "fixture-partial");
  expect(result).toMatchObject({ accepted: false, outcome: "failed", promptCount: 0 });
});

it.each([launches[0], launches[2]])("times out unanswered MCP setup on $name", async (fixture) => {
  const result = await observeLaunch({ ...fixture, pending: "timeout" }, "fixture-timeout");
  expect(result).toMatchObject({ accepted: false, outcome: "failed", promptCount: 0 });
  expect(result.startError).toContain("timed out applying the MCP configuration");
});

it.each([launches[0], launches[2]])("cancels pending MCP setup on $name", async (fixture) => {
  const result = await observeLaunch({ ...fixture, pending: "stop" }, "fixture-stop");
  expect(result).toMatchObject({ accepted: false, outcome: "cancelled", promptCount: 0 });
  expect(result.startError).toContain("cancelled before sending the prompt");
});
