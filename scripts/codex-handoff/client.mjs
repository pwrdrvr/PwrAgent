import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import path from "node:path";
import { json } from "node:stream/consumers";
import { readJsonRpcLines } from "../../apps/desktop/scripts/json-rpc-lines.mjs";

// Match the model contract in probe-codex-portable-discovery.mjs, but exercise
// native Code Mode directly. Only the synthetic Responses endpoint sees input.
const model = {
  slug: "handoff-fixture", display_name: "Handoff fixture", description: "Synthetic oracle",
  default_reasoning_level: null, supported_reasoning_levels: [], shell_type: "shell_command", visibility: "list",
  supported_in_api: true, priority: 0, additional_speed_tiers: [], service_tiers: [], availability_nux: null, upgrade: null,
  base_instructions: "Use the available tools.", supports_reasoning_summaries: false, supports_reasoning_summary_parameter: false,
  default_reasoning_summary: "none", support_verbosity: false, default_verbosity: null, apply_patch_tool_type: null,
  truncation_policy: { mode: "tokens", limit: 10000 }, context_window: 65536, experimental_supported_tools: [], input_modalities: ["text"],
  supports_search_tool: true, tool_mode: "code_mode_only",
};

function respond(res, item) {
  const response = { id: `resp_${randomUUID()}`, object: "response", status: "completed", output: [item] };
  const events = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ];
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
}

function output(request) {
  const last = request.input.filter(item => item.type.endsWith("_call_output")).at(-1);
  const blocks = last?.output ?? [];
  const result = blocks.filter(block => block.type === "input_text" && block.text.startsWith("{"));
  assert.equal(result.length, 1, `Expected Code Mode JSON output: ${JSON.stringify(blocks).slice(0, 500)}`);
  return JSON.parse(result[0].text);
}

export async function runClient({ home, relay, args, bind, started, verify }) {
  const done = Promise.withResolvers();
  const ready = Promise.withResolvers();
  let step = 0;
  let socket;
  const pending = new Map();
  function fail(error) {
    done.reject(error);
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  }
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/responses");
      const request = await json(req);
      await ready.promise;
      const exec = request.tools.flatMap(t => t.tools ?? [t]).find(t => t.name === "exec");
      assert.equal(exec?.type, "custom", "expected native Code Mode exec");
      let input;
      if (step === 0) {
        input = 'text(await tools.tool_search({query:"handoff_task"}))';
      } else if (step === 1) {
        const tool = output(request).tools.find(t => t.name.endsWith("__handoff_task"));
        assert.ok(tool, "Codex tool_search did not discover handoff_task");
        assert.match(tool.description, /handoff_task\(args: \{[^]*?idempotencyKey\?: string;/, "handoff_task declaration lacks idempotencyKey");
        assert.match(tool.description, /handoff_task.*pass idempotencyKey in the tool arguments/i, "missing argument guidance");
        assert.match(tool.description, /reuse it only for retries/i, "missing retry guidance");
        input = `const call = tools[${JSON.stringify(tool.name)}];
          const args = ${JSON.stringify(args)};
          const first = await call(args);
          const retry = await call(args);
          const changed = await call({...args, task: "Different task"});
          text({first:first.structuredContent, retry:retry.structuredContent, changed:changed.structuredContent});`;
      } else {
        assert.equal(step, 2, "unexpected Responses request");
        await verify(output(request));
        step++;
        respond(res, { type: "message", id: "msg_done", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done" }] });
        return;
      }
      step++;
      respond(res, { type: "custom_tool_call", id: "fc_" + step, call_id: "call_" + step, name: exec.name, input, status: "completed" });
    } catch (error) {
      res.writeHead(400).end();
      fail(error);
    }
  });
  let id = 0;
  function rpc(method, params) {
    const waiter = Promise.withResolvers();
    pending.set(++id, waiter);
    socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return waiter.promise;
  }
  const timeout = setTimeout(() => fail(new Error("Codex handoff probe timed out at step " + step)), 45000);
  void done.promise.catch(() => {});
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const models = path.join(home, "models.json");
    await writeFile(models, JSON.stringify({ models: [model] }));
    await writeFile(path.join(home, "config.toml"), `model="${model.slug}"
web_search="disabled"
model_provider="fixture"
model_catalog_json=${JSON.stringify(models)}
[model_providers.fixture]
name="Fixture"
base_url="http://127.0.0.1:${server.address().port}/v1"
wire_api="responses"
requires_openai_auth=false
`);
    socket = createConnection(path.join(home, "rpc"));
    socket.on("error", fail);
    socket.on("close", () => fail(new Error("Codex app-server closed")));
    readJsonRpcLines(socket, line => {
      const frame = JSON.parse(line);
      const waiter = pending.get(frame.id);
      if (waiter) {
        pending.delete(frame.id);
        if (frame.error) waiter.reject(new Error(frame.error.message));
        else waiter.resolve(frame.result);
      } else if (frame.method === "turn/completed") done.resolve(frame.params.turn);
    });
    await rpc("initialize", { clientInfo: { name: "handoff-probe", version: "1" }, capabilities: { experimentalApi: true } });
    const { thread } = await rpc("thread/start", {
      model: model.slug, cwd: home, approvalPolicy: "never", sandbox: "read-only", ephemeral: true,
      config: {
        features: { code_mode: true, code_mode_only: true, code_mode_tool_search: true },
        mcp_servers: { pwragent: { ...relay, tools: { handoff_task: { approval_mode: "approve" } } } },
      },
    });
    await bind(thread.id);
    await rpc("mcpServerStatus/list", { threadId: thread.id });
    const { turn } = await rpc("turn/start", { threadId: thread.id, input: [{ type: "text", text: "Run the isolated handoff probe." }] });
    await started(thread.id, turn.id);
    ready.resolve();
    const finished = await done.promise;
    assert.equal(finished.status, "completed", finished.error?.message);
    assert.equal(step, 3);
  } finally {
    clearTimeout(timeout);
    socket?.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
