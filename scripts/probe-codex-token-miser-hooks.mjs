import assert from "node:assert/strict";
// Run with Node 24 on macOS or Linux and Codex 0.174.0 or later.
// TOKEN_MISER_PROBE_CODEX selects the executable (defaults to codex on PATH).
// TOKEN_MISER_PROBE_INSTALLED and TOKEN_MISER_PROBE_DEV select optional Electron interpreters.
// The oracle uses a disposable Codex home and a loopback Responses fixture.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  codexTokenMiserHookLaunchArgs, codexTokenMiserThreadHookConfig, isCodexTokenMiserHook,
  legacyCodexTokenMiserDisableArgs, listLegacyCodexTokenMiserPlugins,
} from "../apps/desktop/src/main/token-miser/token-miser-codex-hooks.ts";

const root = await mkdtemp(path.join(tmpdir(), "pwragent-real-hooks-"));
const home = path.join(root, "codex");
const cwd = path.join(root, "project");
await Promise.all([mkdir(home), mkdir(cwd)]);
const children = new Set();
const events = [];
const toolRequests = [];
const bridgeSignals = [];
const reply = (res, status, body, contentType = "application/json") => {
  res.writeHead(status, { "Content-Type": contentType });
  res.end(body);
};
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks));
  if (req.url !== "/v1/responses") {
    assert.equal(req.headers.authorization, "Bearer fixture-owner");
    bridgeSignals.push([req.url, body.session_id, body.tool_use_id]);
    return reply(res, 200, JSON.stringify({ hookOutput: null }));
  }
  const shell = body.tools?.find((tool) => ["shell_command", "exec_command"].includes(tool.name));
  const latestUser = body.input.findLastIndex((item) => item.role === "user");
  const output = body.input.slice(latestUser + 1).some((item) => item.type === "function_call_output");
  toolRequests.push({ shell: shell?.name, output, lastOutput: body.input.filter((item) => item.type === "function_call_output").at(-1)?.output });
  const token = randomUUID().replaceAll("-", "");
  const item = shell && !output
    ? { type: "function_call", id: `fc_${token}`, call_id: `call_${token}`, name: shell.name,
        arguments: JSON.stringify({ cmd: "printf fixture-output", workdir: cwd }), status: "completed" }
    : { type: "message", id: `msg_${token}`, role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "Fixture complete" }] };
  const response = { id: `resp_${token}`, object: "response", status: "completed", output: [item] };
  const frames = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: item.type === "function_call" ? { ...item, arguments: "" } : item },
    ...(item.type === "function_call" ? [
      { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: item.arguments },
      { type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: item.arguments },
    ] : []),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ];
  reply(res, 200, frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), "text/event-stream");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const descriptor = path.join(root, "bridge.json");
await writeFile(descriptor, JSON.stringify({ version: 1, url: `http://127.0.0.1:${port}/v1/post-tool-use`, token: "fixture-owner" }));
const model = { slug: "hook-fixture", display_name: "Hook fixture", description: "Fixture",
  default_reasoning_level: null, supported_reasoning_levels: [], shell_type: "shell_command", visibility: "list",
  supported_in_api: true, priority: 0, additional_speed_tiers: [], service_tiers: [], availability_nux: null, upgrade: null,
  base_instructions: "Use fixture tools.", supports_reasoning_summaries: false, support_verbosity: false,
  default_verbosity: null, apply_patch_tool_type: null, truncation_policy: { mode: "tokens", limit: 10000 },
  context_window: 65536, experimental_supported_tools: [], input_modalities: ["text"], supports_search_tool: false, tool_mode: "direct",
};
await writeFile(path.join(home, "models.json"), JSON.stringify({ models: [model] }));
await writeFile(path.join(home, "config.toml"), `model="hook-fixture"
web_search="disabled"
model_provider="fixture"
model_catalog_json=${JSON.stringify(path.join(home, "models.json"))}
[model_providers.fixture]
name="Fixture"
base_url="http://127.0.0.1:${port}/v1"
wire_api="responses"
requires_openai_auth=false
`);
const binary = process.env.TOKEN_MISER_PROBE_CODEX ?? "codex";
const baseEnv = { ...process.env, CODEX_HOME: home };
const cliExec = (args) => new Promise((resolve, reject) => {
  const child = execFile(binary, args, {
    cwd, env: baseEnv, timeout: 15_000,
  }, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
  child.stdin.end();
});
async function seedLegacyPlugin(profile, command) {
  const marketplace = `pwragent-local-${profile}`;
  const plugin = "pwragent-token-miser";
  const base = path.join(root, marketplace);
  const pluginDir = path.join(base, "plugins", plugin);
  const files = [
    [path.join(base, ".agents", "plugins", "marketplace.json"), {
      name: marketplace,
      plugins: [{
        name: plugin, source: { source: "local", path: `./plugins/${plugin}` },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Developer Tools",
      }],
    }],
    [path.join(pluginDir, ".codex-plugin", "plugin.json"), { name: plugin, version: "0.2.0" }],
    [path.join(pluginDir, "hooks", "hooks.json"), {
      hooks: { PostToolUse: [{ hooks: [{ type: "command", command }] }] },
    }],
  ];
  for (const [file, data] of files) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(data));
  }
  await cliExec(["plugin", "marketplace", "add", base, "--json"]);
  await cliExec(["plugin", "add", `${plugin}@${marketplace}`, "--json"]);
}

