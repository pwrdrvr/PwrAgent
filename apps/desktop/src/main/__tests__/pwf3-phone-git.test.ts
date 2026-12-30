import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { commandSchemas, workspacePatchLimit, type ViewerWorkspace } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { commandIdentity, prepareCommand } from "@pwragent/federation/pwf3-client/commands";
import * as executable from "../app-server/git-executable";
import { runIsolatedGit } from "./helpers/isolated-git";
import { measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { deviceScopes, phoneGit, phoneMerge } from "@pwragent/shared/contracts/pwf3-phone";
import { fields, tuple } from "../../../../../packages/federation/relay/viewer";
import { phoneIdentity, connectPhone, type PhoneTransport } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, topology } from "./helpers/connect-topology";
import { GitLabPrFetcher } from "../pr-status/gitlab-pr-fetcher";
import { setSharedGitLabPrFetcher } from "../pr-status/forge-thread-pull-request-merge";
import { mergeTarget, ownerGit } from "./helpers/phone-git";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

const pairingId = "00000000-0000-4000-8000-000000000099";

async function graph(scopes = phoneMerge, version = 17, options: {
  saved?: Parameters<typeof topology>[6];
  user?: ReturnType<typeof phoneIdentity>;
  transport?: PhoneTransport;
} = {}) {
  const t = await topology(gatewayId, [ownerIds[0]], undefined, undefined, undefined, true, options.saved);
  const { gateway, owners: [owner], reads } = t;
  const local = ownerGit(gateway.backend), distant = ownerGit(owner!.backend);
  gateway.grants.set(owner!.id, 7);
  owner!.grants.set(gateway.id, 7);
  gateway.state.git = owner!.state.git = true;
  const hop = await link(gateway, owner!, version);
  const paired = { id: pairingId, identity: { ...gateway.identity, id: pairingId }, connectBridge: gateway.connectBridge };
  const phone = await connectPhone(paired, reads, scopes, options.user, true, undefined, options.transport);
  onTestFinished(() => { phone.close(); hop.close(); });
  return { ...t, owner: owner!, local, distant, hop, phone };
}

