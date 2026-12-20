import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type {
  NavigationQueryEntry,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationSelectedDetailResponse,
} from "@pwragent/shared/contracts/navigation";
import {
  applyNavigationPage,
  applyNavigationSelectedDetail,
  beginNavigationPageRead,
  canonicalizeNavigationSelectionKey,
  createNavigationPageState,
  failNavigationPageRead,
  navigationFallbackAnchor,
  navigationIdentityKey,
  navigationIdentityFromThreadKey,
  navigationPageErrorCopy,
  navigationSelectionAuthorizesComposer,
  navigationThreadSelectionKey,
  selectNavigationIdentity,
} from "../navigation-query-state";
import type { NavigationSelectionState } from "../navigation-query-state";

const request: NavigationQueryRequest = {
  protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" },
};
function page(patch: Partial<NavigationQueryPage> = {}): NavigationQueryPage {
  return {
    protocol: 2, queryKey: "inbox", generation: "generation", ownerEpoch: "epoch",
    countsRevision: "revision", counts: { total: 1000, active: 40, unread: 60, review: 20 },
    coverage: { state: "complete" }, entries: [], complete: false, nextCursor: "next",
    ...patch,
  };
}
function firstPage() {
  const state = beginNavigationPageRead(createNavigationPageState(request));
  return applyNavigationPage({ state, sequence: state.pendingSequence, page: page() });
}

describe("distinct navigation page state", () => {
  it("retains authoritative off-page counts without claiming the range is complete", () => {
    const state = firstPage();
    expect(state.page?.counts.total).toBe(1000);
    expect(state.page?.entries).toEqual([]);
    expect(state.page?.complete).toBe(false);
  });

  it("rejects mixed generations and mismatched cursors without mutating the old page", () => {
    const state = beginNavigationPageRead(firstPage());
    for (const patch of [{ generation: "other" }, { ownerEpoch: "restart" }, { countsRevision: "new" }]) {
      expect(() => applyNavigationPage({
        state, sequence: state.pendingSequence, cursor: "next",
        page: page({ ...patch, complete: true, nextCursor: undefined }),
      })).toThrow("loaded generation");
    }
    expect(state.page?.nextCursor).toBe("next");
    expect(() => applyNavigationPage({ state, sequence: state.pendingSequence, cursor: "older", page: page() }))
      .toThrow("loaded generation");
  });

  it("does not accept unchanged against a cold or partial baseline", () => {
    for (const state of [beginNavigationPageRead(createNavigationPageState(request)), firstPage()]) {
      expect(() => applyNavigationPage({
        state, sequence: state.pendingSequence, page: page({ unchanged: true, complete: true, nextCursor: undefined }),
      })).toThrow("complete matching baseline");
    }
  });

  it("ignores late page success and failure after a newer read", () => {
    const state = beginNavigationPageRead(firstPage());
    expect(applyNavigationPage({ state, sequence: 1, page: page({ generation: "old" }) })).toBe(state);
    expect(failNavigationPageRead(state, 1, new Error("old"))).toBe(state);
    const failed = failNavigationPageRead(state, state.pendingSequence, new Error("disconnected"));
    expect(failed.page).toBe(state.page);
    expect(failed.stale).toBe(true);
  });

  it("keeps exact selection independent of row omission and rejects foreign identity authority", () => {
    const ref = { backend: "codex" as const, threadId: "off-page", ownerInstanceId: "peer" };
    const selection = selectNavigationIdentity(undefined, ref);
    firstPage();
    expect(selection.ref).toBe(ref);
    expect(() => applyNavigationSelectedDetail({
      state: selection, sequence: selection.pendingSequence,
      detail: { protocol: 2, ref: { ...ref, ownerInstanceId: "foreign" }, revision: "detail", identity: "deleted", readiness: "ready" },
    })).toThrow("requested owner");
    const next = selectNavigationIdentity(selection, { ...ref, threadId: "next" });
    expect(applyNavigationSelectedDetail({
      state: next, sequence: selection.pendingSequence,
      detail: { protocol: 2, ref, revision: "detail", identity: "deleted", readiness: "ready" },
    })).toBe(next);
  });

  it("preserves exact owner routing when a native detail omits viewer presentation metadata", () => {
    const ref = { backend: "codex" as const, threadId: "same", ownerInstanceId: "peer" };
    const state = selectNavigationIdentity(undefined, ref);
    const detail = { protocol: 2 as const, ref, revision: "detail", readiness: "ready" as const, identity: "present" as const,
      thread: { id: "same", source: "codex" as const, title: "Thread", titleSource: "explicit" as const,
        linkedDirectories: [], inbox: { inInbox: false } } };
    const accepted = applyNavigationSelectedDetail({ state, sequence: state.pendingSequence, detail });
    expect(accepted.detail?.thread?.federation?.ref).toEqual({ backend: "codex", threadId: "same", target: { scope: "remote", instanceId: "peer" } });
    expect(() => applyNavigationSelectedDetail({ state, sequence: state.pendingSequence,
      detail: { ...detail, thread: { ...detail.thread, federation: { instanceLabel: "Other", ref: { backend: "codex", threadId: "same",
        target: { scope: "remote", instanceId: "foreign" } } } } } })).toThrow("another owner");
  });

  it("distinguishes owners even when backend and thread id collide", () => {
    const ref = { backend: "codex" as const, threadId: "same" };
    expect(navigationIdentityKey(ref)).not.toBe(navigationIdentityKey({ ...ref, ownerInstanceId: "peer" }));
  });
});


