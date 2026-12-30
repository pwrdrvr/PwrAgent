import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { AutomationScriptBinding } from "@pwragent/shared/contracts/automations";
import { defineScript, scriptRevision, ScriptRegistry } from "@pwragent/owner-core/script-registry";
import { scriptScope } from "@pwragent/owner-core/script-runtime";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { builtinScripts } from "../scripts/builtin-scripts";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
import { StateDb } from "../state/state-db";
import { AutomationStore } from "../storage/automation-store";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const author = { backend: "codex", transport: "mcp", threadId: "one", turnId: "turn" } as const;
const other = { ...author, threadId: "two" };
const slug = "poll";
const source = "export default function() { return 1 }";
const next = "export default function() { return 2 }";
const repository = { scope: "repository", slug };

function fixture() {
  const { tempDir, dbPath } = createTempStateDb("script-upgrade-");
  const db = StateDb.open(dbPath);
  const store = new ScriptStore(db);
  const files = new ScriptFileStore(tempDir);
  const registry = new ScriptRegistry(store, files, builtinScripts, compileScript);
  const policy = { mode: "full-access" };
  const service = new ScriptService({
    getThreadAgentMetadata: async () => ({ name: "Agent" }),
    resolveAgentCallerExecutionMode: async () => policy.mode,
    resolveThreadFileAccessRoots: async () => [tempDir],
    callScriptTool: async ({ threadId }: typeof author) => ({
      todos: [{ id: threadId, title: threadId, createdAt: "2000-01-01" }],
    }),
  } as unknown as DesktopBackendRegistry, registry);
  const dir = path.join(tempDir, ".pwragent", "scripts");
  const file = path.join(dir, slug + ".mjs");
  function workspace() {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, `// @pwragent {"capabilities":{"kv":true}}
export default async function(ctx) {
  if (await ctx.kv.get("sent")) return { status: "no_op" };
  await ctx.kv.set("sent", true);
  return "posted";
}`);
  }
  function legacy(version: number, active: boolean) {
    const { manifest } = defineScript({ slug, name: "v" + version }, source, version);
    db.raw.prepare("INSERT INTO script_versions(slug, version, manifest, active) VALUES (?, ?, ?, ?)")
      .run(slug, version, JSON.stringify(manifest), Number(active));
    if (active) {
      mkdirSync(path.join(tempDir, "scripts"));
      writeFileSync(path.join(tempDir, "scripts", slug + ".mjs"), source);
    }
  }
  function sent() {
    store.finish(scriptScope(tempDir, slug), {
      slug, version: 1, runId: "legacy", status: "succeeded", durationMs: 1,
      toolCallCount: 0, decisionCallCount: 0, agentPromptCount: 0, logs: [],
    }, new Map([["sent", "true"]]));
  }
  function dispatch(binding: AutomationScriptBinding) {
    const schedules = new AutomationStore(db);
    const record = schedules.createAutomation({
      backend: author.backend, threadId: author.threadId, name: "Poll", taskPrompt: "",
      schedule: { kind: "interval", every: 5, unit: "minutes" },
      executionMode: "script", ...binding,
    });
    return service.automate(schedules.getAutomation(record.id)!, new AbortController().signal);
  }
  function close() {
    db.close();
    removeTempStateDbDir(tempDir);
  }
  return { workspace, file, legacy, sent, dispatch, dbPath, store, service, registry, policy, close, tempDir };
}

it("runs only the exact pre-scope Dreaming binding with its original revision", async () => {
  const f = fixture();
  try {
    const previous = defineScript({
      slug: "dreaming", name: "Dreaming",
      description: "Schedule this script in Automations to scan for recurring spend and propose changes for review.",
      capabilities: { tools: ["workflow_trigger"] },
    }, `export default async function(ctx) {
    return await ctx.tools.workflow_trigger({ slug: "dreaming" });
  }`);
    const binding = { scriptSlug: "dreaming", scriptScope: "builtin" as const, scriptRevision: scriptRevision(previous.manifest) };
    expect(await f.dispatch(binding)).toMatchObject({ status: "succeeded", revision: binding.scriptRevision, toolCallCount: 1 });
    await expect(f.dispatch({ ...binding, scriptRevision: "0".repeat(64) })).rejects.toThrow(/Rebind/);
  } finally {
    f.close();
  }
});

it("a bound repository poll retains its old suppression cursor and receipt across upgrade", async () => {
  const f = fixture();
  try {
    f.workspace();
    f.sent();
    const scriptRevision = f.registry.get(slug, f.tempDir).revision;
    expect(await f.dispatch({ scriptSlug: slug, scriptRevision })).toMatchObject({ status: "no_op" });
    expect(await f.service.handle("script_runs", repository, author)).toMatchObject([
      { status: "no_op" }, { runId: "legacy" },
    ]);
    unlinkSync(f.file);
    await f.service.handle("script_upsert", { slug, scope: "profile", source }, author);
    expect(await f.service.handle("script_runs", { slug, scope: "profile" }, author)).toEqual([]);
    expect(await f.service.handle("script_runs", repository, author)).toHaveLength(2);
  } finally {
    f.close();
  }
});

it("a repository cannot claim possibly shared legacy state or execute with an empty replacement", async () => {
  const f = fixture();
  try {
    f.legacy(1, false);
    f.sent();
    f.workspace();
    for (const operation of ["script_runs", "script_run"] as const) {
      await expect(f.service.handle(operation, repository, author)).rejects.toThrow(/legacy/i);
    }
  } finally {
    f.close();
  }
});

