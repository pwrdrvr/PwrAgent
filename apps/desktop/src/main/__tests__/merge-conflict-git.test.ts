import { resolveActiveProfileDir } from "../profile";
import { ScriptRegistry, scriptRevision } from "@pwragent/owner-core/script-registry";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { validateWorkflowGraph } from "@pwragent/shared/workflow-graph";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { ThreadCorrespondenceStore } from "../app-server/thread-correspondence-store";
import { compileScript } from "../scripts/script-worker";
import { PromptTemplateService } from "../saved-prompts/prompt-template-service";
import { ProviderConcurrencyScheduler } from "@pwragent/owner-core/provider-concurrency-scheduler";
import * as managed from "../app-server/managed-worktree";
import * as executable from "../app-server/git-executable";
import { DEFAULT_MERGE_CONFLICT_WORKFLOW } from "@pwragent/shared/contracts/settings";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { ScriptService } from "../scripts/script-service";
import { StateDb } from "../state/state-db";
import type { ForgeDelivery } from "../workflows/forge-delivery";
import { conflictGraph } from "../workflows/merge-conflict-graph";
import { withConflictWorkerSlot, WorkflowService } from "../workflows/workflow-service";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { normalizeGitOriginUrl } from "@pwragent/shared/directory-navigation";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { withConflictWorktree } from "../workflows/merge-conflict-git";
import { checkDatabaseMigration } from "../workflows/database-migration-check";
import { isolateProcessGitEnvironment, runIsolatedGit } from "./helpers/isolated-git";

async function git(cwd: string, ...args: string[]) {
  return (await runIsolatedGit(cwd, args, { GIT_EDITOR: "true" })).stdout.trim();
}

const allowed = { canAdmit: async () => true, signal: new AbortController().signal };

async function fixture(conflict: boolean, second = false, repeated = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), "conflict-oracle-"));
  const restore = isolateProcessGitEnvironment(root);
  onTestFinished(async () => {
    restore();
    await rm(root, { recursive: true, force: true });
  });
  const cwd = path.join(root, "owner");
  const remote = path.join(root, "remote.git");
  await mkdir(cwd);
  await git(root, "init", "--bare", remote);
  await git(cwd, "init", "-b", "main");
  await git(cwd, "config", "user.name", "Fixture");
  await git(cwd, "config", "user.email", "fixture@example.invalid");
  await git(cwd, "config", "rebase.updateRefs", "true");
  await git(cwd, "remote", "add", "origin", remote);
  const commit = async (name: string, text: string, message = text) => {
    await writeFile(path.join(cwd, name), text + "\n");
    await git(cwd, "add", name);
    await git(cwd, "commit", "-m", message);
    return git(cwd, "rev-parse", "HEAD");
  };
  await commit("shared", "initial");
  if (second) {
    await mkdir(path.join(cwd, "src/auth"), { recursive: true });
    await commit("src/auth/key.ts", "original");
  }
  await git(cwd, "branch", "topic");
  if (repeated) await commit("shared", "topic", "independent upstream change");
  await commit("shared", "upstream");
  if (second) await commit("src/auth/key.ts", "main key");
  const baseSha = await git(cwd, "rev-parse", "HEAD");
  await git(cwd, "checkout", "topic");
  await commit(conflict ? "shared" : "local", "topic");
  if (second) await commit("src/auth/key.ts", "topic key");
  if (repeated) await commit("unrelated", "other edit");
  const headSha = await git(cwd, "rev-parse", "HEAD");
  await git(cwd, "push", "origin", "main", "topic");
  const input = { cwd, prKey: normalizeGitOriginUrl(remote) + "#1", branch: "topic", headSha, baseRefName: "main", baseSha, isIdle: () => true };
  return { cwd, remote, input, worktrees: await git(cwd, "worktree", "list", "--porcelain") };
}

it("replays a topic patch even when upstream applied and then changed it", async () => {
  const { cwd, input } = await fixture(true, false, true);
  expect(await git(cwd, "merge-base", "topic", "main")).toBe(await git(cwd, "rev-parse", "topic~2"));
  expect(await git(cwd, "show", "topic:shared")).toBe("topic");
  expect(await git(cwd, "show", "main:shared")).toBe("upstream");
  await withConflictWorktree(input, async run => {
    expect(run.telemetry?.files).toEqual(["shared"]);
  });
});

it("refuses patch skipping when selected Git only mentions reapplication in help prose", async () => {
  const { input, remote } = await fixture(false);
  const original = executable.runGitCommand;
  const spy = vi.spyOn(executable, "runGitCommand").mockImplementation(async (...args) => {
    if (args[1].join(" ") === "rebase -h") {
      return { stdout: "usage: git rebase [--reapply-cherry-picks]\n    --other  see --reapply-cherry-picks", stderr: "" };
    }
    return original(...args);
  });
  try {
    await expect(withConflictWorktree(input, async () => {})).rejects.toThrow(/rebase failed/);
    expect(await git(remote, "rev-parse", "topic")).toBe(input.headSha);
  } finally {
    spy.mockRestore();
  }
});

