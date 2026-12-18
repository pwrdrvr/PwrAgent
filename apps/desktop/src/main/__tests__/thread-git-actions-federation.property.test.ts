import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import {
  FEDERATION_BACKEND_CONTAINED_DECISIONS,
  FEDERATION_BACKEND_METHODS,
} from "@pwragent/federation/federation-backend-methods";
import { THREAD_GIT_ACTIONS_CAPABILITY } from "@pwragent/shared/contracts/thread-git-actions";
import {
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  FederationRemoteBackendClient,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { DEFAULT_CAPABILITIES } from "../federation/federation-runtime";
import {
  redactRemoteUrlCredentials,
  remoteThreadGitActionRefusal,
  routeThreadGitAction,
  serveThreadGitActionsForPeer,
  THREAD_GIT_ACTIONS_FORBIDDEN_MESSAGE,
  THREAD_GIT_ACTIONS_UNSUPPORTED_MESSAGE,
  type ThreadGitActionsOwner,
} from "../app-server/thread-git-actions-federation";

const GIT_METHODS = [
  FEDERATION_BACKEND_METHODS.switchThreadBranch,
  FEDERATION_BACKEND_METHODS.readThreadCommitPushPlan,
  FEDERATION_BACKEND_METHODS.draftThreadCommitMessage,
  FEDERATION_BACKEND_METHODS.commitAndPushThread,
];

const target = fc.oneof(
  fc.constant(undefined),
  fc.constant({ scope: "local" }),
  fc.record({ scope: fc.constant("remote"), instanceId: fc.constantFrom("peer-a", "peer-b", "", " ") }),
  fc.record({ scope: fc.constantFrom("remote", "elsewhere"), instanceId: fc.constantFrom(7, null, "peer-c") }),
  fc.constantFrom("peer-a", 3, null),
);
const request = fc.record({
  backend: fc.constantFrom("codex", "claude", "not-a-backend", 4, undefined),
  threadId: fc.constantFrom("t1", "t2", "", "  ", 9, undefined),
  federationTarget: target,
  branch: fc.constantFrom("main", "topic/x"),
  // A field an owner never reads: it must not cross.
  worktreePath: fc.constantFrom(undefined, "/elsewhere"),
}, { requiredKeys: [] });

/** The routing rule, written out independently of the implementation. */
function expectedRoute(value: Record<string, unknown>, fromFederationWindow: boolean): string {
  const validThread = (value.backend === "codex" || value.backend === "claude")
    && typeof value.threadId === "string" && value.threadId.trim() !== "";
  if (!validThread) return "refused:invalid";
  const t = value.federationTarget as { scope?: unknown; instanceId?: unknown } | undefined;
  if (t && typeof t === "object" && t.scope === "remote" && typeof t.instanceId === "string" && t.instanceId.trim()) {
    return `remote:${t.instanceId}`;
  }
  return fromFederationWindow ? "refused:no_checkout" : "local";
}

describe("thread Git actions over Federation", () => {
  it("runs a request on the instance that owns the thread, and nowhere else", () => {
    fc.assert(fc.property(request, fc.boolean(), (value, fromFederationWindow) => {
      const route = routeThreadGitAction(value, { fromFederationWindow });
      const summary = route.kind === "refused"
        ? `refused:${route.refusal.reason}`
        : route.kind === "remote" ? `remote:${route.target.instanceId}` : "local";
      expect(summary).toBe(expectedRoute(value, fromFederationWindow));
      // A federation window shows a peer's threads: nothing it sends runs here.
      if (fromFederationWindow) expect(route.kind).not.toBe("local");
      // Only the thread crosses: never a target, which would send it on again.
      if (route.kind !== "refused") {
        expect(Object.keys(route.thread).sort()).toEqual(["backend", "threadId"]);
      }
    }));
  });

  it("sends a federation window's request to the owner it names", () => {
    // Before Federation routing, every federation-window request was refused.
    expect(routeThreadGitAction(
      { backend: "codex", threadId: "t1", branch: "main", federationTarget: { scope: "remote", instanceId: "peer-a" } },
      { fromFederationWindow: true },
    )).toEqual({ kind: "remote", target: { scope: "remote", instanceId: "peer-a" }, thread: { backend: "codex", threadId: "t1" } });
  });

  it("serves a peer only the allowlisted fields, and never its push credentials", async () => {
    await fc.assert(fc.asyncProperty(
      fc.record({
        backend: fc.constant("codex"),
        threadId: fc.constant("t1"),
        branch: fc.constantFrom("main", 5),
        message: fc.constantFrom("feat: x", undefined),
        remote: fc.constantFrom("origin", undefined),
        federationTarget: fc.constant({ scope: "remote", instanceId: "peer-b" }),
        cwd: fc.constant("/elsewhere"),
      }, { requiredKeys: ["backend", "threadId"] }),
      async (value) => {
        const calls: Array<[string, object]> = [];
        const owner: ThreadGitActionsOwner = {
          switchThreadBranch: async (r) => { calls.push(["switch", r]); return { ok: true, branch: r.branch, switched: true }; },
          readThreadCommitPushPlan: async (r) => {
            calls.push(["plan", r]);
            return { ok: true, remotes: [
              { name: "origin", url: "https://x-access-token:secret@github.com/o/r.git", unpushedCommits: 1 },
              { name: "fork", url: "git@github.com:o/r.git", unpushedCommits: 0 },
            ], changedFiles: 0, conflictedFiles: 0 };
          },
          draftThreadCommitMessage: async (r) => { calls.push(["draft", r]); return { ok: true, message: "m" }; },
          commitAndPushThread: async (r) => { calls.push(["commit", r]); return { ok: true, branch: "b", remote: r.remote }; },
        };
        const served = serveThreadGitActionsForPeer(() => owner);
        const switched = await served.switchThreadBranch(value);
        const plan = await served.readThreadCommitPushPlan(value);
        await served.draftThreadCommitMessage(value);
        const committed = await served.commitAndPushThread(value);

        expect(switched.ok).toBe(typeof value.branch === "string");
        expect(committed.ok).toBe(typeof value.message === "string" && typeof value.remote === "string");
        for (const [, received] of calls) {
          expect(Object.keys(received).every((key) => ["backend", "threadId", "branch", "message", "remote"].includes(key))).toBe(true);
        }
        expect(JSON.stringify(plan)).not.toContain("secret");
        expect(JSON.stringify(plan)).not.toContain("x-access-token");
        expect(plan.ok && plan.remotes.map((remote) => remote.url))
          .toEqual(["https://github.com/o/r.git", "git@github.com:o/r.git"]);
      },
    ));
  });

  it("removes every credential from a push URL and keeps the rest", () => {
    // Disjoint alphabets: an SSH login is kept, so a password inside it would read as a leak.
    const login = fc.stringMatching(/^[a-z0-9_]{1,12}$/).map((value) => `login${value}`);
    const password = fc.stringMatching(/^[A-Z0-9]{1,12}$/).map((value) => `PW${value}`);
    fc.assert(fc.property(
      fc.constantFrom("https", "http", "ssh"),
      fc.option(login, { nil: undefined }),
      fc.option(password, { nil: undefined }),
      fc.constantFrom("github.com", "example.invalid:8443"),
      (scheme, user, password, host) => {
        const userinfo = user ? `${user}${password ? `:${password}` : ""}@` : "";
        const url = `${scheme}://${userinfo}${host}/o/r.git`;
        const redacted = redactRemoteUrlCredentials(url)!;
        if (password) expect(redacted).not.toContain(password);
        if (user && scheme !== "ssh") expect(redacted).not.toContain(user);
        expect(redacted).toContain(`${host}/o/r.git`);
        expect(redactRemoteUrlCredentials(redacted)).toBe(redacted);
      },
    ));
  });

  it.each([
    ["git@github.com:o/r.git", "git@github.com:o/r.git"],
    ["ssh://git@github.com/o/r.git", "ssh://git@github.com/o/r.git"],
    ["/srv/repos/r.git", "/srv/repos/r.git"],
    ["https://tok en@exa mple/r", undefined],
  ])("leaves %s as %s", (url, expected) => {
    expect(redactRemoteUrlCredentials(url)).toBe(expected);
  });

  it.each([
    [[], "unsupported", THREAD_GIT_ACTIONS_UNSUPPORTED_MESSAGE],
    [["turn_control"], "unsupported", THREAD_GIT_ACTIONS_UNSUPPORTED_MESSAGE],
    [[THREAD_GIT_ACTIONS_CAPABILITY], "forbidden", THREAD_GIT_ACTIONS_FORBIDDEN_MESSAGE],
    [[THREAD_GIT_ACTIONS_CAPABILITY, "turn_control"], undefined, undefined],
  ] as Array<[FederationCapability[], string | undefined, string | undefined]>)(
    "a viewer of an owner with %j refuses as %s",
    (capabilities, reason, message) => {
      const refusal = remoteThreadGitActionRefusal({ scope: "remote", instanceId: "peer" }, {
        remoteTargetSupportsCapability: (_target, capability) => capabilities.includes(capability),
      });
      expect(refusal && { reason: refusal.reason, message: refusal.message })
        .toEqual(reason ? { reason, message } : undefined);
    },
  );

  it("requires turn_control, is denied to a contained peer, and is advertised", () => {
    for (const method of GIT_METHODS) {
      expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[method]).toBe("turn_control");
      expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[method]).toBe("deny");
    }
    expect(DEFAULT_CAPABILITIES).toContain(THREAD_GIT_ACTIONS_CAPABILITY);
  });
});

