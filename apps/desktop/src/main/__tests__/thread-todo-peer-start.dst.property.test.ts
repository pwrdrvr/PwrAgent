import fc from "fast-check";
import { expect, it } from "vitest";
import type { CreateInstanceThreadToolArgs } from "@pwragent/shared/contracts/federation-tools";
import { createFederationAgentToolsHandler } from "../federation/federation-agent-tools-service";
import { createThreadTodoRunners, type ThreadTodoRunnerRegistry } from "../thread-todos/thread-todo-runtime";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

type Scenario = {
  scratch: boolean;
  alias?: boolean;
  failure?: "setup" | "turn";
  pages: number;
  outcome: "ready" | "missing" | "disconnect" | "changed";
};

const repo = { key: "directory:/local", label: "Repo", path: "/local" };
const scratch = { key: "workspace:/local", label: "Scratch", path: "/local" };
const origin = "github.com/example/repo";

// Real card runner and project listing handler. Only the owner reads and
// the final create are fakes. The last page can invalidate an early match.
async function replay(scenario: Scenario, scheduler?: fc.Scheduler, rows = 8) {
  const step = (label: string) => scheduler?.schedule(Promise.resolve(), label) ?? Promise.resolve();
  const peer = { instanceId: "peer", instanceLabel: "Studio", isLocal: false };
  const created: CreateInstanceThreadToolArgs[] = [];
  const work = { localRows: 0, catalogs: 0, pages: 0 };
  const match = scenario.scratch
    ? { ...scratch, kind: "workspace", key: "workspace:/peer", path: "/peer" }
    : { ...repo, kind: "directory", key: "directory:/peer", path: "/peer", label: "Other", repositoryKey: origin };
  const listing = createFederationAgentToolsHandler({
    runtime: () => ({
      health: async () => {
        await step("health");
        return { instanceId: "local", peers: [{ id: "peer", label: "Studio", status: "connected" }] };
      },
      remoteBackend: () => ({
        listBackends: async () => {
          await step("catalog");
          work.catalogs++;
          return { backends: [] };
        },
      }),
      remoteNavigationQueryPage: async (_target: unknown, request: { cursor?: string }) => {
        const index = Number(request.cursor ?? 0);
        await step("page " + index);
        work.pages++;
        const complete = index === scenario.pages - 1;
        if (complete && scenario.outcome === "disconnect") throw new Error("Disconnected");
        const directories = index === 0 && scenario.outcome !== "missing" ? [match] : [];
        if (complete && scenario.outcome === "changed") {
          directories.push({ ...match, label: "Replacement", repositoryKey: "github.com/example/other" });
        }
        return { directories, complete, nextCursor: complete ? undefined : String(index + 1) };
      },
    }) as never,
  });
  const runners = createThreadTodoRunners({
    registry: {
      readThreadHandoffSettings: async () => {
        await step("source");
        return { executionMode: "default" };
      },
      buildThreadTodoMessageOrigin: async () => {
        await step("origin");
        return { kind: "agent", operatorApproved: true };
      },
    } as unknown as ThreadTodoRunnerRegistry,
    listProjects: async key => {
      await step("local projects");
      const local = { ...repo, kind: "directory" as const, repositoryKey: origin };
      const projects = key ? (key === local.key ? [local] : []) : Array.from({ length: rows }, (_, i) => i === rows - 1
        ? local : { ...local, key: "other-" + i, path: "/other-" + i });
      work.localRows += projects.length;
      return projects;
    },
    federation: async (...args) => {
      const [request] = args;
      if (request.operation === "list_instance_projects") return listing(...args);
      if (request.operation !== "create_instance_thread") throw new Error("Unexpected operation");
      await step("create");
      created.push(request.args);
      return { ok: true, data: {
        ...peer, backend: "codex", threadId: "new", workMode: "local", executionMode: "full-access",
        groupingMode: "none", message: "Created",
        ...(scenario.failure === "setup" && {
          codexEnvironmentStartupFailure: { phase: "setup", message: "Setup failed", worktreeCleanupAvailable: false },
        }),
        ...(scenario.failure === "turn" && { turnStartFailure: { phase: "turn", message: "Provider unavailable" } }),
      } } as const;
    },
  });
  let done = false;
  let error: unknown;
  const run = runners.startThreadOnInstance!({
    instanceId: peer.instanceId, sourceBackend: "codex", sourceThreadId: "source",
    project: scenario.scratch ? scratch : scenario.alias ? { ...repo, key: "old-key" } : repo,
    crossProject: true, todo: { id: "card", title: "Go" },
    action: { type: "start_thread", prompt: "Go", workMode: "worktree", executionMode: "full-access" },
  }).catch((reason: unknown) => {
    error = reason;
    return undefined;
  }).finally(() => { done = true; });
  if (scheduler) await drainSchedulerUntil(scheduler, () => done && scheduler.count() === 0);
  const result = await run;
  return { created, work, result, error };
}

async function check(scenario: Scenario, scheduler?: fc.Scheduler) {
  const { created, work, result, error } = await replay(scenario, scheduler);
  const ready = scenario.outcome === "ready";
  expect(created).toHaveLength(ready ? 1 : 0);
  expect(result?.threadId).toBe(ready ? "new" : undefined);
  if (scenario.outcome === "changed") expect(String(error)).toMatch(/listing changed/);
  if (scenario.outcome === "disconnect") expect(String(error)).toMatch(/Disconnected/);
  if (scenario.outcome === "missing") expect(String(error)).toMatch(/has no (checkout|project)/);
  if (ready) {
    expect(created[0]).toMatchObject({
      instanceId: "peer", executionMode: "full-access",
      ...(scenario.scratch
        ? { projectKey: "workspace:/peer", workMode: "local", environment: "none" }
        : { projectKey: "directory:/peer", requiredWorkMode: "worktree" }),
    });
    expect(Boolean(result?.notice)).toBe(!scenario.scratch);
  }
  expect(work).toEqual({ localRows: scenario.scratch ? 0 : scenario.alias ? 8 : 1, catalogs: 1, pages: scenario.pages });
}

it("rejects a checkout replaced under the same key between pages", () =>
  check({ scratch: false, pages: 2, outcome: "changed" }));

it("reports no failed worktree when the operator selected Scratch", () =>
  check({ scratch: true, pages: 2, outcome: "ready" }));

it("reads one local project and one backend catalog across all pages", () =>
  check({ scratch: false, pages: 4, outcome: "ready" }));

it("still finds the repository by path after the local project key changed", () =>
  check({ scratch: false, alias: true, pages: 2, outcome: "ready" }));

it("only dispatches once the selected owner's listing is complete and consistent", async () => {
  await fc.assert(fc.asyncProperty(fc.record({
    scratch: fc.boolean(),
    alias: fc.boolean(),
    pages: fc.integer({ min: 2, max: 6 }),
    outcome: fc.constantFrom<Scenario["outcome"]>("ready", "missing", "disconnect", "changed"),
  }), fc.scheduler(), check), { numRuns: dstRunCount(5) });
});

it.each(["setup", "turn"] as const)("keeps the new thread and its %s failure", async failure => {
  const { result, created } = await replay({ scratch: false, pages: 2, outcome: "ready", failure });
  expect(created).toHaveLength(1);
  expect(result?.threadId).toBe("new");
  if (failure === "setup") expect(result?.setupFailure).toBe("Setup failed");
  else expect(result?.notice).toContain("Provider unavailable");
});
