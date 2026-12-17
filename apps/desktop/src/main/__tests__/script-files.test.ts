import { linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { defineScript, scriptRevision, ScriptRegistry } from "@pwragent/owner-core/script-registry";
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
    const profile = registry.upsert({ slug: "profile", source });
    expect(profile.version).toBe(1);
    const dest = path.join(tempDir, "script-revisions", profile.sourceHash + ".mjs");
    expect(readFileSync(dest, "utf8")).toBe(source);
    const other = path.join(tempDir, "scripts", "other.mjs");
    mkdirSync(path.dirname(other));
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

it.each(["create", "update", "delete", "commit"])("restores the prior disk generation if %s fails in SQLite", (operation) => {
  const { tempDir } = createTempStateDb("script-rollback-");
  const db = openInMemoryStateDb();
  try {
    const store = new ScriptStore(db);
    const registry = new ScriptRegistry(store, new ScriptFileStore(tempDir), [], compileScript);
    const first = { slug: "check", source: "export default function() { return 1 }" };
    const second = { ...first, source: "export default function() { return 2 }" };
    if (operation !== "create") registry.upsert(first);
    if (operation === "commit") {
      db.raw.exec(`
        CREATE TABLE required_row (id INTEGER PRIMARY KEY);
        CREATE TABLE deferred_check (id INTEGER REFERENCES required_row(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER refuse AFTER INSERT ON script_versions BEGIN INSERT INTO deferred_check VALUES (1); END;
      `);
    } else {
      db.raw.exec(operation === "delete"
        ? "CREATE TRIGGER refuse BEFORE UPDATE ON script_versions BEGIN SELECT RAISE(ABORT, 'refused'); END"
        : "CREATE TRIGGER refuse BEFORE INSERT ON script_versions BEGIN SELECT RAISE(ABORT, 'refused'); END");
    }
    expect(() => operation === "delete" ? registry.delete("check") : registry.upsert(second))
      .toThrow(operation === "commit" ? /FOREIGN KEY/ : /refused/);
    db.raw.exec("DROP TRIGGER refuse");
    if (operation !== "create") expect(registry.get("check").source).toBe(first.source);
    expect(registry.upsert(second).version).toBe(operation === "create" ? 1 : 2);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("retains the legacy manifest digest and archives verified flat files on first edit", () => {
  const { tempDir } = createTempStateDb("script-legacy-");
  const db = openInMemoryStateDb();
  try {
    const slug = "legacy";
    const source = "export default function() { return 11 }";
    const { manifest } = defineScript({ slug }, source, 7);
    const dir = path.join(tempDir, "scripts");
    mkdirSync(dir);
    const file = path.join(dir, slug + ".mjs");
    writeFileSync(file, source);
    db.raw.prepare("INSERT INTO script_versions(slug, version, manifest, active) VALUES (?, ?, ?, 1)")
      .run(slug, manifest.version, JSON.stringify(manifest));
    const registry = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), [], compileScript);
    expect(scriptRevision(registry.get(slug).manifest)).toBe(scriptRevision(manifest));
    const replacement = "export default function() { return 12 }";
    expect(registry.upsert({ slug, source: replacement }).version).toBe(8);
    expect(readFileSync(file, "utf8")).toBe(source);
    writeFileSync(file, "external edit");
    expect(registry.get(slug, undefined, { version: 7 })).toMatchObject({ source, manifest });
    expect(registry.get(slug, undefined, { revision: scriptRevision(manifest) }).source).toBe(source);
    expect(registry.get(slug)).toMatchObject({ source: replacement });
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("a workspace added after publication cannot silently change resolution or be overwritten", () => {
  const { tempDir } = createTempStateDb("script-overlap-");
  const db = openInMemoryStateDb();
  try {
    const slug = "collision";
    const source = "export default function() { return 1 }";
    const registry = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), [], compileScript);
    registry.upsert({ slug, source });
    const dir = path.join(tempDir, ".pwragent", "scripts");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, slug + ".mjs");
    const repository = "export default function() { return 2 }";
    writeFileSync(file, repository);
    expect(() => registry.get(slug, tempDir)).toThrow(/ambiguous/i);
    expect(registry.get(slug, tempDir, { scope: "repository" }).source).toBe(repository);
    expect(registry.get(slug, tempDir, { scope: "profile" }).source).toBe(source);
    expect(() => registry.upsert({ slug, source }, tempDir)).toThrow(/read-only/i);
    expect(readFileSync(file, "utf8")).toBe(repository);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("never reads linked, oversized or invalid UTF-8 repository bytes as script code", () => {
  const { tempDir } = createTempStateDb("script-bounds-");
  try {
    const dir = path.join(tempDir, ".pwragent", "scripts");
    mkdirSync(dir, { recursive: true });
    const files = new ScriptFileStore(tempDir);
    const source = "export default function() {}";
    const outside = path.join(tempDir, "outside");
    writeFileSync(outside, source);
    linkSync(outside, path.join(dir, "hard.mjs"));
    if (process.platform !== "win32") symlinkSync(outside, path.join(dir, "soft.mjs"));
    writeFileSync(path.join(dir, "broken.mjs"), Buffer.from([0xff]));
    writeFileSync(path.join(dir, "huge.mjs"), source.padEnd(128 * 1024 + 1));
    writeFileSync(path.join(dir, "limit.mjs"), source.padEnd(128 * 1024));
    expect(files.repository(tempDir).map((entry) => entry.slug)).toEqual(["limit"]);
    expect(() => files.repository(tempDir, "../outside")).toThrow();
  } finally {
    removeTempStateDbDir(tempDir);
  }
});
