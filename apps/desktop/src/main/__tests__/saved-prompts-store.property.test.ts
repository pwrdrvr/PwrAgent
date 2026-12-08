import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { toSavedPromptName } from "@pwragent/shared/saved-prompts";
import { deleteSavedPrompt, listSavedPrompts, saveSavedPrompt } from "../saved-prompts/saved-prompts-store";

/**
 * Model test for the saved-prompt store against a real temporary folder.
 * Operations are what the app and the operator can do: save from the
 * dialog (sometimes two at once, from two windows), edit a listed prompt
 * (its text, name or project), delete one, hand-edit files, add repository
 * prompts, list for a project, and list everything for Settings. The
 * oracle is a plain map of what each file should hold, with its own scope
 * rule: a prompt shows in every project, or in the one checkout it names
 * (a trailing separator does not make it another checkout), and a prompt
 * with nothing to insert never shows. An edit keeps the prompt's file while
 * the file's name still fits the prompt's name, and otherwise moves it to
 * one that does; a repository prompt can never be deleted.
 */

type Project = "a" | "a/" | "b";
type Save = { kind: "save"; name: string; body: string; project?: Project };
type Command =
  | Save
  | { kind: "saveTwice"; save: Save }
  | { kind: "replace"; pick: number; name: string; body: string; project?: Project | "keep" }
  | { kind: "delete"; pick: number; repository: boolean }
  | { kind: "listAll" }
  | { kind: "handEdit"; file: string; text: string }
  | { kind: "repository"; file: string; text: string }
  | { kind: "list"; project?: "a" | "b"; includeRepository: boolean };

const names = fc.constantFrom("review", "Review!", "ship it", "ship-it", "a", "Scaling Hunt");
const bodies = fc.constantFrom("x", "x\n", "---\nfoo", "a\r\nb", "  y  ", "line one\n\nline two", "name: not front matter");
const project = fc.option(fc.constantFrom<Project>("a", "a/", "b"), { nil: undefined });
const save: fc.Arbitrary<Save> = fc.record({ kind: fc.constant("save" as const), name: names, body: bodies, project });

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: save },
  { weight: 1, arbitrary: save.map((value) => ({ kind: "saveTwice" as const, save: value })) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("replace" as const),
      pick: fc.nat({ max: 9 }),
      name: names,
      body: bodies,
      project: fc.oneof(fc.constant<"keep">("keep"), project),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("delete" as const), pick: fc.nat({ max: 9 }), repository: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ kind: "listAll" as const }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("handEdit" as const),
      file: fc.constantFrom("Hand Made.md", "blank.md", "review.md"),
      text: fc.constantFrom("", "  \n", "Plain body\n", "---\nname: hand\nproject: PROJECT_A/\n---\nEdited\n"),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("repository" as const),
      file: fc.constantFrom("release.md", "ship.md"),
      text: fc.constantFrom("Release notes.\n", "---\nname: ship\nproject: /elsewhere\n---\nShip it.\n", ""),
    }),
  },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("list" as const), project: fc.option(fc.constantFrom<"a" | "b">("a", "b"), { nil: undefined }), includeRepository: fc.boolean() }) },
);

type ModelEntry = { name: string; body: string; projectPath?: string; source: "personal" | "repository" };

/** The oracle's own rule for a file that fits a name: `name.md` or `name-N.md`, N ≥ 2. */
function fitsName(filePath: string, name: string): boolean {
  const stem = path.basename(filePath, ".md").toLowerCase();
  return stem === name || new RegExp(`^${name.replace(/[.]/g, "\\.")}-([2-9]|[1-9]\\d+)$`).test(stem);
}

function trimSeparator(value: string): string {
  return value.length > 1 ? value.replace(/[\\/]+$/, "") : value;
}

