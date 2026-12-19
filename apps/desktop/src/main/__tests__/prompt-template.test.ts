import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { AppServerThreadSummary, ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { threadPromptContext, threadPromptIssue } from "../saved-prompts/prompt-context-tokens";
import { promptVersion } from "../saved-prompts/prompt-history";
import { PromptTemplateService } from "../saved-prompts/prompt-template-service";

let root: string;
let repo: string;
let service: PromptTemplateService;
let mode: ThreadExecutionMode;
const pr = { number: 27, title: "{{thread.id}}", url: "https://example.org/pr/27" };
const router = resolveAgentToolCatalogs({
  promptTemplateOwner: async () => ({ service, mode }),
}).find((entry) => entry.id === "thread_inspection")!.router;

function call(action: string, args: Record<string, unknown>) {
  return router.handleMcpToolCall({
    backend: "codex", threadId: "one", tool: "prompt_template_" + action, args,
  });
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "template-"));
  repo = path.join(root, "repo");
  await mkdir(path.join(repo, ".agents/prompts"), { recursive: true });
  mode = "full-access";
  const thread: AppServerThreadSummary = {
    id: "one", source: "codex", title: "Review", titleSource: "explicit",
    linkedDirectories: [{ id: "dir", path: repo, label: "repo", kind: "local", gitBranch: "topic" }],
  };
  const context = threadPromptContext("one", thread,
    undefined, { ...pr, state: "passing", org: "example", repo: "repo", provider: "github", baseRefName: "main" });
  context.issue = threadPromptIssue(thread, [
    { owningThreadId: "another", key: "OTHER", title: "unrelated" },
    { owningThreadId: "one", key: "PWR-785", title: "Templates" },
  ]);
  service = new PromptTemplateService(root, context);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("refuses unscoped edits when the same personal key exists in two scopes", async () => {
  const name = "review";
  await service.upsert({ name, scope: "global", body: "global" });
  const local = await service.upsert({ name, scope: "repository", body: "local" });
  expect(await service.render(name)).toBe("local");
  const receipt = (await service.resolve({ template: name })).receipt;
  expect(receipt.selections).toEqual([{ key: name, scope: "repository", project: repo, version: local.version }]);
  expect.soft((await call("delete", { name })).isError).toBe(true);
  expect.soft((await call("upsert", { name, body: "oops" })).isError).toBe(true);
  expect((await service.get(name, undefined, "global")).body).toBe("global");
  expect((await service.get(name, undefined, "repository")).body).toBe("local");
  await service.delete(name, local.version, "repository");
  expect((await call("get", { name, scope: "repository", version: local.version })).structuredContent)
    .toMatchObject({ version: local.version, snapshot: { body: "local" } });
  expect(await service.render(name)).toBe("global");
});

it("lists only the active stock override unless the editor requests shadowed defaults", async () => {
  const name = "merge-verify";
  const stock = await service.get(name);
  const saved = await service.upsert({ name, body: "check", scope: "global" });
  expect((await call("get", { name, scope: "builtin", version: stock.version })).structuredContent)
    .toMatchObject({ version: stock.version, body: stock.body });
  expect((await call("get", { name, scope: "builtin", version: saved.version })).isError).toBe(true);
  async function listed(options: Record<string, unknown>) {
    const result = await call("list", options);
    const { prompts } = result.structuredContent as { prompts: { name: string; version: string }[] };
    return prompts.filter(p => p.name === name);
  }
  expect((await listed({})).map(p => p.version)).toEqual([saved.version]);
  expect(await listed({ includeShadowed: true })).toHaveLength(2);
  await service.delete(name, saved.version, "global");
  expect(await listed({})).toMatchObject([{ source: "builtin" }]);
});

