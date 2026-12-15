import fc from "fast-check";
import { expect, it } from "vitest";
import { defineScript, ScriptRegistry } from "@pwragent/owner-core/script-registry";
import { scriptScope, ScriptCursor } from "@pwragent/owner-core/script-runtime";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

it("keeps versions monotone after deletions and isolates durable cursors by project and slug", () => {
  const db = openInMemoryStateDb();
  const store = new ScriptStore(db);
  const registry = new ScriptRegistry(store, {
    read: () => "source", repository: () => [], write: () => {}, remove: () => {},
  }, [], () => {});
  const command = fc.record({
    slug: fc.constantFrom("one", "two"),
    project: fc.constantFrom("a", "a:one", "b"),
    key: fc.constantFrom("cursor", "a:one", "__proto__"),
    value: fc.option(fc.integer()),
    remove: fc.boolean(),
  });
  const versions = new Map<string, number>();
  const model = new Map<string, number>();
  try {
    fc.assert(fc.property(fc.array(command, { minLength: 3, maxLength: 12, size: "max" }), (steps) => {
      for (const { slug, project, key, value, remove } of steps) {
        if (remove && store.current(slug)) registry.delete(slug);
        const expected = (versions.get(slug) ?? 0) + 1;
        const manifest = registry.upsert({ slug, source: "source" });
        expect(manifest.version).toBe(expected);
        versions.set(slug, expected);
        const scope = scriptScope(project, slug);
        const cursor = new ScriptCursor(scope, store);
        cursor.call(value === null ? "delete" : "set", { key, value });
        const id = [slug, project, key].join("/");
        if (value === null) model.delete(id);
        else model.set(id, value);
        store.finish(scope, {
          runId: id, slug, version: expected, durationMs: 1, status: "succeeded",
          toolCallCount: 0, agentPromptCount: 0, decisionCallCount: 0, logs: [],
        }, cursor.changes);
        for (const s of ["one", "two"]) {
          for (const p of ["a", "a:one", "b"]) {
            expect(new ScriptCursor(scriptScope(p, s), store).call("get", { key }))
              .toBe(model.get([s, p, key].join("/")) ?? null);
          }
        }
      }
    }), { numRuns: 5 });
  } finally {
    db.close();
  }
});

it.each(["../file", "nul", "A", "a/b", "a.b", "a\\b"])("rejects invalid slug %s", (slug) => {
  expect(() => defineScript({ slug }, "source")).toThrow();
});
