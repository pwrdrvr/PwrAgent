import { unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import type { AutomationRecord } from "@pwragent/owner-core/automation-storage";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
import { StateDb } from "../state/state-db";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const author = { backend: "codex", transport: "mcp", threadId: "author", turnId: "turn" } as const;
const slug = "check";
const source = "export default function() { return 1 }";
const next = "export default function() { return 2 }";

function open(dbPath: string, root: string, profileDir = root) {
  const db = StateDb.open(dbPath);
  const registry = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(root, profileDir), [], compileScript);
  const policy = {
    name: "Same display name" as string | undefined,
    tools: undefined as string[] | undefined,
    mode: "default",
  };
  const service = new ScriptService({
    getThreadAgentMetadata: async () => policy.name ? { name: policy.name } : undefined,
    assignedAgents: { store: { tools: () => policy.tools } },
    resolveThreadFileAccessRoots: async () => [root],
    resolveAgentCallerExecutionMode: async () => policy.mode,
  } as unknown as DesktopBackendRegistry, registry);
  return { db, service, registry, policy };
}

it("every published version still resolves to its original bytes after replacement and cold reload", async () => {
  const { tempDir, dbPath } = createTempStateDb("script-reload-");
  let owner = open(dbPath, tempDir);
  try {
    const published = [source, next];
    for (const body of published) await owner.service.handle("script_upsert", { slug, source: body }, author);
    owner.db.close();
    owner = open(dbPath, tempDir);
    for (const [index, body] of published.entries()) {
      const pin = { slug, version: index + 1 };
      expect(await owner.service.handle("script_get", pin, author)).toMatchObject({ source: body });
      expect(await owner.service.handle("script_run", pin, author)).toMatchObject({ result: index + 1 });
    }
  } finally {
    owner.db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("an Agent with the same name cannot read or change the author's private publication", async () => {
  const { tempDir, dbPath } = createTempStateDb("script-owner-");
  const { db, service } = open(dbPath, tempDir);
  try {
    await service.handle("script_upsert", { slug, source }, author);
    for (const actor of [{ ...author, threadId: "other" }, { ...author, backend: "claude" as const }]) {
      expect(await service.handle("script_list", {}, actor)).toEqual([]);
      for (const operation of ["script_get", "script_run", "script_test", "script_delete"] as const) {
        await expect(service.handle(operation, { slug }, actor)).rejects.toThrow();
      }
    }
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("rejects stale writes, unknown versions and mismatched pins before selecting code", async () => {
  const { tempDir, dbPath } = createTempStateDb("script-pin-");
  const { db, service } = open(dbPath, tempDir);
  try {
    await service.handle("script_upsert", { slug, source }, author);
    const wrong = "0".repeat(64);
    for (const pin of [{ version: 2 }, { version: 0 }, { sourceHash: wrong }, { revision: wrong }]) {
      for (const operation of ["script_get", "script_test", "script_run"] as const) {
        await expect(service.handle(operation, { slug, ...pin }, author)).rejects.toThrow();
      }
    }
    await expect(service.handle("script_test", { slug, source, version: 1 }, author)).rejects.toThrow();
    await expect(service.handle("script_upsert", { slug, source: next, expectedVersion: 0 }, author)).rejects.toThrow();
    await expect(service.handle("script_delete", { slug, expectedVersion: 2 }, author)).rejects.toThrow();
    expect(await service.handle("script_runs", { slug }, author)).toEqual([]);
    expect(await service.handle("script_get", { slug }, author)).toMatchObject({ source });
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("default access cannot publish to the shared profile", async () => {
  const { tempDir, dbPath } = createTempStateDb("script-shared-");
  const { db, service } = open(dbPath, tempDir);
  try {
    await expect(service.handle("script_upsert", { slug, source, scope: "profile" }, author)).rejects.toThrow();
    expect(await service.handle("script_list", {}, author)).toEqual([]);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("scheduled pins survive rename but never transfer to a different owner or bypass revocation", async () => {
  const { tempDir, dbPath } = createTempStateDb("script-scheduled-");
  const { db, service, policy } = open(dbPath, tempDir);
  const other = { ...author, threadId: "other" };
  try {
    await service.handle("script_upsert", { slug, source }, author);
    const binding = await service.bind(author, { executionMode: "script", scriptSlug: slug });
    const run = (actor: { backend: "codex"; threadId: string } = author) =>
      service.automate({ ...actor, ...binding } as AutomationRecord, new AbortController().signal);
    await service.handle("script_upsert", { slug, source }, other);
    await expect(run(other)).rejects.toThrow();
    policy.name = "Renamed";
    expect(await run()).toMatchObject({ result: 1 });
    expect(await service.handle("script_runs", { slug }, other)).toEqual([]);
    policy.name = undefined;
    await expect(service.handle("script_list", {}, author)).rejects.toThrow();
    await expect(run()).rejects.toThrow();
    policy.mode = "full-access";
    await expect(service.handle("script_upsert", { slug, source: next, scope: "profile" }, author)).rejects.toThrow();
    policy.name = "Reapplied";
    policy.tools = ["script_get"];
    await expect(run()).rejects.toThrow();
    await expect(service.handle("script_run", { slug }, author)).rejects.toThrow();
    policy.tools = ["script_run"];
    expect(await run()).toMatchObject({ result: 1 });
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("two owners on one WAL only advance the head once for the same expected version", async () => {
  const { tempDir, dbPath } = createTempStateDb("script-race-");
  const a = open(dbPath, tempDir);
  const b = open(dbPath, tempDir);
  try {
    await a.service.handle("script_upsert", { slug, source }, author);
    const updates = await Promise.allSettled([a, b].map(({ service }, index) =>
      service.handle("script_upsert", { slug, source: index ? next : source, expectedVersion: 1 }, author)));
    expect(updates.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const winner = updates[0]?.status === "fulfilled" ? source : next;
    for (const { service } of [a, b]) {
      expect(await service.handle("script_get", { slug }, author)).toMatchObject({ source: winner, manifest: { version: 2 } });
      expect(await service.handle("script_get", { slug, version: 1 }, author)).toMatchObject({ source });
    }
  } finally {
    a.db.close();
    b.db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("the same Agent in separate profiles can publish the same slug independently", async () => {
  const a = createTempStateDb("script-profile-a-");
  const b = createTempStateDb("script-profile-b-");
  const left = open(a.dbPath, a.tempDir, path.join(a.tempDir, "profiles", "left"));
  const right = open(b.dbPath, a.tempDir, path.join(a.tempDir, "profiles", "right"));
  try {
    for (const [owner, body] of [[left, source], [right, next]] as const) {
      expect(await owner.service.handle("script_upsert", { slug, source: body }, author)).toMatchObject({ version: 1 });
    }
    await right.service.handle("script_delete", { slug }, author);
    expect(await left.service.handle("script_get", { slug }, author)).toMatchObject({ source });
    await expect(right.service.handle("script_get", { slug }, author)).rejects.toThrow();
  } finally {
    left.db.close();
    right.db.close();
    removeTempStateDbDir(a.tempDir);
    removeTempStateDbDir(b.tempDir);
  }
});

it("shared publications are readable and copyable but only explicitly writable with Full Access", async () => {
  const { tempDir, dbPath } = createTempStateDb("script-shared-policy-");
  const { db, service, policy } = open(dbPath, tempDir);
  const other = { ...author, threadId: "other" };
  const shared = { slug, scope: "profile" };
  try {
    policy.mode = "full-access";
    await service.handle("script_upsert", { ...shared, source }, author);
    for (const mode of ["auto", "default"]) {
      policy.mode = mode;
      expect(await service.handle("script_get", shared, other)).toMatchObject({ source });
      await expect(service.handle("script_upsert", { ...shared, source: next }, other)).rejects.toThrow();
      await expect(service.handle("script_delete", shared, other)).rejects.toThrow();
      await expect(service.handle("script_restore", { ...shared, version: 1 }, other)).rejects.toThrow();
      await expect(service.handle("script_copy", { ...shared, targetScope: "profile", targetSlug: "copy" }, other))
        .rejects.toThrow();
    }
    expect(await service.handle("script_copy", { ...shared, targetSlug: "mine" }, other))
      .toMatchObject({ slug: "mine", scope: "agent" });
    await expect(service.handle("script_get", { slug: "mine" }, author)).rejects.toThrow();
    await expect(service.handle("script_upsert", { slug, source: next }, other)).rejects.toThrow();
    policy.mode = "full-access";
    await service.handle("script_delete", shared, author);
    await expect(service.handle("script_get", shared, other)).rejects.toThrow();
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("a pinned workflow runs the verified historical revision or fails before execution", async () => {
  const { tempDir, dbPath } = createTempStateDb("script-workflow-pin-");
  const { db, service } = open(dbPath, tempDir);
  try {
    const pin = await service.handle("script_upsert", { slug, source }, author) as {
      scope: "agent"; version: number; revision: string; sourceHash: string;
    };
    await service.handle("script_upsert", { slug, source: next }, author);
    const run = (selection: typeof pin) =>
      service.workflow(author, slug, {}, new AbortController().signal, selection);
    expect(service.supportsWorkflowPins).toBe(true);
    expect(await run(pin)).toBe(1);
    await expect(run({ ...pin, version: 2 })).rejects.toThrow();
    await expect(run({ ...pin, sourceHash: "0".repeat(64) })).rejects.toThrow();
    expect(await service.handle("script_runs", { slug }, author)).toMatchObject([
      { revision: pin.revision, version: 1, sourceHash: pin.sourceHash },
    ]);
    await service.handle("script_delete", { slug }, author);
    await expect(run(pin)).rejects.toThrow();
    expect(await service.handle("script_runs", { slug }, author)).toMatchObject([{ revision: pin.revision }]);
    await expect(service.handle("script_run", { slug, version: 1 }, author)).rejects.toThrow();
    expect(await service.handle("script_get", { slug, version: 1 }, author)).toMatchObject({ source });
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("rejects mutation through restricted roles and invalid owner modes", async () => {
  const { tempDir, dbPath } = createTempStateDb("script-denied-");
  const { db, service, policy } = open(dbPath, tempDir);
  try {
    policy.mode = "full-access";
    policy.tools = ["script_upsert"];
    await expect(service.handle("script_upsert", { slug, source, scope: "profile" }, author)).rejects.toThrow();
    policy.tools = [];
    await expect(service.handle("script_upsert", { slug, source }, author)).rejects.toThrow();
    policy.tools = undefined;
    policy.mode = "invalid";
    await expect(service.handle("script_upsert", { slug, source }, author)).rejects.toThrow();
    policy.mode = "default";
    expect(await service.handle("script_list", {}, author)).toEqual([]);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("recovers only from verified history when the current blob is missing or changed", async () => {
  const { tempDir, dbPath } = createTempStateDb("script-recovery-");
  const { db, service } = open(dbPath, tempDir);
  try {
    const first = await service.handle("script_upsert", { slug, source }, author) as { sourceHash: string };
    const second = await service.handle("script_upsert", { slug, source: next }, author) as { sourceHash: string };
    const blob = (key: string) => path.join(tempDir, "script-revisions", key + ".mjs");
    unlinkSync(blob(second.sourceHash));
    await expect(service.handle("script_run", { slug }, author)).rejects.toThrow();
    expect(await service.handle("script_restore", { slug, version: 1, expectedVersion: 2 }, author))
      .toMatchObject({ version: 3, sourceHash: first.sourceHash });
    writeFileSync(blob(first.sourceHash), next);
    await expect(service.handle("script_restore", { slug, version: 1 }, author)).rejects.toThrow();
    await expect(service.handle("script_run", { slug, version: 1 }, author)).rejects.toThrow();
    expect(await service.handle("script_runs", { slug }, author)).toEqual([]);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("another owner sees only committed bytes across an interrupted publication and cold retry", () => {
  const { tempDir, dbPath } = createTempStateDb("script-interrupt-");
  const reader = open(dbPath, tempDir);
  const writer = StateDb.open(dbPath);
  try {
    reader.registry.upsert({ slug, source });
    class InterruptedFiles extends ScriptFileStore {
      override write(key: string, body: string) {
        super.write(key, body);
        expect(reader.registry.get(slug).source).toBe(source);
        throw new Error("interrupted after file install");
      }
    }
    const interrupted = new ScriptRegistry(new ScriptStore(writer), new InterruptedFiles(tempDir), [], compileScript);
    expect(() => interrupted.upsert({ slug, source: next })).toThrow("interrupted after file install");
  } finally {
    writer.close();
    reader.db.close();
  }
  const retry = open(dbPath, tempDir);
  try {
    expect(retry.registry.get(slug).source).toBe(source);
    expect(() => retry.registry.get(slug, undefined, { version: 2 })).toThrow();
    expect(retry.registry.upsert({ slug, source: next }).version).toBe(2);
    expect(retry.registry.get(slug).source).toBe(next);
  } finally {
    retry.db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("keeps private cursors and run receipts independent for identical scripts in one project", async () => {
  const { tempDir, dbPath } = createTempStateDb("script-private-kv-");
  const { db, service } = open(dbPath, tempDir);
  const other = { ...author, threadId: "other" };
  const cursor = `export default async function(ctx) {
    const value = await ctx.kv.get("value");
    await ctx.kv.set("value", ctx.input.value);
    return { value };
  }`;
  try {
    for (const actor of [author, other]) {
      await service.handle("script_upsert", { slug, source: cursor, capabilities: { kv: true } }, actor);
      expect(await service.handle("script_run", { slug, input: { value: actor.threadId } }, actor))
        .toMatchObject({ result: { value: null } });
    }
    for (const actor of [author, other]) {
      expect(await service.handle("script_runs", { slug }, actor)).toHaveLength(1);
      expect(await service.handle("script_run", { slug, input: { value: "done" } }, actor))
        .toMatchObject({ result: { value: actor.threadId } });
    }
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});
