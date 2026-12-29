import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { workflowScope } from "@pwragent/sqlite-storage/workflow-setup-store";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { runGitCommand } from "../app-server/git-executable";
import { dreamingReflection, validateDreamingReflection } from "../workflows/dreaming-reflection";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

vi.mock("node:os", async importOriginal => {
  const os = await importOriginal<typeof import("node:os")>();
  return { ...os, homedir: vi.fn(os.homedir) };
});

vi.mock("../app-server/git-executable", () => ({
  runGitCommand: vi.fn(async () => ({ stdout: "AGENTS.md\0" })),
}));

it("joins exact assigned turns and dispatches, without writing, exposing content or crossing projects", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("reflection-");
  const db = StateDb.open(dbPath);
  try {
    const store = new AssignedAgentStore(db, () => true);
    const projectKey = "directory:" + canonicalizeNavigationPath(tempDir);
    const defaults = { name: "PRIVATE", description: "PRIVATE", defaultBackend: "codex",
      mode: "singleton", defaultModel: "test", defaultReasoningEffort: "low" } as const;
    const build = store.upsert({ ...defaults, scope: "project", projectKey, slug: "build" });
    const review = store.upsert({ ...defaults, scope: "profile", slug: "review" });
    const other = store.upsert({ ...defaults, scope: "project", projectKey: "directory:/other", slug: "qa" });
    for (const [i, role] of [build, build, review, review, other].entries()) {
      const child = { backend: "codex" as const, threadId: "worker-" + role.slug, turnId: String(i) };
      const parent = { ...child, threadId: "PRIVATE parent" };
      store.start({ parent, child, roleSlug: role.slug, roleId: role.id,
        title: "PRIVATE request", startedAt: Date.now() - 100, status: "running" });
      store.finish(child, "failed", "context");
      if (role === review || i === 0) {
        store.beginDispatch({ requestId: "PRIVATE" + i, roleId: role.id, roleSlug: role.slug,
          roleName: role.name, worker: child, status: "failed", title: "PRIVATE", error: "PRIVATE",
          projectKey: i === 3 ? "directory:/other" : projectKey });
      }
    }
    const paragraph = "PRIVATE guidance 雪 ".repeat(15).trim() + "\r\n";
    const skill = "---\nname: explain\ndescription: Explain changes\n---\nRead https://example.org for token usage.\n\n" + paragraph;
    const folder = path.join(tempDir, ".agents/skills/explain");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "SKILL.md"), skill + paragraph);
    writeFileSync(path.join(tempDir, "AGENTS.md"), "# Project\n");
    if (process.platform !== "win32") symlinkSync(folder, path.join(tempDir, ".agents/skills/linked"));
    const isRegistered = (key: string) => key === projectKey;
    mkdirSync(path.join(tempDir, ".git"));
    const prepare = vi.spyOn(db.raw, "prepare");
    const { writes, result } = await measureSqliteWrites(async () => {
      const rows = store.reflectionOutcomes(projectKey, Date.now());
      const proposals = await dreamingReflection(projectKey, { isRegistered, store });
      return { rows, proposals };
    });
    expectSqliteWriteBudget({ scenario: "dreaming-reflection", note: "Scan assigned outcomes and preview project guidance", writes });
    const reads = prepare.mock.calls.filter(([sql]) => sql.includes("FROM task_edges"));
    prepare.mockRestore();
    expect(reads).toHaveLength(2);
    const plan = db.raw.prepare("EXPLAIN QUERY PLAN " + reads[0]![0])
      .all({ project: projectKey, since: 0, now: Date.now() }) as { detail: string }[];
    // A role-only index lookup per edge rescans every dispatch of a busy singleton.
    expect(plan.map(step => step.detail).join("\n")).not.toMatch(/role_id=\?\) LEFT-JOIN|SCAN d LEFT-JOIN/);
    expect(result.rows.map(row => row.role).sort()).toEqual(["build", "build", "review"]);
    expect(result.proposals).toMatchObject([{
      file: "AGENTS.md", failures: 3, runs: 3, plan: expect.stringContaining("line ranges"),
    }, {
      file: ".agents/skills/explain/SKILL.md", beforeBytes: Buffer.byteLength(skill + paragraph),
      afterBytes: Buffer.byteLength(skill), status: "new",
    }]);
    expect(runGitCommand).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result.proposals)).not.toContain("PRIVATE");
    const card = result.proposals[1]!;
    const options = { store, isRegistered };
    expect(readFileSync(path.join(folder, "SKILL.md"), "utf8")).toBe(skill + paragraph);
    const tampered = { ...card, plan: "unsafe replacement" };
    expect(await validateDreamingReflection(projectKey, tampered, options)).toEqual(card);
    writeFileSync(path.join(folder, "SKILL.md"), skill);
    expect(await validateDreamingReflection(projectKey, card, options)).toBeUndefined();
    expect(await dreamingReflection(projectKey, { store, isRegistered: () => false })).toEqual([]);
  } finally {
    db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});

