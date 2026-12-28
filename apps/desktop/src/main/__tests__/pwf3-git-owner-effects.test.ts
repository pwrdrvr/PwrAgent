import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { gitOperations } from "@pwragent/federation/pwf3-client/git";
import { serveThreadGitActionsForPeer } from "../app-server/thread-git-actions-federation";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import { createTestDesktopBackendRegistry, MockBackendClient } from "./helpers/backend-registry-fixture";
import { runIsolatedGit } from "./helpers/isolated-git";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const target = { gitThread: thread };
const switchKey = { tag: "git.switch", target, requestId: "switch" } as const;
const pushKey = { tag: "git.commitPush", target, requestId: "push" } as const;
const message = "Publish the feature\n\nInclude the new file.";

afterEach(() => { vi.unstubAllEnvs(); });

function pushRequest() {
  return { ...pushKey, createdAtMs: BigInt(Date.now()), typedInput: { gitAction: { message, remote: "fork" } } };
}

async function gitOwner(routed: boolean) {
  const graph = await network(routed, false, true, undefined, undefined, false, true);
  const root = realpathSync(graph.root);
  const checkout = join(root, "checkout");
  const remote = join(root, "fork.git");
  // The registry fixture clears inherited Git locations. Isolate both the
  // production runner and fixture commands from user hooks, signing and URLs.
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "empty-config"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
  const git = async (cwd: string, ...args: string[]) => (await runIsolatedGit(cwd, args)).stdout.trimEnd();
  const local = (...args: string[]) => git(checkout, ...args);
  const bare = (...args: string[]) => git(remote, ...args);
  await git(root, "init", "--template=", "--bare", "-b", "main", remote);
  await git(root, "init", "--template=", "-b", "main", checkout);
  await local("config", "user.name", "Git owner test");
  await local("config", "user.email", "owner@example.invalid");
  await local("remote", "add", "fork", remote);
  const file = join(checkout, "tracked.txt");
  writeFileSync(file, "base\n");
  await local("add", "tracked.txt");
  await local("commit", "-m", "base");
  await local("branch", "feature");
  const base = await local("rev-parse", "HEAD");
  writeFileSync(file, "main\n");
  await local("commit", "-am", "main only");
  await local("push", "fork", "main");
  const main = await bare("rev-parse", "refs/heads/main");

  // Supply a provider thread, then let the production peer adapter and
  // registry resolve and reserve its checkout and run Git.
  const overlayStore = new SqliteOverlayStore(graph.db);
  const summary = {
    id: thread.threadId, source: thread.backend, title: "Git", titleSource: "explicit", updatedAt: 1,
    projectKey: checkout, linkedDirectories: [{ id: checkout, path: checkout, label: "repo", kind: "local" }],
  } as const;
  const codexClient = new MockBackendClient({ threads: [{ ...summary, linkedDirectories: [...summary.linkedDirectories] }] });
  // A cold navigation index can consult only an already-running server.
  Object.assign(codexClient, {
    hasAppServerProcess: () => true,
    readThreadSummary: async () => summary,
    readArchivedThreadMembership: async () => ({ threadIds: new Set(), isCurrent: () => true }),
  });
  const registry = createTestDesktopBackendRegistry({ overlayStore, codexClient });
  onTestFinished(() => registry.close());
  Object.assign(graph.owner.desktop.backend, serveThreadGitActionsForPeer(() => registry));
  Object.assign(graph.owner.desktop.registry, {
    readViewerWorkspace: (ref: typeof thread) => registry.readViewerWorkspace(ref),
  });
  return { graph, local, bare, main, base, checkout, file, overlayStore };
}

