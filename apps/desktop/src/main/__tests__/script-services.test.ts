import { scriptQuarantine } from "../scripts/script-quarantine";
import type { ScriptDefinition } from "@pwragent/shared/scripts";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import type { ScriptServiceTarget, ScriptServiceRequest } from "@pwragent/shared/script-services";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { expect, it, vi } from "vitest";
import { defineScript, scriptRevision, ScriptRegistry } from "@pwragent/owner-core/script-registry";
import type { ScriptServices } from "@pwragent/shared/script-services";

const schema = {
  type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false,
};
const method = { name: "add", inputSchema: schema, outputSchema: schema };
const services: ScriptServices = {
  actions: [{ ...method, expose: ["mcp", "workflow", "api"] }], objectVersion: 1,
};
const slug = "counter";
const source = `export default function(ctx) {
  const {action, args, object} = ctx.input;
  if (action === "$migrate") return {state:{n:object.state.n * 10}};
  const state = {n:(object.state.n ?? 0) + args.n};
  return {state, value:args.n === 13 ? {} : state};
}`;

it("pins the declaration and each exposure in the revision and rejects ambiguous dispatch", () => {
  const privateScript = defineScript({ slug, services: { actions: [method], objectVersion: 1 } }, source);
  const publicScript = defineScript({ slug, services }, source);
  expect(scriptRevision(privateScript.manifest)).not.toBe(scriptRevision(publicScript.manifest));
  expect(publicScript.manifest.services).toEqual(services);
  for (const bad of [
    { actions: [method, method] }, { actions: [{ ...method, name: "$migrate" }] },
    { actions: [{ ...method, expose: ["all"] }] }, { actions: [{ ...method, outputSchema: {} }] },
    { ...services, objectVersion: 0 }, { ...services, authMode: "none" },
  ]) expect(() => defineScript({ slug, services: bad }, source)).toThrow();
});

const actor = { backend: "codex", transport: "mcp", threadId: "author", turnId: "turn" } as const;
const other = { ...actor, threadId: "other" };
const call = { action: "add", key: "a", args: { n: 1 } };

function open(dbPath: string, root: string) {
  const db = StateDb.open(dbPath);
  const store = new ScriptStore(db);
  const registry = new ScriptRegistry(store, new ScriptFileStore(root), [], compileScript);
  const policy = { agent: true, project: root, mode: "full-access", role: undefined as string[] | undefined };
  const tool = vi.fn(async (): Promise<unknown> => ({ n: 1 }));
  const metadata = vi.fn(async () => policy.agent ? { name: "Test" } : undefined);
  const service = new ScriptService({
    getThreadAgentMetadata: metadata,
    resolveThreadFileAccessRoots: async () => [policy.project],
    resolveAgentCallerExecutionMode: async () => policy.mode,
    assignedAgents: { store: { tools: () => policy.role } },
    callScriptTool: tool,
  } as unknown as DesktopBackendRegistry, registry);
  const router = resolveAgentToolCatalogs({ scriptHandler: service.handle })
    .find(catalog => catalog.id === "automation_inspection")!.router;
  const publish = async (override = {}) => {
    const { revision, scope } = await service.handle("script_upsert", {
      slug, source, services, scope: "agent", ...override,
    }, actor) as ScriptServiceTarget;
    return { slug, revision, scope };
  };
  return {
    service, policy, tool, publish, store, db, metadata,
    mcp: (name: string, args: Record<string, unknown>) => router.handleMcpToolCall({ ...actor, tool: name, args }),
    manage: (request: ScriptServiceRequest) => service.services(actor, request),
    close() {
      service.stopServices();
      db.close();
    },
  };
}

async function budget<T>(scenario: string, note: string, run: () => Promise<T>) {
  const { result, writes } = await measureSqliteWrites(run);
  expectSqliteWriteBudget({ scenario, note, writes });
  return result;
}