function startApp(args, interpreter) {
  const child = spawn(binary, ["app-server", "-c", "thread_unload_delay_secs=0", "-c", "features.apps=false", "-c", "features.goals=false", "-c", "features.multi_agent=false", ...args], {
    cwd,
    env: interpreter ? { ...baseEnv, PWRAGENT_TOKEN_MISER_INTERPRETER: interpreter,
      PWRAGENT_TOKEN_MISER_BRIDGE_DESCRIPTOR_PATH: descriptor } : baseEnv,
    stdio: ["pipe", "pipe", "ignore"],
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  const pending = new Map();
  const terminal = new Map();
  const threadClosures = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const frame = JSON.parse(line);
    if (pending.has(frame.id)) {
      const [resolve, reject] = pending.get(frame.id);
      pending.delete(frame.id);
      if (frame.error) reject(new Error(JSON.stringify(frame.error)));
      else resolve(frame.result);
    } else if (frame.method && "id" in frame) {
      child.stdin.write(JSON.stringify({ id: frame.id, result: { decision: "decline" } }) + "\n");
    } else {
      events.push(frame);
      if (frame.method === "thread/closed") {
        threadClosures.get(frame.params.threadId)?.();
        threadClosures.delete(frame.params.threadId);
      }
      if (frame.method === "turn/completed") {
        const slot = terminal.get(frame.params.turn.id);
        if (typeof slot === "function") slot(frame.params);
        else terminal.set(frame.params.turn.id, frame.params);
      }
    }
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, [resolve, reject]);
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  });
  const wait = async (turn) => terminal.get(turn.id) ?? await new Promise((resolve) => terminal.set(turn.id, resolve));
  return {
    rpc,
    wait,
    waitForClose: (threadId) => new Promise((resolve) => threadClosures.set(threadId, resolve)),
    stop: async () => await new Promise((resolve) => { child.once("exit", resolve); child.kill(); }),
    initialize: async () => await rpc("initialize", { clientInfo: { name: "pwragent-hook-probe", version: "1" }, capabilities: { experimentalApi: true } }),
  };
}
const inventory = async (app, threadId) => {
 const data=(await app.rpc("hooks/list", threadId ? { threadId } : { cwds: [cwd] })).data[0];
 if (data.warnings.length || data.errors.length) console.log(data.warnings,data.errors);
 return data.hooks;
};
const startThread = async (app, enable) => (await app.rpc("thread/start", {
  cwd, approvalPolicy: "never", sandbox: "read-only", ...(enable ? { config: codexTokenMiserThreadHookConfig(true) } : {}),
})).thread.id;
const turn = async (app, threadId, review = false) => {
  const response = review
    ? await app.rpc("review/start", { threadId, target: { type: "custom", instructions: "Check fixture" }, delivery: "inline" })
    : await app.rpc("turn/start", { threadId, input: [{ type: "text", text: "Run fixture shell command" }] });
  const terminal = await app.wait(response.turn);
  assert.equal(terminal.turn.status, "completed", JSON.stringify(terminal));
};
const deadline = setTimeout(() => {
  console.error("Timed out", { toolRequests, bridgeSignals, recent: events.slice(-3).map((e) => e.method) });
  for (const child of children) child.kill();
  process.exit(1);
}, 35_000);
try {
  await seedLegacyPlugin("default", "/bin/true");
  await seedLegacyPlugin("dev", "/hibernated/checkout/Electron");
  const legacy = await listLegacyCodexTokenMiserPlugins({ command: binary, env: baseEnv });
  assert.deepEqual(legacy, ["pwragent-token-miser@pwragent-local-default", "pwragent-token-miser@pwragent-local-dev"]);
  const cli = startApp([]);
  await cli.initialize();
  assert.equal((await inventory(cli)).length, 2);
  const migration = startApp(legacyCodexTokenMiserDisableArgs(legacy));
  await migration.initialize();
  assert.deepEqual(await inventory(migration), []);
  await migration.rpc("config/batchWrite", {
    edits: [{ keyPath: "plugins", mergeStrategy: "upsert", value: Object.fromEntries(legacy.map((id) => [id, { enabled: false }])) }],
    reloadUserConfig: true,
  });
  assert.deepEqual(await inventory(cli), []);
  await migration.stop();
  const builds = [
    process.env.TOKEN_MISER_PROBE_INSTALLED ?? process.execPath,
    process.env.TOKEN_MISER_PROBE_DEV ?? process.execPath,
  ];
  let previousHash;
  let savedConfig;
  for (const interpreter of [builds[0], builds[1], builds[0]]) {
    const owner = startApp(codexTokenMiserHookLaunchArgs(), interpreter);
    await owner.initialize();
    let visible = await inventory(owner);
    assert.equal(visible.length, 2);
    assert.ok(visible.every(isCodexTokenMiserHook));
    assert.deepEqual(await inventory(cli), []);
    const hashes = visible.map((hook) => hook.currentHash);
    if (!previousHash) {
      assert.ok(visible.every((hook) => !hook.enabled && hook.trustStatus === "untrusted"));
      const disabledThread = await startThread(owner, false);
      await turn(owner, disabledThread);
      assert.equal(bridgeSignals.length, 0);
      const warnings = events.filter((e) => /warn|hook/i.test(e.method ?? ""));
      assert.deepEqual(warnings, []);
      await owner.rpc("config/batchWrite", { edits: [{ keyPath: "hooks.state", mergeStrategy: "upsert",
        value: Object.fromEntries(visible.map((h) => [h.key, { trusted_hash: h.currentHash }])) }], reloadUserConfig: true });
      visible = await inventory(owner);
      savedConfig = await readFile(path.join(home, "config.toml"), "utf8");
      // Ascertain whether stock Codex can apply a change on an already-loaded thread.
      await owner.rpc("thread/resume", { threadId: disabledThread, config: codexTokenMiserThreadHookConfig(true) });
      assert.ok((await inventory(owner, disabledThread)).every((h) => !h.enabled));
      const closed = owner.waitForClose(disabledThread);
      assert.deepEqual(await owner.rpc("thread/unsubscribe", { threadId: disabledThread }), { status: "unsubscribed" });
      await closed;
      await owner.rpc("thread/resume", { threadId: disabledThread, config: codexTokenMiserThreadHookConfig(true) });
      assert.ok((await inventory(owner, disabledThread)).every((h) => h.enabled));
      await turn(owner, disabledThread);
      assert.equal(bridgeSignals.length, 2);
      console.log("Subscribed resume ignored overrides; unsubscribe/resume applied them before the next turn.");
    } else {
      assert.deepEqual(hashes, previousHash);
    }
    assert.ok(visible.every((hook) => hook.trustStatus === "trusted"));
    const enabledThread = await startThread(owner, true);
    assert.ok((await inventory(owner, enabledThread)).every((hook) => hook.enabled));
    bridgeSignals.length = 0;
    const [terminal] = await Promise.all([
      cliExec(["exec", "--skip-git-repo-check", "--sandbox", "read-only", "Run the terminal fixture"]),
      turn(owner, enabledThread),
    ]);
    assert.doesNotMatch(terminal.stderr, /token.miser|untrusted|hook.*modified|exit code 127/i);
    assert.deepEqual(bridgeSignals.map(([endpoint]) => endpoint), ["/v1/codex/pre-tool-use", "/v1/codex/post-tool-use"]);
    assert.ok(bridgeSignals.every(([, threadId]) => threadId === enabledThread));
    assert.equal(bridgeSignals[0][2], bridgeSignals[1][2]);
    bridgeSignals.length = 0;
    await turn(owner, enabledThread, true);
    assert.deepEqual(bridgeSignals.map(([endpoint]) => endpoint), ["/v1/codex/pre-tool-use", "/v1/codex/post-tool-use"]);
    assert.deepEqual(await inventory(cli), []);
    previousHash = hashes;
    await owner.stop();
  }
  const changed = startApp(codexTokenMiserHookLaunchArgs().map((arg) => arg.replace("Bearer ", "BEARER ")), builds[0]);
  await changed.initialize();
  assert.deepEqual((await inventory(changed)).map((hook) => hook.trustStatus), ["modified", "modified"]);
  await changed.stop();
  const independent = await startThread(cli, false);
  bridgeSignals.length = 0;
  await turn(cli, independent);
  assert.equal(bridgeSignals.length, 0);
  assert.equal(await readFile(path.join(home, "config.toml"), "utf8"), savedConfig);
  await cli.stop();
  console.log("Same-home switches, real hook dispatch, /review, independent client, persisted approval passed");
} finally {
  clearTimeout(deadline);
  await Promise.all([...children].map((child) => new Promise((resolve) => { child.once("exit", resolve); child.kill(); })));
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
