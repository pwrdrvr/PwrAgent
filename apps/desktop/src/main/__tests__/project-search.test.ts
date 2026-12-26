import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createEmbeddingSpace, EmbeddingError, type EmbeddingService } from "@pwragent/owner-core/embeddings";
import type { ProjectSearchResponse } from "@pwragent/shared/contracts/project-search";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildProjectSearchTool } from "../agent-tools/project-search-tool";
import { createOwnerProjectSearch } from "../project-search/owner-project-search";
import { isSearchablePath } from "../project-search/project-search-git";
import { runProjectSearchJob } from "../project-search/project-search-job";
import { createProjectSearchService } from "../project-search/project-search-service";

const FILES: Record<string, string> = {
  ".gitignore": "ignored/\n",
  "src/queue.ts": [
    "import { log } from \"./log\";", "", "/** Holds work until a slot opens. */", "export class WorkQueue {",
    "  drainQueue(): void {", "    log(\"drain\");", "  }", "}", "",
  ].join("\n"),
  "src/caller.ts": "import { WorkQueue } from \"./queue\";\nconst queue = new WorkQueue();\nqueue.drainQueue();\nqueue.drainQueue();\nqueue.drainQueue();\n",
  "lib/Queue.java": "class Other {}\nclass Buffered {\n  int size;\n}\n",
  "docs/parcels.md": "# Collection points\n\nCustomers fetch parcels from a shop.\n",
  "docs/weather.md": "# Forecast\n\nRain is likely.\n",
  "nested/only.md": "# Nested\n\ndrainQueue notes for the nested package.\n",
  ".env": "SECRET_TOKEN=drainQueue\n",
  "config/server.pem": "drainQueue\n",
  "ignored/build.ts": "export function drainQueue() {}\n",
  "node_modules/pkg/index.js": "function drainQueue() {}\n",
  "logo.bin.txt": "drainQueue\0\0\n",
};

let folder: string;
let root: string;