it("authors, previews with owner context, updates and deletes through MCP", async () => {
  const name = "review";
  const body = "{{repo.name}} {{pr.number}} {{pr.title}} {{task}}";
  const variables = [{ name: "task", required: true, enum: ["audit", "test"] }];
  expect((await call("upsert", { name, body, variables, reason: "Review", expectedVersion: "new" })).structuredContent).toMatchObject({ name, body, variables });
  expect((await call("list", {})).structuredContent).toMatchObject({ prompts: expect.arrayContaining([expect.objectContaining({ name })]) });
  expect((await call("get", { name })).structuredContent).toMatchObject({ body, variables });
  expect((await call("preview", { name })).structuredContent).toMatchObject({ missing: ["task"] });
  await expect(service.render(name)).rejects.toThrow("task");
  const vars = { task: "audit", "repo.name": "override" };
  expect((await call("preview", { name, vars })).structuredContent).toMatchObject({
    text: "override 27 {{thread.id}} audit", errors: [],
  });
  expect(await service.render(name, { vars })).toBe("override 27 {{thread.id}} audit");
  await call("upsert", { name, body: "{{issue.key}}", reason: "Add issue", expectedVersion: (await service.get(name)).version });
  expect((await call("preview", { name })).structuredContent).toMatchObject({ text: "PWR-785" });
  expect(await service.render(name, { context: { issue: { key: "PWR-785" } } })).toBe("PWR-785");
  expect((await call("delete", { name, reason: "Reset", expectedVersion: (await service.get(name)).version })).isError).toBeFalsy();
  expect((await call("get", { name })).isError).toBe(true);
});

it("rejects writes outside the personal directory and access escalation", async () => {
  const file = path.join(repo, ".agents/prompts/review.md");
  await writeFile(file, "static");
  expect(await service.render("review")).toBe("static");
  for (const current of ["default", "auto", "full-access"] as const) {
    mode = current;
    for (const action of ["upsert", "delete"]) {
      const args = { reason: "Test", expectedVersion: action === "upsert" ? "new" : (await service.get("own").catch(() => undefined))?.version ?? "new",
        ...(action === "upsert" ? { body: "updated" } : {}) };
      expect((await call(action, { name: "review", ...args })).isError).toBe(true);
      expect((await call(action, { name: "own", ...args })).isError === true).toBe(current !== "full-access");
    }
  }
  expect((await call("upsert", { name: "own", body: "x", projectPath: repo })).isError).toBe(true);
  expect(await readFile(file, "utf8")).toBe("static");
});

it("refuses a personal directory redirected to a repository", async () => {
  await symlink(path.join(repo, ".agents/prompts"), path.join(root, "prompts"), "junction");
  await expect(service.upsert({ name: "x", body: "body" })).rejects.toThrow("Linked");
});

it("uses the composer checkout for both prompt scopes but renders the worktree path", async () => {
  const worktreePath = path.join(root, "worktree");
  const worktree = new PromptTemplateService(root, threadPromptContext("one", {
    id: "one", source: "codex", title: "Review", titleSource: "explicit",
    linkedDirectories: [{ id: "dir", path: repo, label: "repo", kind: "worktree", worktreePath }],
  }));
  await mkdir(path.join(root, "prompts"));
  await writeFile(path.join(root, "prompts/review.md"), "---\nproject: " + JSON.stringify(repo) + "\n---\nold");
  await writeFile(path.join(repo, ".agents/prompts/check.md"), "{{repo.path}}");
  const updated = await worktree.upsert({ name: "review", body: "new" });
  expect(updated.projectPath).toBe(repo);
  expect(await worktree.render("check")).toBe(worktreePath);
  expect(await service.render("review")).toBe("new");
  expect((await new PromptTemplateService(root).list()).prompts).toEqual([]);
});

it("overlapping first saves have one identity and either complete body, as in a serial execution", async () => {
  const bodies = ["first", "second"];
  const writes = await Promise.all(bodies.map((body) =>
    new PromptTemplateService(root).upsert({ name: "same", body })));
  expect(new Set(writes.map(({ id }) => id)).size).toBe(1);
  expect(bodies).toContain(await service.render("same"));
  await service.delete("same");
  expect((await service.list()).prompts).toEqual([]);
});

