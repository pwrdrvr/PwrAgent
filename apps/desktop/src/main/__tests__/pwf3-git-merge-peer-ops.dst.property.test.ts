import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { CommandReceiptStore } from "@pwragent/owner-core/pwf3-command-receipts";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { Pwf3GrantScope, Pwf3ProfileId, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import {
  desktopEntry,
  pullRequest,
  compatibleDesktopEntry,
  withPullRequestThreadsVersion,
} from "@pwragent/shared/contracts/pwf3-navigation-fields";
import { PeerRole, type Dispatch, type DomainRead } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { gitOperations } from "@pwragent/federation/pwf3-client/git";
import { mergeTarget, ownerGit } from "./helpers/phone-git";
import { decodeCbor } from "@pwragent/federation/pwf3/cbor";
import { canBypassPullRequestProtection } from "@pwragent/shared/pull-request-merge-offer";
import { prSummariesEqual } from "../app-server/thread-pull-request-summaries";
import { createDesktopDomainAdapter } from "../federation/pwf3-desktop-domain-adapter";
import { authorizeAdminRequest, desktopGatewayGrants } from "../federation/pwf3-desktop-engine";
import { GithubPrFetcher } from "../pr-status/github-pr-fetcher";
import { noteMergeQueueRepository } from "../pr-status/merge-queue-repositories";
import { mergeThreadPullRequest } from "../pr-status/thread-pull-request-merge";
import { mergeThreadPullRequestForPeer } from "../pr-status/thread-pull-request-merge-federation";
import {
  mergeFactoryPrSummary,
  sameFactoryPrSummary,
} from "../../renderer/src/features/factory/factory-pr-summary";
import {
  checkPeerApplicationWorkspace,
  readPeerApplications,
} from "../../renderer/src/lib/useDesktopApplications";
import { dstRunCount } from "./helpers/dst-kit";
import { network } from "./helpers/pwf3-desktop-network";

const ALL_ADMIN_CAPS: readonly FederationCapability[] = [
  "remote_window",
  "turn_control",
  "thread_navigation",
  "environment_actions",
  "pwrsnap_connection",
  "peer_roles_v1",
];

const unusedReceiptStore: CommandReceiptStore = {
  transaction: (run) => run(),
  read: () => undefined,
  readLegacy: () => undefined,
  writeLegacy: () => {},
  snapshot: () => ({ epoch: 0n, seq: 0n }),
  advance: () => ({ epoch: 0n, seq: 0n }),
  write: () => {},
  pruneExpired: () => undefined,
};

function makePr(overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    provider: "github.com",
    org: "pwrdrvr",
    repo: "PwrAgnt",
    number: 42,
    url: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
    title: "Test PR",
    state: "passing",
    checkState: "passing",
    lifecycleState: "open",
    reviewState: "ready_for_review",
    mergeState: "mergeable",
    headRefName: "feature", baseRefName: "main",
    headSha: "1111111111111111111111111111111111111111",
    baseSha: "2222222222222222222222222222222222222222",
    viewerCanMerge: true,
    allowedMergeMethods: ["squash", "merge", "rebase"],
    ...overrides,
  };
}