describe("durable selection identity", () => {
  it("resolves unloaded ACP identities and explicit owners without row membership", () => {
    expect(navigationIdentityFromThreadKey("remote:peer:acp:grok:id:with:colons")).toEqual({
      ownerInstanceId: "peer", backend: "acp:grok", threadId: "id:with:colons",
    });
    expect(navigationIdentityFromThreadKey("codex:thread", { scope: "remote", instanceId: "native-owner" })).toEqual({
      ownerInstanceId: "native-owner", backend: "codex", threadId: "thread",
    });
    expect(navigationIdentityFromThreadKey("local:codex:thread", { scope: "remote", instanceId: "other" })).toEqual({
      backend: "codex", threadId: "thread",
    });
    expect(navigationIdentityFromThreadKey("remote::codex:thread")).toBeUndefined();
    expect(navigationIdentityFromThreadKey("codex:")).toBeUndefined();
  });
});

it("retains only the acknowledged partial range and adopts its renewed generation", () => {
  const directory = { key: "directory", label: "Directory", counts: { total: 30, active: 0, unread: 0, review: 0 } };
  let state = beginNavigationPageRead(createNavigationPageState(request));
  state = applyNavigationPage({ state, sequence: state.pendingSequence,
    page: page({ directories: [directory] as NavigationQueryPage["directories"] }) });
  state = beginNavigationPageRead(state);
  const acknowledgment = page({ generation: "renewed", nextCursor: "renewed-next",
    rangeUnchanged: { start: 0, count: 1 }, directories: [] });
  const applied = applyNavigationPage({ state, sequence: state.pendingSequence, page: acknowledgment });
  expect(applied.page?.directories).toBe(state.page?.directories);
  expect(applied.page?.generation).toBe("renewed");
  expect(applied.page?.nextCursor).toBe("renewed-next");
  expect(applied.page?.complete).toBe(false);
  for (const patch of [{ countsRevision: "changed" }, { ownerEpoch: "restarted" }, { rangeUnchanged: { start: 0, count: 2 } }]) {
    expect(() => applyNavigationPage({ state, sequence: state.pendingSequence,
      page: { ...acknowledgment, ...patch } })).toThrow("matching retained range");
  }
});


it("retains disconnected child state through retries until a successful page arrives", () => {
  const previous = firstPage();
  const failed = failNavigationPageRead(previous, previous.pendingSequence,
    new Error("Error invoking remote method: Federation peer pwr_fixture is not connected."));
  const retry = beginNavigationPageRead(failed);
  expect(retry.error).toBe(failed.error);
  expect(retry.page).toBe(previous.page);
  const recovered = applyNavigationPage({ state: retry, sequence: retry.pendingSequence, page: page() });
  expect(recovered.error).toBeUndefined();
  expect(recovered.stale).toBe(false);
  const other = failNavigationPageRead(previous, previous.pendingSequence, new Error("Invalid query"));
  expect(other.error).toBe("Invalid query");
  expect(beginNavigationPageRead(other).error).toBeUndefined();
});

