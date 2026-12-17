import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { lock } from "proper-lockfile";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  deleteSavedPrompt,
  listSavedPrompts,
  parseSavedPromptSaveRequest,
  parseSavedPromptsListRequest,
  saveSavedPrompt,
} from "../saved-prompts/saved-prompts-store";

let testRoot: string;
let directory: string;
let project: string;

beforeEach(async () => {
  testRoot = await mkdtemp(path.join(os.tmpdir(), "pwragent-saved-prompts-"));
  directory = path.join(testRoot, "prompts");
  project = path.join(testRoot, "repo");
  await mkdir(path.join(project, ".agents", "prompts"), { recursive: true });
});

afterEach(async () => {
  await rm(testRoot, { recursive: true, force: true });
});

describe("saved prompts on disk", () => {
  it("validates the destination revision before moving either prompt", async () => {
    const source = await saveSavedPrompt({ directory, request: { name: "src", body: "a" } });
    const target = await saveSavedPrompt({ directory, request: { name: "dst", body: "b" } });
    const move = (version: string) => saveSavedPrompt({ directory, request: parseSavedPromptSaveRequest({
      id: source.id, expectedVersion: source.version, name: "dst", body: "moved",
      replace: { id: target.id, expectedVersion: version },
    }) });
    const newer = await saveSavedPrompt({ directory, request: { id: target.id, name: "dst", body: "c" } });
    await expect(move(target.version!)).rejects.toThrow(/changed/);
    const read = async () => (await listSavedPrompts({ directory, request: {} })).prompts.map(p => p.body.trim()).sort();
    expect(await read()).toEqual(["a", "c"]);
    await expect(move(newer.version!)).resolves.toMatchObject({ id: target.id });
    expect(await read()).toEqual(["moved"]);
    expect(await readdir(directory)).toEqual(["dst.md"]);
  });

  it("keeps a guarded rename from overwriting a destination created since listing", async () => {
    const source = await saveSavedPrompt({ directory, request: { name: "src", body: "a" } });
    await saveSavedPrompt({ directory, request: { name: "dst", body: "b" } });
    await expect(saveSavedPrompt({ directory, request: {
      id: source.id, name: "dst", body: "moved", expectedVersion: source.version,
    } })).rejects.toThrow(/changed/);
    expect((await readdir(directory)).sort()).toEqual(["dst.md", "src.md"]);
  });

  it("does not check or publish competing changes while a peer holds the prompt directory", async () => {
    const saved = await saveSavedPrompt({ directory, request: { name: "doc", body: "one" } });
    const request = { id: saved.id, expectedVersion: saved.version };
    const release = await lock(directory);
    try {
      await expect(saveSavedPrompt({ directory, request: { ...request, name: "doc", body: "two" } }))
        .rejects.toThrow(/busy/);
      await expect(deleteSavedPrompt({ directory, request })).rejects.toThrow(/busy/);
    } finally {
      await release();
    }
    await expect(deleteSavedPrompt({ directory, request })).resolves.toBeUndefined();
  });

  it("lists nothing before the first save", async () => {
    expect(await listSavedPrompts({ directory, request: { projectPath: project } })).toEqual({ prompts: [] });
  });

  it("saves a prompt for one project and offers it only there", async () => {
    const saved = await saveSavedPrompt({
      directory,
      request: { name: "Scaling Hunt", body: "Use [$audit](/skills/audit/SKILL.md) now.\r\n", projectPath: project },
    });
    expect(saved).toMatchObject({ name: "scaling-hunt", body: "Use [$audit](/skills/audit/SKILL.md) now.\n", projectPath: project });
    expect(path.basename(saved.filePath)).toBe("scaling-hunt.md");

    const here = await listSavedPrompts({ directory, request: { projectPath: project } });
    expect(here.prompts.map((prompt) => prompt.id)).toEqual([saved.id]);
    const elsewhere = await listSavedPrompts({ directory, request: { projectPath: path.join(testRoot, "other") } });
    expect(elsewhere.prompts).toEqual([]);
  });

  it("rejects a stale desktop edit after an external change without losing the new text", async () => {
    const request = { name: "resolve", body: "first" };
    const saved = await saveSavedPrompt({ directory, request });
    await writeFile(saved.filePath, "other");
    const edit = parseSavedPromptSaveRequest({ ...request, id: saved.id, expectedVersion: saved.version });
    await expect(saveSavedPrompt({ directory, request: edit })).rejects.toThrow(/changed/);
    expect(await readFile(saved.filePath, "utf8")).toBe("other");
  });

  it("gives a second prompt with the same name its own file", async () => {
    const first = await saveSavedPrompt({ directory, request: { name: "review", body: "one" } });
    const second = await saveSavedPrompt({ directory, request: { name: "review", body: "two", projectPath: project } });
    expect(path.basename(second.filePath)).toBe("review-2.md");
    expect(second.name).toBe("review");
    const listed = await listSavedPrompts({ directory, request: { projectPath: project } });
    expect(listed.prompts.map((prompt) => prompt.id).sort()).toEqual([first.id, second.id].sort());
  });

  it("replaces a prompt in place when given its id, leaving no temporary file", async () => {
    const first = await saveSavedPrompt({ directory, request: { name: "review", body: "one" } });
    const replaced = await saveSavedPrompt({ directory, request: { id: first.id, name: "review", body: "two" } });
    expect(replaced.filePath).toBe(first.filePath);
    expect(await readFile(first.filePath, "utf8")).toBe("---\nname: review\n---\ntwo\n");
    expect(await readdir(directory)).toEqual(["review.md"]);
  });

  it("refuses to write a repository prompt or a file outside the folder", async () => {
    const outside = path.join(testRoot, "elsewhere.md");
    await expect(saveSavedPrompt({ directory, request: { id: `personal:${outside}`, name: "x", body: "x" } }))
      .rejects.toThrow(/your own saved prompts/);
    const repoFile = path.join(project, ".agents", "prompts", "x.md");
    await expect(saveSavedPrompt({ directory, request: { id: `repository:${repoFile}`, name: "x", body: "x" } }))
      .rejects.toThrow(/your own saved prompts/);
  });

  it("reads the project's repository prompts only when asked", async () => {
    await writeFile(path.join(project, ".agents", "prompts", "ship.md"), "Ship it.\n");
    await writeFile(path.join(project, ".agents", "prompts", "notes.txt"), "not a prompt");
    const without = await listSavedPrompts({ directory, request: { projectPath: project } });
    expect(without.prompts).toEqual([]);
    const withRepository = await listSavedPrompts({ directory, request: { projectPath: project, includeRepository: true } });
    expect(withRepository.prompts).toMatchObject([{ name: "ship", body: "Ship it.", source: "repository", projectPath: project }]);
  });

  it("lists no prompt for a blank file, such as one claimed but not yet written", async () => {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "claimed.md"), "");
    await writeFile(path.join(directory, "blank.md"), "---\nname: blank\n---\n  \n");
    expect((await listSavedPrompts({ directory, request: {} })).prompts).toEqual([]);
  });

  it("reports an oversized file instead of reading it", async () => {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "huge.md"), "x".repeat(80 * 1024));
    const listed = await listSavedPrompts({ directory, request: {} });
    expect(listed.prompts).toEqual([]);
    expect(listed.errors).toMatchObject([{ filePath: path.join(directory, "huge.md") }]);
  });
});

describe("saved prompt requests from the renderer", () => {
  it("rejects a relative project path and an empty prompt", () => {
    expect(() => parseSavedPromptsListRequest({ projectPath: "repo" })).toThrow(/absolute/);
    expect(() => parseSavedPromptSaveRequest({ name: "x", body: "  " })).toThrow(/empty/);
    expect(() => parseSavedPromptSaveRequest({ name: "!!!", body: "x" })).toThrow(/name/);
  });

  it("accepts a checkout path in either platform's absolute form", () => {
    // A remote thread keeps its owner's path form.
    expect(parseSavedPromptsListRequest({ projectPath: "C:\\src\\app" }).projectPath).toBe("C:\\src\\app");
    expect(parseSavedPromptsListRequest({ projectPath: "/home/dev/app" }).projectPath).toBe("/home/dev/app");
    expect(() => parseSavedPromptsListRequest({ projectPath: "src\\app" })).toThrow(/absolute/);
  });

  it("keeps repository reads opt-in", () => {
    expect(parseSavedPromptsListRequest({ projectPath: "/repo", includeRepository: "yes" }))
      .toEqual({ projectPath: "/repo", includeRepository: false });
  });
});
