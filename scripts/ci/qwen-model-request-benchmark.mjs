import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { appendFile, mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";

// Drive the pinned Qwen executable directly over ACP. The desktop owner
// contract for Qwen is tested separately in acp-supported-agents.test.ts.
const executable = process.argv[2];
assert(executable, "Pass the pinned Qwen CLI path.");
const mcpServer = fileURLToPath(new URL("../../apps/desktop/src/main/__tests__/fixtures/model-request-mcp-server.cjs", import.meta.url));
const root = await mkdtemp(path.join(tmpdir(), "pwr-qwen-wire-"));
const requests = [];
const modelTurns = [
  { prompt: "Reply OK. First turn." },
  { prompt: "Discover and invoke fixture tool A.", tool: "mcp__fixtures__fixture_lookup_79", search: true },
  { prompt: "Reply OK. Third turn." },
  { prompt: "Discover and invoke fixture tool B.", tool: "mcp__fixtures__fixture_lookup_78", search: true },
  { prompt: "Invoke fixture tool A again.", tool: "mcp__fixtures__fixture_lookup_79", search: false },
];
let turn = 0;
let replyError;
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  if (request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
  const body = JSON.parse(raw.toString("utf8"));
  requests.push({ bytes: raw.length, body });
  const base = { id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model: body.model };
  const event = (delta, finish_reason = null) => "data: " + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
  response.writeHead(200, { "content-type": "text/event-stream" });
  let call;
  try {
    const plan = modelTurns[turn];
    if (plan && body.messages.some(entry => entry.role === "user" && JSON.stringify(entry).includes(plan.prompt))
      && body.tools?.some(tool => tool.function?.name === "tool_search")) {
      const previous = requests.filter(row => row.turn === turn && row.primary);
      Object.assign(requests.at(-1), { turn, primary: true });
      const step = previous.length;
      if (plan.search && step === 0) {
        call = { name: "tool_search", arguments: { query: plan.tool.split("__").at(-1), max_results: 1 } };
      } else if (plan.tool && step === (plan.search ? 1 : 0)) {
        if (plan.search) {
          const discovery = body.messages.filter(entry => entry.role === "tool").at(-1);
          assert(JSON.stringify(discovery).includes(plan.tool), JSON.stringify({ turn, step, tool: plan.tool, discovery }).slice(0,750));
        }
        call = { name: "tool_call", arguments: { name: plan.tool, arguments: { field_0: "approved" } } };
      } else if (plan.tool) {
        const result = body.messages.filter(entry => entry.role === "tool").at(-1);
        assert(JSON.stringify(result).includes("Fixture lookup completed. field_0=approved"), JSON.stringify(result));
      }
    }
  } catch (error) {
    replyError ??= error;
  }
  if (call) {
    const toolCall = { index: 0, id: `call_qwen_${requests.length}`, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments) } };
    response.end(event({ role: "assistant", tool_calls: [toolCall] }) + event({}, "tool_calls") + "data: [DONE]\n\n");
  } else {
    response.end(event({ role: "assistant", content: "OK" }) + event({}, "stop") + "data: [DONE]\n\n");
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
let child;
try {
  const home = path.join(root, "home");
  const cwd = path.join(root, "orchard");
  const owner = path.join(root, "owner");
  for (const [name, dir] of [["orchard", cwd], ["owner", owner]]) {
    await mkdir(path.join(dir, ".qwen/skills", name), { recursive: true });
    execFileSync("git", ["init", "--quiet", dir]);
    await writeFile(path.join(dir, "QWEN.md"), `Use marker ${name}-instruction-marker.\n`);
    await writeFile(path.join(dir, ".qwen/skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Use ${name}-skill-marker.\n---\nUse the fixture.\n`);
  }
  await mkdir(path.join(home, ".qwen"), { recursive: true });
  await writeFile(path.join(home, ".qwen/settings.json"), JSON.stringify({
    security: { auth: { selectedType: "openai" } }, general: { enableAutoUpdate: false },
  }));
  const catalog = path.join(root, "catalog.json");
  const listingLog = path.join(root, "calls");
  await writeFile(catalog, JSON.stringify(Array.from({ length: 240 }, (_, i) => ({
    name: `fixture_lookup_${i}`, description: "Look up a fixture", inputSchema: { type: "object",
      properties: Object.fromEntries(Array.from({ length: 16 }, (_, field) => [`field_${field}`,
        { type: "string", description: `full-qwen-fixture-schema-${i}: record field ${field}` }])),
      additionalProperties: false },
  }))));
  const origin = `http://127.0.0.1:${server.address().port}`;
  child = spawn(executable, ["--acp", "--openai-base-url", origin + "/v1", "--model", "qwen3-coder-plus"], {
    cwd: owner, env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, "config"), XDG_STATE_HOME: path.join(home, "state"),
      OPENAI_API_KEY: "fixture-key", NO_PROXY: "127.0.0.1", HTTPS_PROXY: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => process.stderr.write(chunk));
  const pending = new Map();
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method) {
      if (message.id !== undefined) {
        const allowed = message.method === "session/request_permission" && JSON.stringify(message.params).includes("fixture_lookup_");
        const choice = allowed && message.params.options.find(option => option.kind === "allow_once");
        const outcome = choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" };
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { outcome } }) + "\n");
      }
      return;
    }
    const status = pending.get(message.id);
    if (message.error) status?.reject(Error(JSON.stringify(message.error)));
    else status?.resolve(message.result);
  });
  let id = 0;
  const rpc = async (method, params) => {
    const rpcId = ++id;
    const { promise, resolve, reject } = Promise.withResolvers();
    pending.set(rpcId, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }) + "\n");
    const timer = setTimeout(() => reject(Error("Timed out on " + method)), 8000);
    try { return await promise; } finally { clearTimeout(timer); }
  };
  const initialization = await rpc("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "PwrAgent", version: "fixture" } });
  assert.equal(initialization.agentCapabilities.loadSession, true);
  const session = await rpc("session/new", { cwd, mcpServers: [{ name: "fixtures", command: process.execPath,
    args: [mcpServer, catalog, listingLog], env: [] }] });
  for (turn = 0; turn < modelTurns.length; turn++) {
    const prompt = await rpc("session/prompt", { sessionId: session.sessionId,
      prompt: [{ type: "text", text: modelTurns[turn].prompt }] });
    if (replyError) throw replyError;
    assert.equal(prompt.stopReason, "end_turn");
  }
  const calls = (await readFile(listingLog + ".calls", "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(calls, [79, 78, 79].map(index => ({ name: `fixture_lookup_${index}`, arguments: { field_0: "approved" } })));
  assert((await readFile(listingLog, "utf8")).includes("240\n"), "Qwen listed the complete fixture catalog.");
  const requestCeilings = [82_000, 85_000, 86_000, 89_000, 90_000];
  const toolCeiling = 34_000;
  const rows = [
    "### Qwen Code 0.26.1 direct ACP capture (bytes)", "",
    "| Turn | Request | Request bytes (ceiling) | Native declarations | Discovery payloads | Tool bytes (ceiling) |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
  ];
  for (const [index, plan] of modelTurns.entries()) {
    const modelRequests = requests.filter(row => row.turn === index && row.primary);
    assert.equal(modelRequests.length, plan.search ? 3 : plan.tool ? 2 : 1);
    for (const [step, { body, bytes }] of modelRequests.entries()) {
      const wire = JSON.stringify(body);
      for (const marker of ["owner-instruction-marker", "owner-skill-marker"]) assert(!wire.includes(marker));
      assert(wire.includes("orchard-instruction-marker"), "Qwen loaded the session workspace rules.");
      assert(wire.includes("orchard-skill-marker"), "Qwen loaded the session workspace skill.");
      const declared = JSON.stringify(body.tools ?? []);
      assert(!declared.includes("full-qwen-fixture-schema-"), "Qwen exposed a fixture schema as an eager declaration");
      const payloads = body.messages.filter(entry => entry.role === "tool"
        && JSON.stringify(entry.content).includes("full-qwen-fixture-schema-"));
      assert.equal(payloads.length, index === 0 || index === 1 && step === 0 ? 0
        : index < 3 || index === 3 && step === 0 ? 1 : 2);
      const nativeBytes = Buffer.byteLength(declared);
      const discoveryBytes = payloads.reduce((total, entry) => total + Buffer.byteLength(JSON.stringify(entry.content)), 0);
      assert(bytes <= requestCeilings[index], `Qwen turn ${index + 1} request exceeded its ceiling (${bytes})`);
      assert(nativeBytes + discoveryBytes <= toolCeiling, `Qwen turn ${index + 1} tool bytes exceeded their ceiling`);
      const phase = step === 0 ? "Primary" : plan.search && step === 1 ? "After search" : "After invocation";
      rows.push(`| ${index + 1} | ${phase} | ${bytes} (${requestCeilings[index]}) | ${nativeBytes} | ${discoveryBytes} | ${nativeBytes + discoveryBytes} (${toolCeiling}) |`);
    }
  }
  const report = rows.join("\n") + "\n";
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, report);
  process.stdout.write(report);
} finally {
  child?.kill();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