describe("PWF3 git-write, PR merge, and viewer desktop peer ops (MBT, DST, scaling)", () => {
  it("DST: PR merge preflight-to-dispatch interleavings never bypass protection or disallowed methods", async () => {
    const { backend, owner, viewer } = await network(false, false, undefined, undefined, undefined, false, true);
    for (const node of [owner, viewer]) node.caps.push("thread_git_actions_v1", "thread_pull_request_merge_v1");
    const thread = { backend: "codex", threadId: "t" } as const;
    const url = "https://github.com/pwrdrvr/PwrAgnt/pull/42";

    await fc.assert(fc.asyncProperty(
      fc.scheduler(),
      fc.constantFrom("squash" as const, "merge" as const, "rebase" as const),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom(
        "revoke_admin" as const,
        "narrow_method" as const,
        "move_head" as const,
        "form_stack" as const,
        "none" as const,
      ),
      async (
        scheduler,
        method,
        bypassChecks,
        initialBlocked,
        initialAdmin,
        initialQueued,
        initialStack,
        initialMethodAllowed,
        midFlightMutation,
      ) => {
        let livePr: PrSummary = makePr({
          allowedMergeMethods: initialMethodAllowed ? ["squash", "merge", "rebase"] : (method === "squash" ? ["merge"] : ["squash"]),
          ...(initialBlocked ? { mergeProtectionBlocked: true } : {}),
          viewerCanMergeAsAdmin: initialAdmin,
          ...(initialQueued ? { mergeQueue: { kind: "merge_queue", state: "not_queued" } } : {}),
          ...(initialStack ? { githubStack: { number: 7, position: 1, size: 2 } } : {}),
        });
        const submitted: { method: string; bypassChecks?: boolean; prAtSubmit: PrSummary }[] = [];

        Object.assign(owner.desktop.backend, {
          readThreadPullRequestMergeV1: async () => ({ fallback: "squash" }),
          refreshThreadPullRequests: async () => ({
            ...thread,
            provider: "github.com",
            prs: [{ ...livePr }],
            ghAvailable: true,
          }),
          mergeThreadPullRequestV1: (input: unknown, options: { expectedHeadSha?: string }) =>
            mergeThreadPullRequestForPeer(input, (owned) => mergeThreadPullRequest({
              readThreadPullRequestUrls: () => [url],
              readPreference: async () => ({}),
              defaultMethod: () => "squash",
              resolveCwd: async () => undefined,
              assertNotHeld: () => {},
              merge: async (params) => {
                submitted.push({
                  method: params.method,
                  bypassChecks: params.bypassChecks,
                  prAtSubmit: { ...livePr },
                });
                return { summary: `Merged #42 (${params.method})`, mergedUrl: url };
              },
              refresh: async () => undefined,
            }, owned, options)),
        });

        const mergePromise = scheduler.schedule(Promise.resolve(), "merge-call").then(() =>
          backend.mergeThreadPullRequestV1({
            ...thread,
            url,
            method,
            ...(bypassChecks ? { bypassChecks: true } : {}),
          }));

        let mutation: Promise<void> | undefined;
        if (midFlightMutation !== "none") {
          mutation = scheduler.schedule(Promise.resolve(), `mutate:${midFlightMutation}`).then(() => {
            if (midFlightMutation === "revoke_admin") {
              livePr = { ...livePr, viewerCanMergeAsAdmin: false };
            } else if (midFlightMutation === "narrow_method") {
              livePr = { ...livePr, allowedMergeMethods: method === "squash" ? ["merge"] : ["squash"] };
            } else if (midFlightMutation === "move_head") {
              livePr = { ...livePr, headSha: "9999999999999999999999999999999999999999" };
            } else if (midFlightMutation === "form_stack") {
              livePr = { ...livePr, githubStack: { number: 9, position: 2, size: 2 } };
            }
          });
        }

        // Each run replaces the same owner's fixture. A slow transport can
        // outlive a fixed number of event-loop turns and submit into the
        // next run while fast-check shrinks the failing schedule.
        const [mergeResult] = await scheduler.waitFor(Promise.all([mergePromise, mutation]));

        // Universal safety invariants across every schedule:
        for (const call of submitted) {
          expect(call.method).toBe(method);
          const wasQueueEnqueue = !call.bypassChecks
            && Boolean(call.prAtSubmit.mergeQueue && call.prAtSubmit.mergeQueue.state !== "merged_by_queue");
          if (!wasQueueEnqueue) {
            expect(call.prAtSubmit.allowedMergeMethods).toContain(method);
          }
          if (call.bypassChecks) {
            expect(call.prAtSubmit.viewerCanMergeAsAdmin).toBe(true);
            expect(call.prAtSubmit.githubStack).toBeUndefined();
          } else if (call.prAtSubmit.mergeProtectionBlocked) {
            expect(call.prAtSubmit.mergeQueue).toBeDefined();
          }
        }
        if (submitted.length === 0) {
          expect(mergeResult.ok).toBe(false);
        } else {
          expect(mergeResult.ok).toBe(true);
        }
      },
    ), {
      numRuns: dstRunCount(20),
      // A delayed rebase appeared in the next squash case on a queued PR.
      examples: [
        [fc.schedulerFor([2, 1]), "rebase", false, false, false, true, false, false, "revoke_admin"],
        [fc.schedulerFor([2, 1]), "squash", false, false, false, true, false, false, "revoke_admin"],
      ],
    });
  });

  it("named counterexample: remote merge-queue PR with mergeProtectionBlocked=true still enqueues without bypass", async () => {
    const { backend, owner, viewer } = await network(false, false, undefined, undefined, undefined, false, true);
    for (const node of [owner, viewer]) node.caps.push("thread_git_actions_v1", "thread_pull_request_merge_v1");
    const thread = { backend: "codex", threadId: "t" } as const;
    const url = "https://github.com/pwrdrvr/PwrAgnt/pull/42";
    const queuedPr = makePr({
      mergeProtectionBlocked: true,
      viewerCanMergeAsAdmin: false,
      mergeQueue: { kind: "merge_queue", state: "not_queued" },
    });
    const submit = vi.fn(async () => ({ summary: "Added #42 to the merge queue", queued: true as const }));
    Object.assign(owner.desktop.backend, {
      readThreadPullRequestMergeV1: async () => ({ fallback: "squash" }),
      refreshThreadPullRequests: async () => ({ ...thread, provider: "github.com", prs: [queuedPr], ghAvailable: true }),
      mergeThreadPullRequestV1: (input: unknown, options: { expectedHeadSha?: string }) =>
        mergeThreadPullRequestForPeer(input, (owned) => mergeThreadPullRequest({
          readThreadPullRequestUrls: () => [url],
          readPreference: async () => ({}),
          defaultMethod: () => "squash",
          resolveCwd: async () => undefined,
          assertNotHeld: () => {},
          merge: submit,
          refresh: async () => undefined,
        }, owned, options)),
    });

    expect(await backend.mergeThreadPullRequestV1({ ...thread, url, method: "squash" }))
      .toEqual({ ok: true, summary: "Added #42 to the merge queue", queued: true });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("named counterexample: remote merge-queue enqueue succeeds even when repository disables squash merges", async () => {
    const { backend, owner, viewer } = await network(false, false, undefined, undefined, undefined, false, true);
    for (const node of [owner, viewer]) node.caps.push("thread_git_actions_v1", "thread_pull_request_merge_v1");
    const thread = { backend: "codex", threadId: "t" } as const;
    const url = "https://github.com/pwrdrvr/PwrAgnt/pull/42";
    const mergeOnlyQueuedPr = makePr({
      allowedMergeMethods: ["merge"],
      mergeProtectionBlocked: true,
      viewerCanMergeAsAdmin: true,
      mergeQueue: { kind: "merge_queue", state: "not_queued" },
    });
    const submit = vi.fn(async () => ({ summary: "Added #42 to the merge queue", queued: true as const }));
    Object.assign(owner.desktop.backend, {
      readThreadPullRequestMergeV1: async () => ({ fallback: "squash" }),
      refreshThreadPullRequests: async () => ({
        ...thread,
        provider: "github.com",
        prs: [mergeOnlyQueuedPr],
        ghAvailable: true,
      }),
      mergeThreadPullRequestV1: (input: unknown, options: { expectedHeadSha?: string }) =>
        mergeThreadPullRequestForPeer(input, (owned) => mergeThreadPullRequest({
          readThreadPullRequestUrls: () => [url],
          readPreference: async () => ({}),
          defaultMethod: () => "squash",
          resolveCwd: async () => undefined,
          assertNotHeld: () => {},
          merge: submit,
          refresh: async () => undefined,
        }, owned, options)),
    });

    // Queue enqueue submits method "squash" even when repo only allows "merge"; preflight must admit it.
    expect(await backend.mergeThreadPullRequestV1({ ...thread, url, method: "squash" }))
      .toEqual({ ok: true, summary: "Added #42 to the merge queue", queued: true });
    expect(submit).toHaveBeenCalledTimes(1);

    // Explicit bypass on the same repo still enforces allowedMergeMethods.
    expect(await backend.mergeThreadPullRequestV1({ ...thread, url, method: "squash", bypassChecks: true }))
      .toMatchObject({ ok: false });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("named counterexample: THREADS_CORE <= v10 omits pullRequest keys 36-37 across wire encoding and live PWF3 responses", async () => {
    const prWithV11 = {
      provider: "github.com",
      number: 42,
      org: "pwrdrvr",
      repo: "PwrAgnt",
      state: "failing" as const,
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
      mergeProtectionBlocked: true,
      viewerCanMergeAsAdmin: true,
    };
    const v10Wire = withPullRequestThreadsVersion(10, () => encodeValue(pullRequest, prWithV11)) as Map<number, unknown>;
    expect(v10Wire.has(36)).toBe(false);
    expect(v10Wire.has(37)).toBe(false);
    const v11Wire = withPullRequestThreadsVersion(11, () => encodeValue(pullRequest, prWithV11)) as Map<number, unknown>;
    expect(v11Wire.get(36)).toBe(true);
    expect(v11Wire.get(37)).toBe(true);

    // Desktop entry CBOR downgrade strips keys 36-37 and is a no-op when absent.
    const makeEntry = (pr: typeof prWithV11 | Omit<typeof prWithV11, "mergeProtectionBlocked" | "viewerCanMergeAsAdmin">) => encodeValue(desktopEntry, {
      fields: {
        titleSource: "explicit",
        inbox: { inInbox: false },
        linkedDirectories: [],
        rowRevision: "rev-1",
        ordinaryChildCount: 0,
        nativeSubAgentGroupPresent: false,
        queueCount: 0,
        queueState: "ready",
        prs: [pr],
      },
      orderKey: "a",
    });
    const entryV11 = makeEntry(prWithV11);
    const row = decodeValue(desktopEntry, entryV11);
    const scheduledReturn = { at: 960_000, recurring: false, waiting: true };
    const timed = encodeValue(desktopEntry, { ...row, fields: { ...row.fields, scheduledReturn } });
    expect(decodeValue(desktopEntry, compatibleDesktopEntry(timed, 19)).fields.scheduledReturn).toEqual(scheduledReturn);
    expect(compatibleDesktopEntry(timed, 18)).toEqual(entryV11);
    const downgraded = compatibleDesktopEntry(entryV11, 10);
    expect(downgraded).not.toBe(entryV11);
    const decodedDowngraded = decodeValue(desktopEntry, downgraded);
    expect(decodedDowngraded.fields.prs?.[0]?.mergeProtectionBlocked).toBeUndefined();
    expect(decodedDowngraded.fields.prs?.[0]?.viewerCanMergeAsAdmin).toBeUndefined();
    const { mergeProtectionBlocked: _b, viewerCanMergeAsAdmin: _a, ...prWithoutV11 } = prWithV11;
    const entryV10 = makeEntry(prWithoutV11);
    expect(compatibleDesktopEntry(entryV10, 10)).toBe(entryV10);

    // Live PWF3 v10 link strips keys 36-37 on git.pullRequests wire replies while v11 preserves them.
    const framesV10: Uint8Array[] = [];
    const graphV10 = await network(false, false, undefined, (_rx, _tx, frame) => {
      if (frame.lane === 2 && frame.frameType === 2) framesV10.push(frame.payload);
    }, 10, false, true);
    const pr = makePr({ mergeProtectionBlocked: true, viewerCanMergeAsAdmin: true });
    Object.assign(graphV10.owner.desktop.backend, {
      refreshThreadPullRequests: async () => ({
        backend: "codex", threadId: "t", provider: "github.com",
        providerAvailable: true, ghAvailable: true, refreshStarted: true, prs: [pr],
      }),
    });
    expect(graphV10.first.server.profiles?.get(Pwf3ProfileId.THREADS_CORE)).toBe(10);
    const v10Res = await graphV10.backend.refreshThreadPullRequests({ backend: "codex", threadId: "t", provider: "github.com", trigger: "user" });
    expect(v10Res.prs[0]?.mergeProtectionBlocked).toBeUndefined();
    expect(v10Res.prs[0]?.viewerCanMergeAsAdmin).toBeUndefined();
    // Verify no CBOR map in the wire reply carries integer key 36 or 37.
    const hasV11PrKey = (value: unknown): boolean => {
      if (value instanceof Map) {
        if (value.get(1) === "github.com" && value.get(2) === 42 && (value.has(36) || value.has(37))) return true;
        for (const child of value.values()) if (hasV11PrKey(child)) return true;
      } else if (Array.isArray(value)) {
        for (const child of value) if (hasV11PrKey(child)) return true;
      }
      return false;
    };
    for (const payload of framesV10) {
      const decoded = decodeCbor(payload);
      expect(decoded.ok && hasV11PrKey(decoded.value)).toBe(false);
    }

    // Live PWF3 v11 link preserves mergeProtectionBlocked and viewerCanMergeAsAdmin.
    const graphV11 = await network(false, false, undefined, undefined, 11, false, true);
    Object.assign(graphV11.owner.desktop.backend, {
      refreshThreadPullRequests: async () => ({
        backend: "codex", threadId: "t", provider: "github.com",
        providerAvailable: true, ghAvailable: true, refreshStarted: true, prs: [pr],
      }),
    });
    const v11Res = await graphV11.backend.refreshThreadPullRequests({ backend: "codex", threadId: "t", provider: "github.com", trigger: "user" });
    expect(v11Res.prs[0]?.mergeProtectionBlocked).toBe(true);
    expect(v11Res.prs[0]?.viewerCanMergeAsAdmin).toBe(true);
  });

  it("named counterexample: explicit bypassChecks skips mergeThroughQueue on a merge-queue repo and runs gh pr merge --admin", async () => {
    noteMergeQueueRepository("github.com", "pwrdrvr", "bypass-queue-repo");
    const calls: string[][] = [];
    const fetcher = new GithubPrFetcher({
      discoverGhCommands: async () => ({ selectedCommand: "gh" }) as never,
      runGhCommand: async (_cmd, args) => {
        calls.push(args);
        return { stdout: "Merged pull request #42" };
      },
    });
    const result = await fetcher.mergePullRequest({
      pullRequest: "https://github.com/pwrdrvr/bypass-queue-repo/pull/42",
      method: "merge",
      expectedHeadSha: "1111111111111111111111111111111111111111",
      bypassChecks: true,
    });
    expect(result).toMatchObject({ mergedUrl: "https://github.com/pwrdrvr/bypass-queue-repo/pull/42" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([
      "pr", "merge", "https://github.com/pwrdrvr/bypass-queue-repo/pull/42",
      "--merge", "--admin", "--match-head-commit", "1111111111111111111111111111111111111111",
    ]);
  });

  it("MBT: authorizeAdminRequest and adapter match the exact scope/capability/namespace oracle for all 9 viewer admin ops", async () => {
    const viewerOps = [
      { kind: "read", req: { tag: "admin.capture", selector: { observation: true, viewer: true } } as DomainRead, mask: 3n, cap: "pwrsnap_connection" as const },
      { kind: "read", req: { tag: "admin.load", selector: { observation: true, viewer: true } } as DomainRead, mask: 1n, cap: "thread_navigation" as const },
      { kind: "read", req: { tag: "admin.applications", selector: { observation: true, viewer: true } } as DomainRead, mask: 3n, cap: "remote_window" as const },
      { kind: "read", req: { tag: "admin.workspace", selector: { dirId: "/repo", viewer: true } } as DomainRead, mask: 3n, cap: "remote_window" as const },
      { kind: "cmd", req: { tag: "admin.launch", target: { owner: "owner-1", viewer: true }, typedInput: { applicationId: "cursor", launch: { targetPath: "/repo" } } } as unknown as Dispatch, mask: 4n, cap: "remote_window" as const },
      { kind: "cmd", req: { tag: "admin.reloadMcp", target: { owner: "owner-1", viewer: true }, typedInput: { reloadThread: { backend: "codex", threadId: "t" } } } as unknown as Dispatch, mask: 4n, cap: "turn_control" as const },
      { kind: "cmd", req: { tag: "admin.icon", target: { owner: "owner-1", viewer: true }, typedInput: { icon: "ringed-planet", assignment: { instanceId: "owner-1", clear: false } } } as unknown as Dispatch, mask: 4n, cap: "thread_navigation" as const },
      { kind: "cmd", req: { tag: "admin.name", target: { owner: "owner-1", viewer: true }, typedInput: { shortName: "Lab", assignment: { instanceId: "owner-1", clear: false } } } as unknown as Dispatch, mask: 4n, cap: "thread_navigation" as const },
      { kind: "cmd", req: { tag: "admin.intake", target: { owner: "owner-1", viewer: true }, typedInput: { peerId: "owner-1", intake: { requestId: "r1", text: "hi" } } } as unknown as Dispatch, mask: 4n, cap: "environment_actions" as const },
      { kind: "cmd", req: { tag: "admin.intake", target: { owner: "owner-1", viewer: true }, typedInput: { peerId: "owner-1", intake: { requestId: "r2", text: "hi" }, resources: [{ kind: "blob", owner: "owner-1", id: "b1", digest: new Uint8Array(32), size: 4n, mime: "image/png" }] } } as unknown as Dispatch, mask: 4n | 512n, cap: "environment_actions" as const },
    ] as const;

    fc.assert(fc.property(
      fc.integer({ min: 0, max: viewerOps.length - 1 }),
      fc.bigInt({ min: 0n, max: 8191n }),
      fc.subarray([...ALL_ADMIN_CAPS]),
      fc.boolean(),
      fc.boolean(),
      (opIndex, grants, caps, delegated, allowPeerAdmin) => {
        const op = viewerOps[opIndex]!;
        const allowed = authorizeAdminRequest(
          op.req,
          { authenticatedOrigin: "viewer-1", grants, ...(delegated ? { callerNamespace: "phone" } : {}) },
          caps,
          "owner-1",
          () => allowPeerAdmin,
        );
        const expected = !delegated && (grants & op.mask) === op.mask && caps.includes(op.cap);
        expect(allowed).toBe(expected);
      },
    ), { numRuns: dstRunCount(80) });

    // Privileged admin tags never bypass SCOPE_PEER_ADMIN + allowPeerAdmin.
    const privileged = { tag: "admin.shutdown", target: { owner: "owner-1" }, typedInput: {} } as unknown as Dispatch;
    expect(authorizeAdminRequest(privileged, { authenticatedOrigin: "viewer-1", grants: 4095n }, [...ALL_ADMIN_CAPS], "owner-1", () => true)).toBe(false);
    expect(authorizeAdminRequest(privileged, { authenticatedOrigin: "viewer-1", grants: 8191n }, [...ALL_ADMIN_CAPS], "owner-1", () => false)).toBe(false);
    expect(authorizeAdminRequest(privileged, { authenticatedOrigin: "viewer-1", grants: 8191n }, [...ALL_ADMIN_CAPS], "owner-1", () => true)).toBe(true);

    // Mid-flight SCOPE_BLOB_WRITE revocation rejects admin.intake with resources inside the real domain adapter.
    let liveGrants = Pwf3GrantScope.SCOPE_THREAD_OPERATE | Pwf3GrantScope.SCOPE_BLOB_WRITE;
    const intake = vi.fn(async () => ({
      state: "completed" as const,
      outcome: "completed" as const,
      result: {
        revision: new Uint8Array(16),
        intakeResult: { status: "created" as const, requestId: "r2", backend: "codex" as const, threadId: "t-2" },
      },
    }));
    const adapter = createDesktopDomainAdapter({
      owner: "owner-1",
      store: unusedReceiptStore,
      capabilities: () => ["environment_actions"],
      authorize: (ctx, req, caps) => authorizeAdminRequest(req, ctx, caps, "owner-1", () => false),
      writes: { adminIntake: intake },
    });
    const baseCtx = {
      authenticatedOrigin: "viewer-1",
      role: PeerRole.client,
      grants: liveGrants,
      currentAccess: () => ({ grants: liveGrants, caps: ["environment_actions" as const] }),
    };
    liveGrants = Pwf3GrantScope.SCOPE_THREAD_OPERATE;
    await expect(adapter.dispatch({
      owner: "owner-1",
      requestId: "k-1",
      createdAtMs: BigInt(Date.now()),
      tag: "admin.intake",
      target: { owner: "owner-1", viewer: true },
      typedInput: {
        peerId: "owner-1",
        intake: { requestId: "r2", text: "with image" },
        resources: [{ kind: "blob", owner: "owner-1", id: "b1", digest: new Uint8Array(32), size: 4n, mime: "image/png" }],
      },
    } as unknown as Dispatch, baseCtx)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    expect(intake).not.toHaveBeenCalled();
  });

  it("named counterexample: revoking SCOPE_THREAD_OPERATE or turn_control denies viewer admin.reloadMcp", async () => {
    const { backend, owner, first } = await network(false);
    const reload = vi.fn(async () => ({ backend: "codex" as const, threadId: "foreign-thread", queued: true as const }));
    Object.assign(owner.desktop.backend, { reloadCodexMcpConfig: reload });

    owner.caps.splice(owner.caps.indexOf("turn_control"), 1);
    await expect(backend.reloadCodexMcpConfig({ backend: "codex", threadId: "foreign-thread" }))
      .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    owner.caps.push("turn_control");

    first.pin.scopes = first.server.receiveScopes & ~Pwf3GrantScope.SCOPE_THREAD_OPERATE;
    first.server.refresh();
    await expect(backend.reloadCodexMcpConfig({ backend: "codex", threadId: "foreign-thread" }))
      .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    expect(reload).not.toHaveBeenCalled();
  });

  it("MBT: desktopGatewayGrants mirrors migrated SCOPE_GIT_WRITE and SCOPE_FACTORY_OPERATE bidirectionally without privilege escalation", () => {
    fc.assert(fc.property(
      fc.bigInt({ min: 0n, max: 8191n }),
      fc.boolean(),
      (migrated, hasManage) => {
        const manage = hasManage ? Pwf3GrantScope.SCOPE_THREAD_MANAGE : 0n;
        const { pinScopes, requestScopes } = desktopGatewayGrants(migrated, manage);
        const expectedGitWrite = (migrated & Pwf3GrantScope.SCOPE_GIT_WRITE) !== 0n;
        const expectedFactory = (migrated & Pwf3GrantScope.SCOPE_FACTORY_OPERATE) !== 0n;
        expect((pinScopes & Pwf3GrantScope.SCOPE_GIT_WRITE) !== 0n).toBe(expectedGitWrite);
        expect((requestScopes & Pwf3GrantScope.SCOPE_GIT_WRITE) !== 0n).toBe(expectedGitWrite);
        expect((pinScopes & Pwf3GrantScope.SCOPE_FACTORY_OPERATE) !== 0n).toBe(expectedFactory);
        expect((requestScopes & Pwf3GrantScope.SCOPE_FACTORY_OPERATE) !== 0n).toBe(expectedFactory);
        // Never silently grants SCOPE_PEER_ADMIN.
        expect(pinScopes & Pwf3GrantScope.SCOPE_PEER_ADMIN).toBe(0n);
        expect(requestScopes & Pwf3GrantScope.SCOPE_PEER_ADMIN).toBe(0n);
      },
    ), { numRuns: dstRunCount(80) });
  });

  it("MBT: PrSummary mergeProtectionBlocked and viewerCanMergeAsAdmin preserve differential parity and clear stale blocks", () => {
    const triBool = fc.constantFrom<boolean | undefined>(undefined, false, true);
    fc.assert(fc.property(
      triBool,
      triBool,
      triBool,
      triBool,
      fc.boolean(),
      (baseBlocked, baseAdmin, liveBlocked, liveAdmin, liveNewer) => {
        const base = makePr({
          ...(baseBlocked !== undefined ? { mergeProtectionBlocked: baseBlocked } : {}),
          ...(baseAdmin !== undefined ? { viewerCanMergeAsAdmin: baseAdmin } : {}),
        });
        const live = makePr({
          ...(liveBlocked !== undefined ? { mergeProtectionBlocked: liveBlocked } : {}),
          ...(liveAdmin !== undefined ? { viewerCanMergeAsAdmin: liveAdmin } : {}),
        });
        expect(sameFactoryPrSummary(base, live)).toBe(prSummariesEqual([base], [live]));

        const merged = mergeFactoryPrSummary(base, live, {
          baseObservedAt: 100,
          liveObservedAt: liveNewer ? 200 : 50,
        });
        const winner = liveNewer ? live : base;
        expect(merged.mergeProtectionBlocked).toBe(winner.mergeProtectionBlocked);
        expect(merged.viewerCanMergeAsAdmin).toBe(winner.viewerCanMergeAsAdmin);
        expect(canBypassPullRequestProtection(merged)).toBe(
          winner.mergeProtectionBlocked === true && winner.viewerCanMergeAsAdmin === true,
        );
      },
    ), { numRuns: dstRunCount(80) });
  });

  it("scaling: mergeThreadPullRequestV1 stays O(1) refreshes across n=4, 8, 16 thread PRs and app reads coalesce", async () => {
    const { backend, owner, viewer } = await network(false, false, undefined, undefined, undefined, false, true);
    for (const node of [owner, viewer]) node.caps.push("thread_git_actions_v1", "thread_pull_request_merge_v1");
    const thread = { backend: "codex", threadId: "t" } as const;

    for (const n of [4, 8, 16]) {
      let refreshes = 0;
      const prs = Array.from({ length: n }, (_, index) => makePr({
        number: index + 1,
        url: `https://github.com/pwrdrvr/PwrAgnt/pull/${index + 1}`,
      }));
      const targetUrl = prs[n - 1]!.url;
      Object.assign(owner.desktop.backend, {
        readThreadPullRequestMergeV1: async () => ({ fallback: "squash" }),
        refreshThreadPullRequests: async () => {
          refreshes += 1;
          return { ...thread, provider: "github.com", prs, ghAvailable: true };
        },
        mergeThreadPullRequestV1: (input: unknown, options: { expectedHeadSha?: string }) =>
          mergeThreadPullRequestForPeer(input, (owned) => mergeThreadPullRequest({
            readThreadPullRequestUrls: () => prs.map((item) => item.url),
            readPreference: async () => ({}),
            defaultMethod: () => "squash",
            resolveCwd: async () => undefined,
            assertNotHeld: () => {},
            merge: async () => ({ summary: `Merged #${n}`, mergedUrl: targetUrl }),
            refresh: async () => undefined,
          }, owned, options)),
      });

      expect(await backend.mergeThreadPullRequestV1({ ...thread, url: targetUrl, method: "merge" }))
        .toEqual({ ok: true, summary: `Merged #${n}` });
      // Exactly 1 preflight refresh + 1 merge snapshot refresh regardless of n.
      expect(refreshes).toBe(2);
    }

    // Scaling probe for remote application discovery & workspace checks across n=4, 8, 16 callers.
    const originalWindow = globalThis.window;
    const timers: ReturnType<typeof setTimeout>[] = [];
    (globalThis as unknown as { window: { setTimeout: typeof setTimeout } }).window = {
      setTimeout: ((fn: () => void, ms?: number) => {
        const id = setTimeout(fn, ms);
        timers.push(id);
        return id;
      }) as typeof setTimeout,
    };
    try {
      for (const n of [4, 8, 16]) {
        let appReads = 0;
        let workspaceChecks = 0;
        const readApplications = async () => {
          appReads += 1;
          return {
            applications: {
              editors: [],
              terminals: [],
              preferredEditorId: { value: undefined, source: "default" as const },
              preferredTerminalId: { value: undefined, source: "default" as const },
            },
          };
        };
        const checkWorkspace = async () => {
          workspaceChecks += 1;
          await Promise.resolve();
          return true;
        };
        await Promise.all(Array.from({ length: n }, () => readPeerApplications(readApplications as never, "peer-a")));
        await Promise.all(Array.from({ length: n }, () => checkPeerApplicationWorkspace(checkWorkspace as never, "peer-a", "/repo/shared")));
        expect(appReads).toBe(1);
        expect(workspaceChecks).toBe(1);
      }
    } finally {
      for (const id of timers) clearTimeout(id);
      if (originalWindow === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        (globalThis as unknown as { window: typeof originalWindow }).window = originalWindow;
      }
    }
  });
});

it("shares guarded selections in both desktop directions and refuses queue changes before a write", async () => {
  const { viewer, owner, client, backend, legacy } = await network(false, false, undefined, undefined, undefined, false, true);
  for (const node of [owner, viewer]) node.caps.push("thread_pull_request_merge_v1");
  const thread = { backend: "codex", threadId: "t" } as const;
  const target = { ...mergeTarget, gitThread: thread };
  const hosts = [ownerGit(owner.desktop.backend, thread), ownerGit(viewer.desktop.backend, thread)];
  expect(await backend.mergeThreadPullRequestV1({ ...thread, url: target.url, method: "merge" })).toMatchObject({ ok: true });
  for (const [i, peer] of [client, owner.engine.client("viewer")!].entries()) {
    expect(peer.gitVersion()).toBe(4);
    const host = hosts[i]!;
    const git = gitOperations(peer, code => new Error(String(code)));
    for (const method of ["merge", "squash", "rebase"] as const) {
      const count = host.writes.length;
      const request = git.prepare(await git.preflight(target), method);
      const answer = await git.dispatch(request);
      expect(answer.result?.ok).toBe(true);
      expect((await git.recover(request)).result).toEqual(answer.result);
      expect((await git.dispatch(request)).result).toEqual(answer.result);
      expect(host.writes).toHaveLength(count + 1);
      expect(host.writes.at(-1)).toContain("--" + method);
    }
    const count = host.writes.length;
    // A queue proposal allows a method that the direct merge policy denies.
    // A gate reporting "queue disabled" must never convert it to a direct merge.
    host.state.pr = {
      ...host.state.pr, allowedMergeMethods: ["merge"], mergeProtectionBlocked: true,
      mergeQueue: { kind: "merge_queue", state: "not_queued" },
    };
    const offer = await git.preflight(target);
    expect(offer.proposal.expected.queue).toBe(true);
    expect((await git.dispatch(git.prepare(offer, "squash"))).result?.ok).toBe(false);
    expect(host.writes).toHaveLength(count);
  }
  expect(legacy).not.toHaveBeenCalled();
});

it("admits only the original selection before publication and never retries a published effect", async () => {
  const { viewer, owner, client } = await network(true, false, undefined, undefined, undefined, false, true);
  for (const node of [owner, viewer]) node.caps.push("thread_pull_request_merge_v1");
  const { state, writes } = ownerGit(owner.desktop.backend);
  const initial = state.pr;
  const git = gitOperations(client, code => new Error(String(code)));
  const races = ["head", "base", "detach", "hold", "check", "method", "retarget"] as const;
  const points = ["before", "refresh", "gate", "write", "settled"] as const;
  await fc.assert(fc.asyncProperty(
    fc.constantFrom(...races), fc.constantFrom(...points), fc.boolean(),
    async (race, at, loseAnswer) => {
      state.pr = { ...initial };
      state.attached = true;
      state.held = false;
      state.loseAnswer = loseAnswer;
      state.pause = async () => {};
      const request = git.prepare(await git.preflight(mergeTarget), "merge");
      function change() {
        switch (race) {
          case "head": state.pr.headSha = "d".repeat(40); break;
          case "base": state.pr.baseSha = "e".repeat(40); break;
          case "detach": state.attached = false; break;
          case "hold": state.held = true; break;
          case "check": state.pr.checkState = "failing"; break;
          case "method": state.pr.allowedMergeMethods = ["squash"]; break;
          case "retarget": state.pr.baseRefName = "release"; break;
        }
      }
      const before = writes.length;
      if (at === "before") change();
      state.pause = async stage => { if (stage === at) change(); };
      const answer = await git.dispatch(request);
      if (at === "settled") change();
      const published = at === "write" || at === "settled";
      const expected = published && loseAnswer ? "uncertain" : "completed";
      for (const receipt of [answer, await git.recover(request), await git.dispatch(request)]) {
        expect(receipt.state).toBe(expected);
        if (expected === "completed") expect(receipt.result?.ok).toBe(published);
      }
      expect(writes.length - before).toBe(Number(published));
    },
  ), { numRuns: dstRunCount(20) });
});
