import { generateKeyPairSync } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { Pwf3ProfileId, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { phoneGit, phoneMerge } from "@pwragent/shared/contracts/pwf3-phone";
import type { ReviewPage } from "@pwragent/shared/contracts/pwf3-registry";
import { pageUnifiedDiff } from "../pr-status/forge-pr-tool-shared";
import { Pwf3IdentityKeyStore } from "../federation/pwf3-identity-key-store";
import { connectPhone } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, topology } from "./helpers/connect-topology";
import { gitThread, mergeTarget, ownerGit } from "./helpers/phone-git";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

async function fixture(routed: boolean, lab: boolean, options: {
  version?: number; ownerGitVersion?: number; scopes?: bigint; pairingId?: string;
} = {}) {
  const { version = 21, ownerGitVersion, scopes = phoneGit, pairingId } = options;
  const { gateway, owners: [owner], reads } = await topology(gatewayId, [ownerIds[0]], undefined, undefined, undefined, true);
  gateway.grants.set(owner!.id, 7);
  owner!.grants.set(gateway.id, 7);
  gateway.state.git = owner!.state.git = true;
  if (ownerGitVersion !== undefined) {
    owner!.carrier.profiles = new Map(owner!.carrier.profiles).set(Pwf3ProfileId.WORKSPACE_GIT, ownerGitVersion);
  }
  const hop = await link(gateway, owner!, version);
  const paired = pairingId ? {
    id: pairingId, connectBridge: gateway.connectBridge,
    identity: Pwf3IdentityKeyStore.fromPem(pairingId,
      generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString()),
  } : gateway;
  const phone = await connectPhone(paired, reads, scopes, undefined, true, routed ? undefined : version);
  onTestFinished(() => { phone.close(); hop.close(); });
  const node = routed ? owner! : gateway;
  const git = phone.viewer.git(routed ? node.id : undefined);
  const { state, writes } = ownerGit(node.backend);
  const repository = { provider: lab ? "gitlab" : "github", host: lab ? "gitlab.com" : "github.com", owner: "fixture", repo: "git" };
  const url = lab ? "https://gitlab.com/fixture/git/-/merge_requests/7" : mergeTarget.url;
  state.pr = { ...state.pr, url, provider: repository.host, baseSha: lab ? undefined : state.pr.baseSha };
  const target = { owner: routed ? node.id : paired.id, thread: gitThread, url, head: state.pr.headSha!, sourceBranch: "work", targetBranch: "main",
    ...(!lab && { base: state.pr.baseSha! }) };
  const source = { ...gitThread, repository, source: "provider", fetchedAt: 123, number: 7 };
  const message = { author: "Pat", body: { text: "<b>plain</b>", truncated: false } };
  const live = { url, number: 7, head: { ref: "work", sha: target.head }, base: { ref: "main", sha: "b".repeat(40) } };
  const reply = vi.fn(async (op: string, args: Record<string, unknown>): Promise<unknown> => {
    expect(args.repository).toEqual(repository);
    if (op === "get_pull_request") return { ...source, pullRequest: live };
    await state.pause("refresh");
    if (op === "get_commit_checks") return { ...source, headSha: args.headSha, page: args.page, checks: [],
      statuses: [{ name: "Build", status: "completed", conclusion: "success" }], nextPage: args.page === 1 ? 2 : null };
    if (op === "list_issue_comments") return { ...source, page: args.page, comments: [message] };
    if (op === "list_pull_request_reviews") return { ...source, page: args.page, reviews: [{ ...message, state: "APPROVED" }] };
    if (op === "list_pull_request_review_threads") return { ...source, threads: [{ path: "src/a", line: 42, isResolved: !args.after, comments: [message] }],
      next: args.after ? null : { after: lab ? "2" : "opaque" } };
    if (op !== "get_pull_request_diff") throw Error("Unexpected forge operation");
    const diffSnapshot = "c".repeat(64);
    return { ...source, diff: args.startChar ? { startChar: 12000, endChar: 12002, diffSnapshot, text: "+a" }
      : { startChar: 0, endChar: 12000, diffSnapshot, text: " ".repeat(12000), next: { startChar: 12000, diffSnapshot } } };
  });
  Object.assign(node.registry, {
    inspectOwnedThread: async () => ({ thread: { id: gitThread.threadId, source: gitThread.backend,
      prs: state.attached ? [state.pr, ...state.others] : [] } }),
    readAttachedReview: ({ operation, args }: { operation: string; args: Record<string, unknown> }) => reply(operation, args),
  });
  const advertised = () => gateway.connectBridge.ownerVersion(phone.session, owner!.id);
  return { target, git, state, live, reply, phone, writes, source, hop, advertised };
}

