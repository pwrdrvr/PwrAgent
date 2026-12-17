import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { AppServerThreadSummary, ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { threadPromptContext, threadPromptIssue } from "../saved-prompts/prompt-context-tokens";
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

it("authors, previews with owner context, updates and deletes through MCP", async () => {
  const name = "review";
  const body = "{{repo.name}} {{pr.number}} {{pr.title}} {{task}}";
  const variables = [{ name: "task", required: true, enum: ["audit", "test"] }];
  expect((await call("upsert", { name, body, variables })).structuredContent).toMatchObject({ name, body, variables });
  expect((await call("list", {})).structuredContent).toMatchObject({ prompts: expect.arrayContaining([expect.objectContaining({ name })]) });
  expect((await call("get", { name })).structuredContent).toMatchObject({ body, variables });
  expect((await call("preview", { name })).structuredContent).toMatchObject({ missing: ["task"] });
  await expect(service.render(name)).rejects.toThrow("task");
  const vars = { task: "audit", "repo.name": "override" };
  expect((await call("preview", { name, vars })).structuredContent).toMatchObject({
    text: "override 27 {{thread.id}} audit", errors: [],
  });
  expect(await service.render(name, { vars })).toBe("override 27 {{thread.id}} audit");
  await call("upsert", { name, body: "{{issue.key}}" });
  expect((await call("preview", { name })).structuredContent).toMatchObject({ text: "PWR-785" });
  expect(await service.render(name, { context: { issue: { key: "PWR-785" } } })).toBe("PWR-785");
  expect((await call("delete", { name })).isError).toBeFalsy();
  expect((await call("get", { name })).isError).toBe(true);
});

it("rejects writes outside the personal directory and access escalation", async () => {
  const file = path.join(repo, ".agents/prompts/review.md");
  await writeFile(file, "static");
  expect(await service.render("review")).toBe("static");
  for (const current of ["default", "auto", "full-access"] as const) {
    mode = current;
    for (const action of ["upsert", "delete"]) {
      const args = action === "upsert" ? { body: "updated" } : {};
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

it("uses the same stock, personal override and reset for tool and workflow rendering", async () => {
  const name = "merge-verify";
  await writeFile(path.join(repo, ".agents/prompts", name + ".md"), "repository injection");
  const vars = { verdict: "yes", checks: "lint" };
  const stock = await service.render(name, { vars });
  expect(stock).toContain("lint");
  expect(stock).not.toContain("injection");
  expect((await call("render", { name })).isError).toBe(true);
  await call("upsert", { name, body: "Check {{checks}}" });
  expect((await call("render", { name, vars })).structuredContent).toMatchObject({ text: "Check lint" });
  expect(await service.render(name, { vars })).toBe("Check lint");
  await call("delete", { name });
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
  const saves = await Promise.all(["one", "two"].map(body => call("upsert", { name, body, expectedVersion })));
  expect(saves.filter(result => !result.isError)).toHaveLength(1);
  const saved = (await call("get", { name })).structuredContent;
  expect(saved?.version).not.toBe(expectedVersion);
  expect((await call("preview", { name })).structuredContent)
    .toMatchObject({ version: saved?.version, source: "personal", text: saved?.body });
  expect((await call("delete", { name, expectedVersion })).isError).toBe(true);
  expect((await call("delete", { name, expectedVersion: saved?.version })).isError).toBeFalsy();
  expect((await call("get", { name })).structuredContent).toEqual(original);
});

it("rejects an out-of-date Agent edit even after a same-size hand change on disk", async () => {
  const saved = await service.upsert({ name: "copied", body: "one" });
  const old = await readFile(saved.filePath, "utf8");
  await writeFile(saved.filePath, old.replace("one", "two"));
  expect((await call("upsert", { name: "copied", body: "three", expectedVersion: saved.version })).isError).toBe(true);
  expect(await service.render("copied")).toBe("two");
});