describe("composer authorization outlives revalidation", () => {
  const selected = { backend: "codex" as const, threadId: "selected" };
  function detailResponse(
    patch: Partial<NavigationSelectedDetailResponse> = {},
  ): NavigationSelectedDetailResponse {
    return {
      protocol: 2, ref: selected, revision: "r1", readiness: "ready", identity: "present",
      thread: {
        source: "codex", id: selected.threadId, title: "Selected", titleSource: "explicit",
        linkedDirectories: [], inbox: { inInbox: true }, threadStatus: "idle",
      },
      ...patch,
    };
  }
  function authorized(): NavigationSelectionState {
    const started = selectNavigationIdentity(undefined, selected);
    return applyNavigationSelectedDetail({
      state: started, sequence: started.pendingSequence, detail: detailResponse(),
    });
  }

  it("keeps the composer through a same-identity refresh and withdraws it exactly", () => {
    const ready = authorized();
    expect(ready.readiness).toBe("ready");
    expect(navigationSelectionAuthorizesComposer(ready)).toBe(true);

    // What `useNavigationSelectedDetail` publishes the moment an admitted event
    // fences the current read: `loading`, marked stale, detail retained. The
    // authorization is the completed read, so it must survive this.
    const revalidating: NavigationSelectionState = {
      ...selectNavigationIdentity(ready, selected), stale: true,
    };
    expect(revalidating.readiness).toBe("loading");
    expect(revalidating.detail).toBe(ready.detail);
    expect(navigationSelectionAuthorizesComposer(revalidating)).toBe(true);

    // A read that completed and failed does withdraw it, detail and all.
    expect(navigationSelectionAuthorizesComposer({
      ...revalidating, readiness: "failed", error: "Owner unreachable",
    })).toBe(false);

    // So does a thread that stopped being present.
    const archived = selectNavigationIdentity(ready, selected);
    expect(navigationSelectionAuthorizesComposer(applyNavigationSelectedDetail({
      state: archived, sequence: archived.pendingSequence,
      detail: detailResponse({ revision: "r2", identity: "archived", thread: undefined }),
    }))).toBe(false);
  });

  it("never authorizes before this identity's own exact read lands", () => {
    expect(navigationSelectionAuthorizesComposer(undefined)).toBe(false);
    expect(navigationSelectionAuthorizesComposer(selectNavigationIdentity(undefined, selected))).toBe(false);
    // Selecting a different thread drops the previous detail rather than
    // letting it authorize the newly selected thread's composer.
    const moved = selectNavigationIdentity(authorized(), { backend: "codex", threadId: "other" });
    expect(moved.detail).toBeUndefined();
    expect(navigationSelectionAuthorizesComposer(moved)).toBe(false);
  });
});

