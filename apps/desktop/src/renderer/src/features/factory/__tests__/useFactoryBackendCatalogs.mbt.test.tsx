import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary, ListBackendsRequest, ListBackendsResponse } from "@pwragent/shared/contracts/backend";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../../lib/desktop-api";
import { createBackendSummariesRefreshEvent } from "../../../lib/useBackendSummaries";
import { chooseSelectOption } from "../../../test/select";
import type { FactoryRow } from "../factory-board";
import { backendCanStartReview, type FactoryBackendReviewCatalogs } from "../factory-pr-next-action";
import { FactoryPreparation, type PreparationItem } from "../FactoryPreparation";
import { useFactoryBackendCatalogs } from "../useFactoryBackendCatalogs";

type PeerId = "peer-a" | "peer-b";

function makeSummary(kind: AppServerBackendKind, startReview: boolean): BackendSummary {
  return {
    kind,
    label: kind,
    available: true,
    methods: [],
    executionModes: [],
    capabilities: {
      listThreads: true,
      createThread: true,
      resumeThread: true,
      renameThread: true,
      readThread: true,
      startTurn: true,
      startReview,
      interruptTurn: true,
      steerTurn: true,
      transcriptPagination: true,
      toolUse: true,
      approvalRequests: true,
      multiDirectoryThreads: true,
    },
  };
}

function makeRow(
  number: number,
  backend: AppServerBackendKind,
  remote?: { instanceId: string; connected: boolean },
): FactoryRow {
  const threadRef = remote
    ? `pwragent://thread/t-${number}?backend=${backend}&instanceId=${remote.instanceId}`
    : `pwragent://thread/t-${number}?backend=${backend}`;
  return {
    key: `github:repo-A:${number}`,
    title: `PR #${number}`,
    context: `#${number} · Pull request`,
    lane: "Waiting",
    reason: "Checks passed",
    pr: {
      number,
      title: `PR #${number}`,
      url: `https://github.com/northwind-labs/Aster/pull/${number}`,
      lifecycle: "open",
      draft: false,
      firstParty: true,
      revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
      activity: { checks: "passed" },
      localState: {
        agentRunning: false,
        snoozed: false,
        settled: false,
        threads: [{
          threadRef,
          running: false,
          snoozed: false,
          settled: false,
          ...(remote ? {
            instanceId: remote.instanceId,
            instanceLabel: remote.instanceId,
            peerStatus: remote.connected ? "connected" as const : "disconnected" as const,
          } : {}),
        }],
      },
    },
  };
}

type PeerBoardState = {
  "peer-a": "absent" | "codex_only" | "offline" | "one_kimi" | "three_non_codex";
  "peer-b": "absent" | "codex_only" | "offline" | "one_kimi" | "three_non_codex";
};

function rowsForBoardState(board: PeerBoardState): FactoryRow[] {
  const rows: FactoryRow[] = [makeRow(1, "claude")];
  let nextNum = 10;
  for (const peer of ["peer-a", "peer-b"] as const) {
    const mode = board[peer];
    if (mode === "codex_only") {
      rows.push(makeRow(nextNum++, "codex", { instanceId: peer, connected: true }));
    } else if (mode === "offline") {
      rows.push(makeRow(nextNum++, "acp:kimi", { instanceId: peer, connected: false }));
    } else if (mode === "one_kimi") {
      rows.push(makeRow(nextNum++, "acp:kimi", { instanceId: peer, connected: true }));
    } else if (mode === "three_non_codex") {
      rows.push(makeRow(nextNum++, "acp:kimi", { instanceId: peer, connected: true }));
      rows.push(makeRow(nextNum++, "claude", { instanceId: peer, connected: true }));
      rows.push(makeRow(nextNum++, "acp:antigravity", { instanceId: peer, connected: true }));
    }
  }
  return rows;
}