it.each([false, true])("binds merge dispatch and recovery to the original wire owner (routed %s)", async routed => {
  const { phone, owner, local, distant } = await graph();
  const remote = routed ? owner.id : undefined;
  const git = phone.viewer.git(remote);
  const command = await prepareCommand(git.prepare(await git.preflight(mergeTarget), "squash"));
  expect(command.owner).toBe(remote ?? pairingId);
  const wrong = await prepareCommand({ ...command, owner: routed ? pairingId : gatewayId });
  const schemas = commandSchemas("git.merge");
  const dispatch = (input: typeof command) => phone.viewer.read("command.dispatch", fields(encodeValue(schemas.dispatch, input)), remote);
  await expect(dispatch(wrong)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await expect(dispatch({ ...command, payloadHash: wrong.payloadHash })).rejects.toThrow();
  expect([...local.writes, ...distant.writes]).toEqual([]);
  const receipt = await git.dispatch(command);
  expect(receipt).toMatchObject({ state: "completed", owner: command.owner, payloadHash: command.payloadHash });
  const lookup = commandIdentity(wrong);
  if (lookup.tag !== "git.merge") throw new Error("Expected a Git merge lookup");
  await expect(phone.viewer.read("command.receipt", fields(encodeValue(schemas.lookup, lookup)), remote))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(await git.recover(command)).toEqual(receipt);
  expect([...local.writes, ...distant.writes]).toHaveLength(1);
});

it.each([false, true])("uses one verified phone merge operation for three methods and duplicate taps (routed %s)", async routed => {
  const { phone, owner, local, distant } = await graph();
  const git = phone.viewer.git(routed ? owner.id : undefined);
  const selected = routed ? distant : local;
  for (const method of ["squash", "merge", "rebase"] as const) {
    const offer = await git.preflight(mergeTarget);
    expect(offer.proposal.expected).toEqual({
      head: "a".repeat(40), base: "b".repeat(40), sourceBranch: "work", targetBranch: "main", queue: false,
    });
    const command = git.prepare(offer, method);
    const [answer, retry] = await Promise.all([git.dispatch(command), git.dispatch(command)]);
    expect(answer.result).toMatchObject({ ok: true });
    expect(retry.result).toEqual(answer.result);
    expect((await git.recover(command)).result).toEqual(answer.result);
    expect(selected.writes.at(-1)).toEqual(["pr", "merge", mergeTarget.url, "--" + method, "--match-head-commit", "a".repeat(40)]);
  }
  expect(selected.writes).toHaveLength(3);
  expect((routed ? local : distant).refresh).not.toHaveBeenCalled();
});

it("does not infer merge rights from sending or Git read permission", async () => {
  expect(deviceScopes({ key: "a", send: true, permissions: ["merge"] })).toBe(15n);
  const { phone, owner, local, distant } = await graph(phoneGit);
  for (const remote of [undefined, owner.id]) {
    await expect(phone.viewer.git(remote).preflight(mergeTarget)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  }
  expect([local, distant].map(host => host.refresh.mock.calls.length)).toEqual([0, 0]);
});

it.each([false, true])("rejects stale proposals and refuses changes at the last forge read (routed %s)", async routed => {
  const { phone, owner, local, distant } = await graph();
  const git = phone.viewer.git(routed ? owner.id : undefined);
  const { state, writes } = routed ? distant : local;
  const original = state.pr;
  const deltas: Partial<typeof original>[] = [
    { checkState: "failing" }, { checksStillRunning: true }, { checksAllSkipped: true },
    { mergeProtectionBlocked: true }, { viewerCanMerge: false }, { allowedMergeMethods: ["merge"] },
    { headSha: "c".repeat(40) }, { baseSha: "e".repeat(40) },
    { headRefName: "other" }, { baseRefName: "release" }, { repo: "other" },
  ];
  for (const mutation of deltas) {
    const offer = await git.preflight(mergeTarget);
    const command = git.prepare(offer, "squash");
    state.pr = { ...original, ...mutation };
    expect((await git.dispatch(command)).result?.ok).toBe(false);
    state.pr = original;
    state.pause = async at => { if (at === "gate") state.pr = { ...original, ...mutation }; };
    expect((await git.dispatch(git.prepare(offer, "squash"))).result?.ok).toBe(false);
    state.pause = async () => {};
    state.pr = original;
  }
  expect(writes).toHaveLength(0);
});

it.each([false, true])("requires a current merge grant through final dispatch (routed %s)", async routed => {
  const { phone, owner, local, distant } = await graph();
  const git = phone.viewer.git(routed ? owner.id : undefined);
  const { state, writes } = routed ? distant : local;
  const offer = await git.preflight(mergeTarget);
  await expect(git.dispatch(git.prepare(offer, "merge", true))).rejects.toThrow();
  state.pause = async at => {
    if (at !== "gate") return;
    if (routed) owner.state.git = false;
    else {
      phone.pin.scopes = phoneGit;
      phone.session.refresh();
    }
  };
  await expect(git.dispatch(git.prepare(offer, "merge"))).rejects.toThrow();
  expect(writes).toHaveLength(0);
});

it.each([false, true])("keeps a lost forge answer uncertain on retry and lookup (routed %s)", async routed => {
  const { phone, owner, local, distant } = await graph();
  const git = phone.viewer.git(routed ? owner.id : undefined);
  const selected = routed ? distant : local;
  const request = git.prepare(await git.preflight(mergeTarget), "merge");
  selected.state.loseAnswer = true;
  const answer = await git.dispatch(request);
  expect(answer.state).toBe("uncertain");
  expect((await git.dispatch(request)).state).toBe("uncertain");
  expect((await git.recover(request)).state).toBe("uncertain");
  expect(selected.writes).toHaveLength(1);
});

it.each([false, true])("recovers a dropped encrypted answer after restarting the owner and gateway (routed %s)", async routed => {
  let withhold = false;
  const held = Promise.withResolvers<void>();
  const first = await graph(phoneMerge, 17, { transport: {
    deliver(direction, bytes, receive) {
      if (withhold && direction === "down") held.resolve();
      else queueMicrotask(() => receive(bytes));
    },
  } });
  const remote = routed ? first.owner.id : undefined;
  const selected = routed ? first.distant : first.local;
  const git = first.phone.viewer.git(remote);
  const command = git.prepare(await git.preflight(mergeTarget), "squash");
  selected.state.pause = async at => { if (at === "write") withhold = true; };
  const pending = git.dispatch(command).then(() => "delivered", () => "lost");
  await held.promise;
  first.phone.close();
  expect(await pending).toBe("lost");
  expect(selected.writes).toHaveLength(1);
  first.hop.close();
  first.reads.dispose();
  const machines = [first.gateway, first.owner];
  for (const node of machines) await node.stop();
  const second = await graph(phoneMerge, 17, { user: first.phone.user, saved: new Map(machines.map(node => [node.id, node.profile])) });
  expect(second.gateway.identity.key).toEqual(first.gateway.identity.key);
  expect(second.owner.identity.key).toEqual(first.owner.identity.key);
  const again = second.phone.viewer.git(remote);
  const recovered = await again.recover(command);
  expect(recovered.result?.ok).toBe(true);
  expect((await again.dispatch(command)).result).toEqual(recovered.result);
  await expect(again.recover({ ...command, typedInput: { ...command.typedInput, method: "rebase" } }))
    .rejects.toMatchObject({ code: E.ERR_PROTOCOL_VIOLATION });
  expect(second.distant.refresh).not.toHaveBeenCalled();
  expect(second.local.refresh).not.toHaveBeenCalled();
});

it("charges a single command journal lifecycle and no extra forge work or commits on recovery", async () => {
  const { owner, phone, distant, local } = await graph();
  const git = phone.viewer.git(owner.id);
  const original = distant.state.pr;
  for (const count of [4, 8, 16]) {
    distant.state.others = Array.from({ length: count }, (_, i) =>
      ({ ...original, number: i + 100, url: "https://github.com/fixture/git/pull/" + (i + 100) }));
    distant.refresh.mockClear();
    distant.merge.mockClear();
    const offer = await git.preflight(mergeTarget);
    const request = git.prepare(offer, "squash");
    const fresh = await measureSqliteWrites(() => git.dispatch(request));
    const repeated = await measureSqliteWrites(async () => {
      expect((await git.dispatch(request)).result?.ok).toBe(true);
      expect((await git.recover(request)).result?.ok).toBe(true);
    });
    expect(distant.refresh).toHaveBeenCalledTimes(3);
    expect(distant.merge).toHaveBeenCalledTimes(1);
    expect(local.refresh).not.toHaveBeenCalled();
    expect(repeated.writes.commits).toBe(0);
    expectSqliteWriteBudget({
      scenario: count === 4 ? "connect-git-merge-first" : "connect-git-merge",
      note: count === 4 ? "First guarded phone merge through a gateway" : "One guarded phone merge through a gateway",
      writes: fresh.writes,
    });
  }
  expect(distant.writes).toHaveLength(3);
});

it("binds GitLab to the current target tip and the current head pipeline, including after the MR read", async () => {
  const { phone, owner, distant } = await graph();
  const git = phone.viewer.git(owner.id);
  const url = "https://gitlab.com/fixture/git/-/merge_requests/7";
  const target = { ...mergeTarget, url };
  const sha = "a".repeat(40);
  const expected = "c".repeat(40);
  let branch = expected;
  let pipeline = sha;
  let moved = false;
  const writes: string[] = [];
  const project = "projects/fixture%2Fgit";
  const mr = project + "/merge_requests/7";
  const { state } = distant;
  state.pr = { ...state.pr, url, provider: "gitlab.com", baseRefName: "release/1", baseSha: "b".repeat(40) };
  state.gitlab = new GitLabPrFetcher({
    discover: async () => ({ selectedCommand: "/fixture/none", candidates: [] }),
    run: async (_command, args) => {
      const endpoint = args.at(-1);
      if (endpoint === project + "/repository/branches/release%2F1") {
        return JSON.stringify({ name: "release/1", commit: { id: branch } });
      }
      if (endpoint === project) return JSON.stringify({ merge_trains_enabled: false });
      if (endpoint === mr) {
        if (moved) branch = "d".repeat(40);
        return JSON.stringify({
          web_url: url, state: "opened", sha, target_branch: "release/1", source_branch: "work",
          head_pipeline: { status: "success", sha: pipeline }, user: { can_merge: true },
        });
      }
      if (endpoint !== mr + "/merge") throw Error("Unexpected GitLab invocation");
      writes.push(endpoint);
      return "HTTP/1.1 200 OK\r\n\r\n" + JSON.stringify({ state: "merged", web_url: url });
    },
  });
  setSharedGitLabPrFetcher(() => state.gitlab);
  onTestFinished(() => setSharedGitLabPrFetcher(undefined));
  const offer = await git.preflight(target);
  expect(offer.proposal.expected.base).toBe(expected);
  expect(offer.proposal.methods).not.toContain("rebase");
  const dispatch = async () => (await git.dispatch(git.prepare(offer, "squash"))).result?.ok;
  moved = true;
  expect(await dispatch()).toBe(false);
  moved = false;
  branch = expected;
  pipeline = "e".repeat(40);
  expect(await dispatch()).toBe(false);
  expect(writes).toHaveLength(0);
  pipeline = sha;
  expect(await dispatch()).toBe(true);
  expect(writes).toEqual([mr + "/merge"]);
});

async function workspace(routed: boolean, scopes = phoneGit, version = 17) {
  const { phone, gateway, owner, local, distant, reads } = await graph(scopes, version);
  const [selected, unrelated] = routed ? [owner, gateway] : [gateway, owner];
  const root = selected.profile.root;
  const path = join(root, "work");
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "empty-config"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  await runIsolatedGit(root, ["init", "--template=", "-b", "main", path]);
  const cmd = (...args: string[]) => runIsolatedGit(path, args);
  await cmd("config", "user.name", "Test owner");
  await cmd("config", "user.email", "owner@example.invalid");
  const edit = (text: string) => writeFileSync(join(path, "tracked"), text);
  edit("old\n");
  await cmd("add", "tracked");
  await cmd("commit", "-m", "old");
  edit("new\n");
  writeFileSync(join(path, "private"), "untracked secret");
  const state = (routed ? distant : local).state;
  const resolve = vi.fn(async () => ({ path, prs: [state.pr], morePulls: false }));
  const other = vi.fn();
  Object.assign(selected.registry, { readViewerWorkspace: resolve });
  Object.assign(unrelated.registry, { readViewerWorkspace: other });
  const git = phone.viewer.git(routed ? owner.id : undefined);
  const show = () => {
    const views: ViewerWorkspace[] = [];
    const errors: unknown[] = [];
    const watch = git.watch(mergeTarget.gitThread, new AbortController().signal, {
      apply(view) { views.push(view); },
      failed(error) { errors.push(error); },
    });
    onTestFinished(() => watch.close());
    return { views, errors, watch };
  };
  return { phone, git, gateway, reads, path, edit, cmd, selected, unrelated, local, distant, resolve, other, show };
}

it.each([false, true])("watches only the selected workspace with a read-only Git grant (routed %s)", async routed => {
  const { phone, git, path, edit, cmd, selected, unrelated, local, distant, resolve, other, show } = await workspace(routed);
  const { views, errors, watch } = show();
  const rendered = async (length: number) => vi.waitFor(() => {
    expect(errors).toEqual([]);
    expect(views).toHaveLength(length);
  }, { timeout: 3000, interval: 10 });
  await rendered(1);
  expect(views[0]).toMatchObject({
    branch: "main", staged: 0, unstaged: 1, untracked: 1, conflicts: 0, partial: false,
    pulls: [{ url: mergeTarget.url, number: 7, title: "Work" }], morePulls: false,
  });
  expect(JSON.stringify(views)).not.toContain(path);
  const thread = mergeTarget.gitThread;
  const diff = await git.diff(thread, views[0]!);
  expect(diff.patch).toContain("-old\n+new");
  expect(diff.patch).not.toContain("untracked secret");
  expect(diff.truncated).toBe(false);
  const count = resolve.mock.calls.length;
  edit("🐙".repeat(40000));
  await cmd("add", "tracked");
  unrelated.changedWorkspace(path);
  selected.changedWorkspace(path + "-elsewhere");
  for (let n = 0; n < 16; n++) selected.changedWorkspace(path);
  await rendered(2);
  expect(resolve.mock.calls.length - count).toBe(2);
  expect(views[1]).toMatchObject({ staged: 1, unstaged: 0 });
  await expect(git.diff(thread, views[0]!)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  const giant = await git.diff(thread, views[1]!);
  expect(giant.truncated).toBe(true);
  expect(giant.patch).toContain("🐙");
  expect(Buffer.byteLength(giant.patch)).toBeLessThanOrEqual(workspacePatchLimit);
  expect(giant.patch).not.toContain("\uFFFD");
  expect(views).toHaveLength(2);
  expect(other).not.toHaveBeenCalled();
  expect([local, distant].map(host => host.refresh.mock.calls.length)).toEqual([0, 0]);
  const beforeRevocation = resolve.mock.calls.length;
  phone.pin.scopes = 7n;
  phone.session.refresh();
  selected.changedWorkspace(path);
  await vi.waitFor(() => expect(errors).toHaveLength(1));
  selected.changedWorkspace(path);
  await expect(git.status(thread)).rejects.toThrow();
  await expect(git.diff(thread, views[1]!)).rejects.toThrow();
  expect(resolve).toHaveBeenCalledTimes(beforeRevocation);
  watch.close();
  expect(views).toHaveLength(2);
});

it("keeps one paired Git event in flight and drops its successor on revocation", async () => {
  const { phone, selected, path, show, resolve } = await workspace(false);
  const { views, errors } = show();
  await vi.waitFor(() => expect(views).toHaveLength(1));
  const reads = resolve.mock.calls.length;
  const pending = Promise.withResolvers<void>();
  const writes = vi.spyOn(phone.session, "sendStream").mockReturnValue(pending.promise);
  onTestFinished(() => { pending.resolve(); writes.mockRestore(); });
  // Publish in separate microtasks so the producer cannot coalesce them.
  selected.changedWorkspace(path);
  await Promise.resolve();
  expect(writes).toHaveBeenCalledTimes(1);
  selected.changedWorkspace(path);
  await Promise.resolve();
  expect(writes).toHaveBeenCalledTimes(1);
  phone.pin.scopes = 7n;
  phone.session.refresh();
  pending.resolve();
  await vi.waitFor(() => expect(errors).toHaveLength(1));
  expect(writes).toHaveBeenCalledTimes(1);
  expect(resolve).toHaveBeenCalledTimes(reads);
  expect(views).toHaveLength(1);
});

it("refuses an older hop before reading the workspace or admitting an interest", async () => {
  const { git, resolve } = await workspace(true, phoneGit, 16);
  await expect(git.status(mergeTarget.gitThread)).rejects.toThrow();
  expect(resolve).not.toHaveBeenCalled();
});

it.each([false, true])("converges through successive invalidations while status is running (routed %s)", async routed => {
  const { edit, path, selected, show } = await workspace(routed);
  const run = executable.runGitCommand;
  let scans = 0;
  const spy = vi.spyOn(executable, "runGitCommand").mockImplementation(async (...args) => {
    const result = await run(...args);
    if (args[1].includes("status") && ++scans <= 2) {
      edit(scans === 1 ? "intermediate\n" : "old\n");
      for (let i = 0; i < 8; i++) selected.changedWorkspace(path);
    }
    return result;
  });
  onTestFinished(() => spy.mockRestore());
  const { views, errors } = show();
  await vi.waitFor(() => expect({ errors, painted: views.map(row => row.unstaged), scans })
    .toEqual({ errors: [], painted: [0], scans: 3 }), { timeout: 2000, interval: 10 });
});

it.each([false, true])("cannot publish a patch invalidated before its final binding check (routed %s)", async routed => {
  const { git, edit, path, selected } = await workspace(routed);
  const { workspace: before } = await git.status(mergeTarget.gitThread);
  const run = executable.runGitCommand;
  const spy = vi.spyOn(executable, "runGitCommand").mockImplementation(async (...args) => {
    const result = await run(...args);
    if (args[1].includes("diff")) {
      // The status code is still .M. The patch bytes, however, have changed.
      edit("later\n");
      selected.changedWorkspace(path);
    }
    return result;
  });
  onTestFinished(() => spy.mockRestore());
  await expect(git.diff(mergeTarget.gitThread, before)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  spy.mockRestore();
  const current = await git.status(mergeTarget.gitThread);
  expect((await git.diff(mergeTarget.gitThread, current.workspace)).patch).toContain("+later");
});

it.each([
  [2, 2, 2, 2], [4, 2, 2, 2], [8, 2, 2, 2], [2, 4, 2, 2], [2, 8, 2, 2],
  [2, 2, 4, 2], [2, 2, 8, 2], [2, 2, 2, 4], [2, 2, 2, 8], [4, 4, 4, 4], [8, 8, 8, 8],
])("starts one concurrent Git scan per wave for %i viewers, %i other repos, %i branches and %i updates",
  async (viewers, repos, branches, bursts) => {
    const { phone, gateway, reads, cmd, selected, local, distant, path, resolve, other } = await workspace(true);
    const root = selected.profile.root;
    const others = Array.from({ length: repos }, (_, n) => join(root, "other-" + n));
    for (const repo of others) await runIsolatedGit(root, ["init", "--template=", "-b", "other", repo]);
    for (let n = 0; n < branches; n++) await cmd("branch", "extra-" + n);
    const phones = [phone];
    while (phones.length < viewers) {
      const peer = await connectPhone(gateway, reads, phoneGit);
      onTestFinished(() => peer.close());
      phones.push(peer);
    }
    // Hold the shared OS process until every authorized viewer has arrived.
    // This measures *overlap*, independent of how long any one machine takes.
    const run = executable.runGitCommand;
    let release = Promise.withResolvers<void>();
    const spy = vi.spyOn(executable, "runGitCommand").mockImplementation(async (...args) => {
      await release.promise;
      return run(...args);
    });
    onTestFinished(() => { release.resolve(); spy.mockRestore(); });
    const errors: unknown[] = [];
    const watchers = phones.map(peer => {
      let draws = 0;
      const watch = peer.viewer.git(selected.id).watch(mergeTarget.gitThread, new AbortController().signal, {
        apply() { draws++; },
        failed(reason) { errors.push(reason); },
      });
      onTestFinished(() => watch.close());
      return { watch, draws: () => draws };
    });
    const wave = async (index: number) => {
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes((2 * index - 1) * viewers), { interval: 5 });
      expect(spy).toHaveBeenCalledTimes(index);
      release.resolve();
      await vi.waitFor(() => {
        expect(errors).toEqual([]);
        expect(watchers.map(w => w.draws())).toEqual(Array(viewers).fill(index));
      }, { interval: 5 });
    };
    await wave(1);
    release = Promise.withResolvers<void>();
    for (let n = 0; n < bursts; n++) {
      for (const other of others) selected.changedWorkspace(other);
      selected.changedWorkspace(path);
    }
    await wave(2);
    for (const watcher of watchers) watcher.watch.close();
    selected.changedWorkspace(path);
    // An independent gateway round trip is a barrier after every SUB_CLOSE.
    for (const peer of phones) {
      await peer.viewer.read("collection.read", tuple(1, tuple("gateway", "summary"), undefined, 50));
    }
    expect(resolve).toHaveBeenCalledTimes(4 * viewers);
    expect(spy.mock.calls.map(([cwd]) => cwd)).toEqual([path, path]);
    expect(watchers.map(w => w.draws())).toEqual(Array(viewers).fill(2));
    expect(other).not.toHaveBeenCalled();
    expect([local, distant].map(host => host.refresh.mock.calls.length)).toEqual([0, 0]);
  });

it("reads the selected checkout even with a different inherited Git directory", async () => {
  const { path, git, selected } = await workspace(false);
  const other = join(selected.profile.root, "other");
  await runIsolatedGit(selected.profile.root, ["init", "--template=", "-b", "other", other]);
  vi.stubEnv("GIT_DIR", join(other, ".git"));
  vi.stubEnv("GIT_WORK_TREE", other);
  expect(path).not.toBe(other);
  const { workspace: view } = await git.status(mergeTarget.gitThread);
  expect(view).toMatchObject({ branch: "main", unstaged: 1, untracked: 1 });
});

it.each([false, true])("retires the prior checkout when a selected thread moves (routed %s)", async routed => {
  const { path, resolve, selected, show } = await workspace(routed);
  const next = join(selected.profile.root, "next");
  await runIsolatedGit(selected.profile.root, ["init", "--template=", "-b", "replacement", next]);
  const { views, errors, watch } = show();
  const states = async (branches: string[]) => vi.waitFor(() => {
    expect(errors).toEqual([]);
    expect(views.map(row => row.branch)).toEqual(branches);
  }, { timeout: 2000, interval: 10 });
  await states(["main"]);
  resolve.mockResolvedValue({ path: next, prs: [], morePulls: false });
  selected.changedWorkspace(path);
  await states(["main", "replacement"]);
  expect(views[1]!.head).toBeUndefined();
  const count = resolve.mock.calls.length;
  selected.changedWorkspace(path);
  selected.changedWorkspace(next);
  await states(["main", "replacement", "replacement"]);
  expect(resolve.mock.calls.length - count).toBe(2);
  watch.close();
});

it("never asks either owner for a checkout without device Git read approval", async () => {
  const { phone, owner, gateway } = await graph(7n);
  const inspect = vi.fn();
  Object.assign(gateway.registry, { readViewerWorkspace: inspect });
  Object.assign(owner.registry, { readViewerWorkspace: inspect });
  for (const remote of [undefined, owner.id]) {
    const git = phone.viewer.git(remote);
    await expect(git.status(mergeTarget.gitThread)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  }
  expect(inspect).not.toHaveBeenCalled();
});