async function replay(commands: Command[]): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-saved-prompts-mbt-"));
  const directory = path.join(root, "prompts");
  const checkouts: Record<"a" | "b", string> = { a: path.join(root, "repo-a"), b: path.join(root, "repo-b") };
  const projectPath = (value: Project) => value === "a/" ? `${checkouts.a}/` : checkouts[value];
  const model = new Map<string, ModelEntry>();
  const order: string[] = [];

  const record = (filePath: string, entry: ModelEntry) => {
    if (!model.has(filePath)) order.push(filePath);
    model.set(filePath, entry);
  };
  const forget = (filePath: string) => {
    model.delete(filePath);
    order.splice(order.indexOf(filePath), 1);
  };
  const shape = (entries: { filePath: string; name: string; body: string; projectPath?: string; source: string }[]) =>
    entries
      .map(({ filePath, name, body, projectPath: owner, source }) => ({ filePath, name, body, project: owner ?? null, source }))
      .sort((left, right) => left.filePath.localeCompare(right.filePath));
  const expectSaved = (request: Save) => ({
    name: toSavedPromptName(request.name),
    body: request.body.replace(/\r\n?/g, "\n"),
    projectPath: request.project ? projectPath(request.project) : undefined,
    source: "personal" as const,
  });

  try {
    await mkdir(path.join(checkouts.a, ".agents", "prompts"), { recursive: true });
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "save") {
        const saved = await saveSavedPrompt({ directory, request: { name: cmd.name, body: cmd.body, ...(cmd.project ? { projectPath: projectPath(cmd.project) } : {}) } });
        // A new save never lands on a file that already holds a prompt.
        expect({ step, reused: model.has(saved.filePath) }).toEqual({ step, reused: false });
        record(saved.filePath, expectSaved(cmd));
      } else if (cmd.kind === "saveTwice") {
        const request = { name: cmd.save.name, body: cmd.save.body, ...(cmd.save.project ? { projectPath: projectPath(cmd.save.project) } : {}) };
        const [first, second] = await Promise.all([
          saveSavedPrompt({ directory, request }),
          saveSavedPrompt({ directory, request }),
        ]);
        expect({ step, distinct: first.filePath !== second.filePath, reused: model.has(first.filePath) || model.has(second.filePath) })
          .toEqual({ step, distinct: true, reused: false });
        record(first.filePath, expectSaved(cmd.save));
        record(second.filePath, expectSaved(cmd.save));
      } else if (cmd.kind === "replace") {
        const personal = order.filter((filePath) => model.get(filePath)?.source === "personal");
        if (!personal.length) continue;
        const filePath = personal[cmd.pick % personal.length]!;
        const existing = model.get(filePath)!;
        const owner = cmd.project === "keep" ? existing.projectPath : cmd.project ? projectPath(cmd.project) : undefined;
        const name = toSavedPromptName(cmd.name);
        const saved = await saveSavedPrompt({
          directory,
          request: { id: `personal:${filePath}`, name: cmd.name, body: cmd.body, ...(owner ? { projectPath: owner } : {}) },
        });
        if (fitsName(filePath, name)) {
          expect({ step, filePath: saved.filePath }).toEqual({ step, filePath });
        } else {
          // Moved to a file that fits the new name, never onto another prompt.
          expect({ step, fits: fitsName(saved.filePath, name), reused: model.has(saved.filePath) })
            .toEqual({ step, fits: true, reused: false });
          forget(filePath);
        }
        record(saved.filePath, { ...existing, name, body: cmd.body.replace(/\r\n?/g, "\n"), projectPath: owner });
      } else if (cmd.kind === "delete") {
        const candidates = order.filter((filePath) => (model.get(filePath)?.source === "repository") === cmd.repository);
        if (!candidates.length) continue;
        const filePath = candidates[cmd.pick % candidates.length]!;
        if (cmd.repository) {
          await expect(deleteSavedPrompt({ directory, request: { id: `repository:${filePath}` } })).rejects.toThrow();
          await expect(deleteSavedPrompt({ directory, request: { id: `personal:${filePath}` } })).rejects.toThrow();
        } else {
          await deleteSavedPrompt({ directory, request: { id: `personal:${filePath}` } });
          forget(filePath);
        }
      } else if (cmd.kind === "listAll") {
        const listed = await listSavedPrompts({
          directory,
          request: { allProjects: true, repositoryProjectPaths: [checkouts.a, checkouts.b] },
        });
        const expected = order
          .map((filePath) => ({ filePath, ...model.get(filePath)! }))
          .filter((entry) => entry.body.trim() !== "");
        expect({ step, errors: listed.errors ?? [], prompts: shape(listed.prompts) })
          .toEqual({ step, errors: [], prompts: shape(expected) });
      } else if (cmd.kind === "handEdit") {
        await mkdir(directory, { recursive: true });
        const filePath = path.join(directory, cmd.file);
        const text = cmd.text.replace("PROJECT_A", checkouts.a);
        await writeFile(filePath, text);
        const fileName = cmd.file.replace(/\.md$/, "");
        const frontMatter = text.startsWith("---\n");
        record(filePath, frontMatter
          ? { name: "hand", body: "Edited", projectPath: `${checkouts.a}/`, source: "personal" }
          : { name: toSavedPromptName(fileName), body: text.endsWith("\n") ? text.slice(0, -1) : text, source: "personal" });
      } else if (cmd.kind === "repository") {
        const filePath = path.join(checkouts.a, ".agents", "prompts", cmd.file);
        await writeFile(filePath, cmd.text);
        const frontMatter = cmd.text.startsWith("---\n");
        record(filePath, frontMatter
          ? { name: "ship", body: "Ship it.", projectPath: checkouts.a, source: "repository" }
          : { name: toSavedPromptName(cmd.file.replace(/\.md$/, "")), body: cmd.text.endsWith("\n") ? cmd.text.slice(0, -1) : cmd.text, projectPath: checkouts.a, source: "repository" });
      } else {
        const current = cmd.project ? checkouts[cmd.project] : undefined;
        const listed = await listSavedPrompts({ directory, request: { ...(current ? { projectPath: current } : {}), includeRepository: cmd.includeRepository } });
        const expected = order
          .map((filePath) => ({ filePath, ...model.get(filePath)! }))
          .filter((entry) => entry.body.trim() !== "")
          .filter((entry) => entry.source === "repository"
            ? cmd.includeRepository && current === checkouts.a
            : entry.projectPath === undefined
              || (current !== undefined && trimSeparator(entry.projectPath) === trimSeparator(current)));
        expect({ step, errors: listed.errors ?? [], prompts: shape(listed.prompts) })
          .toEqual({ step, errors: [], prompts: shape(expected) });
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("saved prompt store model", () => {
  // Found by breaking the store: without an exclusive create, a second save
  // of the same name overwrote the first prompt's file.
  it("gives two saves of one name their own files", () => replay([
    { kind: "save", name: "review", body: "x" },
    { kind: "save", name: "review", body: "x" },
    { kind: "list", includeRepository: false },
  ]));

  // Two windows saving the same name at once must not share a file either.
  it("gives two concurrent saves of one name their own files", () => replay([
    { kind: "saveTwice", save: { kind: "save", name: "review", body: "x", project: "a" } },
    { kind: "list", project: "a", includeRepository: false },
  ]));

  // Found by listing blank files again: an empty repository prompt showed
  // as a row that inserts nothing.
  it("lists no blank repository prompt", () => replay([
    { kind: "repository", file: "release.md", text: "" },
    { kind: "list", project: "a", includeRepository: true },
  ]));

  it("moves a renamed prompt to a file named for it and frees the old name", () => replay([
    { kind: "save", name: "review", body: "x" },
    { kind: "replace", pick: 0, name: "ship it", body: "y", project: "keep" },
    { kind: "save", name: "review", body: "z" },
    { kind: "listAll" },
  ]));

  it("deletes your own prompt and refuses a repository's", () => replay([
    { kind: "save", name: "review", body: "x", project: "a" },
    { kind: "repository", file: "release.md", text: "Release notes.\n" },
    { kind: "delete", pick: 0, repository: true },
    { kind: "delete", pick: 0, repository: false },
    { kind: "listAll" },
  ]));

  it("lists what was saved, edited, deleted and hand-edited, for the right projects", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(command, { minLength: 4, maxLength: 20, size: "max" }), replay),
      { numRuns: Number(process.env.MBT_RUNS ?? 5) },
    );
  });
});