function isPeerActive(mode: PeerBoardState[PeerId]): boolean {
  return mode === "one_kimi" || mode === "three_non_codex";
}

type Command =
  | { kind: "board"; peer: PeerId; mode: PeerBoardState[PeerId] }
  | { kind: "rerender_same_owners" }
  | { kind: "set_local_id"; localInstanceId: string | undefined }
  | { kind: "agent_event"; peer: PeerId; relevant: boolean }
  | { kind: "refresh_event"; activeScopeOnly: boolean }
  | { kind: "focus" }
  | { kind: "complete"; pick: number; fetchedAt: number; claudeReview: boolean }
  | { kind: "fail"; pick: number };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant("board" as const),
    peer: fc.constantFrom<PeerId>("peer-a", "peer-b"),
    mode: fc.constantFrom<PeerBoardState[PeerId]>("absent", "codex_only", "offline", "one_kimi", "three_non_codex"),
  }),
  fc.constant({ kind: "rerender_same_owners" as const }),
  fc.record({
    kind: fc.constant("set_local_id" as const),
    localInstanceId: fc.constantFrom<string | undefined>(undefined, "local-mac", "peer-a"),
  }),
  fc.record({
    kind: fc.constant("agent_event" as const),
    peer: fc.constantFrom<PeerId>("peer-a", "peer-b"),
    relevant: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("refresh_event" as const),
    activeScopeOnly: fc.boolean(),
  }),
  fc.constant({ kind: "focus" as const }),
  fc.record({
    kind: fc.constant("complete" as const),
    pick: fc.nat(12),
    fetchedAt: fc.integer({ min: 1, max: 20 }),
    claudeReview: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("fail" as const),
    pick: fc.nat(12),
  }),
);

type PendingRead = {
  peer: PeerId;
  epoch: number;
  startedAtAcceptedSeq: number;
  deferred: PromiseWithResolvers<ListBackendsResponse>;
};