it("isolates malformed templates and reports only the current project's matching, readable sources", async () => {
  const { tempDir } = createTempStateDb("reflection-template-");
  try {
    const projectKey = "directory:" + canonicalizeNavigationPath(tempDir);
    const dir = path.join(tempDir, ".agents/prompts");
    mkdirSync(dir, { recursive: true });
    const repeated = "PRIVATE role instruction ".repeat(12) + "\n";
    writeFileSync(path.join(dir, "broken.md"), "---\nvariables: [\n---\n" + repeated.repeat(2));
    writeFileSync(path.join(dir, "useful.md"), repeated.repeat(2));
    writeFileSync(path.join(dir, "unbound.md"), repeated.repeat(2));
    const now = Date.now();
    const store = {
      reflectionOutcomes: () => ["broken", "useful"].map(template => ({
        templateVersion: createHash("sha256").update(repeated.repeat(2)).digest("hex"),
        id: template, template, backend: "codex", threadId: "worker", turnId: template, role: "qa", roleId: "qa", startedAt: now, finishedAt: now, status: "completed",
      })),
    };
    const proposals = await dreamingReflection(projectKey, { store, now, isRegistered: key => key === projectKey });
    expect(proposals.map(p => p.file)).toEqual([".agents/prompts/useful.md"]);
    expect(JSON.stringify(proposals)).not.toContain("PRIVATE");
  } finally {
    removeTempStateDbDir(tempDir);
  }
});

