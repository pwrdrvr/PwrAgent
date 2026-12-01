import { readAcpClientInfo } from "../../apps/desktop/src/main/acp/acp-client-info.ts";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { appendFile, mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  contentText, deliveredProjectRules, projectInstructionFile,
} from "../../apps/desktop/src/main/__tests__/fixtures/model-request-project-rules.ts";

// Drive the pinned executables directly over ACP. The separate owner
// contract is tested in acp-supported-agents.test.ts.
const [executable, provider = "qwen"] = process.argv.slice(2);
assert(executable && ["qwen", "grok"].includes(provider), "Pass a pinned CLI path and qwen or grok.");
const grok = provider === "grok";
const routeName = grok ? "Grok Build" : "Qwen Code";
const searchTool = grok ? "search_tool" : "tool_search";
const mcpServer = fileURLToPath(new URL("../../apps/desktop/src/main/__tests__/fixtures/model-request-mcp-server.cjs", import.meta.url));
const root = await mkdtemp(path.join(tmpdir(), `pwr-${provider}-wire-`));
const requests = [];
const fixtureToolCount = 240;
const fixtureName = (index) => `${grok ? "" : "mcp__"}fixtures__fixture_lookup_${index}`;
const modelTurns = [
  { prompt: "Reply OK. First turn." },
  { prompt: "Discover and invoke fixture tool A.", tool: fixtureName(79), search: true },
  { prompt: "Reply OK. Third turn." },
  { prompt: "Discover and invoke fixture tool B.", tool: fixtureName(78), search: true },
  { prompt: "Invoke fixture tool A again.", tool: fixtureName(79), search: false },
];
let turn = 0;
let replyError;
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  if (grok && request.url === "/v1/models") {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      object: "list", data: [{ id: "grok-4.7", object: "model", created: 1, owned_by: "xai",
        context_window: 262144, max_output_tokens: 32768, capabilities: { tool_calling: true } }],
    }));
    return;
  }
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
      && body.tools?.some(tool => tool.function?.name === searchTool)) {
      const previous = requests.filter(row => row.turn === turn && row.primary);
      Object.assign(requests.at(-1), { turn, primary: true });
      const step = previous.length;
      if (plan.search && step === 0) {
        call = {
          name: searchTool,
          arguments: { query: plan.tool.split("__").at(-1), ...(grok ? { limit: 1 } : { max_results: 1 }) },
        };
      } else if (plan.tool && step === (plan.search ? 1 : 0)) {
        if (plan.search) {
          const discovery = body.messages.filter(entry => entry.role === "tool").at(-1);
          assert(JSON.stringify(discovery).includes(plan.tool), JSON.stringify({ turn, step, tool: plan.tool, discovery }).slice(0,750));
        }
        const args = { field_0: "approved" };
        call = grok ? { name: "use_tool", arguments: { tool_name: plan.tool, tool_input: args } }
          : { name: "tool_call", arguments: { name: plan.tool, arguments: args } };
      } else if (plan.tool) {
        const result = body.messages.filter(entry => entry.role === "tool").at(-1);
        assert(JSON.stringify(result).includes("Fixture lookup completed. field_0=approved"), JSON.stringify(result));
      }
    }
  } catch (error) {
    replyError ??= error;
  }
  if (call) {
    const toolCall = { index: 0, id: `call_fixture_${requests.length}`, type: "function",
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
  const garden = path.join(root, "garden");
  const owner = path.join(root, "owner");
  for (const [name, dir] of [["orchard", cwd], ["garden", garden], ["owner", owner]]) {
    await mkdir(path.join(dir, `.${provider}`, "skills", name), { recursive: true });
    execFileSync("git", ["init", "--quiet", dir]);
    await writeFile(path.join(dir, grok ? "AGENTS.md" : "QWEN.md"), `Use marker ${name}-instruction-marker.\n`);
    await writeFile(path.join(dir, `.${provider}`, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Use ${name}-skill-marker.\n---\nUse the fixture.\n`);
  }
  const catalog = path.join(root, "catalog.json");
  const listingLog = path.join(root, "calls");
  await writeFile(catalog, JSON.stringify(Array.from({ length: fixtureToolCount }, (_, i) => ({
    name: `fixture_lookup_${i}`, description: "Look up a fixture", inputSchema: { type: "object",
      properties: Object.fromEntries(Array.from({ length: 16 }, (_, field) => [`field_${field}`,
        { type: "string", description: `full-native-fixture-schema-${i}: record field ${field}` }])),
      additionalProperties: false },
  }))));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const env = {
    PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_STATE_HOME: path.join(home, "state"), NO_PROXY: "127.0.0.1",
    HTTPS_PROXY: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1",
  };
  const config = path.join(home, `.${provider}`);
  await mkdir(config, { recursive: true });
  let args;
  if (grok) {
    Object.assign(env, { GROK_HOME: config, GROK_CLI_CHAT_PROXY_BASE_URL: origin + "/v1",
      GROK_MODELS_BASE_URL: origin + "/v1", XAI_API_KEY: "fixture-key" });
    for (const checkout of [owner, cwd, garden]) {
      execFileSync(executable, ["--cwd", checkout, "--trust", "inspect", "--json"], { cwd: checkout, env, stdio: "ignore" });
    }
    args = ["agent", "stdio"];
  } else {
    await writeFile(path.join(config, "settings.json"), JSON.stringify({
      security: { auth: { selectedType: "openai" } }, general: { enableAutoUpdate: false },
    }));
    Object.assign(env, { OPENAI_API_KEY: "fixture-key" });
    args = ["--acp", "--openai-base-url", origin + "/v1", "--model", "qwen3-coder-plus"];
  }
  child = spawn(executable, args, { cwd: owner, env, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.on("data", (chunk) => process.stderr.write(chunk));
  const pending = new Map();
  const grokMcpToolCounts = new Map();
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method) {
      if (grok && message.method === "_x.ai/mcp_initialized") {
        const { sessionId, mcpToolCount } = message.params;
        grokMcpToolCounts.set(sessionId, mcpToolCount);
        lines.emit(`grok-mcp-initialized:${sessionId}`, mcpToolCount);
      }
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
  const initialization = await rpc("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: readAcpClientInfo() });
  assert.equal(initialization.agentCapabilities.loadSession, true);
  const [session, sibling] = await Promise.all([
    rpc("session/new", { cwd, mcpServers: [{ name: "fixtures", command: process.execPath,
      args: [mcpServer, catalog, listingLog], env: [] }] }),
    rpc("session/new", { cwd: garden, mcpServers: [] }),
  ]);
  if (grok) {
    // Grok can finish indexing before or after session/new returns. The empty
    // sibling session also sends this notification, so use the fixture session ID.
    const toolCount = grokMcpToolCounts.get(session.sessionId)
      ?? (await once(lines, `grok-mcp-initialized:${session.sessionId}`, {
        signal: AbortSignal.timeout(8000),
      }))[0];
    assert.equal(toolCount, fixtureToolCount, "Grok MCP fixture tool count before the measured turns");
  }
  for (turn = 0; turn < modelTurns.length; turn++) {
    const prompt = await rpc("session/prompt", { sessionId: session.sessionId,
      prompt: [{ type: "text", text: modelTurns[turn].prompt }] });
    if (replyError) throw replyError;
    assert.equal(prompt.stopReason, "end_turn");
  }
  const calls = (await readFile(listingLog + ".calls", "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(calls, [79, 78, 79].map(index => ({ name: `fixture_lookup_${index}`, arguments: { field_0: "approved" } })));
  assert((await readFile(listingLog, "utf8")).includes(`${fixtureToolCount}\n`), `${routeName} listed the complete fixture catalog.`);
  const requestCeilings = grok ? [58_000, 61_000, 62_000, 65_000, 66_000] : [82_000, 85_000, 86_000, 89_000, 90_000];
  const toolCeiling = grok ? 54_000 : 34_000;
  const measurements = [];
  const budgetFailures = [];
  const rows = [
    `### ${routeName} direct ACP capture (bytes)`, "",
    "| Turn | Request | Request bytes (ceiling) | Native declarations | Discovery payloads | Tool bytes (ceiling) |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
  ];
  for (const [index, plan] of modelTurns.entries()) {
    const modelRequests = requests.filter(row => row.turn === index && row.primary);
    assert.equal(modelRequests.length, plan.search ? 3 : plan.tool ? 2 : 1);
    for (const [step, { body, bytes }] of modelRequests.entries()) {
      const wire = JSON.stringify(body);
      for (const name of ["owner", "garden"]) {
        for (const kind of ["instruction", "skill"]) assert(!wire.includes(`${name}-${kind}-marker`));
      }
      assert(wire.includes("orchard-instruction-marker"), `${routeName} loaded the session workspace rules.`);
      assert(wire.includes("orchard-skill-marker"), `${routeName} loaded the session workspace skill.`);
      const declared = JSON.stringify(body.tools ?? []);
      assert(!declared.includes("full-native-fixture-schema-"), `${routeName} exposed a fixture schema as an eager declaration`);
      const payloads = body.messages.filter(entry => entry.role === "tool"
        && JSON.stringify(entry.content).includes("full-native-fixture-schema-"));
      assert.equal(payloads.length, index === 0 || index === 1 && step === 0 ? 0
        : index < 3 || index === 3 && step === 0 ? 1 : 2);
      const nativeBytes = Buffer.byteLength(declared);
      const discoveryBytes = payloads.reduce((total, entry) => total + Buffer.byteLength(JSON.stringify(entry.content)), 0);
      measurements.push({
        bytes, requestCeiling: requestCeilings[index], nativeBytes, pwragentBytes: 0,
        toolBytes: nativeBytes + discoveryBytes, toolCeiling,
      });
      if (bytes > requestCeilings[index]) {
        budgetFailures.push(`${routeName} turn ${index + 1} request exceeded its ceiling (${bytes})`);
      }
      if (nativeBytes + discoveryBytes > toolCeiling) {
        budgetFailures.push(`${routeName} turn ${index + 1} tool bytes exceeded their ceiling (${nativeBytes + discoveryBytes})`);
      }
      const phase = step === 0 ? "Primary" : plan.search && step === 1 ? "After search" : "After invocation";
      rows.push(`| ${index + 1} | ${phase} | ${bytes} (${requestCeilings[index]}) | ${nativeBytes} | ${discoveryBytes} | ${nativeBytes + discoveryBytes} (${toolCeiling}) |`);
    }
  }
  const wireArtifactPath = process.env.PWRAGENT_MODEL_BENCH_WIRE_RESULT;
  if (wireArtifactPath) {
    const { PWRAGENT_MODEL_BENCH_BASE_SHA: sha, GITHUB_BASE_REF: ref } = process.env;
    const testedBase = sha && ref ? { sha, ref } : undefined;
    await appendFile(wireArtifactPath, JSON.stringify({ version: 1, provider: `acp:${provider}`, requests: measurements, testedBase }) + "\n");
  }
  const siblingPrompt = "Reply OK. Sibling workspace.";
  const siblingStart = requests.length;
  const siblingTurn = await rpc("session/prompt", {
    sessionId: sibling.sessionId, prompt: [{ type: "text", text: siblingPrompt }],
  });
  assert.equal(siblingTurn.stopReason, "end_turn");
  const siblingWire = requests.slice(siblingStart).map(({ body }) => JSON.stringify(body))
    .find(wire => wire.includes(siblingPrompt) && wire.includes("garden-skill-marker"));
  assert(siblingWire?.includes("garden-instruction-marker"), `${routeName} loaded the sibling workspace's instructions and skill.`);
  for (const name of ["owner", "orchard"]) {
    for (const kind of ["instruction", "skill"]) assert(!siblingWire.includes(`${name}-${kind}-marker`));
  }
  const project = path.join(root, "nested");
  const nested = path.join(project, "child");
  await mkdir(nested, { recursive: true });
  execFileSync("git", ["init", "--quiet", project]);
  const files = { root: projectInstructionFile("root"), child: projectInstructionFile("child") };
  const ruleName = grok ? "AGENTS.md" : "QWEN.md";
  await writeFile(path.join(project, ruleName), files.root);
  await writeFile(path.join(nested, ruleName), files.child);
  if (grok) {
    execFileSync(executable, ["--cwd", project, "--trust", "inspect", "--json"], { cwd: project, env, stdio: "ignore" });
  }
  const nestedSession = await rpc("session/new", { cwd: nested, mcpServers: [] });
  const nestedPrompt = "Reply OK. Nested instruction wire fixture.";
  const nestedStart = requests.length;
  const nestedTurn = await rpc("session/prompt", {
    sessionId: nestedSession.sessionId, prompt: [{ type: "text", text: nestedPrompt }],
  });
  assert.equal(nestedTurn.stopReason, "end_turn");
  const nestedRequest = requests.slice(nestedStart).find(({ body }) => contentText(body.messages).includes(nestedPrompt));
  assert(nestedRequest, "The nested prompt reached the model.");
  const delivered = deliveredProjectRules(contentText(nestedRequest.body.messages), files);
  const scopeBytes = [Buffer.byteLength(delivered.root), Buffer.byteLength(delivered.child)];
  const expectedRuleBytes = 20_480;
  assert.deepEqual(scopeBytes, [expectedRuleBytes, expectedRuleBytes], `${routeName} nested instruction bytes`);
  assert.equal(delivered.root === files.root.slice(0, expectedRuleBytes), true);
  assert.equal(delivered.child === files.child.slice(0, expectedRuleBytes), true);
  rows.push("", `Nested instruction bytes: ${scopeBytes[0]} root, ${scopeBytes[1]} child.`);
  const report = rows.join("\n") + "\n";
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, report);
  process.stdout.write(report);
  assert.equal(budgetFailures.length, 0, budgetFailures.join("\n"));
} finally {
  child?.kill();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