it("shares authorized state across MCP, workflow and owner, isolates keys and commits migration only with valid output", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("script-object-");
  const owner = open(dbPath, tempDir);
  const { service, policy, manage, mcp } = owner;
  try {
    const pin = await owner.publish({ scope: "profile" });
    const list = await mcp("script_action_list", { slug, scope: pin.scope });
    expect(list.structuredContent).toMatchObject({ ...pin, actions: [method], objectVersion: 1 });
    const first = await budget("script-object-call", "One scoped MCP method with durable state and a receipt",
      () => mcp("script_action_call", { ...pin, ...call }));
    expect(first.structuredContent).toMatchObject({ value: { n: 1 } });
    expect((await mcp("script_run", { ...pin, input: call })).isError).toBe(true);
    await budget("script-action-reject", "Reject malformed arguments before acquiring a lease", async () => {
      expect((await mcp("script_action_call", { ...pin, ...call, args: { n: "oops" } })).isError).toBe(true);
    });
    const workflow = () => service.workflow(actor, slug, call, new AbortController().signal, pin);
    expect(await workflow()).toEqual({ n: 2 });
    await expect(service.workflow(actor, slug, call, new AbortController().signal)).rejects.toThrow();
    const increment = { ...pin, op: "call", ...call } as const;
    const values = await Promise.all([manage(increment), manage(increment), manage({ ...increment, key: "b" })]);
    expect(values.map(v => v.op === "call" && v.value)).toEqual([{ n: 3 }, { n: 4 }, { n: 1 }]);
    expect(await service.services(other, increment)).toMatchObject({ value: { n: 1 } });
    policy.project += "/alternate";
    expect(await manage(increment)).toMatchObject({ value: { n: 1 } });
    policy.project = tempDir;
    policy.role = ["script_action_call", "script_get"];
    expect((await mcp("script_action_call", { ...pin, ...call })).isError).toBe(true);
    policy.role = undefined;
    const next = await owner.publish({ scope: "profile", services: { ...services, objectVersion: 2 } });
    await expect(workflow()).rejects.toThrow();
    const inspect = () => manage({ ...next, op: "inspect", key: "a" });
    await budget("script-object-failed", "Invalid post-migration return preserves prior state", async () => {
      await expect(manage({ ...increment, ...next, args: { n: 13 } })).rejects.toThrow("result");
    });
    expect(await inspect()).toMatchObject({ object: { version: 1, state: { n: 4 } } });
    const migrated = await budget("script-object-migrate", "Migrate and invoke one keyed method",
      () => manage({ ...increment, ...next }));
    expect(migrated).toMatchObject({ value: { n: 41 } });
    expect(await inspect()).toMatchObject({ object: { version: 2, state: { n: 41 } } });
    expect(await manage({ ...increment, ...next })).toMatchObject({ value: { n: 42 } });
    expect(await manage({ ...next, op: "list" })).toMatchObject({ objects: [{ key: "a" }, { key: "b" }] });
    const down = await owner.publish({ scope: "profile" });
    await expect(manage({ ...increment, ...down })).rejects.toThrow("downgrade");
    policy.role = ["script_run", "script_get", "script_upsert"];
    await expect(manage({ ...down, op: "destroy", key: "a" })).rejects.toThrow("role");
    policy.role = undefined;
    await budget("script-object-destroy", "Destroy one keyed object", () => manage({ ...down, op: "destroy", key: "a" }));
    expect(await manage({ ...down, op: "inspect", key: "a" })).toEqual({ op: "inspect", object: undefined });
    await expect(manage({ ...down, ...call, op: "call", key: "a", actor: other } as ScriptServiceRequest)).rejects.toThrow();
  } finally {
    owner.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it("authenticates a pinned loopback endpoint after restart, redacts inventory and fences revocation", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("script-api-");
  let owner = open(dbPath, tempDir);
  try {
    await owner.service.startServices();
    expect(owner.store.services.port()).toBeUndefined();
    const pin = await owner.publish();
    const create = { ...pin, op: "create", action: "add", key: "a" } as const;
    owner.policy.mode = "default";
    await expect(owner.manage(create)).rejects.toThrow("Full Access");
    owner.policy.mode = "full-access";
    await expect(owner.manage({ ...create, authMode: "none" } as ScriptServiceRequest)).rejects.toThrow();
    const fresh = await budget("script-api-create", "Enable one authenticated localhost binding", () => owner.manage(create));
    if (fresh.op !== "create") throw new Error("Expected new API");
    const { api: { id, url }, token } = fresh;
    expect(new URL(url).hostname).toBe("127.0.0.1");
    const post = (bearer: string, body = { n: 1 }, headers = {}) => fetch(url, {
      method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...(bearer && { authorization: "Bearer " + bearer }), ...headers },
    });
    const inventory = await budget("script-api-list", "Read endpoint and object metadata", () => owner.manage({ ...pin, op: "list" }));
    expect(inventory).toEqual({ op: "list", apis: [fresh.api], objects: [] });
    expect(JSON.stringify(owner.db.raw.prepare("SELECT * FROM script_apis").all()).includes(token)).toBe(false);
    expect((await post("")).status).toBe(401);
    expect((await post("x".repeat(43))).status).toBe(401);
    expect((await post(token, { n: 1 }, { Origin: "https://example.com" })).status).toBe(404);
    expect((await post(token, { n: 1, key: "b" } as { n: number })).status).toBe(400);
    expect(await (await post(token)).json()).toEqual({ value: { n: 1 } });
    owner.close();
    owner = open(dbPath, tempDir);
    await owner.service.startServices();
    expect(await (await post(token)).json()).toEqual({ value: { n: 2 } });
    owner.policy.agent = false;
    expect((await post(token)).status).toBe(400);
    owner.policy.agent = true;
    owner.policy.mode = "default";
    expect((await post(token)).status).toBe(400);
    owner.policy.mode = "full-access";
    const rotate = () => owner.manage({ ...pin, op: "rotate", id });
    const rotated = await budget("script-api-rotate", "Replace one endpoint digest", rotate);
    if (rotated.op !== "rotate") throw new Error("Expected rotation");
    expect((await post(token)).status).toBe(401);
    expect(await (await post(rotated.token)).json()).toEqual({ value: { n: 3 } });
    const sibling = await owner.manage({ ...create, key: "b" });
    if (sibling.op !== "create") throw new Error("Expected sibling");
    await budget("script-api-disable", "Erase a disabled endpoint digest", () => owner.manage({ ...pin, op: "disable", id }));
    expect((await post(rotated.token)).status).toBe(401);
    await expect(rotate()).rejects.toThrow();
    await budget("script-api-delete", "Delete one endpoint", () => owner.manage({ ...pin, op: "delete", id }));
    expect((await post(rotated.token)).status).toBe(401);
    await budget("script-object-destroy-api", "Destroy a key and revoke its bearer", () =>
      owner.manage({ ...pin, op: "destroy", key: "b" }));
    expect(owner.store.services.endpoint(sibling.api.id)?.digest).toBeNull();
  } finally {
    owner.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it("keeps actions private and validates current connector pins and quarantine for every call", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("script-action-");
  vi.stubEnv("PWRAGENT_HOME", tempDir);
  const owner = open(dbPath, tempDir);
  const { service, manage, tool, mcp } = owner;
  const grant = { connectionId: "fixture", toolName: "read", schemaRevision: "script-v1:" + "a".repeat(64) };
  try {
    const config = {
      services: { actions: [method] },
      capabilities: { tools: ["call_mcp_tool", "mcp__fixture__read"], connectorGrants: [grant] },
      source: `export default async function(ctx) {
        const value = await ctx.tools.call_mcp_tool({ ...${JSON.stringify(grant)}, arguments:ctx.input.args });
        return {value};
      }`,
    };
    const pin = await owner.publish(config);
    const args = { ...pin, action: "add", args: { n: 1 } };
    const request = { ...args, op: "call" } as const;
    expect((await mcp("script_action_list", { slug, scope: pin.scope })).structuredContent).toMatchObject({ actions: [] });
    expect((await mcp("script_action_call", args)).isError).toBe(true);
    await expect(service.workflow(actor, slug, { action: "add", args: args.args }, new AbortController().signal, pin)).rejects.toThrow();
    await expect(manage({ ...pin, op: "create", action: "add" })).rejects.toThrow();
    await expect(service.services(other, request)).rejects.toThrow();
    expect(tool).not.toHaveBeenCalled();
    const result = await budget("script-action-stateless", "Invoke one private action without object state", () => manage(request));
    expect(result).toEqual({ op: "call", value: { n: 1 } });
    expect(tool).toHaveBeenCalledOnce();
    const stale = await owner.publish({ ...config, source: config.source.replace(grant.schemaRevision, "script-v1:" + "b".repeat(64)) });
    await expect(manage({ ...request, ...stale })).rejects.toThrow();
    const current = await owner.publish(config);
    const { manifest } = await service.handle("script_get", current, actor) as ScriptDefinition;
    scriptQuarantine(manifest, "test").block("INVALID_FRAME");
    await expect(manage({ ...request, ...current })).rejects.toThrow("quarantined");
    expect(tool).toHaveBeenCalledOnce();
  } finally {
    owner.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it("fences stale owners and expired leases without touching other objects", () => {
  const { dbPath, tempDir } = createTempStateDb("script-lease-");
  const a = open(dbPath, tempDir);
  const b = open(dbPath, tempDir);
  const first = a.store.services;
  const second = b.store.services;
  try {
    const next = { version: 1, state: { n: 2 } };
    first.claim("scope", "key", "old", 0, 10);
    expect(() => second.claim("scope", "key", "new", 9, 20)).toThrow("busy");
    expect(() => second.destroy("scope", "key", 9)).toThrow("busy");
    expect(first.owns("scope", "key", "old", 10)).toBe(false);
    second.claim("scope", "key", "new", 10, 20);
    expect(first.owns("scope", "key", "old", 9)).toBe(false);
    expect(() => first.transaction(() => first.commit("scope", "key", "old", next, 11))).toThrow("lease lost");
    first.release("scope", "key", "old");
    second.transaction(() => second.commit("scope", "key", "new", next, 12));
    expect(first.read("scope", "key")).toMatchObject(next);
  } finally {
    a.close();
    b.close();
    removeTempStateDbDir(tempDir);
  }
});

it("denies an in-flight RPC after rotation and retires its endpoints with the publication", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("script-revoke-");
  const owner = open(dbPath, tempDir);
  const { manage, tool } = owner;
  const admitted = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  try {
    tool.mockImplementationOnce(async () => {
      admitted.resolve();
      await resume.promise;
      return { n: 1 };
    });
    const pin = await owner.publish({
      source: `export default async function(ctx) {
        await ctx.tools.list_todos({});
        return {state:ctx.input.args, value:ctx.input.args};
      }`,
      capabilities: { tools: ["list_todos"] },
    });
    const created = await manage({ ...pin, op: "create", action: "add", key: "a" });
    if (created.op !== "create") throw new Error("Expected new API");
    const { api, token } = created;
    const response = fetch(api.url, {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ n: 1 }),
    });
    await admitted.promise;
    await manage({ ...pin, op: "rotate", id: api.id });
    resume.resolve();
    expect((await response).status).toBe(400);
    expect(await manage({ ...pin, op: "inspect", key: "a" })).toEqual({ op: "inspect", object: undefined });
    await budget("script-api-retire", "Replace a publication and revoke the endpoint in the same transaction",
      () => owner.publish());
    expect(owner.store.services.endpoint(api.id)?.digest).toBeNull();
    expect(owner.store.services.port()).toBeUndefined();
  } finally {
    resume.resolve();
    owner.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it("keeps the newly issued endpoint reachable if the last binding is disabled during reauthorization", async () => {
  const { dbPath, tempDir } = createTempStateDb("script-create-");
  const owner = open(dbPath, tempDir);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  try {
    const pin = await owner.publish();
    const request = { ...pin, op: "create", action: "add", key: "a" } as const;
    const existing = await owner.manage(request);
    if (existing.op !== "create") throw Error("Expected endpoint");
    owner.metadata.mockResolvedValueOnce({ name: "Test" }).mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return { name: "Test" };
    });
    const creating = owner.manage({ ...request, key: "b" });
    await entered.promise;
    await owner.manage({ ...pin, op: "disable", id: existing.api.id });
    resume.resolve();
    const created = await creating;
    if (created.op !== "create") throw Error("Expected new endpoint");
    const response = await fetch(created.api.url, {
      method: "POST", headers: { authorization: "Bearer " + created.token, "content-type": "application/json" },
      body: JSON.stringify({ n: 1 }),
    });
    expect(await response.json()).toEqual({ value: { n: 1 } });
  } finally {
    resume.resolve();
    owner.close();
    removeTempStateDbDir(tempDir);
  }
});

it("commits state only when it fits in the next invocation's input envelope", async () => {
  const { dbPath, tempDir } = createTempStateDb("script-depth-");
  const owner = open(dbPath, tempDir);
  try {
    const pin = await owner.publish({
      source: `export default function(ctx) {
        let state = 1;
        for (let i = 0; i < ctx.input.args.n; ++i) state = {child:state};
        return {state, value:ctx.input.args};
      }`,
    });
    const invoke = (n: number) => owner.manage({ ...pin, ...call, op: "call", args: { n } });
    await invoke(30);
    await expect(invoke(31)).rejects.toThrow();
    expect(await invoke(1)).toMatchObject({ value: { n: 1 } });
  } finally {
    owner.close();
    removeTempStateDbDir(tempDir);
  }
});

it("counts the migration and its method as one avoided turn with two execution receipts", async () => {
  const { dbPath, tempDir } = createTempStateDb("script-savings-");
  const owner = open(dbPath, tempDir);
  try {
    const original = await owner.publish();
    await owner.manage({ ...original, ...call, op: "call" });
    const next = await owner.publish({ services: { ...services, objectVersion: 2 } });
    await owner.manage({ ...next, ...call, op: "call" });
    const receipts = await owner.service.handle("script_runs", next, actor);
    expect(receipts).toMatchObject([{ version: 2 }, { version: 2 }, { version: 1 }]);
    expect(owner.db.raw.prepare("SELECT SUM(units) AS saved FROM automation_savings WHERE slug = ?").get(slug))
      .toEqual({ saved: 2 });
  } finally {
    owner.close();
    removeTempStateDbDir(tempDir);
  }
});

it.each([false, true])("shares the migration's measured usage across invocation (tries more inference: %s)", async (retry) => {
  const { dbPath, tempDir } = createTempStateDb("script-inference-");
  const owner = open(dbPath, tempDir);
  try {
    const original = await owner.publish();
    await owner.manage({ ...original, ...call, op: "call" });
    const pin = await owner.publish({
      services: { ...services, objectVersion: 2 }, capabilities: { decisions: true, agentPrompt: true },
      source: `export default async function(ctx) {
        if (ctx.input.action === "$migrate") {
          await ctx.decisions.invoke("check", {});
          return {state:ctx.input.object.state};
        }
        if (${retry}) {
          try { await ctx.decisions.invoke("second", {}); } catch {}
          try { await ctx.agent.prompt({prompt:"second"}); } catch {}
        }
        return {state:ctx.input.object.state, value:ctx.input.args};
      }`,
    });
    owner.tool.mockResolvedValue({ usage: { estimatedCostUsd: 0.003, inputTokens: 10 } });
    const spend = vi.fn();
    const result = await owner.service.workflow(actor, slug, call, new AbortController().signal, pin, spend);
    expect(result).toEqual({ n: 1 });
    expect.soft(owner.tool).toHaveBeenCalledOnce();
    expect(spend.mock.calls.map(([usage]) => usage)).toEqual([
      { estimatedMicros: 1000, measuredMicros: 0, tokens: 0 },
      { estimatedMicros: 0, measuredMicros: 3000, tokens: 10 },
    ]);
  } finally {
    owner.close();
    removeTempStateDbDir(tempDir);
  }
});

it("preserves workflow suppression and discards a staged migration when a prompt is skipped", async () => {
  const { dbPath, tempDir } = createTempStateDb("script-suppression-");
  const owner = open(dbPath, tempDir);
  try {
    const original = await owner.publish();
    await owner.manage({ ...original, ...call, op: "call" });
    const pin = await owner.publish({
      services: { ...services, objectVersion: 2 }, capabilities: { tools: ["prompt_template_render"] },
      source: `export default async function(ctx) {
        if (ctx.input.action === "$migrate") return {state:{n:10}};
        await ctx.tools.prompt_template_render({name:"skip"});
        return {state:{n:20}, value:{n:20}};
      }`,
    });
    const receipt = { skipped: true, digest: "a".repeat(64), selections: [] };
    owner.tool.mockResolvedValue({ receipt, text: "" });
    const report = vi.fn();
    const invoke = (notify?: typeof report) =>
      owner.service.workflow(actor, slug, call, new AbortController().signal, pin, undefined, undefined, notify);
    await expect(invoke(report)).resolves.toEqual({ skipped: true });
    expect(report).toHaveBeenLastCalledWith(receipt);
    expect(await owner.manage({ ...pin, op: "inspect", key: call.key })).toMatchObject({
      object: { version: 1, state: { n: 1 } },
    });
    expect(await owner.service.handle("script_runs", pin, actor)).toMatchObject([
      { status: "no_op", prompts: [receipt] }, { status: "failed" }, { status: "succeeded" },
    ]);
    await expect(invoke()).rejects.toThrow("Missing required script evidence");
  } finally {
    owner.close();
    removeTempStateDbDir(tempDir);
  }
});