describe("missing navigation anchors", () => {
  const entry = (threadId: string, ownerInstanceId?: string): NavigationQueryEntry => ({
    row: { id: threadId, source: "codex", title: threadId, titleSource: "explicit",
      ref: { backend: "codex", threadId, ...(ownerInstanceId ? { ownerInstanceId } : {}) },
      rowRevision: "r", linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 0,
      nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" },
    placement: { kind: "root" }, orderKey: threadId,
  });
  const thread = (threadId: string, ownerInstanceId?: string) =>
    ({ kind: "thread" as const, ref: { backend: "codex" as const, threadId, ...(ownerInstanceId ? { ownerInstanceId } : {}) } });

  it("resumes a mid-list window at the nearest loaded survivor", () => {
    const loaded = page({ rangeStart: 20, entries: ["a", "b", "c"].map((id) => entry(id)) });
    expect(navigationFallbackAnchor(loaded, thread("a"))).toEqual(thread("b"));
    expect(navigationFallbackAnchor(loaded, thread("c"))).toEqual(thread("b"));
    // An off-page anchor, such as a revealed selection, keeps the window's first row.
    expect(navigationFallbackAnchor(loaded, thread("elsewhere"))).toEqual(thread("a"));
    // The same thread id from another owner is a different row.
    expect(navigationFallbackAnchor(loaded, thread("a", "peer"))).toEqual(thread("a"));
    expect(navigationFallbackAnchor(page({ rangeStart: 20, entries: [entry("a")] }), thread("a"))).toBeUndefined();
  });

  it("restarts a window that already begins at the top", () => {
    expect(navigationFallbackAnchor(page({ entries: [entry("a"), entry("b")] }), thread("a"))).toBeUndefined();
    expect(navigationFallbackAnchor(undefined, thread("a"))).toBeUndefined();
  });

  it("resumes directory windows by directory key", () => {
    const directory = (key: string) => ({ key, label: key, kind: "directory" as const,
      counts: { total: 0, active: 0, unread: 0, review: 0 }, pinnedRootCount: 0, unpinnedRootCount: 0, launchpadPresent: false });
    const loaded = page({ rangeStart: 5, directories: [directory("x"), directory("y")] });
    expect(navigationFallbackAnchor(loaded, { kind: "directory", key: "x" })).toEqual({ kind: "directory", key: "y" });
  });

  it("never shows the operator Electron's IPC wrapper or an owner error code", () => {
    const raw = "Error invoking remote method 'navigation:get-query-page': NavigationQueryError: [navigation_anchor_missing] "
      + "The visible navigation anchor is no longer in this query. Choose another item or restart this list explicitly.";
    expect(navigationPageErrorCopy(raw)).toBe("Couldn't load these threads.");
    expect(navigationPageErrorCopy("Navigation retained-page budget reached. Collapse a directory or change lens to release pages."))
      .toBe("Too many thread lists are open. Collapse a directory to load more.");
    expect(navigationPageErrorCopy("[navigation_busy] Navigation query exceeds the process retained-memory budget."))
      .toBe("Too many thread lists are open. Collapse a directory to load more.");
    expect(navigationPageErrorCopy("[navigation_busy] Attention metadata exceeds its retained budget."))
      .toBe("Too many thread lists are open. Collapse a directory to load more.");
    expect(navigationPageErrorCopy("Navigation query protocol 2 is required. Upgrade the owning instance."))
      .toBe("Update the other instance to see these threads.");
    expect(navigationPageErrorCopy("Studio does not support bounded navigation reads. Upgrade that peer before browsing its threads."))
      .toBe("Update the other instance to see these threads.");
    expect(navigationPageErrorCopy("[navigation_item_too_large] Navigation page exceeds its result budget."))
      .toBe("One thread entry is too large to load.");
  });

  it("says nothing when a peer is offline or nothing failed", () => {
    expect(navigationPageErrorCopy("Federation peer peer-1 is not connected.")).toBeUndefined();
    expect(navigationPageErrorCopy("Target federation peer is not connected.")).toBeUndefined();
    expect(navigationPageErrorCopy(undefined)).toBeUndefined();
  });
});

describe("canonicalizeNavigationSelectionKey", () => {
  it("is idempotent, agrees with navigationIdentityFromThreadKey, and preserves non-thread keys", () => {
    const backend = fc.constantFrom("codex", "claude", "acp:grok");
    const threadId = fc.stringMatching(/^[a-z0-9-]{1,12}$/);
    const instanceId = fc.constantFrom("pwr_m2_max", "pwr_studio");
    const windowTarget: fc.Arbitrary<FederationTarget | undefined> = fc.oneof(
      fc.constant(undefined),
      fc.constant({ scope: "local" as const }),
      instanceId.map((id) => ({ scope: "remote" as const, instanceId: id })),
    );
    const key = fc.oneof(
      fc.constant(undefined),
      fc.tuple(backend, threadId).map(([b, id]) => `${b}:${id}`),
      fc.tuple(backend, threadId).map(([b, id]) => `local:${b}:${id}`),
      fc.tuple(instanceId, backend, threadId).map(([inst, b, id]) => `remote:${inst}:${b}:${id}`),
      fc.constantFrom(
        "launchpad:directory:/repo",
        "federated-launchpad:pwr_m2_max",
        "starting-launchpad:op-1",
        "pending-thread-start:start-1",
      ),
    );

    fc.assert(
      fc.property(key, windowTarget, (raw, target) => {
        const canonical = canonicalizeNavigationSelectionKey(raw, target);
        // Idempotent across repeated canonicalization.
        expect(canonicalizeNavigationSelectionKey(canonical, target)).toBe(canonical);
        if (!raw) {
          expect(canonical).toBeUndefined();
          return;
        }
        const identity = navigationIdentityFromThreadKey(raw, target);
        if (identity) {
          const expected = target?.scope === "remote" && !identity.ownerInstanceId
            ? `local:${navigationThreadSelectionKey(identity)}`
            : navigationThreadSelectionKey(identity);
          expect(canonical).toBe(expected);
          // Re-parsing the canonical key yields the exact same identity.
          expect(navigationIdentityFromThreadKey(canonical!, target)).toEqual(identity);
        } else {
          expect(canonical).toBe(raw);
        }
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 50) },
    );
  });

  // Pinned fast-check counterexample: an explicit local key inside a remote
  // viewer must remain explicit rather than silently rebinding to the remote owner.
  it("preserves explicit local prefix under a remote window target", () => {
    const remote = { scope: "remote" as const, instanceId: "pwr_m2_max" };
    const canonical = canonicalizeNavigationSelectionKey("local:codex:0", remote);
    expect(canonical).toBe("local:codex:0");
    expect(canonicalizeNavigationSelectionKey(canonical, remote)).toBe("local:codex:0");
    expect(navigationIdentityFromThreadKey(canonical!, remote)).toEqual({
      backend: "codex",
      threadId: "0",
    });
  });
});