it("uses the admitted repository receipt after a role rebind and leaves legacy turns unattributed", () => {
  const { dbPath, tempDir } = createTempStateDb("reflection-rebind-");
  const db = StateDb.open(dbPath);
  try {
    const store = new AssignedAgentStore(db, () => true);
    const projectKey = "directory:" + canonicalizeNavigationPath(tempDir);
    const definition = { name: "QA", slug: "qa", description: "Review", defaultBackend: "codex",
      mode: "singleton", scope: "project", projectKey, defaultModel: "test", defaultReasoningEffort: "low" } as const;
    const role = store.upsert({ ...definition, instructionsTemplateId: "before" });
    const parent = { backend: "codex" as const, threadId: "lead", turnId: "one" };
    const roleTemplate = { key: "before", version: "b".repeat(64) };
    for (const turnId of ["old", "legacy"]) {
      const child = { ...parent, threadId: "worker", turnId };
      store.start({ parent, child, roleId: role.id, title: "", status: "running", startedAt: Date.now(),
        roleTemplate: turnId === "old" ? roleTemplate : undefined });
      store.finish(child, "failed", "context");
    }
    store.upsert({ ...definition, instructionsTemplateId: "after" });
    const rows = store.reflectionOutcomes(projectKey, Date.now());
    expect(rows.find(row => row.turnId === "legacy")?.template).toBeNull();
    expect(rows.find(row => row.turnId === "old")).toMatchObject({ template: "before", templateVersion: roleTemplate.version });
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("matches a retried journal task across runs only for the exact item, version and rendered input", () => {
  const { dbPath, tempDir } = createTempStateDb("reflection-retry-");
  const db = StateDb.open(dbPath);
  try {
    const store = new AssignedAgentStore(db, () => true);
    const graphs = new WorkflowGraphStore(db, tempDir, []);
    const projectKey = "directory:" + canonicalizeNavigationPath(tempDir);
    const role = store.upsert({ name: "QA", slug: "qa", description: "Review", defaultBackend: "codex",
      mode: "singleton", scope: "project", projectKey, defaultModel: "test", defaultReasoningEffort: "low" });
    const actor = { backend: "codex" as const, threadId: "lead", turnId: "one" };
    for (const runId of ["source", "retry"]) {
      const retry = runId === "retry";
      db.raw.prepare(`INSERT INTO workflow_graph_runs(id, scope, owner, revision, active, summary, checkpoint)
        VALUES (?, ?, 1, 1, 0, ?, '{}')`).run(runId, workflowScope(actor), JSON.stringify(retry ? { retryOf: "source" } : {}));
      for (const itemIndex of [0, 1, 2, 3]) {
        const taskId = runId + itemIndex;
        const child = { ...actor, threadId: "worker", turnId: taskId };
        const status = retry ? "completed" : "failed";
        const version = retry && itemIndex === 2 ? 2 : 1;
        const iteration = retry && itemIndex === 3 ? 2 : 1;
        const digest = (retry && itemIndex === 1 ? "a" : "b").repeat(64);
        graphs.claimTask({ actor, runId, stepId: "node", taskId, version, itemIndex, iteration,
          status, kind: "child", assigned: true, seq: 1, detached: false, deadline: 1, turn: child,
          evidence: { prompts: [{ digest, selections: [], itemIndex }] } });
        store.start({ parent: actor, child, roleId: role.id, title: "", startedAt: Date.now(), status: "running",
          workflow: { runId, nodeId: "node", slug: "workflow", taskId, version, itemIndex, iteration } });
        store.finish(child, status);
      }
    }
    const rows = store.reflectionOutcomes(projectKey, Date.now());
    expect(rows.filter(row => row.retryTask).map(row => [row.task, row.retryTask])).toEqual([["retry0", "source0"]]);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

async function withSkills(test: (root: string, add: (name: string, description?: string) => void,
  read: () => ReturnType<typeof dreamingReflection>) => Promise<void>) {
  const { tempDir } = createTempStateDb("reflection-skills-");
  try {
    const projectKey = "directory:" + canonicalizeNavigationPath(tempDir);
    const add = (name: string, description = "Review changes") => {
      const folder = path.join(tempDir, ".agents/skills", name);
      mkdirSync(folder, { recursive: true });
      const paragraph = "Check all release evidence. ".repeat(10) + "\n";
      writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n` + paragraph.repeat(2));
    };
    await test(tempDir, add, () => dreamingReflection(projectKey, {
      isRegistered: key => key === projectKey, store: { reflectionOutcomes: () => [] },
    }));
  } finally {
    vi.mocked(homedir).mockReset();
    removeTempStateDbDir(tempDir);
  }
}

it("rejects YAML warnings without emitting private source lines", () => withSkills(async (_root, add, read) => {
  add("warn", "!unknown PRIVATE");
  const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  try {
    const proposals = await read();
    expect(warnings).not.toHaveBeenCalled();
    expect(proposals).toEqual([]);
  } finally {
    warnings.mockRestore();
  }
}));

it("excludes personal skills even if home is registered", () => withSkills(async (root, add, read) => {
  add("personal");
  vi.mocked(homedir).mockReturnValue(root);
  expect(await read()).toEqual([]);
}));

it("declines overflow instead of sampling an arbitrary directory prefix", () => withSkills(async (_root, add, read) => {
  for (let i = 127; i >= 0; i--) add("skill-" + i);
  expect((await read()).map(card => card.file)).toEqual([".agents/skills/skill-0/SKILL.md", ".agents/skills/skill-1/SKILL.md"]);
  add("another");
  expect(await read()).toEqual([]);
}));
