import type { IncomingMessage } from "node:http";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { createEmbeddingSpace, createEmbeddingService } from "@pwragent/owner-core/embeddings";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import type { EmbeddingSettings } from "@pwragent/shared/embeddings";
import { resolveConfigurableRoleTools, roleChange } from "../assigned-agents/persona-directory";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { createEmbeddingRuntime } from "../embeddings/embedding-runtime";
import { KnowledgeService } from "../knowledge/knowledge-service";
import { KnowledgeStore } from "../knowledge/knowledge-store";
import { knowledgeTools } from "../knowledge/knowledge-tools";
import { StateDb } from "../state/state-db";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const caller = { backend: "codex", threadId: "agent", turnId: "turn" } as const;
const root = path.resolve("example");
const project = { projectKey: "directory:" + root };
const guard = async () => {};

it("shares cited project and role notes through owner tools, including isolated worktrees, without sharing private text", async () => {
  const { dbPath, tempDir } = createTempStateDb("knowledge-");
  const db = StateDb.open(dbPath);
  try {
    const roles = new AssignedAgentStore(db, () => true);
    const definition = {
      mode: "isolated", scope: "profile", slug: "builder", name: "Builder", description: "Build",
      defaultBackend: "codex", defaultModel: "test", defaultReasoningEffort: "high",
      toolAllowlist: ["knowledge_note", "knowledge_recall"],
    } as const;
    expect(resolveConfigurableRoleTools().map(tool => tool.name)).toEqual(expect.arrayContaining(["knowledge_note", "knowledge_recall"]));
    const role = roles.upsert({ ...definition, toolAllowlist: [...definition.toolAllowlist] });
    roles.start({
      child: caller, parent: { ...caller, threadId: "parent" }, agentMode: "isolated", roleId: role.id,
      title: "PRIVATE TASK", startedAt: 1, status: "running",
    });
    let permitted = true;
    const dir = { kind: "worktree" as const, id: "project", label: "Project", path: root, worktreePath: path.resolve("isolated") };
    let thread = { linkedDirectories: [dir], archivedAt: undefined as number | undefined };
    const service = new KnowledgeService(new KnowledgeStore(tempDir));
    let worktreeBinding = false;
    const tools = knowledgeTools(service, {
      permitted: async () => permitted,
      current: actor => ({
        thread, ...roles.liveAccess(actor),
        ...(worktreeBinding ? { role: { ...role, scope: "project", projectKey: "directory:" + dir.worktreePath } } : {}),
      }),
    });
    const router = resolveAgentToolCatalogs({ knowledgeTools: tools }).find(c => c.id === "thread_inspection")!.router;
    const call = (tool: string, args: Record<string, unknown>, threadId = "agent") =>
      router.handleMcpToolCall({ ...caller, threadId, tool, args });
    const save = { action: "save", scope: "project", text: "Run stageRuntime before signing. api_key=NEVERSTORED" };
    const saved = await call("knowledge_note", save);
    expect(saved.structuredContent).toMatchObject({ status: "saved", scope: "project", redacted: true, text: "Run stageRuntime before signing. [redacted]" });
    const citation = saved.structuredContent!.citation;
    expect((await call("knowledge_note", save)).structuredContent).toMatchObject({ status: "duplicate", citation });
    expect((await call("knowledge_note", { ...save, scope: "role", text: "Check stageRuntime signatures." })).isError).toBeFalsy();
    const search = { query: "stageRuntime" };
    worktreeBinding = true;
    const both = await call("knowledge_recall", search);
    expect(both.structuredContent?.hits).toHaveLength(2);
    worktreeBinding = false;
    expect((await call("knowledge_recall", search, "other")).structuredContent?.hits).toHaveLength(1);
    const read = { scope: "project", citation };
    expect((await call("knowledge_recall", read)).structuredContent).toMatchObject({
      status: "current", note: { citation, author: expect.stringMatching(/^[0-9a-f]{64}$/u), text: "Run stageRuntime before signing. [redacted]" },
    });
    expect((await call("knowledge_recall", { ...search, semantic: true })).isError).toBe(true);
    expect((await call("knowledge_recall", { ...search, ...project })).isError).toBe(true);
    expect((await call("knowledge_note", { ...save, roleId: role.id })).isError).toBe(true);
    expect((await router.handleMcpToolCall({ ...caller, tool: "knowledge_recall", args: search, source: "script" })).isError).toBe(true);
    const folder = path.join(tempDir, "knowledge");
    for (const file of await readdir(folder, { recursive: true })) {
      if (!file.endsWith(".json")) continue;
      expect(await readFile(path.join(folder, file), "utf8")).not.toMatch(/NEVERSTORED|PRIVATE TASK/);
    }
    // Reopen the store as an owner after a restart.
    const engine = new KnowledgeService(new KnowledgeStore(tempDir));
    expect((await engine.recall({ ...project, ...search })).hits).toMatchObject([{ citation }]);
    expect((await engine.recall({ ...project, ...search, roleId: "another" })).hits).toHaveLength(1);
    thread.linkedDirectories = [{ ...dir, path: root + "-fork" }];
    expect((await call("knowledge_recall", search)).structuredContent?.hits).toEqual([]);
    expect((await call("knowledge_recall", read)).structuredContent).toEqual({ status: "gone" });
    thread.linkedDirectories = [dir, { ...dir, path: root + "-fork" }];
    expect((await call("knowledge_recall", search)).isError).toBe(true);
    thread = { linkedDirectories: [dir], archivedAt: 1 };
    expect((await call("knowledge_recall", search)).isError).toBe(true);
    thread.archivedAt = undefined;
    permitted = false;
    expect((await call("knowledge_note", save)).isError).toBe(true);
    permitted = true;
    expect((await call("knowledge_note", { ...read, action: "delete" })).structuredContent).toMatchObject({ status: "deleted" });
    expect((await engine.recall({ ...project, ...search })).hits).toEqual([]);
    expect((await call("knowledge_recall", read)).structuredContent).toEqual({ status: "gone" });
    const scoped = { ...project, roleId: role.id, ...search };
    expect((await service.recall(scoped)).hits).toHaveLength(1);
    await service.purgeRole(role.id);
    expect((await service.recall(scoped)).hits).toEqual([]);
    roles.upsert({ ...definition, toolAllowlist: [] });
    expect((await call("knowledge_recall", search)).isError).toBe(true);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("uses the configured MCP-local encoder, preserves exact hits, and falls back without hosted calls or key lookups", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "knowledge-"));
  try {
    const store = new KnowledgeStore(temp);
    await store.change(project, "project", { action: "save", text: "Collection point is the north gate." }, guard);
    await store.change(project, "project", { action: "save", text: "Pickup location schema migration" }, guard);
    await store.change({ projectKey: root + "-b" }, "project", { action: "save", text: "Pickup PRIVATE" }, guard);
    let settings: EmbeddingSettings = { provider: "off" };
    const calls: string[][] = [];
    let fail = false;
    let keys = 0;
    const runtime = createEmbeddingRuntime({
      readSettings: () => settings, readKeyRecords: () => [], keyPresent: () => false,
      resolveKey: async () => { keys++; return undefined; }, recordAuthError: () => {},
      request: async (url, _headers, body) => {
        expect(url.hostname).toBe("127.0.0.1");
        if (fail) throw Error("PRIVATE failure");
        const inputs: string[] = JSON.parse(body).input;
        calls.push(inputs);
        const data = inputs.map((text, index) => ({
          index, embedding: text.includes("migration") ? [0, 1] : [1, 0],
        })).reverse();
        return Object.assign(Readable.from([Buffer.from(JSON.stringify({ data }))]), { statusCode: 200 }) as unknown as IncomingMessage;
      },
    });
    const engine = new KnowledgeService(store, runtime.mcp);
    const request = { ...project, query: "pickup location", semantic: true };
    const fallback = await engine.recall(request);
    expect(fallback).toMatchObject({ mode: "lexical", fallback: "local_unavailable", cost: { embeddingCalls: 0 } });
    expect(fallback.hits).toHaveLength(1);
    settings = { provider: "openai", mcpAccess: "openai" };
    expect(await engine.recall(request)).toEqual(fallback);
    settings = { provider: "local", model: "fixture", dimensions: 2, endpoint: "http://127.0.0.1:8080" };
    expect(await engine.recall(request)).toEqual(fallback);
    settings.mcpAccess = "local";
    expect((await engine.recall({ ...request, semantic: false })).hits).toEqual(fallback.hits);
    expect(calls).toEqual([]);
    const hybrid = await engine.recall(request);
    expect(hybrid).toMatchObject({
      mode: "hybrid", cost: { embeddingCalls: 2, embeddedNotes: 2, externalCalls: 0 },
      hits: [{ text: "Pickup location schema migration", exact: true }, { text: "Collection point is the north gate.", similarity: 1 }],
    });
    expect(JSON.stringify(calls)).not.toContain("PRIVATE");
    expect(calls).toHaveLength(2);
    fail = true;
    const failure = await engine.recall(request);
    expect(failure.hits).toEqual(fallback.hits);
    expect(failure.fallback).toBe("local_unavailable");
    expect(keys).toBe(0);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("serializes saves, fences revoked writes and refuses a linked knowledge directory", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "knowledge-"));
  try {
    const store = new KnowledgeStore(temp);
    const change = { action: "save", text: "Check schema" } as const;
    const saves = await Promise.all([store.change(project, "project", change, guard), store.change(project, "project", change, guard)]);
    expect(saves.map(item => item.status)).toEqual(["saved", "duplicate"]);
    let checks = 0;
    await expect(store.change(project, "project", { ...change, text: "Revoked" }, async () => {
      if (++checks === 2) throw Error("revoked");
    })).rejects.toThrow("revoked");
    expect(await store.read(project, "project")).toHaveLength(1);
    await rm(path.join(temp, "knowledge"), { recursive: true });
    await symlink(temp, path.join(temp, "knowledge"), "junction");
    await expect(store.read(project, "project")).rejects.toThrow("Invalid knowledge directory");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("keeps an unreadable legacy note deletable without hiding other evidence", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "knowledge-"));
  try {
    const store = new KnowledgeStore(temp);
    const saved = await store.change(project, "project", { action: "save", text: "old guidance" }, guard);
    await store.change(project, "project", { action: "save", text: "release guidance" }, guard);
    const dir = path.join(temp, "knowledge");
    const file = path.join(dir, (await readdir(dir))[0]!);
    const data = JSON.parse(await readFile(file, "utf8"));
    data.notes[1].text = "password = NEVERSTORED";
    await writeFile(file, JSON.stringify(data));
    expect((await new KnowledgeService(store).recall({ ...project, query: "guidance" })).hits)
      .toMatchObject([{ text: "release guidance" }]);
    if (!("citation" in saved)) throw Error("Missing fixture citation");
    expect(await store.change(project, "project", { action: "delete", citation: saved.citation }, guard))
      .toMatchObject({ status: "deleted" });
    expect(await readFile(file, "utf8")).not.toContain("NEVERSTORED");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it.each([2, 3, 4])("fences a real deletion during recall authorization %i", async step => {
  const temp = await mkdtemp(path.join(tmpdir(), "knowledge-"));
  try {
    const store = new KnowledgeStore(temp);
    const writer = new KnowledgeStore(temp);
    const saved = await writer.change(project, "project", { action: "save", text: "release procedure" }, guard);
    if (!("citation" in saved)) throw Error("Missing fixture citation");
    const space = createEmbeddingSpace({
      provider: "local", locality: "local", model: "test", configVersion: "1", dimensions: 2,
      queryPrefix: "", documentPrefix: "",
    }, "local");
    const documents: string[] = [];
    const service = new KnowledgeService(store, createEmbeddingService(() => ({
      space, async embed(inputs, purpose) {
        if (purpose === "document") documents.push(...inputs);
        return { vectors: [[1, 0]] };
      },
    })));
    let checks = 0;
    const result = await service.recall({ ...project, query: "release", semantic: step !== 2 }, async () => {
      if (++checks === step) {
        await writer.change(project, "project", { action: "delete", citation: saved.citation }, guard);
      }
    });
    expect(checks).toBeGreaterThanOrEqual(step);
    expect(documents).toEqual(step === 4 ? ["release procedure"] : []);
    expect(result.hits).toEqual([]);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("claims no thread lease for empty or live role knowledge and requires it before removal", async () => {
  const { tempDir } = createTempStateDb("knowledge-lease-");
  try {
    const store = new KnowledgeStore(tempDir);
    const role = { ...project, roleId: "editor" };
    let claims = 0;
    const service = new KnowledgeService(store, undefined, () => {
      claims++;
      throw Error("Another owner");
    });
    await service.reconcileRoles(() => []);
    await store.change(role, "role", { action: "save", text: "release procedure" }, guard);
    await service.reconcileRoles(() => [role.roleId]);
    expect(claims).toBe(0);
    await expect(service.reconcileRoles(() => [])).rejects.toThrow("Another owner");
    expect(claims).toBe(1);
    expect(await store.read(role, "role")).toHaveLength(1);
  } finally {
    removeTempStateDbDir(tempDir);
  }
});

it("reconciles interrupted role removal on restart and fences concurrent citation readback", async () => {
  const { dbPath, tempDir } = createTempStateDb("knowledge-restart-");
  const db = StateDb.open(dbPath);
  try {
    const roles = new AssignedAgentStore(db, () => true);
    const definition = {
      mode: "isolated", scope: "profile", slug: "editor", name: "Editor", description: "Edits",
      defaultBackend: "codex", defaultModel: "test", defaultReasoningEffort: "high",
    } as const;
    const original = roles.upsert(definition);
    const store = new KnowledgeStore(tempDir);
    const save = { action: "save", text: "release procedure" } as const;
    const gone = { ...project, roleId: original.id };
    await store.change(gone, "role", save, guard);
    // Simulate shutdown after the SQLite deletion and before the purge.
    roles.changeRole(definition, original, true);
    const live = { ...project, roleId: roles.upsert(definition).id };
    const saved = await store.change(live, "role", save, guard);
    await store.change(project, "project", save, guard);
    const restarted = new KnowledgeService(new KnowledgeStore(tempDir));
    let lookups = 0;
    await restarted.reconcileRoles(() => {
      lookups++;
      return roles.roleIds();
    });
    expect(lookups).toBe(1);
    expect(await store.read(gone, "role")).toEqual([]);
    expect(await store.read(live, "role")).toHaveLength(1);
    expect(await store.read(project, "project")).toHaveLength(1);
    if (!("citation" in saved)) throw Error("Missing fixture citation");
    expect(await restarted.inspect(live, "role", () => restarted.purgeRole(live.roleId), saved.citation))
      .toEqual({ status: "gone" });
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("offers the separate semantic prerequisite without granting it alongside recall", () => {
  const options = { allowedGrantTools: new Set(resolveConfigurableRoleTools().map(tool => tool.name)) };
  const { definition } = roleChange({ action: "create", definition: {
    mode: "isolated", scope: "profile", slug: "editor", name: "Editor", description: "Edits",
    defaultBackend: "codex", defaultModel: "test", defaultReasoningEffort: "high",
  } }, [], []);
  const role = { ...definition, id: "role", createdAt: 1, updatedAt: 1 };
  const grant = { action: "grant" as const, id: role.id, updatedAt: role.updatedAt };
  const read = roleChange({ ...grant, tools: ["knowledge_recall"] }, [role], [], options);
  expect(read.definition.toolAllowlist).toEqual(["knowledge_recall"]);
  const semantic = roleChange({ ...grant, tools: ["embeddings_embed"] }, [{ ...role, ...read.definition }], [], options);
  expect(semantic.definition.toolAllowlist).toEqual(["knowledge_recall", "embeddings_embed"]);
});