it("once a repository has separate state, a later flat-file profile run cannot hide it", async () => {
  const f = fixture();
  try {
    f.legacy(1, true);
    f.workspace();
    expect(await f.service.handle("script_run", repository, author)).toMatchObject({ result: "posted" });
    expect(await f.service.handle("script_run", { slug, scope: "profile" }, author)).toMatchObject({ result: 1 });
    expect(await f.service.handle("script_run", repository, author)).toMatchObject({ status: "no_op" });
    expect(await f.service.handle("script_runs", repository, author)).toHaveLength(2);
    expect(await f.service.handle("script_runs", { slug, scope: "profile" }, author)).toHaveLength(1);
  } finally {
    f.close();
  }
});

it("a repository receipt remains readable after removal and malformed replacement", async () => {
  const f = fixture();
  try {
    f.workspace();
    const receipt = await f.service.handle("script_run", repository, author) as { runId: string };
    unlinkSync(f.file);
    for (const missing of [true, false]) {
      if (!missing) writeFileSync(f.file, "// @pwragent invalid");
      expect(await f.service.handle("script_runs", repository, author)).toMatchObject([{ runId: receipt.runId }]);
      await expect(f.service.handle("script_run", repository, author)).rejects.toThrow();
    }
  } finally {
    f.close();
  }
});

it("a scheduled pin selects the bound scope across a subsequent collision and rejects edits", async () => {
  const f = fixture();
  try {
    const privateScript = { scope: "agent", slug, source };
    await f.service.handle("script_upsert", privateScript, author);
    const request = { executionMode: "script", scriptSlug: slug } as const;
    const pin = await f.service.bind(author, request);
    await f.service.handle("script_upsert", { scope: "profile", slug, source: next }, other);
    expect(await f.dispatch(pin)).toMatchObject({ result: 1 });
    const shared = await f.service.bind(author, { ...request, scriptScope: "profile" });
    expect(await f.dispatch(shared)).toMatchObject({ result: 2 });
    await f.service.handle("script_upsert", { ...privateScript, source: next }, author);
    await expect(f.dispatch(pin)).rejects.toThrow(/rebind/i);
    await expect(f.service.bind(author, request)).rejects.toThrow(/ambiguous/i);
  } finally {
    f.close();
  }
});

it("every advertised recoverable legacy revision resolves to the same source as its version", () => {
  const f = fixture();
  try {
    f.legacy(1, false);
    f.legacy(2, true);
    f.registry.upsert({ slug, source: next });
    for (const { revision, version } of f.registry.history({ slug })) {
      const expected = f.registry.get(slug, undefined, { version });
      expect(scriptRevision(expected.manifest)).toBe(revision);
      expect(f.registry.get(slug, undefined, { revision })).toEqual(expected);
    }
  } finally {
    f.close();
  }
});

it("a hash-only read cannot use a later publication to reactivate retired bytes", () => {
  const f = fixture();
  const writer = StateDb.open(f.dbPath);
  try {
    const second = new ScriptRegistry(new ScriptStore(writer), new ScriptFileStore(f.tempDir), [], compileScript);
    const { sourceHash } = f.registry.upsert({ slug, source });
    f.registry.delete(slug);
    const latest = f.store.latest.bind(f.store);
    vi.spyOn(f.store, "latest").mockImplementationOnce((key) => {
      const retired = latest(key);
      second.upsert({ slug, source: next });
      return retired;
    });
    expect(() => f.registry.get(slug, undefined, { scope: "profile", sourceHash }, undefined, true)).toThrow();
  } finally {
    writer.close();
    f.close();
  }
});

it("a profile sweeper copy and restore isolate each Agent's seen set and receipts", async () => {
  const f = fixture();
  const shared = { slug, scope: "profile" };
  try {
    await f.service.handle("script_copy", {
      scope: "builtin", slug: "stale-todo-sweeper", targetScope: "profile", targetSlug: slug,
    }, author);
    for (const status of ["succeeded", "no_op"]) {
      if (status === "no_op") await f.service.handle("script_restore", { ...shared, version: 1 }, author);
      for (const actor of [author, other]) {
        expect(await f.service.handle("script_run", shared, actor)).toMatchObject({ status });
      }
    }
    for (const actor of [author, other]) {
      expect(await f.service.handle("script_runs", shared, actor)).toHaveLength(2);
    }
  } finally {
    f.close();
  }
});

it("legacy MCP mutations still target the profile and never bypass the sharing policy", async () => {
  const f = fixture();
  const catalogs = resolveAgentToolCatalogs({ scriptHandler: f.service.handle });
  const router = catalogs.find(({ id }) => id === "automation_inspection")!.router;
  const call = (tool: string, args: Record<string, unknown>) => router.handleMcpToolCall({ ...author, tool, args });
  try {
    expect((await call("script_upsert", { slug, source })).structuredContent).toMatchObject({ scope: "profile" });
    expect((await call("script_upsert", { slug, source: next })).structuredContent).toMatchObject({ version: 2 });
    expect(await f.service.handle("script_get", { slug }, other)).toMatchObject({ source: next });
    f.policy.mode = "default";
    expect((await call("script_upsert", { slug: "denied", source })).isError).toBe(true);
    expect((await call("script_delete", { slug })).isError).toBe(true);
    expect((await call("script_upsert", { slug: "mine", scope: "agent", source })).structuredContent)
      .toMatchObject({ scope: "agent" });
    f.policy.mode = "full-access";
    expect((await call("script_delete", { slug })).structuredContent).toMatchObject({ deleted: true });
    await expect(f.service.handle("script_get", { slug }, other)).rejects.toThrow();
  } finally {
    f.close();
  }
});