it("isolates malformed and oversized files while preserving errors for their own names", async () => {
  await mkdir(path.join(root, "prompts"));
  const bad = path.join(root, "prompts/bad.md");
  const invalid = "---\nvariables: [\n---\nuntouched";
  await writeFile(bad, invalid);
  await writeFile(path.join(repo, ".agents/prompts/large.md"), "x".repeat(70000));
  expect((await service.list()).errors).toHaveLength(2);
  await service.upsert({ name: "valid", body: "ok" });
  expect(await service.render("valid")).toBe("ok");
  await expect(service.upsert({ name: "bad", body: "replace" })).rejects.toThrow("front matter");
  await expect(service.upsert({ name: "large", body: "replace" })).rejects.toThrow("Larger");
  expect(await readFile(bad, "utf8")).toBe(invalid);
});

it("rejects non-scalar overrides, malformed metadata and extra arguments at dispatch", async () => {
  const name = "input";
  await service.upsert({ name, body: "original" });
  expect((await call("preview", { name, vars: { unused: ["nested"] } })).isError).toBe(true);
  expect((await call("upsert", { name, body: "bad", variables: [{ name: "x", required: 1 }] })).isError).toBe(true);
  expect((await call("delete", { name, id: "other" })).isError).toBe(true);
  expect(await service.render(name)).toBe("original");
});

it("converges on the same suffix when a different project owns the unsuffixed file", async () => {
  await mkdir(path.join(root, "prompts"));
  const unrelated = path.join(root, "prompts/same.md");
  const original = "---\nproject: /different\n---\nprivate";
  await writeFile(unrelated, original);
  await Promise.all(["one", "two"].map((body) => service.upsert({ name: "same", body })));
  const saved = await service.get("same");
  expect("filePath" in saved && path.basename(saved.filePath)).toBe("same-2.md");
  expect(await readFile(unrelated, "utf8")).toBe(original);
});

it("resolves an exact checkout revision only while the recorded content is present", async () => {
  const name = "review";
  const file = path.join(repo, ".agents/prompts/review.md");
  await writeFile(file, "Checked in");
  const receipt = (await service.resolve({ template: name })).receipt;
  const args = { name, scope: "repository", version: receipt.selections[0]!.version };
  expect((await call("get", args)).structuredContent)
    .toMatchObject({ version: args.version, snapshot: { body: "Checked in" } });
  await writeFile(file, "Different");
  expect((await call("get", args)).isError).toBe(true);
  expect((await call("get", { ...args, scope: "global" })).isError).toBe(true);
});

it("reads builtin scope with or without its exact revision even under a personal override", async () => {
  const name = "merge-verify";
  const args = { name, scope: "builtin" };
  const stock = await service.get(name);
  await call("upsert", { name, body: "Override", reason: "Edit", expectedVersion: "new" });
  for (const target of [args, { ...args, version: stock.version }]) {
    expect((await call("get", target)).structuredContent).toMatchObject({ ...args, version: stock.version, body: stock.body });
  }
  expect((await call("get", { ...args, version: "bad" })).isError).toBe(true);
});

it("uses the same stock, personal override and reset for tool and workflow rendering", async () => {
  const name = "merge-verify";
  await writeFile(path.join(repo, ".agents/prompts", name + ".md"), "repository injection");
  const vars = { verdict: "yes", checks: "lint" };
  const stock = await service.render(name, { vars });
  expect(stock).toContain("lint");
  expect(stock).not.toContain("injection");
  expect((await call("render", { name })).isError).toBe(true);
  await call("upsert", { name, body: "Check {{checks}}", reason: "Override checks", expectedVersion: "new" });
  expect((await call("render", { name, vars })).structuredContent).toMatchObject({ text: "Check lint" });
  expect(await service.render(name, { vars })).toBe("Check lint");
  await call("delete", { name, reason: "Reset", expectedVersion: (await service.get(name)).version });
  expect(await service.render(name, { vars })).toBe(stock);
});