async function replayRemoteCatalogs(commands: readonly Command[]) {
  let board: PeerBoardState = { "peer-a": "absent", "peer-b": "absent" };
  let localInstanceId: string | undefined;
  let rows = rowsForBoardState(board);
  let focusListener: (() => void) | undefined;
  let agentEventListener: ((event: {
    backend: AppServerBackendKind;
    federationTarget?: { scope: "remote"; instanceId: string };
    notification: { method: string; params: Record<string, unknown> };
  }) => void) | undefined;

  const pending: PendingRead[] = [];
  const epochByPeer: Record<PeerId, number> = { "peer-a": 0, "peer-b": 0 };
  const acceptedSeqByPeer: Record<PeerId, number> = { "peer-a": 0, "peer-b": 0 };
  const modelByPeer: Record<PeerId, { fetchedAt: number; claudeReview: boolean } | undefined> = {
    "peer-a": undefined,
    "peer-b": undefined,
  };
  let remoteCalls = 0;

  const isRemoteActive = (peer: PeerId) => isPeerActive(board[peer]) && peer !== localInstanceId;

  const listBackends = vi.fn(async (request?: ListBackendsRequest): Promise<ListBackendsResponse> => {
    const target = request?.federationTarget;
    if (target?.scope === "remote") {
      const peer = target.instanceId as PeerId;
      remoteCalls += 1;
      const deferred = Promise.withResolvers<ListBackendsResponse>();
      pending.push({
        peer,
        epoch: epochByPeer[peer],
        startedAtAcceptedSeq: acceptedSeqByPeer[peer],
        deferred,
      });
      return await deferred.promise;
    }
    return { fetchedAt: 100, backends: [makeSummary("claude", true), makeSummary("acp:kimi", true)] };
  });

  const api = {
    listBackends,
    onWindowFocus: (listener: () => void) => {
      focusListener = listener;
      return () => {
        if (focusListener === listener) focusListener = undefined;
      };
    },
    onAgentEvent: (listener: typeof agentEventListener) => {
      agentEventListener = listener;
      return () => {
        if (agentEventListener === listener) agentEventListener = undefined;
      };
    },
  } as unknown as DesktopApi;

  const { result, rerender, unmount } = renderHook(
    (props: { rows: FactoryRow[]; localInstanceId?: string }) => useFactoryBackendCatalogs({
      api,
      enabled: true,
      rows: props.rows,
      localInstanceId: props.localInstanceId,
    }),
    { initialProps: { rows, localInstanceId } },
  );

  try {
    await act(async () => {});

    for (const [step, cmd] of commands.entries()) {
      const label = `step ${step + 1}: ${JSON.stringify(cmd)}`;
      const callsBefore = remoteCalls;

      if (cmd.kind === "board" || cmd.kind === "set_local_id") {
        const wasActive: Record<PeerId, boolean> = {
          "peer-a": isRemoteActive("peer-a"),
          "peer-b": isRemoteActive("peer-b"),
        };
        if (cmd.kind === "board") board = { ...board, [cmd.peer]: cmd.mode };
        else localInstanceId = cmd.localInstanceId;
        let expectedNewCalls = 0;
        for (const peer of ["peer-a", "peer-b"] as const) {
          const nowActive = isRemoteActive(peer);
          if (wasActive[peer] !== nowActive) {
            epochByPeer[peer] += 1;
            modelByPeer[peer] = undefined;
            if (nowActive) expectedNewCalls += 1;
          }
        }
        rows = rowsForBoardState(board);
        await act(async () => { rerender({ rows, localInstanceId }); });
        expect(remoteCalls - callsBefore, label).toBe(expectedNewCalls);
      } else if (cmd.kind === "rerender_same_owners") {
        rows = rowsForBoardState(board);
        await act(async () => { rerender({ rows, localInstanceId }); });
        expect(remoteCalls - callsBefore, label).toBe(0);
      } else if (cmd.kind === "agent_event") {
        await act(async () => {
          agentEventListener?.({
            backend: "claude",
            federationTarget: { scope: "remote", instanceId: cmd.peer },
            notification: {
              method: cmd.relevant ? "backend/acpRuntimeCapabilities/updated" : "thread/updated",
              params: {},
            },
          });
        });
        const expectedDelta = cmd.relevant && isRemoteActive(cmd.peer) ? 1 : 0;
        expect(remoteCalls - callsBefore, label).toBe(expectedDelta);
      } else if (cmd.kind === "refresh_event") {
        const activeCount = (["peer-a", "peer-b"] as const).filter(isRemoteActive).length;
        await act(async () => {
          window.dispatchEvent(createBackendSummariesRefreshEvent(cmd.activeScopeOnly ? { scope: "active" } : undefined));
        });
        expect(remoteCalls - callsBefore, label).toBe(cmd.activeScopeOnly ? 0 : activeCount);
      } else if (cmd.kind === "focus") {
        const activeCount = (["peer-a", "peer-b"] as const).filter(isRemoteActive).length;
        await act(async () => { focusListener?.(); });
        expect(remoteCalls - callsBefore, label).toBe(activeCount);
      } else if (pending.length > 0) {
        const [req] = pending.splice(cmd.pick % pending.length, 1);
        const peer = req!.peer;
        if (cmd.kind === "complete") {
          await act(async () => {
            req!.deferred.resolve({
              fetchedAt: cmd.fetchedAt,
              backends: [makeSummary("claude", cmd.claudeReview), makeSummary("acp:kimi", false)],
            });
          });
          if (isRemoteActive(peer) && req!.epoch === epochByPeer[peer]) {
            const prev = modelByPeer[peer];
            if (!prev || cmd.fetchedAt >= prev.fetchedAt) {
              acceptedSeqByPeer[peer] += 1;
              modelByPeer[peer] = { fetchedAt: cmd.fetchedAt, claudeReview: cmd.claudeReview };
            }
          }
        } else {
          await act(async () => {
            req!.deferred.reject(new Error(`Peer ${peer} error at step ${step}`));
          });
          if (
            isRemoteActive(peer)
            && req!.epoch === epochByPeer[peer]
            && req!.startedAtAcceptedSeq === acceptedSeqByPeer[peer]
          ) {
            modelByPeer[peer] = undefined;
          }
        }
      }

      for (const peer of ["peer-a", "peer-b"] as const) {
        const expectedClaude = peer === localInstanceId ? true : modelByPeer[peer]?.claudeReview === true;
        const expectedKimi = peer === localInstanceId ? true : false;
        const actualClaude = backendCanStartReview(
          { backend: "claude", federationTarget: { scope: "remote", instanceId: peer } },
          result.current,
        );
        const actualKimi = backendCanStartReview(
          { backend: "acp:kimi", federationTarget: { scope: "remote", instanceId: peer } },
          result.current,
        );
        expect({ step, peer, claude: actualClaude, kimi: actualKimi }, label).toEqual({
          step,
          peer,
          claude: expectedClaude,
          kimi: expectedKimi,
        });
      }
    }
  } finally {
    unmount();
  }
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useFactoryBackendCatalogs MBT and scaling regressions", () => {
  // Shrunk from MBT (seed 686448426): pre-fix `latestSeqRef` dropped a valid
  // response from an earlier refresh when a newer refresh was still in flight.
  it("accepts a valid overlapping remote response while another refresh is in flight", () => replayRemoteCatalogs([
    { kind: "board", peer: "peer-a", mode: "three_non_codex" },
    { kind: "focus" },
    { kind: "fail", pick: 0 },
    { kind: "agent_event", peer: "peer-a", relevant: true },
    { kind: "complete", pick: 0, fetchedAt: 1, claudeReview: true },
    { kind: "rerender_same_owners" },
  ]));

  // Pre-fix kept `appliedFetchedAtRef` after a failure cleared the catalog, so
  // a recovery read with a lower fetchedAt (peer restart or clock step-back)
  // was silently dropped forever.
  it("accepts a recovery read with a lower fetchedAt after a failed refresh clears the catalog", () => replayRemoteCatalogs([
    { kind: "board", peer: "peer-a", mode: "one_kimi" },
    { kind: "complete", pick: 0, fetchedAt: 20, claudeReview: true },
    { kind: "focus" },
    { kind: "fail", pick: 0 },
    { kind: "focus" },
    { kind: "complete", pick: 0, fetchedAt: 5, claudeReview: true },
  ]));

  // An older in-flight request failing after a newer response already landed
  // must keep the newer snapshot instead of clearing it.
  it("keeps a newer accepted snapshot when an older in-flight remote request fails", () => replayRemoteCatalogs([
    { kind: "board", peer: "peer-a", mode: "one_kimi" },
    { kind: "focus" },
    { kind: "complete", pick: 1, fetchedAt: 10, claudeReview: true },
    { kind: "fail", pick: 0 },
  ]));

  it("switches to the local catalog and ignores late remote replies when localInstanceId matches", () => replayRemoteCatalogs([
    { kind: "board", peer: "peer-a", mode: "one_kimi" },
    { kind: "set_local_id", localInstanceId: "peer-a" },
    { kind: "complete", pick: 0, fetchedAt: 10, claudeReview: false },
  ]));

  it("matches the remote capability oracle across interleaved updates, failures, and peer churn", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(commandArb, { minLength: 4, maxLength: 20, size: "max" }), replayRemoteCatalogs),
      { numRuns: 5 },
    );
  });

  // Scaling regression: pre-fix `backendCanStartReview` scanned `summaries.find`
  // per PR per render (20,000 reads at P=100, B=40, R=5). The WeakMap index
  // bounds reads to at most B across all PRs and renders.
  it("indexes backend summaries once per array so P PRs across R renders stay O(B)", () => {
    const B = 40;
    const P = 100;
    const R = 5;
    const raw: BackendSummary[] = Array.from({ length: B }, (_, i) =>
      makeSummary(`acp:agent-${i}`, i === B - 1),
    );
    let reads = 0;
    const summaries = new Proxy(raw, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) reads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const catalogs: FactoryBackendReviewCatalogs = { local: summaries };
    for (let renderIdx = 0; renderIdx < R; renderIdx += 1) {
      for (let prIdx = 0; prIdx < P; prIdx += 1) {
        expect(backendCanStartReview({ backend: `acp:agent-${B - 1}` }, catalogs)).toBe(true);
      }
    }
    expect(reads).toBeLessThanOrEqual(B);
  });

  // Scaling regression: IPC reads scale with distinct active remote peers (1 + P),
  // independent of total PR rows (R) and board re-renders (K).
  it("issues 1 + P listBackends IPC calls regardless of row count R and re-renders K", async () => {
    const P = 4;
    const R = 80;
    const K = 5;
    const listBackends = vi.fn(async (): Promise<ListBackendsResponse> => ({
      fetchedAt: 100,
      backends: [makeSummary("acp:kimi", false)],
    }));
    const api = { listBackends } as unknown as DesktopApi;
    const buildRows = () => Array.from({ length: R }, (_, i) =>
      makeRow(i + 1, "acp:kimi", { instanceId: `peer-${i % P}`, connected: true }),
    );
    const { rerender, unmount } = renderHook(
      (props: { rows: FactoryRow[] }) => useFactoryBackendCatalogs({ api, enabled: true, rows: props.rows }),
      { initialProps: { rows: buildRows() } },
    );
    try {
      await act(async () => {});
      for (let k = 0; k < K; k += 1) {
        await act(async () => { rerender({ rows: buildRows() }); });
      }
      expect(listBackends).toHaveBeenCalledTimes(1 + P);
    } finally {
      unmount();
    }
  });

  // Pre-fix `FactoryPreparation` computed `checked` without `!reason`, leaving
  // a disabled checkbox visually checked when switching from Codex to Kimi.
  it("unchecks a Prepare row when switching its thread option from Codex to an unsupported backend", () => {
    const item: PreparationItem = {
      key: "github:northwind-labs/aster#9",
      pr: { number: 9, url: "https://github.com/northwind-labs/Aster/pull/9", title: "Green PR" },
      target: { backend: "codex", threadId: "t-codex" },
      gates: {
        open: true,
        headOid: "a".repeat(40),
        ci: "passed",
        failingChecks: [],
        conflicting: false,
        review: "missing",
        inMergeQueue: false,
        readyToLand: false,
      },
      threadOptions: [
        { threadRef: "pwragent://thread/t-codex?backend=codex", label: "Codex thread", target: { backend: "codex", threadId: "t-codex" } },
        { threadRef: "pwragent://thread/t-kimi?backend=acp:kimi", label: "Kimi thread", target: { backend: "acp:kimi", threadId: "t-kimi" } },
      ],
    };
    const catalogs: FactoryBackendReviewCatalogs = { local: [makeSummary("acp:kimi", false)] };
    render(
      <FactoryPreparation
        items={[item]}
        submit={vi.fn(async () => ({ backend: "codex" as const, threadId: "t-codex", queueEntryId: "q1", queueStatus: "started" as const }))}
        startReview={vi.fn(async () => ({ backend: "codex" as const, threadId: "t-codex", reviewThreadId: "r1", turnId: "t1" }))}
        backendCatalogs={catalogs}
      />,
    );
    const checkbox = screen.getByRole("checkbox", { name: "#9 Green PR" });
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();

    chooseSelectOption(screen.getByLabelText("Thread for #9"), "Kimi thread");
    expect(checkbox).toBeDisabled();
    expect(checkbox).not.toBeChecked();
  });
});