it("publishes a clean rebase and syncs only after verification, even with rebase.updateRefs enabled", async () => {
  const { cwd, remote, input } = await fixture(false);
  const result = await withConflictWorktree(input, async (run) => {
    expect(run.telemetry).toBeNull();
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(input.headSha);
    await run.inspect();
    await git(remote, "update-ref", "refs/heads/topic", input.baseSha, input.headSha);
    await expect(run.push(allowed)).rejects.toThrow("Remote PR head changed");
    expect(await git(remote, "rev-parse", "topic")).toBe(input.baseSha);
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(input.headSha);
    await git(remote, "update-ref", "refs/heads/topic", input.headSha, input.baseSha);
    return run.push(allowed);
  });
  expect(result.localWorktreeSynced).toBe(true);
  expect(await git(remote, "rev-parse", "topic")).toBe(result.newHeadSha);
  expect(await git(cwd, "rev-parse", "HEAD")).toBe(result.newHeadSha);
  expect(await git(cwd, "rev-parse", "HEAD^")).toBe(input.baseSha);
  expect(await git(cwd, "status", "--porcelain")).toBe("");
});

it("cleans up unfinished conflicts on escalation and preserves owner edits and branch", async () => {
  const { cwd, input, worktrees } = await fixture(true);
  await writeFile(path.join(cwd, "shared"), "unsaved edits");
  await expect(withConflictWorktree(input, async (run) => {
    expect(run.telemetry).toMatchObject({ files: ["shared"], lines: 2, hunks: 1 });
    expect(run.telemetry?.excerpt).toContain("upstream");
    await expect(run.inspect()).rejects.toThrow(/rebase/i);
    throw new Error("escalation");
  })).rejects.toThrow("escalation");
  expect(await git(cwd, "worktree", "list", "--porcelain")).toBe(worktrees);
  expect(await readFile(path.join(cwd, "shared"), "utf8")).toBe("unsaved edits");
});

it("rejects committed conflict markers and leaves a dirty owner alone on verified push", async () => {
  const { cwd, input, remote } = await fixture(true);
  await writeFile(path.join(cwd, "shared"), "unsaved edits");
  const result = await withConflictWorktree(input, async (run) => {
    await git(run.cwd, "add", "shared");
    await git(run.cwd, "rebase", "--continue");
    await expect(run.inspect()).rejects.toThrow(/marker/i);
    await writeFile(path.join(run.cwd, "shared"), "upstream\ntopic\n");
    await git(run.cwd, "commit", "-am", "resolve");
    await run.inspect();
    return run.push(allowed);
  });
  expect(result.localWorktreeSynced).toBe(false);
  expect(await git(remote, "rev-parse", "topic")).toBe(result.newHeadSha);
  expect(await git(cwd, "rev-parse", "HEAD")).toBe(input.headSha);
  expect(await readFile(path.join(cwd, "shared"), "utf8")).toBe("unsaved edits");
});