it("previews an unsaved draft with scalar overrides, defaults and owner context without side effects", async () => {
  const draft = {
    body: "{{repo.name}} {{pr.number}} {{risk}} {{ready}}",
    variables: [{ name: "risk", enum: ["low", "high"], default: "low" }],
    vars: { "pr.number": 0, ready: false },
  };
  expect((await call("preview", draft)).structuredContent).toMatchObject({
    source: "draft", text: "repo 0 low false", errors: [],
  });
  expect((await call("preview", { ...draft, vars: { risk: "bad" } })).structuredContent)
    .toMatchObject({ missing: ["ready"], errors: expect.arrayContaining([expect.stringContaining("risk")]) });
  expect((await service.list()).prompts).toEqual([]);
});

it("keeps only the first of two competing edits to one prompt revision", async () => {
  const name = "review-screen";
  const original = (await call("get", { name })).structuredContent;
  expect(original).toMatchObject({ source: "builtin", version: expect.any(String) });
  const expectedVersion = original?.version;
  const saves = await Promise.all(["one", "two"].map(body => call("upsert", { name, body, expectedVersion, reason: "Override" })));
  expect(saves.filter(result => !result.isError)).toHaveLength(1);
  const saved = (await call("get", { name })).structuredContent;
  expect(saved?.version).not.toBe(expectedVersion);
  expect((await call("preview", { name })).structuredContent)
    .toMatchObject({ version: saved?.version, source: "personal", text: saved?.body });
  expect((await call("delete", { name, reason: "Reset", expectedVersion })).isError).toBe(true);
  expect((await call("delete", { name, reason: "Reset", expectedVersion: saved?.version })).isError).toBeFalsy();
  expect((await call("get", { name })).structuredContent).toEqual(original);
});

it("rejects an out-of-date Agent edit even after a same-size hand change on disk", async () => {
  const saved = await service.upsert({ name: "copied", body: "one" });
  const old = await readFile(saved.filePath, "utf8");
  await writeFile(saved.filePath, old.replace("one", "two"));
  expect((await call("upsert", { name: "copied", body: "three", reason: "Edit", expectedVersion: saved.version })).isError).toBe(true);
  expect(await service.render("copied")).toBe("two");
});

it("preserves nested zero and false and expands fragments once without evaluating supplied text", async () => {
  const vars = { pr: { count: 0, ready: false, note: "{{thread.id}}" } };
  await service.upsert({ name: "facts", body: "{{pr.count}} {{pr.ready}} {{pr.note}}" });
  const body = 'See {{> facts}} {{pr.label | default: "none"}}';
  await service.upsert({ name: "review", body });
  const text = "See 0 false {{thread.id}} none";
  expect((await call("preview", { body, vars })).structuredContent).toMatchObject({ text });
  expect((await call("render", { name: "review", vars })).structuredContent).toMatchObject({ text });
});

it("a scoped mutation cannot win twice against the same version even after restoring identical bytes", async () => {
  const spec = { name: "pr.review", body: "A", scope: "repository", reason: "Set project instructions" };
  const first = (await call("upsert", { ...spec, expectedVersion: "new" })).structuredContent;
  expect(first).toMatchObject({ scope: spec.scope, body: spec.body });
  const second = (await call("upsert", { ...spec, body: "B", expectedVersion: first?.version })).structuredContent;
  const restored = await call("restore", { name: spec.name, scope: spec.scope, reason: "Rollback",
    version: first?.version, expectedVersion: second?.version });
  expect(restored.structuredContent).toMatchObject({ body: "A" });
  expect(restored.structuredContent?.version).not.toBe(first?.version);
  expect((await call("upsert", { ...spec, body: "stale", expectedVersion: first?.version })).isError).toBe(true);
  expect(await service.render(spec.name)).toBe("A");
});