beforeAll(async () => {
  folder = await realpath(await mkdtemp(path.join(os.tmpdir(), "project-search-")));
  root = path.join(folder, "project");
  for (const [name, text] of Object.entries(FILES)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
  await mkdir(path.join(folder, "outside"));
  await writeFile(path.join(folder, "outside/secret.ts"), "export function drainQueue() { return \"outside\"; }\n");
  await promisify(execFile)("git", ["init", "-q", root]);
  if (process.platform !== "win32") {
    await symlink(path.join(folder, "outside/secret.ts"), path.join(root, "src/link.ts"));
    await symlink(path.join(folder, "outside"), path.join(root, "linked"));
    // A tracked directory replaced by a link: Git still lists what it held.
    await mkdir(path.join(root, "swapped"));
    await writeFile(path.join(root, "swapped/secret.ts"), "// placeholder\n");
    await promisify(execFile)("git", ["-C", root, "add", "-f", "swapped/secret.ts"]);
    await rm(path.join(root, "swapped"), { recursive: true });
    await symlink(path.join(folder, "outside"), path.join(root, "swapped"));
  }
});

afterAll(async () => rm(folder, { recursive: true, force: true }));

/** Puts texts about one subject near each other, whatever words they use. */
function encoder(locality: "local" | "external" = "local") {
  const space = createEmbeddingSpace({
    provider: locality === "local" ? "local" : "openai", model: "test", dimensions: 2,
    queryPrefix: "", documentPrefix: "", configVersion: "1", locality,
  }, "test");
  const embed = vi.fn(async ({ inputs }: Parameters<EmbeddingService["embed"]>[0]) => ({
    space, provider: space.provider, model: space.model, dimensions: 2,
    vectors: inputs.map((text) => /pick ?up|collection|parcel/iu.test(text) ? [1, 0] : [0.1, 1]),
  }));
  return { service: { describe: () => space, embed } satisfies EmbeddingService, embed };
}
const noEncoder: EmbeddingService = { describe: () => null, embed: async () => { throw new EmbeddingError("unavailable"); } };

// The job runs in this thread. The worker around it only moves messages.
const service = createProjectSearchService({ privateStorageRoots: () => [], run: async (job) => await runProjectSearchJob(job) });

async function expectRealCitations(response: ProjectSearchResponse) {
  for (const match of response.matches) {
    const lines = (await readFile(path.join(root, match.path), "utf8")).split("\n");
    expect(match.excerpt.text).toBe(lines.slice(match.excerpt.startLine - 1, match.excerpt.endLine).join("\n"));
    expect(match.startLine).toBeLessThanOrEqual(match.excerpt.startLine);
    expect(match.endLine).toBeGreaterThanOrEqual(match.excerpt.endLine);
  }
}

describe("project search", () => {
  it("cites a symbol's exact declaration ahead of files that use it more", async () => {
    const response = await service.search({ root, query: "WorkQueue.drainQueue", embeddings: noEncoder });
    expect(response.matches[0]).toMatchObject({
      path: "src/queue.ts", startLine: 5, endLine: 7, symbol: { name: "WorkQueue.drainQueue", kind: "method" },
      score: { exactSymbol: true },
    });
    expect(response.matches.some((match) => match.path === "src/caller.ts" && match.score.lexical)).toBe(true);
    await expectRealCitations(response);
  });

  it("finds a declaration in a language it has no parser for", async () => {
    const { matches } = await service.search({ root, query: "Buffered", embeddings: noEncoder });
    expect(matches[0]).toMatchObject({ path: "lib/Queue.java", startLine: 2, symbol: { name: "Buffered", kind: "class" } });
  });

  it("never cites ignored, credential, dependency, binary or linked files", async () => {
    const { matches } = await service.search({ root, query: "drainQueue", limit: 30, embeddings: encoder().service });
    expect(new Set(matches.map((match) => match.path).filter((name) => !name.startsWith("docs/") && name !== "lib/Queue.java" && name !== ".gitignore")))
      .toEqual(new Set(["src/queue.ts", "src/caller.ts", "nested/only.md"]));
    expect(JSON.stringify(matches)).not.toContain("outside");
  });

  it("stays inside a directory of a larger repository", async () => {
    const { matches, coverage } = await service.search({ root: path.join(root, "nested"), query: "drainQueue", embeddings: noEncoder });
    expect(matches.map((match) => match.path)).toEqual(["only.md"]);
    expect(coverage.eligibleFiles).toBe(1);
  });

  it("finds a passage that shares no word with the query, and says why", async () => {
    const { service: embeddings } = encoder();
    const query = "pickup spot";
    expect((await service.search({ root, query, embeddings, semantic: false })).matches).toEqual([]);
    const response = await service.search({ root, query, embeddings });
    const found = response.matches.find((match) => match.path === "docs/parcels.md")!;
    expect(found.score.vector).toEqual({ rank: 1, similarity: 1 });
    expect(response.semantic).toMatchObject({ status: "used", model: "test", complete: true });
    await expectRealCitations(response);
  });

  it.each([
    ["no model", noEncoder, "not_configured"],
    ["a failing model", { ...encoder().service, embed: async () => { throw new EmbeddingError("timeout"); } }, "failed"],
    ["a model that changed", { ...encoder().service, embed: async () => { throw new EmbeddingError("space_mismatch"); } }, "failed"],
    ["a hosted model", encoder("external").service, "hosted_provider"],
  ])("returns the same text and symbol results with %s", async (_name, embeddings, reason) => {
    const text = await service.search({ root, query: "drainQueue", embeddings: noEncoder, semantic: false });
    const degraded = await service.search({ root, query: "drainQueue", embeddings });
    expect(degraded.matches).toEqual(text.matches);
    expect(degraded.semantic).toMatchObject({ status: "unavailable", reason });
  });

  it("sends nothing to a hosted model", async () => {
    const hosted = encoder("external");
    await service.search({ root, query: "drainQueue", embeddings: hosted.service });
    expect(hosted.embed).not.toHaveBeenCalled();
  });

  it("explains a folder without Git, an empty query and a third search at once", async () => {
    const outside = path.join(folder, "outside");
    await expect(service.search({ root: outside, query: "x1", embeddings: noEncoder })).rejects.toMatchObject({ code: "not_a_repository" });
    await expect(service.search({ root, query: " ?? ", embeddings: noEncoder })).rejects.toMatchObject({ code: "invalid_query" });
    const running = [1, 2].map(() => service.search({ root, query: "queue", embeddings: noEncoder }));
    await expect(service.search({ root, query: "queue", embeddings: noEncoder })).rejects.toMatchObject({ code: "busy" });
    await Promise.all(running);
  });

  it("stops when the caller cancels", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Search cancelled."));
    await expect(service.search({ root, query: "queue", embeddings: noEncoder }, controller.signal)).rejects.toThrow("cancelled");
  });

  it.each(["node_modules/a.js", "a/vendor/b.go", "pnpm-lock.yaml", "Cargo.lock", "x.min.js", "a.png", ".env.local", "k/id_rsa", "tls.key", "secrets.json"])(
    "leaves out %s", (name) => expect(isSearchablePath(name)).toBe(false));
  it.each(["src/lock.ts", "build/index.ts", "docs/vendor.md", ".github/workflows/ci.yml", "src/environment.ts"])(
    "searches %s", (name) => expect(isSearchablePath(name)).toBe(true));
});

