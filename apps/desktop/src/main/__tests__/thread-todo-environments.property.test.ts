import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import fc from "fast-check";
import { afterAll, beforeAll, expect, it } from "vitest";
import { listThreadEnvironments, listThreadTodoDispatchEnvironments } from "../thread-todos/thread-todo-dispatch";
import { dstRunCount } from "./helpers/dst-kit";

const THREAD = { backend: "codex", threadId: "t" } as const;
const GONE = "/pwragent-test-missing/checkout";
let root: string;
let checkouts: Record<"none" | "worktree" | "project" | "gone", string | undefined>;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "todo-environments-"));
  checkouts = {
    none: undefined,
    worktree: mkdtempSync(join(root, "worktree-")),
    project: mkdtempSync(join(root, "project-")),
    gone: GONE,
  };
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const environmentId = fc.option(fc.constantFrom("dev", "ci", "removed"), { nil: undefined });

/**
 * The oracle is the handoff card itself: asked by thread, the answer and the
 * reads behind it are the ones a card with the same placement gets, including
 * when a checkout is gone or a lookup fails.
 */
it("property: a thread is offered what a handoff card it raises in its own project is offered", async () => {
  await fc.assert(fc.asyncProperty(fc.record({
    cwd: fc.constantFrom("none" as const, "worktree" as const, "project" as const, "gone" as const),
    project: fc.constantFrom("none" as const, "project" as const, "gone" as const),
    offered: fc.uniqueArray(fc.constantFrom("dev", "ci")),
    threadEnvironmentId: environmentId,
    presetId: environmentId,
    failing: fc.subarray(["options", "thread", "preset"]),
  }), async (input) => {
    const cwd = checkouts[input.cwd];
    const projectPath = checkouts[input.project];
    const placement = {
      ...(cwd ? { cwd } : {}),
      ...(projectPath ? { sourceProject: { key: `directory:${projectPath}`, label: "P", path: projectPath } } : {}),
    };
    const card: ThreadTodo = {
      ...THREAD,
      ...placement,
      id: "card",
      kind: "handoff",
      status: "open",
      title: "Handoff",
      action: { type: "start_thread", prompt: "Go" },
      createdAt: 1,
      updatedAt: 1,
    };
    const observe = async (ask: (deps: Parameters<typeof listThreadEnvironments>[2]) => Promise<unknown>) => {
      const reads: string[] = [];
      const read = async <T,>(name: string, subject: string | undefined, value: T): Promise<T> => {
        reads.push(`${name}:${subject}`);
        if (input.failing.includes(name)) throw new Error(`${name} failed`);
        return value;
      };
      const answer = await ask({
        listOptions: async (directory) =>
          await read("options", directory, input.offered.map((id) => ({ id, name: id, sourcePath: id, actions: [] }))),
        readThreadEnvironmentId: async (thread) =>
          await read("thread", `${thread.backend}/${thread.threadId}`, input.threadEnvironmentId),
        readProjectPresetId: async (key) => await read("preset", key, input.presetId),
      }).catch((error: unknown) => String(error));
      return { answer, reads };
    };

    expect(await observe((deps) => listThreadEnvironments(THREAD, placement, deps))).toEqual(
      await observe((deps) => listThreadTodoDispatchEnvironments({ id: card.id }, {
        getTodo: () => card,
        listProjects: async () => { throw new Error("A card in its own project needs no project list."); },
        ...deps,
      })),
    );
  }), { numRuns: dstRunCount(60) });
});