it.each(["direct", "routed"])("switches once and recovers the actual pushed commit after losing its reply (%s)", async route => {
  const { graph, local, bare, main, base, checkout, file, overlayStore } = await gitOwner(route === "routed");
  const { client, backend, first, last, methods } = graph;
  const change = { ...switchKey, createdAtMs: BigInt(Date.now()), typedInput: { gitAction: { branch: "feature" } } };
  const [switched, concurrent] = await Promise.all([client.dispatch(change), client.dispatch(change)]);
  expect(switched).toMatchObject({
    state: "completed", outcome: "completed", result: { gitResult: { ok: true, switched: true, branch: "feature" } },
  });
  expect(concurrent).toEqual(switched);
  expect(await local("symbolic-ref", "HEAD")).toBe("refs/heads/feature");
  expect(await local("rev-parse", "HEAD")).toBe(base);
  expect(readFileSync(file, "utf8")).toBe("base\n");
  expect(await overlayStore.getThreadOverlayState(thread)).toMatchObject({ gitBranch: "feature" });

  writeFileSync(file, "edited\n");
  writeFileSync(join(checkout, "new.txt"), "added\n");
  expect(await backend.switchThreadBranch({ ...thread, branch: "main" })).toMatchObject({ ok: false, reason: "dirty" });
  expect(await backend.commitAndPushThread({ ...thread, remote: "missing", message }))
    .toMatchObject({ ok: false, reason: "unknown_remote" });
  expect(await local("status", "--porcelain")).toBe(" M tracked.txt\n?? new.txt");
  expect(await local("rev-parse", "HEAD")).toBe(base);
  expect(await backend.readThreadCommitPushPlan(thread)).toMatchObject({
    ok: true, branch: "feature", changedFiles: 2, remotes: [{ name: "fork" }],
  });

  // A tag arriving between plan and execution cannot rename the destination.
  await local("tag", "feature", main);
  const selected = { thread, selected: true } as const;
  const current = await client.read({ tag: "git.workingState", selector: selected });
  if (!("workspace" in current)) throw Error("No workspace");
  expect(current.workspace).toMatchObject({
    branch: "feature", head: base, staged: 0, unstaged: 1, untracked: 1, conflicts: 0, partial: false,
  });
  const diff = await client.read({ tag: "git.diff", selector: { ...selected, revision: current.workspace.revision } });
  if (!("patch" in diff)) throw Error("No tracked diff");
  expect(diff.patch).toContain("-base\n+edited");
  expect(diff.patch).not.toContain("new.txt");
  expect(diff.truncated).toBe(false);
  expect(await local("rev-parse", "refs/tags/feature")).toBe(main);
  const push = pushRequest();
  const start = methods.length;
  const held = first.holdReply();
  const pending = client.dispatch(push);
  const deliver = await Promise.race([held, pending.then(() => { throw new Error("Expected a held push reply"); })]);
  expect(methods.slice(start).filter(method => method === "command.dispatch")).toHaveLength(route === "direct" ? 1 : 2);
  expect(await bare("for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/feature\nrefs/heads/main");
  const commit = await bare("rev-parse", "refs/heads/feature");
  expect(await local("rev-parse", "HEAD")).toBe(commit);
  expect(await bare("rev-parse", "feature^")).toBe(base);
  expect(await bare("log", "-1", "--format=%B", "feature")).toBe(message);
  expect(await bare("show", "feature:tracked.txt")).toBe("edited");
  expect(await bare("show", "feature:new.txt")).toBe("added");
  expect(await local("status", "--porcelain")).toBe("");
  expect(await local("rev-parse", "--abbrev-ref", "@{upstream}")).toBe("fork/feature");

  // Lose the reply after the effect. Recovery must read the original
  // receipt on the new path, never send another dispatch.
  const sent = methods.length;
  if (graph.gateway) (await graph.alternate("replacement")).select();
  else await graph.reconnect();
  first.disconnect();
  if (last !== first) last.disconnect();
  const receipt = await pending;
  expect(methods.slice(sent)).toContain("command.receipt");
  expect(methods.slice(sent)).not.toContain("command.dispatch");
  expect(receipt).toMatchObject({
    ...pushKey, state: "completed", outcome: "completed",
    result: { gitResult: { ok: true, remote: "fork", branch: "feature", commit: await local("rev-parse", "--short", "HEAD") } },
  });
  deliver();
  const next = graph.viewer.engine.client("owner")!;
  expect(await next.receipt({ ...pushKey, owner: "owner" })).toEqual(receipt);
  expect(await next.receipt({ ...switchKey, owner: "owner" })).toEqual(switched);
  expect(await backend.switchThreadBranch({ ...thread, branch: "feature" })).toMatchObject({ ok: true, switched: false });

  // Both commands would have observable effects again on a different branch
  // with a new edit. Reuse must return the old answers and leave it alone.
  expect(await backend.switchThreadBranch({ ...thread, branch: "main" })).toMatchObject({ ok: true, switched: true });
  expect(await next.dispatch(change)).toEqual(switched);
  expect(await local("symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(await overlayStore.getThreadOverlayState(thread)).toMatchObject({ gitBranch: "main" });
  writeFileSync(file, "later edit\n");
  expect(await next.dispatch(push)).toEqual(receipt);
  await expect(next.dispatch({ ...push, typedInput: { gitAction: { message: "different", remote: "fork" } } }))
    .rejects.toMatchObject({ code: E.ERR_CONFLICT });

  // Revoke Git access at the durable dispatch claim, before staging.
  const { caps, desktop } = graph.owner;
  const store = desktop.store!;
  const write = store.write.bind(store);
  const revoke = vi.spyOn(store, "write").mockImplementation((key, record) => {
    write(key, record);
    if (record.receipt.state !== "dispatching") return;
    revoke.mockRestore();
    caps.splice(caps.indexOf("thread_git_actions_v1"), 1);
  });
  const revoked = { ...push, requestId: "revoked" };
  await next.dispatch(revoked).then(
    answer => expect(answer).toMatchObject({ state: "completed", outcome: "failed" }),
    error => expect(error).toMatchObject({ code: E.ERR_INTERNAL }),
  );
  expect(caps).not.toContain("thread_git_actions_v1");
  await expect(next.dispatch({ ...push, requestId: "denied" })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  caps.push("thread_git_actions_v1");
  expect(await next.receipt({ ...pushKey, requestId: revoked.requestId, owner: "owner" }))
    .toMatchObject({ state: "completed", outcome: "failed" });
  expect(await local("status", "--porcelain")).toBe(" M tracked.txt");
  expect(await local("rev-parse", "HEAD")).toBe(main);
  expect(await bare("rev-parse", "refs/heads/main", "refs/heads/feature")).toBe(`${main}\n${commit}`);
  expect(graph.legacy).not.toHaveBeenCalled();
});

it("preserves a custom fetch refspec's upstream when previewing and pushing to another remote", async () => {
  const { graph, local, bare, base, file } = await gitOwner(false);
  const origin = join(graph.root, "origin.git");
  await runIsolatedGit(graph.root, ["init", "--template=", "--bare", "-b", "main", origin]);
  await local("remote", "add", "origin", origin);
  await local("config", "remote.fork.fetch", "+refs/heads/*:refs/fork/*");
  await local("switch", "feature");
  await local("push", "-u", "fork", "feature");
  expect(await local("rev-parse", "--symbolic-full-name", "@{upstream}")).toBe("refs/fork/feature");

  writeFileSync(file, "publish to origin\n");
  const plan = await graph.backend.readThreadCommitPushPlan(thread);
  expect(await graph.backend.commitAndPushThread({ ...thread, remote: "origin", message }))
    .toMatchObject({ ok: true, branch: "feature", remote: "origin" });
  expect((await runIsolatedGit(origin, ["rev-parse", "refs/heads/feature"])).stdout.trim()).toBe(await local("rev-parse", "HEAD"));
  expect(await bare("rev-parse", "refs/heads/feature")).toBe(base);
  expect({ plan, upstream: await local("rev-parse", "--symbolic-full-name", "@{upstream}") }).toMatchObject({
    plan: { ok: true, defaultRemote: "fork", upstream: { remote: "fork", branch: "feature" } },
    upstream: "refs/fork/feature",
  });
  expect(graph.legacy).not.toHaveBeenCalled();
});

it("keeps the local commit and its refusal receipt when the bare branch advances after planning", async () => {
  const { graph, local, bare, base, main, file } = await gitOwner(true);
  const { client, backend } = graph;
  await local("switch", "feature");
  await local("push", "-u", "fork", "feature");
  await local("symbolic-ref", "refs/remotes/fork/HEAD", "refs/remotes/fork/feature");
  await local("tag", "fork/feature", main);
  writeFileSync(file, "local change\n");
  expect(await backend.readThreadCommitPushPlan(thread)).toMatchObject({
    ok: true, branch: "feature", defaultBranch: "feature", upstream: { remote: "fork", branch: "feature" }, changedFiles: 1,
  });
  // Another writer fast-forwards the bare ref while the owner still sees
  // the old tracking ref. A normal push of the sibling commit must fail.
  await bare("update-ref", "refs/heads/feature", main, base);
  const request = pushRequest();
  const [receipt, concurrent] = await Promise.all([client.dispatch(request), client.dispatch(request)]);
  const commit = await local("rev-parse", "HEAD");
  expect(await local("rev-parse", "HEAD^")).toBe(base);
  expect(await local("show", "HEAD:tracked.txt")).toBe("local change");
  expect(await bare("rev-parse", "refs/heads/feature")).toBe(main);
  // The command produced a definite answer, even though Git refused the push.
  expect(receipt).toMatchObject({
    ...pushKey, state: "completed", outcome: "completed",
    result: { gitResult: { ok: false, reason: "failed", commit: await local("rev-parse", "--short", "HEAD") } },
  });
  expect(concurrent).toEqual(receipt);

  // A separate command can publish that commit to a second bare remote.
  // It must retain the existing upstream and make no new commit.
  const backup = join(graph.root, "backup.git");
  await runIsolatedGit(graph.root, ["init", "--template=", "--bare", "-b", "main", backup]);
  await local("remote", "add", "backup", backup);
  expect(await backend.commitAndPushThread({ ...thread, remote: "backup", message: "" }))
    .toEqual({ ok: true, branch: "feature", remote: "backup" });
  expect((await runIsolatedGit(backup, ["rev-parse", "refs/heads/feature"])).stdout.trim()).toBe(commit);
  expect(await local("config", "branch.feature.remote")).toBe("fork");

  writeFileSync(file, "later edit\n");
  expect(await client.receipt({ ...pushKey, owner: "owner" })).toEqual(receipt);
  expect(await client.dispatch(request)).toEqual(receipt);
  expect(await local("rev-parse", "HEAD")).toBe(commit);
  expect(await local("status", "--porcelain")).toBe(" M tracked.txt");
  expect(await bare("rev-parse", "refs/heads/feature")).toBe(main);
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("replays Git changes between snapshot and ACK before painting (routed %s)", async routed => {
  const { graph, checkout, file } = await gitOwner(routed);
  const { client, owner } = graph;
  const git = gitOperations(client, code => new Error(String(code)), (...args) => {
    writeFileSync(file, "after read\n");
    for (const fn of owner.listeners) fn({ backend: "codex", notification: {
      method: "navigation/threadGitWorkingState/updated", params: { worktreePath: checkout, gitWorkingState: null, fetchedAt: 1 },
    } });
    client.watchGit(...args);
  });
  const states: number[] = [], errors: unknown[] = [];
  const view = git.watch(thread, new AbortController().signal, {
    apply: state => { states.push(state.unstaged); },
    failed: error => { errors.push(error); },
  });
  onTestFinished(() => view.close());
  await vi.waitFor(() => {
    expect(errors).toEqual([]);
    expect(states.at(-1)).toBe(1);
  }, { timeout: 3000, interval: 10 });
  expect(states).toEqual([1]);
});