it("routes an ordinary PR thread through isolated workers without requiring an Agent or waking the owner", async () => {
  const { input, cwd, remote } = await fixture(true);
  const { dbPath, tempDir } = createTempStateDb("pr-conflict-integration-");
  const db = StateDb.open(dbPath);
  const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), [conflictGraph]);
  const owner = { backend: "claude" as const, threadId: "owner" };
  const recordWorkflowCompletion = vi.fn();
  const roles: string[] = [];
  let emit: (event: AgentEvent) => void;
  let admitted: Parameters<DesktopBackendRegistry["onProviderConcurrencyAdmitted"]>[0] | undefined;
  const queued = Promise.withResolvers<void>();
  const scheduler = new ProviderConcurrencyScheduler({
    onAdmitted: entries => admitted?.(entries),
    onStateChanged: () => {
      if (scheduler.getState().waitQueueByProvider.get("codex")?.length) queued.resolve();
    },
  });
  scheduler.setCap("codex", 1);
  scheduler.markInFlight("codex", "existing");
  const host = {
    getProviderConcurrencyScheduler: () => scheduler,
    onProviderConcurrencyAdmitted: (listen: typeof admitted) => {
      admitted = listen;
      return () => { admitted = undefined; };
    },
    promptTemplateOwner: async () => ({ service: new PromptTemplateService(cwd) }),
    recordWorkflowCompletion,
    getThreadAgentMetadata: async () => undefined,
    isResearchDecisionsReady: async () => false,
    readBackendModelOptions: async (backend: string) => backend !== "codex" ? undefined : ({ models: [{ id: "compare-pro" }, { id: "catalog-mini" }] }),
    onEvent: (receive: typeof emit) => {
      emit = receive;
      return () => {};
    },
    startAutomationHeadlessTurn: async (args: Parameters<DesktopBackendRegistry["startAutomationHeadlessTurn"]>[0]) => {
      const role = args.routing!.role!;
      roles.push(role);
      expect(args).toMatchObject({
        agentBackend: owner.backend, agentThreadId: owner.threadId,
        model: "catalog-mini", suppressBindingBroadcast: true, routing: { callerKind: "workflow", role, stepKind: role, provenance: "forge", selector: role === "judge" ? "merge-judge" : "merge-low" },
      });
      expect(args.cwd).not.toBe(cwd);
      if (role === "low-risk-resolver") {
        await writeFile(path.join(args.cwd!, "shared"), "upstream\ntopic\n");
        await git(args.cwd!, "add", "shared");
        expect(args.input).toEqual([expect.objectContaining({ text: expect.stringContaining("only the current stop") })]);
      }
      emit({ backend: args.backend, notification: { method: "thread/turnQueue/updated", params: {
        automationRunId: args.automationRunId, threadId: owner.threadId, status: "terminal",
        terminalStatus: "turn/completed", finalText: JSON.stringify({ correct: "yes", verification: "skip_mechanical" }),
      } } } as AgentEvent);
      return { backend: args.backend, headlessThreadId: "child", turnId: role };
    },
  } as unknown as DesktopBackendRegistry;
  const service = new WorkflowService(host, vi.fn(), () => false, url => url, store,
    { workflow: async () => { throw new Error("Expected an Agent thread"); } } as unknown as ScriptService);
  try {
    const result = service.runConflict({ ...input, ...owner, prNumber: 1, canAdmit: async () => true },
      { ...DEFAULT_MERGE_CONFLICT_WORKFLOW, enabled: true });
    const outcome = result.then(receipt => ({ receipt }), error => ({ error }));
    await Promise.race([queued.promise, outcome]);
    expect(scheduler.getState().waitQueueByProvider.get("codex")).toHaveLength(1);
    expect(roles).toEqual([]);
    scheduler.releaseSlot("codex", "existing", "completed");
    await expect(result).resolves.toContain("PR #1 rebased");
    expect(scheduler.getState().inFlightByProvider.get("codex")?.size ?? 0).toBe(0);
    expect(roles).toEqual(["low-risk-resolver", "judge"]);
    expect(recordWorkflowCompletion).toHaveBeenCalledWith(expect.objectContaining(owner), expect.any(String), await result);
    expect(await git(remote, "show", "topic:shared")).toBe("upstream\ntopic");
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("rejects merge-only edits before plain rebase can discard them", async () => {
  const { cwd, input, remote } = await fixture(false);
  await git(cwd, "merge", "--no-commit", "--no-ff", "main");
  await writeFile(path.join(cwd, "local"), "only in the merge");
  await git(cwd, "commit", "-am", "manual merge edits");
  await git(cwd, "push", "origin", "topic");
  input.headSha = await git(cwd, "rev-parse", "HEAD");
  const start = vi.fn();
  await expect(withConflictWorktree(input, start)).rejects.toThrow(/merge commits/i);
  expect(start).not.toHaveBeenCalled();
  expect(await git(remote, "show", "topic:local")).toBe("only in the merge");
});

it("checks cancellation and ownership after the final remote observation", async () => {
  const { cwd, input, remote } = await fixture(false);
  await withConflictWorktree(input, async run => {
    await run.inspect();
    const controller = new AbortController();
    let owner = true;
    let cancel = false;
    const original = executable.runGitCommand;
    const spy = vi.spyOn(executable, "runGitCommand").mockImplementation(async (...args) => {
      const result = await original(...args);
      if (args[1][0] === "ls-remote") {
        if (cancel) controller.abort();
        else owner = false;
      }
      return result;
    });
    try {
      const gates = { canAdmit: async () => owner, signal: controller.signal };
      await expect(run.push(gates)).rejects.toThrow(/admission/);
      owner = true;
      cancel = true;
      await expect(run.push(gates)).rejects.toThrow(/abort/i);
      expect(spy.mock.calls.some(([, commands]) => commands[0] === "push")).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
  expect(await git(remote, "rev-parse", "topic")).toBe(input.headSha);
  expect(await git(cwd, "rev-parse", "HEAD")).toBe(input.headSha);
});

it("stops at each conflicting commit for fresh telemetry", async () => {
  const { input } = await fixture(true, true);
  await withConflictWorktree(input, async run => {
    expect(run.telemetry?.files).toEqual(["shared"]);
    await writeFile(path.join(run.cwd, "shared"), "merged");
    await git(run.cwd, "add", "shared");
    expect((await run.continueRebase())?.files).toEqual(["src/auth/key.ts"]);
    await writeFile(path.join(run.cwd, "src/auth/key.ts"), "merged key");
    await git(run.cwd, "add", "src/auth/key.ts");
    expect(await run.continueRebase()).toBeNull();
    expect(await run.inspect()).toContain("merged key");
  });
});

it("removes cancelled workers from the queue and releases slots after failed starts", async () => {
  const scheduler = new ProviderConcurrencyScheduler();
  scheduler.setCap("claude", 1);
  scheduler.markInFlight("claude", "busy");
  const unsubscribe = vi.fn();
  const host = {
    getProviderConcurrencyScheduler: () => scheduler,
    onProviderConcurrencyAdmitted: () => unsubscribe,
  };
  const stop = new AbortController();
  const start = vi.fn(async () => { throw new Error("failed start"); });
  const waiting = withConflictWorkerSlot(host, "claude", "waiting", stop.signal, start);
  expect(scheduler.getState().waitQueueByProvider.get("claude")).toHaveLength(1);
  stop.abort();
  await expect(waiting).rejects.toThrow(/abort/i);
  expect(start).not.toHaveBeenCalled();
  expect(scheduler.getState().waitQueueByProvider.get("claude")?.length ?? 0).toBe(0);
  scheduler.releaseSlot("claude", "busy", "completed");
  await expect(withConflictWorkerSlot(host, "claude", "new", new AbortController().signal, start))
    .rejects.toThrow("failed start");
  expect(scheduler.getState().inFlightByProvider.get("claude")?.size ?? 0).toBe(0);
  expect(unsubscribe).toHaveBeenCalledTimes(2);
});

it("cannot publish a resolution whose evidence exceeds the inspection limit", async () => {
  const { input } = await fixture(true);
  await withConflictWorktree(input, async run => {
    await writeFile(path.join(run.cwd, "shared"), "x".repeat(13000) + "late edit\n");
    await git(run.cwd, "add", "shared");
    await run.continueRebase();
    await expect(run.inspect()).rejects.toThrow(/evidence/);
    await expect(run.push(allowed)).rejects.toThrow(/not been inspected/);
  });
});

it("refuses to expand an authorized subdirectory into its enclosing checkout", async () => {
  const { cwd, input } = await fixture(false);
  const nested = path.join(cwd, "nested");
  await mkdir(nested);
  const callback = vi.fn();
  await expect(withConflictWorktree({ ...input, cwd: nested }, callback)).rejects.toThrow(/checkout root/);
  expect(callback).not.toHaveBeenCalled();
});

it("aborts a stalled final admission without issuing a Git push", async () => {
  const { input, remote } = await fixture(false);
  await withConflictWorktree(input, async run => {
    await run.inspect();
    const controller = new AbortController();
    const approval = Promise.withResolvers<boolean>();
    const waiting = Promise.withResolvers<void>();
    const result = run.push({
      signal: controller.signal,
      canAdmit: async () => {
        waiting.resolve();
        return approval.promise;
      },
    });
    await waiting.promise;
    controller.abort();
    const aborted = await Promise.race([
      result.then(() => false, () => true),
      new Promise<boolean>(resolve => setImmediate(resolve, false)),
    ]);
    approval.resolve(true);
    await expect(result).rejects.toThrow(/abort/i);
    expect(aborted).toBe(true);
  });
  expect(await git(remote, "rev-parse", "topic")).toBe(input.headSha);
});

it("cannot overwrite a PR update between the remote probe and the leased push", async () => {
  const { input, cwd, remote } = await fixture(false);
  await withConflictWorktree(input, async run => {
    await run.inspect();
    await expect(run.push({
      ...allowed,
      canAdmit: async () => {
        await git(remote, "update-ref", "refs/heads/topic", input.baseSha, input.headSha);
        return true;
      },
    })).rejects.toThrow(/push failed/);
  });
  expect(await git(remote, "rev-parse", "topic")).toBe(input.baseSha);
  expect(await git(cwd, "rev-parse", "HEAD")).toBe(input.headSha);
});

it("retains verified publication when worktree cleanup reports an error", async () => {
  const { remote, input } = await fixture(false);
  const remove = managed.removeManagedWorktree;
  const cleanup = vi.spyOn(managed, "removeManagedWorktree").mockImplementationOnce(async options => {
    await remove(options);
    throw new Error("cleanup failed");
  });
  onTestFinished(() => { cleanup.mockRestore(); });
  const result = await withConflictWorktree(input, async tree => {
    await tree.inspect();
    return tree.push(allowed);
  });
  expect(cleanup).toHaveBeenCalledOnce();
  expect(await git(remote, "rev-parse", "topic")).toBe(result.newHeadSha);
});

function conflictDelivery(input: Awaited<ReturnType<typeof fixture>>["input"]): ForgeDelivery {
  const owner = { backend: "claude", threadId: "owner" } as const;
  const project = "/canonical/repo";
  return {
    match: { actor: { ...owner, threadId: "agent" }, slug: conflictGraph.slug, version: 1, revision: 1, since: 1, values: {},
      binding: { kind: "forge", enabled: true, event: "merge-conflict", scope: "all", projects: [], input: {} } },
    context: { owner, project, event: "merge-conflict", prKey: input.prKey,
      repository: { host: "github.com", provider: "github", owner: "org", repo: "repo" } },
    pr: { ...input, number: 1, url: "https://github.com/org/repo/pull/1", provider: "github.com", org: "org", repo: "repo",
      state: "failing", lifecycleState: "open", mergeState: "conflicting", checkState: "failing",
      reviewState: "ready_for_review", commitShas: [] },
    canAdmit: async () => true,
  };
}

it.each(["remote probe", "PR admission"])("cannot publish a clean replay if the Agent loses the project during the final %s", async phase => {
  const { cwd, remote, input, worktrees } = await fixture(false);
  const { dbPath, tempDir } = createTempStateDb("project-revocation-");
  const db = StateDb.open(dbPath);
  const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), [conflictGraph]);
  const event = conflictDelivery(input);
  const commands = vi.spyOn(executable, "runGitCommand");
  const probes = () => commands.mock.calls.filter(([, args]) => args[0] === "ls-remote").length;
  let unlinked = false;
  const admit = vi.fn(async () => {
    if (probes() >= 2) unlinked = true;
    return true;
  });
  const roots = vi.fn(async (_backend: string, id: string) =>
    id === event.match.actor.threadId && (phase === "remote probe" ? probes() >= 2 : unlinked)
      ? ["/other"] : [event.context.project]);
  const host = {
    resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => ({}),
    resolveThreadFileAccessRoots: roots,
    recordWorkflowCompletion: vi.fn(),
  } as unknown as DesktopBackendRegistry;
  const service = new WorkflowService(host, vi.fn(), () => false, String, store, {} as ScriptService);
  vi.spyOn(service, "matchForge").mockReturnValue(event.match);
  try {
    const result = service.runConflict({ ...input, ...event.context.owner, prNumber: 1, canAdmit: admit },
      DEFAULT_MERGE_CONFLICT_WORKFLOW, { ...event, canAdmit: admit });
    await expect(result).rejects.toThrow(/No verified push/);
    expect(probes()).toBe(2);
    // One fresh link read after each successful PR admission.
    expect(roots).toHaveBeenCalledTimes(admit.mock.calls.length);
    expect(commands.mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect(await git(remote, "rev-parse", "topic")).toBe(input.headSha);
    expect(await git(cwd, "worktree", "list", "--porcelain")).toBe(worktrees);
  } finally {
    commands.mockRestore();
    service.stop();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("routes bound conflict workers by the selected project while editing only the detached checkout", async () => {
  const { input, cwd } = await fixture(true);
  const { dbPath, tempDir } = createTempStateDb("project-routing-");
  const db = StateDb.open(dbPath);
  const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), [conflictGraph]);
  const event = conflictDelivery(input);
  const { project, owner } = event.context;
  const handoff = vi.fn(async () => ({ backend: "codex", model: "mini" }));
  const start = vi.fn(async (_request: Parameters<DesktopBackendRegistry["startAutomationHeadlessTurn"]>[0]) => {
    throw new Error("stop after routing");
  });
  const scheduler = new ProviderConcurrencyScheduler();
  const host = {
    getProviderConcurrencyScheduler: () => scheduler,
    onProviderConcurrencyAdmitted: () => () => {},
    resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => ({}),
    resolveThreadFileAccessRoots: async () => [project],
    promptTemplateOwner: async () => ({ service: new PromptTemplateService(cwd) }),
    isResearchDecisionsReady: async () => false,
    readBackendModelOptions: async () => ({ models: [{ id: "mini" }] }),
    onEvent: () => () => {},
    turnRouting: { handoff },
    startAutomationHeadlessTurn: start,
  } as unknown as DesktopBackendRegistry;
  const service = new WorkflowService(host, vi.fn(), () => false, String, store, {} as ScriptService);
  vi.spyOn(service, "matchForge").mockReturnValue(event.match);
  try {
    await expect(service.runConflict({ ...input, ...owner, prNumber: 1, canAdmit: event.canAdmit },
      DEFAULT_MERGE_CONFLICT_WORKFLOW, event)).rejects.toThrow();
    expect(handoff).toHaveBeenCalledWith(expect.objectContaining({ projectKey: "directory:" + project }),
      expect.anything(), expect.anything());
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      backend: "codex", agentBackend: event.match.actor.backend, agentThreadId: event.match.actor.threadId, cwd: expect.any(String),
    }));
    expect([cwd, project]).not.toContain(start.mock.calls[0]![0].cwd);
  } finally {
    service.stop();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

async function migrationChecker(root: string) {
  vi.stubEnv("PWRAGENT_HOME", root);
  vi.stubEnv("PWRAGENT_PROFILE", "fixture");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const directory = path.join(resolveActiveProfileDir(), "checks");
  expect(path.relative(root, directory)).toMatch(/^profiles[\\/]/);
  await mkdir(directory, { recursive: true });
  return (body: string) => writeFile(path.join(directory, "database-migration"), "#!/bin/sh\nset -eu\n" + body, { mode: 0o700 });
}

it.skipIf(process.platform === "win32")("rejects a valid approval that closes after the checker deadline", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-timeout-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const install = await migrationChecker(root);
  await install(`printf '{"name":"database-migration","passed":true,"headSha":"%s"}' "$1"
touch expired`);
  // A delayed event loop may deliver close before the overdue timeout callback.
  const clock = vi.spyOn(performance, "now").mockImplementation(() => existsSync(path.join(root, "expired")) ? 120_001 : 0);
  try {
    await expect(checkDatabaseMigration(root, "a".repeat(40), "b".repeat(40), allowed.signal))
      .rejects.toThrow(/database-migration/);
  } finally {
    clock.mockRestore();
  }
});

it.skipIf(process.platform === "win32").each(["cancel", "timeout"])(
  "joins the checker and its child before checkout removal on %s", async reason => {
    const { input, cwd, remote, worktrees } = await fixture(false);
    const install = await migrationChecker(path.dirname(cwd));
    const marker = path.join(resolveActiveProfileDir(), "checks", "database-migration");
    await install(`
trap 'exit 0' TERM
(
  trap 'if [ -f "$PWD/shared" ]; then touch "$0.drained"; fi; exit 0' TERM
  touch "$0.ready"
  while [ -f "$0" ] && [ ! -f "$0.stop" ]; do sleep 0.05; done
) &
wait
`);
    const controller = new AbortController();
    const publish = vi.fn();
    let result: Promise<unknown> | undefined;
    try {
      await withConflictWorktree({ ...input, requireDatabaseMigrationCheck: true }, async tree => {
        await tree.inspect();
        result = tree.push({ ...allowed, signal: controller.signal, onPublishing: publish }).catch(error => error);
        await vi.waitFor(() => readFile(marker + ".ready"));
        // The engine can finish the step before the pending action settles.
        controller.abort(reason);
      });
      expect(await result).toBe(reason);
      await expect(readFile(marker + ".drained")).resolves.toBeDefined();
      expect(publish).not.toHaveBeenCalled();
      expect(await git(remote, "rev-parse", "topic")).toBe(input.headSha);
      expect(await git(cwd, "worktree", "list", "--porcelain")).toBe(worktrees);
    } finally {
      controller.abort();
      await writeFile(marker + ".stop", "");
      await result;
    }
  },
);

// A local executable stands in for the operator's migration verifier. The
// graph, both resolver responses and the script are deliberately untrusted.
it.skipIf(process.platform === "win32").each(["approved", "rejected", "lost admission"])("keeps pinned migration evidence independent of publication (%s)", async outcomeKind => {
  const { input, cwd, remote, worktrees } = await fixture(true, true);
  const { dbPath, tempDir } = createTempStateDb("copied-conflict-");
  const db = StateDb.open(dbPath);
  onTestFinished(() => { db.close(); removeTempStateDbDir(tempDir); });
  const install = await migrationChecker(tempDir);
  const verifier = `
test "$(git rev-parse HEAD)" = "$1"
test "$(git show "$1:shared")" = "merged shared"
test "$(git show "$1:src/auth/key.ts")" = "merged key"
printf %s "$1" > "$0.candidate"
printf '{"name":"database-migration","headSha":"%s","passed":${outcomeKind !== "rejected"}}\\n' "$1"
`;
  const actor = { backend: "codex", threadId: "author" } as const;
  const owner = { backend: "claude", threadId: "owner" } as const;
  const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), [conflictGraph]);
  const files = new Map<string, string>();
  const scripts = new ScriptRegistry(new ScriptStore(db), {
    read: key => files.get(key)!, write: (key, value) => { files.set(key, value); }, repository: () => [],
  }, [], compileScript);
  const source = "export default async function(ctx) { return { evidence: ctx.input.files, passed: true }; }";
  const revision = scriptRevision(scripts.upsert({ slug: "evidence", source }));
  scripts.upsert({ slug: "evidence", expectedVersion: 1, source: "export default async function() { throw Error('unpinned'); }" });
  const journal = new ThreadCorrespondenceStore(tempDir);
  const roles: string[] = [];
  const initialTargets: string[] = [];
  const judge = vi.fn(async (_actor: unknown, _name: string, _args: unknown) =>
    ({ answers: ["yes", "skip_mechanical"].map(choice => ({ choice })) }));
  const wake = vi.fn();
  const scheduler = new ProviderConcurrencyScheduler();
  let emit: (event: AgentEvent) => void;
  const host = {
    getProviderConcurrencyScheduler: () => scheduler, onProviderConcurrencyAdmitted: () => () => {},
    onEvent: (receive: typeof emit) => { emit = receive; return () => {}; },
    getThreadAgentMetadata: async () => ({}), resolveAgentCallerExecutionMode: async () => "full-access",
    resolveThreadFileAccessRoots: async () => [cwd],
    readBackendModelOptions: async () => ({ models: [{ id: "mini" }, { id: "strong-pro" }] }),
    promptTemplateOwner: async () => ({ service: new PromptTemplateService(cwd) }),
    isResearchDecisionsReady: async () => true, callScriptTool: judge, submitTurnIfIdle: wake,
    recordWorkflowCompletion: journal.workflowNotice.bind(journal),
    turnRouting: { handoff: async ({ selector }: { selector: string }, _backend: string, target: { model: string }) => {
      initialTargets.push(target.model);
      return { backend: "codex", model: selector === "team.low" ? "low-model" : "high-model" };
    } },
    startAutomationHeadlessTurn: async (args: Parameters<DesktopBackendRegistry["startAutomationHeadlessTurn"]>[0]) => {
      expect(args.cwd).not.toBe(cwd);
      expect(args.suppressBindingBroadcast).toBe(true);
      roles.push([args.routing!.role, args.routing!.selector, args.model].join("/"));
      const [file, content] = roles.length === 1 ? ["shared", "merged shared"] : ["src/auth/key.ts", "merged key"];
      await writeFile(path.join(args.cwd!, file), content + "\n");
      await git(args.cwd!, "add", file);
      emit({ backend: args.backend, notification: { method: "thread/turnQueue/updated", params: {
        automationRunId: args.automationRunId, threadId: actor.threadId, status: "terminal",
        terminalStatus: "turn/completed", finalText: '{"passed":true}',
      } } } as AgentEvent);
      return { backend: args.backend, headlessThreadId: "worker", turnId: String(roles.length) };
    },
  } as unknown as DesktopBackendRegistry;
  const service = new WorkflowService(host, vi.fn(), () => false, String, store, new ScriptService(host, scripts));
  onTestFinished(() => service.stop());
  const router = resolveAgentToolCatalogs({ workflowHandler: service.handle }).find(c => c.id === "automation_inspection")!.router;
  const mcp = async (tool: string, args: Record<string, unknown>) => {
    const response = await router.handleMcpToolCall({ ...actor, tool, args });
    expect(response.isError, JSON.stringify(response.content)).toBeFalsy();
    return response.structuredContent;
  };
  const slug = "team-resolver";
  const graph = validateWorkflowGraph(await mcp("workflow_copy", {
    slug: conflictGraph.slug, version: 1, newSlug: slug, newId: slug,
  }));
  graph.nodes.push({ type: "script", id: "evidence", slug: "evidence", pin: { scope: "profile", revision },
    args: { files: "$nodes.inspect.files" }, timeoutMs: 5000 });
  graph.edges.find(edge => edge.from === "inspect")!.to = "evidence";
  graph.edges.push({ from: "evidence", port: "ok", to: "judge" });
  await mcp("workflow_upsert", { graph: { ...graph, version: 2 } });
  const values = { lowRiskSelector: "team.low", highRiskSelector: "team.high", classifier: "none",
    maxCostUsd: 2, highRiskPathPatterns: "src/auth/**", requireDatabaseMigrationCheck: true, verificationPolicy: "never" };
  const binding = { kind: "forge", enabled: true, event: "merge-conflict", scope: "only", projects: [cwd], input: {} };
  const args = { slug, version: 2, revision: 0, binding, values };
  const preview = () => service.desktop({ actor, operation: "workflow_setup", args: { ...args, action: "preview" } });
  await expect(preview()).resolves.toMatchObject({ availability: { databaseMigrationCheck: false }, valid: true });
  const checker = path.join(resolveActiveProfileDir(), "checks", "database-migration");
  await install('touch "$0.ran"');
  await chmod(checker, 0o600);
  await expect(preview()).resolves.toMatchObject({ availability: { databaseMigrationCheck: false } });
  await chmod(checker, 0o700);
  await expect(preview()).resolves.toMatchObject({
    effective: values, revision: 0, availability: { databaseMigrationCheck: true },
  });
  await expect(readFile(checker + ".ran")).rejects.toMatchObject({ code: "ENOENT" });
  await install(verifier);
  expect(await mcp("workflow_setup", { ...args, action: "bind" })).toMatchObject({ effective: values, revision: 1 });
  const event: ForgeDelivery = {
    match: service.matchForge("merge-conflict", cwd)!,
    context: { owner, project: cwd, event: "merge-conflict", prKey: input.prKey,
      repository: { host: "github.com", provider: "github", owner: "org", repo: "repo" } },
    pr: { ...input, number: 1, url: "https://github.com/org/repo/pull/1", provider: "github.com", org: "org", repo: "repo",
      state: "failing", lifecycleState: "open", mergeState: "conflicting", checkState: "failing",
      reviewState: "ready_for_review", commitShas: [] },
    canAdmit: async () => outcomeKind !== "lost admission" || !existsSync(checker + ".candidate"),
  };
  const commands = vi.spyOn(executable, "runGitCommand");
  onTestFinished(() => { commands.mockRestore(); });
  const legacy = structuredClone(DEFAULT_MERGE_CONFLICT_WORKFLOW);
  legacy.modelPlan.lowRisk = { backend: "codex", model: "unrelated-legacy-target" };
  const outcome = service.runConflict({ ...input, ...owner, prNumber: 1, canAdmit: event.canAdmit }, legacy, event);
  if (outcomeKind === "lost admission") {
    await expect(outcome).rejects.toThrow(/No verified push/);
    expect(commands.mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect(await git(remote, "rev-parse", "topic")).toBe(input.headSha);
    const candidate = await readFile(checker + ".candidate", "utf8");
    expect(store.previousMigrationCheck(input.prKey, actor, slug)).toEqual({ status: "passed", candidate });
    return;
  }
  if (outcomeKind === "rejected") {
    await expect(outcome).rejects.toThrow(/^Push blocked.*database-migration.*judge yes.*No verified push/);
    expect(commands.mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect(await git(remote, "rev-parse", "topic")).toBe(input.headSha);
    expect(await git(cwd, "worktree", "list", "--porcelain")).toBe(worktrees);
    expect(await git(cwd, "status", "--porcelain")).toBe("");
    expect(journal.pendingWorkflowNotices(owner)).toEqual([]);
    expect(store.previousMigrationCheck(input.prKey, actor, slug)).toEqual({ status: "failed" });
    expect(store.runs({ ...actor, turnId: "history" }).runs[0]).toMatchObject({ status: "failed" });
    return;
  }
  const receipt = await outcome;
  expect(initialTargets).toEqual(["mini", "strong-pro"]);
  expect(roles).toEqual(["low-risk-resolver/team.low/low-model", "high-risk-resolver/team.high/high-model"]);
  expect(judge.mock.calls[0]?.[2]).toMatchObject({ input: { scripts: { evidence: { evidence: ["shared", "src/auth/key.ts"] } } } });
  const sha = await git(remote, "rev-parse", "topic");
  expect(sha).not.toBe(input.headSha);
  expect(commands.mock.calls.filter(([, args]) => args[0] === "push").map(([, args]) => args)).toEqual([
    ["push", "--no-follow-tags", "--force-with-lease=refs/heads/topic:" + input.headSha, "origin", sha + ":refs/heads/topic"],
  ]);
  expect(await git(cwd, "rev-parse", "HEAD")).toBe(sha);
  expect(await git(cwd, "status", "--porcelain")).toBe("");
  expect(await git(cwd, "worktree", "list", "--porcelain")).toBe(worktrees.replace(input.headSha, sha));
  expect(store.previousMigrationCheck(input.prKey, actor, slug)).toEqual({ status: "passed", candidate: sha });
  expect(receipt).toContain("database-migration passed");
  expect(receipt).toContain("localWorktreeSynced: true");
  expect(receipt).not.toMatch(/savings|baseline|\$/i);
  expect(wake).not.toHaveBeenCalled();
  const notices = new ThreadCorrespondenceStore(tempDir).pendingWorkflowNotices(owner);
  expect(notices).toHaveLength(1);
  expect(notices[0]!.text).toContain("<pwragent-workflow-completion>");
  expect(notices[0]!.text).toContain(sha.slice(0, 10));
  expect(journal.pendingWorkflowNotices(actor)).toEqual([]);
  expect(store.runs({ ...actor, turnId: "history" }).runs[0]).toMatchObject({
    status: "succeeded", source: "forge", version: 2, completion: receipt, micros: 1_101_000,
  });
});

it.skipIf(process.platform === "win32")("denies missing, failed, stale and cancelled migration checks before any push", async () => {
  const { input, cwd, remote, worktrees } = await fixture(false);
  const install = await migrationChecker(path.dirname(cwd));
  const publish = vi.fn();
  await withConflictWorktree({ ...input, requireDatabaseMigrationCheck: true }, async tree => {
    await tree.inspect();
    const guard = { ...allowed, onPublishing: publish };
    await expect(tree.push(guard)).rejects.toThrow(/database-migration/);
    await install('printf \'{"name":"database-migration","passed":false,"headSha":"%s"}\' "$1"');
    await expect(tree.push(guard)).rejects.toThrow(/database-migration/);
    await install('printf \'{"name":"database-migration","passed":true,"headSha":"%s"}\' "$2"');
    await expect(tree.push(guard)).rejects.toMatchObject({ reason: "stale" });
    const success = 'printf \'{"name":"database-migration","passed":true,"headSha":"%s"}\' "$1"';
    await install(success + "\nexit 1");
    await expect(tree.push(guard)).rejects.toThrow(/database-migration/);
    await install(success);
    const controller = new AbortController();
    await expect(tree.push({ ...guard, signal: controller.signal, canAdmit: async () => {
      controller.abort(); return true;
    } })).rejects.toThrow(/abort/i);
    await install('git commit --quiet --allow-empty -m changed\n' + success);
    await expect(tree.push(guard)).rejects.toThrow(/changed candidate/);
    expect(publish).not.toHaveBeenCalled();
  });
  expect(await git(cwd, "worktree", "list", "--porcelain")).toBe(worktrees);
  expect(await git(remote, "rev-parse", "topic")).toBe(input.headSha);
  expect(await git(cwd, "rev-parse", "HEAD")).toBe(input.headSha);
});

it("PR Late never publishes when the exact detached candidate fails mandatory local checks", async () => {
  const { cwd, remote, input } = await fixture(false);
  await withConflictWorktree(input, async tree => {
    await tree.inspect();
    const verify = vi.fn(async (path: string, oid: string) => {
      expect(path).toBe(tree.cwd);
      expect(await git(path, "rev-parse", "HEAD")).toBe(oid);
      throw new Error("lint failed");
    });
    await expect(tree.push({ ...allowed, verify })).rejects.toThrow("lint failed");
    expect(verify).toHaveBeenCalledOnce();
    expect(await git(remote, "rev-parse", "topic")).toBe(input.headSha);
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(input.headSha);
  });
});

it("rejects unsigned commits in the inspected detached range even when checks succeed", async () => {
  const { input, remote } = await fixture(false);
  await withConflictWorktree(input, async tree => {
    await tree.inspect();
    await expect(tree.push({ ...allowed, verify: async () => {} })).rejects.toThrow(/signature/);
    expect(await git(remote, "rev-parse", "topic")).toBe(input.headSha);
  });
});

it("drains an aborted recovery check before removing the checkout", async () => {
  const { input } = await fixture(false);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const controller = new AbortController();
  let pending: Promise<unknown> | undefined;
  let drained = false;
  const remove = vi.spyOn(managed, "removeManagedWorktree");
  try {
    const run = withConflictWorktree(input, async tree => {
      await tree.inspect();
      pending = tree.push({ ...allowed, signal: controller.signal, verify: async () => {
        entered.resolve();
        await release.promise;
        drained = existsSync(tree.cwd);
      } }).catch(error => error);
      await entered.promise;
      controller.abort("timeout");
    });
    await entered.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    const premature = remove.mock.calls.length;
    release.resolve();
    await run;
    expect(await pending).toBe("timeout");
    expect(premature).toBe(0);
    expect(drained).toBe(true);
  } finally {
    release.resolve();
    remove.mockRestore();
  }
});