describe("project search scope", () => {
  const context = { backend: "codex" as const, threadId: "t", turnId: "u", callId: "c", tool: "project_search" };
  const tool = (cwd: string | undefined, roots: string[] = []) => buildProjectSearchTool({
    service, embeddings: noEncoder, workspace: async () => cwd, roots: async () => roots,
  });

  it("searches the calling thread's directory and prints citations", async () => {
    const result = await tool(root).dispatch({ query: "drainQueue" }, { ...context, args: {} } as never);
    expect(result.ok).toBe(true);
    const text = (result as { contentItems: { text: string }[] }).contentItems[0]!.text;
    expect(text).toContain("src/queue.ts:5-7 method WorkQueue.drainQueue [exact symbol, text #");
    expect(text).toContain("5\t  drainQueue(): void {");
    expect(text).toContain("No local embedding model is ready.");
  });

  it("searches a linked directory, and nothing else", async () => {
    const thread = tool(path.join(root, "docs"), [path.join(root, "docs"), path.join(root, "nested")]);
    const run = async (args: Record<string, unknown>) => await thread.dispatch({ query: "drainQueue", ...args }, context as never);
    expect(await run({ directory: path.join(root, "nested") })).toMatchObject({ ok: true, data: { matches: [{ path: "only.md" }] } });
    for (const directory of ["..", root, folder, path.join(root, "docs/../src"), "/", "missing"]) {
      expect(await run({ directory })).toMatchObject({ ok: false, code: "scope_unavailable" });
    }
    if (process.platform !== "win32") {
      expect(await tool(root).dispatch({ query: "drainQueue", directory: "linked" }, context as never))
        .toMatchObject({ ok: false, code: "scope_unavailable" });
    }
    expect(await tool(undefined).dispatch({ query: "x" }, context as never)).toMatchObject({ ok: false, code: "scope_unavailable" });
    for (const args of [{ limit: 0 }, { limit: 31 }, { semantic: "yes" }, { root: "/" }]) {
      expect(await run(args)).toMatchObject({ ok: false, code: "invalid_arguments" });
    }
  });

  it("maps the operator's choice to a folder PwrAgent already knows", async () => {
    const search = createOwnerProjectSearch({
      service, embeddings: noEncoder,
      projectDirectory: (key) => key === "directory:known" ? root : undefined,
      threadDirectory: async (_backend, threadId) => threadId === "t" ? path.join(root, "nested") : undefined,
    });
    expect((await search({ scope: { kind: "project", directoryKey: "directory:known" }, query: "drainQueue" })).root).toBe(root);
    expect((await search({ scope: { kind: "thread", backend: "codex", threadId: "t" }, query: "drainQueue" })).matches).toHaveLength(1);
    await expect(search({ scope: { kind: "project", directoryKey: `directory:${folder}` }, query: "drainQueue" }))
      .rejects.toMatchObject({ code: "scope_unavailable" });
    await expect(search({ scope: { kind: "thread", backend: "codex", threadId: "other" }, query: "drainQueue" }))
      .rejects.toMatchObject({ code: "scope_unavailable" });
  });
});