it.each([false, true])("binds review pages to the paired host locally and to the selected owner remotely (routed %s)", async routed => {
  const pairingId = "00000000-0000-4000-8000-000000000099";
  const { git, target, phone, reply, writes } = await fixture(routed, false, { pairingId });
  const remote = routed ? ownerIds[0] : undefined;
  expect(phone.session.localId).toBe(pairingId);
  // Exercise owner admission independently of git.review's client-side identity check.
  for (const owner of [gatewayId, routed ? pairingId : ownerIds[0]]) {
    await expect(phone.viewer.operations(remote).read({
      tag: "git.review", selector: { target: { ...target, owner }, section: "checks" },
    })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  }
  expect(reply).not.toHaveBeenCalled();
  const first = await git.review({ target, section: "checks" });
  expect(first.target.owner).toBe(remote ?? pairingId);
  expect(first.next?.page).toBe(2);
  const next = await git.review({ target: first.target, section: "checks", cursor: first.next });
  expect(next.target).toEqual(first.target);
  expect(next.next).toBeUndefined();
  expect(reply).toHaveBeenCalledTimes(6);
  expect(writes).toHaveLength(0);
});

it.each([false, true])("pages the selected review with no cross-owner fallback or writes (GitLab routed %s)", async routed => {
  const { git, target, reply, state, writes, advertised } = await fixture(routed, routed);
  if (routed) expect(advertised()).toBe(21);
  for (const [i, section] of (["checks", "comments", "reviews", "discussion", "diff"] as const).entries()) {
    state.others = Array.from({ length: 4 << i }, () => ({ ...state.pr, number: 9 }));
    reply.mockClear();
    const first = await git.review({ target, section });
    expect(first.fetchedAt).toBe(123);
    expect(first.rows).toHaveLength(1);
    expect(reply).toHaveBeenCalledTimes(3);
    if (section === "comments" || section === "reviews") expect(first.rows[0]!.text).toBe("<b>plain</b>");
    else {
      expect(first.next?.page).toBe(2);
      const second = await git.review({ target: first.target, section, cursor: first.next });
      expect(second.next).toBeUndefined();
      expect(reply).toHaveBeenCalledTimes(6);
      if (section === "diff") expect(second.rows[0]!.text).toBe("+a");
      if (section === "checks") expect(first.rows).toEqual([{ label: "Build", text: "completed · success" }]);
      if (section === "discussion") {
        expect(first.rows).toEqual([{ label: "src/a L42 · Resolved", text: "Pat · <b>plain</b>" }]);
        expect(second.rows).toEqual([{ label: "src/a L42 · Open", text: "Pat · <b>plain</b>" }]);
      }
    }
  }
  await expect(git.preflight({ gitThread, url: target.url })).rejects.toThrow();
  expect(writes).toHaveLength(0);
});

it.each([false, true])("uses live revisions when the attached status lags (routed %s)", async routed => {
  const { git, target, state, reply } = await fixture(routed, routed);
  state.pr = { ...state.pr, headSha: "c".repeat(40), baseSha: "e".repeat(40),
    headRefName: "old-source", baseRefName: "old-target" };
  const page = await git.review({ target, section: "checks" });
  expect(page.target).toEqual({ ...target, base: "b".repeat(40) });
  expect(reply).toHaveBeenCalledTimes(3);
});

it.each([false, true])("drops stale, detached and revoked pages, including in flight (routed %s)", async routed => {
  const { git, target, reply, state, live, phone } = await fixture(routed, false);
  const read = (change: Partial<ReviewPage["target"]> = {}) => git.review({ target: { ...target, ...change }, section: "comments" });
  for (const change of [{ owner: "another" }, { url: target.url + "/files" }, { url: target.url.replace("fixture", "elsewhere") }]) {
    await expect(read(change)).rejects.toThrow();
  }
  expect(reply).not.toHaveBeenCalled();
  for (const change of [{ head: "c".repeat(40) }, { base: "e".repeat(40) }, { targetBranch: "release" },
    { sourceBranch: "elsewhere" }]) {
    reply.mockClear();
    await expect(read(change)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
    expect(reply.mock.calls.map(([op]) => op)).toEqual(["get_pull_request"]);
  }
  state.pause = async () => { live.head.sha = "d".repeat(40); };
  await expect(read()).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  live.head.sha = target.head;
  state.pause = async () => { state.attached = false; };
  await expect(read()).rejects.toThrow();
  state.attached = true;
  state.pause = async () => { phone.pin.scopes = 7n; phone.session.refresh(); };
  await expect(read()).rejects.toThrow();
  reply.mockClear();
  await expect(read()).rejects.toThrow();
  expect(reply).not.toHaveBeenCalled();
});

it("rejects a live PR redirected to another repository on the same forge", async () => {
  const { git, target, live, reply } = await fixture(false, false);
  live.url = target.url.replace("fixture", "other");
  await expect(git.review({ target, section: "diff" })).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  expect(reply).toHaveBeenCalledTimes(1);
});

it("truncates review labels and comments at a Unicode boundary", async () => {
  const { git, target, reply, source, live } = await fixture(false, false);
  const label = "a".repeat(239), text = "b".repeat(1399);
  reply.mockImplementation(async op => op === "get_pull_request" ? { ...source, pullRequest: live }
    : { ...source, page: 1, comments: [{ author: label + "📌", body: { text: text + "📌" } }] });
  expect(await git.review({ target, section: "comments" })).toMatchObject({ rows: [{ label, text }], truncated: true });
});

it.each([false, true])("preserves every Unicode code point across adjacent diff page seams (routed %s)", async routed => {
  const { git, target, reply, source, live } = await fixture(routed, routed);
  const raw = "a".repeat(11999) + "📌" + "b".repeat(11997) + "📌end";
  reply.mockImplementation(async (op, args) => op === "get_pull_request" ? { ...source, pullRequest: live }
    : { ...source, ...pageUnifiedDiff(raw, { number: 7, ...args }) });
  const first = await git.review({ target, section: "diff" });
  expect(first.next).toMatchObject({ page: 2, start: 11999 });
  const second = await git.review({ target: first.target, section: "diff", cursor: first.next });
  expect(second.next).toMatchObject({ page: 3, start: 23998 });
  const last = await git.review({ target: second.target, section: "diff", cursor: second.next });
  expect(last.next).toBeUndefined();
  expect([first, second, last].map(p => p.rows[0]!.text).join("")).toBe(raw);
  expect(reply).toHaveBeenCalledTimes(9);
});

it("pages the complete GitLab approval list returned by the owner", async () => {
  const { git, target, reply, source, live } = await fixture(true, true);
  const reviews = Array.from({ length: 17 }, (_, index) => ({ author: "user" + index, state: "APPROVED" }));
  reply.mockImplementation(async op => op === "get_pull_request" ? { ...source, pullRequest: live }
    : { ...source, page: 1, nextPage: null, reviews });
  let page = await git.review({ target, section: "reviews" });
  const labels = page.rows.map(row => row.label);
  for (const n of [2, 3]) {
    expect(page.next?.page).toBe(n);
    page = await git.review({ target: page.target, section: "reviews", cursor: page.next });
    labels.push(...page.rows.map(row => row.label));
  }
  expect(page.next).toBeUndefined();
  expect(labels).toEqual(reviews.map(row => row.author + " · APPROVED"));
});

it.each([false, true])("requires every provider identity field before reading content (routed %s)", async routed => {
  const { git, target, source, reply, live } = await fixture(routed, routed);
  const redirected = [
    { threadId: "other" }, { backend: "other" }, { source: "cache" },
    ...["host", "provider", "owner", "repo"].map(field => ({
      repository: { ...source.repository, [field]: "other" },
    })),
  ];
  for (const change of redirected) {
    reply.mockClear();
    reply.mockResolvedValueOnce({ ...source, ...change, pullRequest: live });
    await expect(git.review({ target, section: "comments" }), JSON.stringify(change))
      .rejects.toMatchObject({ code: E.ERR_CONFLICT });
    expect(reply.mock.calls.map(([op]) => op)).toEqual(["get_pull_request"]);
  }
});

it("rejects a changed cursor and a denied read without exposing diagnostics", async () => {
  const { git, target, reply } = await fixture(false, false);
  const comments = () => git.review({ target, section: "comments" });
  const { next } = await git.review({ target, section: "diff" });
  await expect(git.review({ target, section: "diff", cursor: { ...next!, snapshot: "f".repeat(64) } })).rejects.toThrow();
  await expect(git.review({ target, section: "diff", cursor: { ...next!, start: 1 } })).rejects.toThrow();
  await expect(git.review({ target, section: "comments", cursor: next })).rejects.toThrow();
  reply.mockRejectedValueOnce(new Error("private diagnostic"));
  await expect(comments()).rejects.toMatchObject({ code: E.ERR_BACKEND_UNAVAILABLE, message: expect.not.stringContaining("private diagnostic") });
});

it.each([
  [false, 18], [true, 18], [false, 19], [true, 19], [false, 20], [true, 20],
] as const)("never substitutes a general forge read on an older leg (routed %s, CONNECT %i)", async (routed, version) => {
  const { git, target, reply } = await fixture(routed, false, { version });
  await expect(git.review({ target, section: "checks" })).rejects.toThrow();
  expect(reply).not.toHaveBeenCalled();
});

it.each([[17, 2], [19, 3], [20, 3], [21, 2], [21, 3], [25, 3]])(
  "keeps ordinary merge and recovery on a CONNECT %i Git %i owner without attached review", async (version, gitVersion) => {
    const { git, target, reply, phone, hop, writes, advertised } = await fixture(true, false, {
      version, ownerGitVersion: gitVersion, scopes: phoneMerge,
    });
    expect([phone.viewer.connect, phone.viewer.gitVersion]).toEqual([26, 4]);
    expect(hop.client.profiles?.get(Pwf3ProfileId.CONNECT)).toBe(version);
    expect(hop.client.profiles?.get(Pwf3ProfileId.WORKSPACE_GIT)).toBe(gitVersion);
    await expect(git.review({ target, section: "checks" })).rejects.toThrow();
    expect(reply).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
    const proposal = await git.preflight(mergeTarget);
    const command = git.prepare(proposal, "squash");
    expect(command.typedInput).not.toHaveProperty("voiceCard");
    const result = await git.dispatch(command);
    expect(result.result).toMatchObject({ ok: true });
    expect((await git.recover(command)).result).toEqual(result.result);
    expect(writes).toHaveLength(1);
    expect(advertised()).toBe(Math.min(20, version));
  },
);