describe("thread Git actions through the federation router", () => {
  function connect(params: {
    capabilities: FederationCapability[];
    contained?: boolean;
    backend: Partial<FederationBackendOperations>;
  }) {
    const router = new FederationRouter({
      localInstanceId: "owner",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      peerRole: () => (params.contained ? "contained" : "full"),
    });
    const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    router.registerConnection({ peerId: "viewer", capabilities: params.capabilities,
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    registerFederationBackendHandlers({ router, backend: params.backend as FederationBackendOperations });
    return new FederationRemoteBackendClient(rpc);
  }

  function owner(): ThreadGitActionsOwner & { calls: unknown[] } {
    const calls: unknown[] = [];
    return {
      calls,
      switchThreadBranch: vi.fn(async (r) => { calls.push(r); return { ok: true as const, branch: r.branch, switched: true }; }),
      readThreadCommitPushPlan: vi.fn(async (r) => {
        calls.push(r);
        return { ok: true as const, remotes: [{ name: "origin", url: "https://u:p@h.invalid/r", unpushedCommits: 1 }], changedFiles: 1, conflictedFiles: 0 };
      }),
      draftThreadCommitMessage: vi.fn(async (r) => { calls.push(r); return { ok: true as const, message: "feat: x" }; }),
      commitAndPushThread: vi.fn(async (r) => { calls.push(r); return { ok: true as const, branch: "topic", remote: r.remote, commit: "abc1234" }; }),
    };
  }

  it("runs a viewer's switch and Commit & push on the owner's own thread", async () => {
    const registry = owner();
    const client = connect({ capabilities: ["turn_control"], backend: serveThreadGitActionsForPeer(() => registry) });
    const thread = { backend: "codex" as const, threadId: "t1" };

    await expect(client.switchThreadBranch({ ...thread, branch: "topic" })).resolves.toEqual({ ok: true, branch: "topic", switched: true });
    await expect(client.readThreadCommitPushPlan(thread)).resolves.toMatchObject({ remotes: [{ url: "https://h.invalid/r" }] });
    await expect(client.draftThreadCommitMessage(thread)).resolves.toEqual({ ok: true, message: "feat: x" });
    await expect(client.commitAndPushThread({ ...thread, message: "feat: x", remote: "origin" }))
      .resolves.toMatchObject({ ok: true, commit: "abc1234" });
    expect(registry.calls).toEqual([
      { ...thread, branch: "topic" }, thread, thread, { ...thread, message: "feat: x", remote: "origin" },
    ]);
  });

  it.each([
    ["without turn_control", { capabilities: ["thread_detail"] as FederationCapability[] }, "forbidden"],
    ["from a contained peer", { capabilities: ["turn_control"] as FederationCapability[], contained: true }, "forbidden"],
  ])("refuses a viewer %s before the owner runs anything", async (_label, options, reason) => {
    const registry = owner();
    const client = connect({ ...options, backend: serveThreadGitActionsForPeer(() => registry) });
    await expect(client.commitAndPushThread({ backend: "codex", threadId: "t1", message: "m", remote: "origin" }))
      .resolves.toMatchObject({ ok: false, reason });
    expect(registry.calls).toEqual([]);
  });

  it("tells a viewer to update an owner that predates the actions", async () => {
    const client = connect({ capabilities: ["turn_control"], backend: {} });
    await expect(client.switchThreadBranch({ backend: "codex", threadId: "t1", branch: "main" }))
      .resolves.toEqual({ ok: false, reason: "unsupported", message: THREAD_GIT_ACTIONS_UNSUPPORTED_MESSAGE });
  });
});
