import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonRpcConnection, readJsonRpcLines } from "@pwrdrvr/agent-transport";
import type { ThreadStartResponse } from "@pwrdrvr/codex-app-server-protocol/v2";
import { expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { NativeVoiceSessionManager } from "../src/main/codex-app-server/native-voice-session";
import { VOICE_MANAGER_AGENT_INSTRUCTIONS } from "../src/main/native-voice/voice-manager-thread";

// From the repository root, set PWRAGENT_VOICE_PROBE_CODEX to the absolute
// path of a Codex 0.174.0 binary and run:
// pnpm exec vitest run --config apps/desktop/scripts/voice-manager-probe.config.ts
// The real App Server talks only to the probe's loopback services.
const codex = process.env.PWRAGENT_VOICE_PROBE_CODEX;
if (!codex) throw new Error("Set PWRAGENT_VOICE_PROBE_CODEX to a Codex binary");

it("delivers the current policy to a private worker after an upgrade", async () => {
  const root = await mkdtemp(join(tmpdir(), "voice-manager-reopen-"));
  const workspace = join(root, "manager");
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.url === "/v1/live" || request.url === "/v1/realtime/calls") {
      response.writeHead(200, { Location: `${request.url}/rtc_fixture` });
      response.end("v=answer\r\n");
    } else if (request.url === "/v1/responses") {
      requests.push(JSON.stringify(JSON.parse(Buffer.concat(chunks).toString()).input));
      const id = String(requests.length);
      const events = [
        { type: "response.created", response: { id: `resp-${id}` } },
        { type: "response.output_item.done", item: {
          type: "message", role: "assistant", id: `msg-${id}`, phase: "final_answer",
          content: [{ type: "output_text", text: "The Factory queue is open." }],
        } },
        { type: "response.completed", response: { id: `resp-${id}` } },
      ];
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    } else {
      response.writeHead(404).end();
    }
  });
  const sideband = new WebSocketServer({ server });
  let closeAppServer: (() => Promise<void>) | undefined;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback listener");
    const host = `127.0.0.1:${address.port}`;
    await mkdir(workspace);
    await writeFile(join(workspace, "AGENTS.md"), "# Voice manager\nAnswer questions about the current selection.\n");
    await writeFile(join(root, "config.toml"), `
model = "mock-model"
model_provider = "mock_provider"
sandbox_mode = "read-only"
approval_policy = "never"
analytics.enabled = false
feedback.enabled = false
cli_auth_credentials_store = "file"
experimental_realtime_ws_base_url = "ws://${host}/v1"
[model_providers.mock_provider]
name = "Loopback"
base_url = "http://${host}/v1"
wire_api = "responses"
env_key = "VOICE_PROBE_KEY"
request_max_retries = 0
stream_max_retries = 0
[realtime]
version = "v3"
type = "conversational"
`);

    async function launch() {
      const child = spawn(codex!, ["app-server", "--listen", "stdio://"], {
        env: { PATH: process.env.PATH, CODEX_HOME: root, VOICE_PROBE_KEY: "fixture-key" },
        stdio: ["pipe", "pipe", "ignore"],
      });
      const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
      const connection = new JsonRpcConnection({
        connect: async () => {},
        close: async () => {
          child.stdin.end();
          const timer = setTimeout(() => child.kill("SIGKILL"), 3_000);
          try { await exited; } finally { clearTimeout(timer); }
        },
        send: (message) => { child.stdin.write(`${message}\n`); },
        setMessageHandler: (handler) => { readJsonRpcLines(child.stdout, handler); },
        setCloseHandler: (handler) => {
          child.on("error", handler);
          child.stdin.on("error", handler);
          child.once("close", () => handler());
        },
      }, 3_000);
      closeAppServer = () => connection.close();
      await connection.connect();
      await connection.request("initialize", {
        clientInfo: { name: "voice-manager-reopen-test", version: "1" }, capabilities: { experimentalApi: true },
      });
      await connection.notify("initialized");
      await connection.request("account/login/start", { type: "apiKey", apiKey: "sk-fixture-placeholder" });
      return connection;
    }

    const original = await launch();
    const { thread } = await original.request("thread/start", { cwd: workspace }) as ThreadStartResponse;
    const { id: threadId } = thread;
    const transport = { type: "webrtc", sdp: "v=offer\r\n" };
    async function lookup(connection: JsonRpcConnection, start: () => Promise<unknown>) {
      const events = new EventEmitter();
      connection.setNotificationHandler((method, params) => {
        if (method === "turn/completed") events.emit("complete", undefined);
        if (method === "thread/realtime/error") events.emit("complete", new Error(JSON.stringify(params)));
      });
      const connected = once(sideband, "connection", { signal: AbortSignal.timeout(3_000) });
      const [[socket]] = await Promise.all([connected, start()]);
      const complete = once(events, "complete", { signal: AbortSignal.timeout(3_000) });
      socket.send(JSON.stringify({ type: "session.started", session: { id: `sess_${requests.length}` } }));
      socket.send(JSON.stringify({ type: "delegation.created", offset_ms: 100, item: {
        id: `delegation_${requests.length}`, type: "delegation", target: "client",
        content: [{ type: "input_text", text: "What is selected in Factory?" }],
      } }));
      const [error] = await complete;
      connection.setNotificationHandler(() => {});
      if (error instanceof Error) throw error;
    }

    await lookup(original, () => original.request("thread/realtime/start", {
      threadId, version: "v3", outputModality: "audio", transport, includeStartupContext: false,
    }));
    await original.request("thread/realtime/stop", { threadId });
    await original.close();

    const reopened = await launch();
    const session = new NativeVoiceSessionManager(async () => { throw new Error("Unexpected Thread voice"); }, async () => {
      const { thread: worker } = await reopened.request("thread/start", {
        cwd: workspace, ephemeral: true,
        developerInstructions: VOICE_MANAGER_AGENT_INSTRUCTIONS,
        config: { thread_unload_delay_secs: 0 },
      }) as ThreadStartResponse;
      expect(worker.id).not.toBe(threadId);
      expect(worker.ephemeral).toBe(true);
      return {
        threadId: worker.id,
        start: async (params) => { await reopened.request("thread/realtime/start", params); },
        stop: async () => { await reopened.request("thread/realtime/stop", { threadId: worker.id }); },
        retire: async () => { await reopened.request("thread/unsubscribe", { threadId: worker.id }); },
        respond: () => {}, abandonRequests: () => {},
        text: async () => {}, release: () => {}, onEvent: () => () => {}, onDisconnect: () => () => {},
      };
    });
    const voice = { sessionId: "reopened", mode: "director" as const, sdp: transport.sdp };
    await lookup(reopened, () => session.start(1, voice, () => {}));
    await session.stop(1, voice);

    // The test's oracle is the model-facing Responses input for the first private turn.
    const policy = "Do not send a preamble, acknowledgment, or progress message.";
    expect(requests).toHaveLength(2);
    expect(requests[0]?.includes(policy), "legacy model request").toBe(false);
    expect(requests[1]?.includes(policy), "first delegated model request after reopening").toBe(true);
  } finally {
    for (const socket of sideband.clients) socket.terminate();
    await closeAppServer?.();
    sideband.close();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