it("selects by key before scope, falls through deliberately and keeps Agent identity and project owner-bound", async () => {
  const agent = new PromptTemplateService(root, { projectPath: repo }, { author: "codex:owner", agentId: "one" });
  const other = new PromptTemplateService(root, { projectPath: repo }, { author: "codex:other", agentId: "two" });
  const name = "pr.review.open";
  await agent.upsert({ name: "pr.*", body: "wide", scope: "agent" });
  await agent.upsert({ name: "pr.review.*", body: "narrow", scope: "agent" });
  expect(await agent.render(name)).toBe("narrow");
  await expect(other.render(name)).rejects.toThrow("Unknown");
  await agent.upsert({ name, body: "global", scope: "global" });
  expect(await agent.render(name)).toBe("global");
  await agent.upsert({ name, body: "repo", scope: "repository" });
  expect(await agent.render(name)).toBe("repo");
  expect(await new PromptTemplateService(root).render(name)).toBe("global");
  await agent.upsert({ name, body: "agent", scope: "agent" });
  expect(await agent.render(name)).toBe("agent");
  await agent.upsert({ name, body: "fallback", scope: "agent", mode: "fallback" });
  expect(await agent.render(name)).toBe("repo");
  await agent.upsert({ name, body: "skip", scope: "repository", mode: "skip" });
  await expect(agent.render(name)).rejects.toThrow("suppressed");
  await expect(service.history(name, "agent")).rejects.toThrow("Agent");
  expect((await agent.catalog("agent")).prompts).toHaveLength(3);
});

it("rejects missing edit guards, sensitive data and privilege changes on restore", async () => {
  const input = { name: "work", scope: "global", reason: "Initial", expectedVersion: "new", body: "{{count}}" };
  const { version } = (await call("upsert", input)).structuredContent!;
  expect((await call("upsert", { ...input, expectedVersion: version, reason: " " })).isError).toBe(true);
  expect((await call("delete", { name: input.name, reason: "remove" })).isError).toBe(true);
  const secret = "sk-" + "X".repeat(25);
  for (const vars of [{ count: secret }, { count: 0, nested: { password: "private" } }]) {
    const preview = await call("preview", { name: input.name, vars });
    expect(preview.isError).toBe(true);
    expect(JSON.stringify(preview)).not.toContain(secret);
  }
  mode = "auto";
  expect((await call("restore", { name: input.name, scope: input.scope, version, expectedVersion: version,
    reason: "Wrong caller" })).isError).toBe(true);
  expect((await service.get(input.name)).version).toBe(version);
});

it("accepts legacy calls, keeps response metadata and reports unreadable files alongside the catalog", async () => {
  const name = "legacy";
  const saved = (await call("upsert", { name, body: "Original" })).structuredContent;
  expect(saved).toMatchObject({ id: expect.any(String), filePath: expect.any(String), updatedAt: expect.any(Number) });
  expect((await call("get", { name })).structuredContent).toEqual(saved);
  await writeFile(path.join(repo, ".agents/prompts/broken.md"), "---\nvariables: [\n---\ninvalid");
  expect((await call("list", {})).structuredContent).toMatchObject({ unreadable: 1, errors: [
    { filePath: expect.stringContaining("broken.md"), message: expect.stringContaining("front matter") },
  ] });
  expect((await call("delete", { name })).structuredContent).toEqual({ deleted: name });
});

it("untrusted checkout errors never block trusted defaults or personal overrides", async () => {
  const name = "merge-verify";
  await writeFile(path.join(repo, ".agents/prompts", name + ".md"), "---\nvariables: [\n---\nbroken");
  expect((await service.get(name)).source).toBe("builtin");
  await service.upsert({ name, body: "My override" });
  expect(await service.render(name)).toBe("My override");
});

it("accepts token prose and hyphenated words without admitting credentials", async () => {
  const name = "task-monitoring";
  const body = "Reduce token usage";
  await service.upsert({ name, body, description: body });
  expect((await call("render", { name })).structuredContent).toMatchObject({ text: body });
  expect((await call("list", {})).isError).toBeFalsy();
  expect((await call("preview", { body: "API_KEY=secret-value" })).isError).toBe(true);
});

