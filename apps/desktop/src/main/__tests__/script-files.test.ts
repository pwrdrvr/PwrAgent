import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { ScriptFileStore } from "../scripts/script-file-store";
import { compileScript } from "../scripts/script-worker";
import { createTempStateDb, openInMemoryStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it("discovers read-only modules, refuses unmanaged files and verifies hashes before execution", () => {
  const { tempDir } = createTempStateDb("script-files-");
  const db = openInMemoryStateDb();
  try {
    const repo = path.join(tempDir, "repo");
    const dir = path.join(repo, ".pwragent", "scripts");
    mkdirSync(dir, { recursive: true });
    const repoFile = path.join(dir, "local.mjs");
    const source = 'export default async function(ctx) { return ctx.input; }';
    const full = '// @pwragent {"capabilities":{"kv":true}}\n' + source;
    writeFileSync(repoFile, full);
    const registry = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), [], compileScript);
    expect(registry.list(repo)).toMatchObject([{ slug: "local", capabilities: { kv: true } }]);
    expect(() => registry.upsert({ slug: "local", source }, repo)).toThrow("Read-only");
    expect(() => registry.delete("local")).toThrow();
    expect(readFileSync(repoFile, "utf8")).toBe(full);
    expect(() => registry.upsert({ slug: "broken", source: "export default function(" })).toThrow();
    expect(() => registry.upsert({ slug: "nested", source, capabilities: { tools: ["script_run"] } })).toThrow();
    expect(registry.upsert({ slug: "profile", source }).version).toBe(1);
    const dest = path.join(tempDir, "scripts", "profile.mjs");
    expect(readFileSync(dest, "utf8")).toBe(source);
    const other = path.join(tempDir, "scripts", "other.mjs");
    writeFileSync(other, "belongs to a different profile");
    expect(() => registry.upsert({ slug: "other", source })).toThrow();
    expect(readFileSync(other, "utf8")).toBe("belongs to a different profile");
    writeFileSync(dest, "external edit");
    expect(() => registry.get("profile")).toThrow("changed");
    expect(() => registry.delete("profile")).toThrow("changed");
    expect(() => registry.upsert({ slug: "profile", source })).toThrow("changed");
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("keeps the last 100 metadata records, excluding failed cursor changes and all output", () => {
  const db = openInMemoryStateDb();
  try {
    const store = new ScriptStore(db);
    for (let n = 0; n <= 100; n++) {
      store.finish("project", {
        runId: String(n), slug: "poll", version: 1, durationMs: 1, toolCallCount: 0, decisionCallCount: 0,
        agentPromptCount: 0, logs: ["private"], result: "private", error: "private",
        status: n === 100 ? "failed" : "succeeded",
      }, new Map([["cursor", String(n)]]));
    }
    const history = store.runs("project");
    expect(history).toHaveLength(100);
    expect(history[0]?.runId).toBe("100");
    expect(history.at(-1)?.runId).toBe("1");
    expect(store.read("project", "cursor")).toBe("99");
    expect(JSON.stringify(history)).not.toContain("private");
  } finally {
    db.close();
  }
});
