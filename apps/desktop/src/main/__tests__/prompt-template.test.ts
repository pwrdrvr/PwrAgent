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
  expect((await call("list", {})).structuredContent).toMatchObject({ prompts: [{ name }] });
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