it.each(["edit", "delete"])("can restore the first file predating history after %s", async operation => {
  const name = "existing";
  await mkdir(path.join(root, "prompts"));
  await writeFile(path.join(root, "prompts", name + ".md"), "Hand edited");
  const version = (await service.get(name)).version!;
  if (operation === "delete") await service.delete(name, version);
  else await service.upsert({ name, expectedVersion: version, body: "Replacement" });
  const { history } = await (await service.history(name, "global")).list();
  expect(history[1]?.version).toBe(version);
  const current = operation === "delete" ? "new" : history[0]!.version;
  await service.restore(name, "global", version, current, "Rollback");
  expect(await service.render(name)).toBe("Hand edited");
});

it.each(["replace", "delete"])("recovers a %s interrupted before history finalization", async operation => {
  const name = "interrupted";
  const first = await service.upsert({ name, body: "Initial" });
  const body = "Replacement";
  const version = promptVersion(operation === "replace" ? body : "tombstone");
  const history = () => service.history(name, "global");
  // Simulate process loss on either side of atomic Markdown publication.
  await (await history()).stage({ author: "Test", reason: "Update" }, version,
    operation === "replace" ? { body } : undefined, first.filePath);
  expect((await (await history()).list()).history.map(x => x.version)).toEqual([first.version]);
  if (operation === "replace") await writeFile(first.filePath, body);
  else await rm(first.filePath);
  expect((await (await history()).list()).history.map(x => x.version)).toEqual([version, first.version]);
  const next = await service.upsert({ name, body: "Next" });
  expect((await (await history()).list()).history.map(x => x.version)).toEqual([next.version, version, first.version]);
});

it("keeps structured CI input intact until the actual interpolation boundary", async () => {
  const log = { failureExcerpts: [{ lines: ["FAIL", 0], ready: false }], next: null };
  const body = "{{log}} | {{log.failureExcerpts}} | {{log.next}}";
  const text = JSON.stringify(log) + " | " + JSON.stringify(log.failureExcerpts) + " | null";
  const name = "log";
  await service.upsert({ name, body });
  expect((await call("preview", { body, vars: { log } })).structuredContent).toMatchObject({ text });
  expect(await service.render(name, { vars: { log } })).toBe(text);
});

it("captures manual changes between tracked saves without forking earlier history", async () => {
  const name = "external";
  const first = await service.upsert({ name, body: "Original" });
  await writeFile(first.filePath, "Manual edit");
  const manual = (await service.get(name)).version!;
  const next = await service.upsert({ name, expectedVersion: manual, body: "Update" });
  const history = await service.history(name, "global");
  expect((await history.list()).history.map(x => x.version)).toEqual([next.version, manual, first.version]);
  expect((await history.read(manual)).snapshot?.body).toBe("Manual edit");
});

it("relinks an interrupted snapshot on retry without losing the untracked file", async () => {
  const name = "retry";
  const directory = path.join(root, "prompts");
  const body = "Existing";
  const version = promptVersion(body);
  await mkdir(directory);
  await writeFile(path.join(directory, name + ".md"), body);
  const history = await service.history(name, "global");
  await history.capture(version, 123, { body });
  // Reopen from the exact cut between writing the immutable record and
  // publishing its pointer, when the very first head did not exist yet.
  const key = promptVersion(JSON.stringify([name, null]));
  await rm(path.join(directory, ".history-" + key, "head"));
  const next = await service.upsert({ name, body: "New" });
  expect((await history.list()).history.map(x => x.version)).toEqual([next.version, version]);
});

it("rejects credential flags and environment assignments while isolating unsafe legacy descriptions", async () => {
  const secret = "private-value";
  for (const body of ["--token " + secret, "PROVIDER_API_KEY=" + secret]) {
    expect((await call("preview", { body })).isError).toBe(true);
  }
  const file = path.join(repo, ".agents/prompts/info.md");
  await writeFile(file, "---\ndescription: token=" + secret + "\n---\nmore");
  const list = await call("list", {});
  expect(list.isError).toBeFalsy();
  expect(JSON.stringify(list)).not.toContain(secret);
});
