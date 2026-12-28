import { expect, it, onTestFinished, vi } from "vitest";
import { measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { deviceScopes, phoneGit, phoneMerge } from "@pwragent/shared/contracts/pwf3-phone";
import { phoneIdentity, connectPhone, type PhoneTransport } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, topology } from "./helpers/connect-topology";
import { GitLabPrFetcher } from "../pr-status/gitlab-pr-fetcher";
import { setSharedGitLabPrFetcher } from "../pr-status/forge-thread-pull-request-merge";
import { mergeTarget, ownerGit } from "./helpers/phone-git";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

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
  const phone = await connectPhone(gateway, reads, scopes, options.user, true, undefined, options.transport);
  onTestFinished(() => { phone.close(); hop.close(); });
  return { ...t, owner: owner!, local, distant, hop, phone };
}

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
