import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary, ListBackendsRequest, ListBackendsResponse } from "@pwragent/shared/contracts/backend";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { FactoryProjectProjection, FactoryProjectReadRequest } from "@pwragent/shared/factory-projection";
import { FactoryPreparation, preparationNextAction, type PreparationItem } from "../FactoryPreparation";
import { FactoryWindow } from "../FactoryWindow";

const projectKey = "directory:/example/aster";
const repo = { host: "github.com", owner: "northwind-labs", name: "Aster", id: "repo-A" } as const;
const headOid = "a".repeat(40);
const baseOid = "b".repeat(40);
const observedAt = 1_790_000_000_000;
const aster = {
  key: projectKey,
  label: "Aster",
  path: "/example/aster",
  origin: { owner: repo.owner, repository: repo.name },
};

function makeSummary(kind: AppServerBackendKind, startReview?: boolean): BackendSummary {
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
      ...(startReview === undefined ? {} : { startReview }),
      interruptTurn: true,
      steerTurn: true,
      transcriptPagination: true,
      toolUse: true,
      approvalRequests: true,
      multiDirectoryThreads: true,
    },
  };
}

function makeGreenPr(
  number: number,
  title: string,
  threadRef: string,
  remote?: { instanceId: string; instanceLabel: string },
): FactoryProjectProjection["pullRequests"][number] {
  return {
    number,
    title,
    url: `https://github.com/northwind-labs/Aster/pull/${number}`,
    lifecycle: "open",
    draft: false,
    firstParty: true,
    revision: { headOid, baseOid },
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
        title,
        ...(remote ? { instanceId: remote.instanceId, instanceLabel: remote.instanceLabel, peerStatus: "connected" as const } : {}),
      }],
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("FactoryWindow backend review capability sharing", () => {
  it("reads local and remote backend summaries once per instance, gates drawer and Prepare while loading, and shares results", async () => {
    const localDeferred = deferred<ListBackendsResponse>();
    const peerDeferred = deferred<ListBackendsResponse>();

    const projection: FactoryProjectProjection = {
      projectKey,
      repository: repo,
      authority: { source: "local_owner_github", observedAt },
      inventory: "observed",
      truncated: false,
      pullRequests: [
        makeGreenPr(1, "Codex PR", "pwragent://thread/t-codex?backend=codex"),
        makeGreenPr(2, "Kimi PR", "pwragent://thread/t-kimi?backend=acp:kimi"),
        makeGreenPr(3, "Claude PR", "pwragent://thread/t-claude?backend=claude"),
        makeGreenPr(4, "Remote Kimi PR", "pwragent://thread/t-remote-kimi?backend=acp:kimi&instanceId=peer-studio", {
          instanceId: "peer-studio",
          instanceLabel: "Mac Studio",
        }),
        makeGreenPr(5, "Remote Antigravity PR", "pwragent://thread/t-remote-agy?backend=acp:antigravity&instanceId=peer-studio", {
          instanceId: "peer-studio",
          instanceLabel: "Mac Studio",
        }),
      ],
    };

    const readFactoryProject = vi.fn(async (request: FactoryProjectReadRequest): Promise<FactoryProjectProjection> => {
      if (!request.selection) return projection;
      const pullRequest = projection.pullRequests.find((pr) => pr.number === request.selection?.number)!;
      return {
        ...projection,
        selected: {
          kind: "observed",
          evidence: {
            pullRequest,
            revision: { headOid, baseOid },
            revisionState: "current",
            ci: "passed",
            review: "absent",
            reviewCoverage: "complete",
            digest: "synthetic",
            candidate: { kind: "none" },
            receipts: [{ kind: "test", name: "unit", source: "github", status: "current" }],
          },
        },
      };
    });

    const listBackends = vi.fn((request: ListBackendsRequest) => {
      if (request.federationTarget?.scope === "remote") {
        return peerDeferred.promise;
      }
      return localDeferred.promise;
    });
    const startReview = vi.fn(async () => ({ backend: "codex" as const, threadId: "t-codex", reviewThreadId: "r1", turnId: "turn-1" }));
    const submitThreadReply = vi.fn(async () => ({ queueStatus: "started" as const }));

    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [aster],
      openFactoryThread: vi.fn(async () => {}),
      readFactoryProject,
      listBackends,
      startReview,
      submitThreadReply,
    });

    render(<FactoryWindow />);
    const projectOption = await screen.findByRole("option", { name: /^Aster\b/ });
    await act(async () => {
      fireEvent.click(projectOption);
    });
    await screen.findByRole("button", { name: /^Codex PR\b/ });

    // Wait for both local and remote peer summary reads to be issued once each.
    await waitFor(() => {
      expect(listBackends).toHaveBeenCalledTimes(2);
    });
    expect(listBackends).toHaveBeenCalledWith({ includeUnavailable: true });
    expect(listBackends).toHaveBeenCalledWith({
      includeUnavailable: true,
      federationTarget: { scope: "remote", instanceId: "peer-studio" },
    });

    // While loading: Codex offers Start managed review; Claude and Kimi show existing status with no review button.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Codex PR\b/ }));
    });
    expect(within(screen.getByRole("complementary")).getByRole("button", { name: "Start managed review" })).toBeVisible();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Claude PR\b/ }));
    });
    expect(within(screen.getByRole("complementary")).queryByRole("button", { name: "Start managed review" })).toBeNull();
    expect(within(screen.getByRole("complementary")).getByText("Start managed review from its thread")).toBeVisible();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Kimi PR\b/ }));
    });
    expect(within(screen.getByRole("complementary")).queryByRole("button", { name: "Start managed review" })).toBeNull();
    expect(within(screen.getByRole("complementary")).getByText("Start managed review from its thread")).toBeVisible();

    // Switching to Prepare while still loading issues no extra listBackends calls.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Prepare" }));
    });
    const prep = screen.getByRole("region", { name: "Prepare pull requests" });
    expect(within(prep).getByRole("checkbox", { name: "#1 Codex PR" })).toBeEnabled();
    expect(within(prep).getByRole("checkbox", { name: "#2 Kimi PR" })).toBeDisabled();
    expect(within(prep).getByRole("checkbox", { name: "#3 Claude PR" })).toBeDisabled();
    expect(within(prep).getByRole("checkbox", { name: "#4 Remote Kimi PR" })).toBeDisabled();
    expect(within(prep).getByRole("checkbox", { name: "#5 Remote Antigravity PR" })).toBeDisabled();
    expect(listBackends).toHaveBeenCalledTimes(2);

    // Resolve local and remote catalogs with distinct capabilities.
    await act(async () => {
      localDeferred.resolve({
        fetchedAt: 100,
        backends: [
          makeSummary("codex", true),
          makeSummary("claude", true),
          makeSummary("acp:kimi", false),
          makeSummary("acp:antigravity", false),
        ],
      });
      peerDeferred.resolve({
        fetchedAt: 100,
        backends: [
          makeSummary("acp:kimi", false),
          makeSummary("acp:antigravity", true),
        ],
      });
    });

    // Prepare panel shares the resolved capabilities: Codex, local Claude, and remote Antigravity are enabled;
    // local and remote Kimi stay disabled.
    await waitFor(() => {
      expect(within(prep).getByRole("checkbox", { name: "#3 Claude PR" })).toBeEnabled();
      expect(within(prep).getByRole("checkbox", { name: "#5 Remote Antigravity PR" })).toBeEnabled();
    });
    expect(within(prep).getByRole("checkbox", { name: "#1 Codex PR" })).toBeEnabled();
    expect(within(prep).getByRole("checkbox", { name: "#2 Kimi PR" })).toBeDisabled();
    expect(within(prep).getByRole("checkbox", { name: "#4 Remote Kimi PR" })).toBeDisabled();

    // Switching back to Board and opening drawers uses the shared summaries with zero extra IPC reads.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Board" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Claude PR\b/ }));
    });
    expect(within(screen.getByRole("complementary")).getByRole("button", { name: "Start managed review" })).toBeVisible();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Remote Antigravity PR\b/ }));
    });
    expect(within(screen.getByRole("complementary")).getByRole("button", { name: "Start managed review" })).toBeVisible();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Remote Kimi PR\b/ }));
    });
    expect(within(screen.getByRole("complementary")).queryByRole("button", { name: "Start managed review" })).toBeNull();
    expect(within(screen.getByRole("complementary")).getByText("Start managed review from its thread")).toBeVisible();

    // Still exactly 2 IPC reads total: 1 local + 1 for peer-studio (never per row or per render).
    expect(listBackends).toHaveBeenCalledTimes(2);
  });

  it("never falls back to local capabilities when a remote peer's listBackends fails", async () => {
    const projection: FactoryProjectProjection = {
      projectKey,
      repository: repo,
      authority: { source: "local_owner_github", observedAt },
      inventory: "observed",
      truncated: false,
      pullRequests: [
        makeGreenPr(4, "Remote Claude PR", "pwragent://thread/t-remote-claude?backend=claude&instanceId=peer-studio", {
          instanceId: "peer-studio",
          instanceLabel: "Mac Studio",
        }),
      ],
    };

    const listBackends = vi.fn(async (request: ListBackendsRequest): Promise<ListBackendsResponse> => {
      if (request.federationTarget?.scope === "remote") {
        throw new Error("Peer unreachable");
      }
      return {
        fetchedAt: 100,
        backends: [makeSummary("claude", true)],
      };
    });

    const readFactoryProject = vi.fn(async (request: FactoryProjectReadRequest): Promise<FactoryProjectProjection> => {
      if (!request.selection) return projection;
      const pullRequest = projection.pullRequests[0]!;
      return {
        ...projection,
        selected: {
          kind: "observed",
          evidence: {
            pullRequest,
            revision: { headOid, baseOid },
            revisionState: "current",
            ci: "passed",
            review: "absent",
            reviewCoverage: "complete",
            digest: "synthetic",
            candidate: { kind: "none" },
            receipts: [{ kind: "test", name: "unit", source: "github", status: "current" }],
          },
        },
      };
    });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [aster],
      openFactoryThread: vi.fn(async () => {}),
      readFactoryProject,
      listBackends,
      startReview: vi.fn(async () => ({ backend: "claude" as const, threadId: "t-remote-claude", reviewThreadId: "r1", turnId: "t1" })),
      submitThreadReply: vi.fn(async () => ({ queueStatus: "started" as const })),
    });

    render(<FactoryWindow />);
    const projectOption = await screen.findByRole("option", { name: /^Aster\b/ });
    await act(async () => {
      fireEvent.click(projectOption);
    });
    const card = await screen.findByRole("button", { name: /^Remote Claude PR\b/ });
    await waitFor(() => {
      expect(listBackends).toHaveBeenCalledTimes(2);
    });
    await act(async () => {
      fireEvent.click(card);
    });
    const drawer = within(screen.getByRole("complementary"));
    expect(drawer.queryByRole("button", { name: "Start managed review" })).toBeNull();
    expect(drawer.getByText("Start managed review from its thread")).toBeVisible();
  });

  it("gates preparationNextAction and FactoryPreparation thread switching by each target's backend capability", () => {
    const item: PreparationItem = {
      key: "github:northwind-labs/aster#9",
      pr: { number: 9, url: "https://github.com/northwind-labs/Aster/pull/9", title: "Green PR" },
      target: { backend: "acp:kimi", threadId: "t-kimi" },
      gates: {
        open: true,
        headOid,
        ci: "passed",
        failingChecks: [],
        conflicting: false,
        review: "missing",
        inMergeQueue: false,
        readyToLand: false,
      },
      threadOptions: [
        { threadRef: "pwragent://thread/t-kimi?backend=acp:kimi", label: "Kimi thread", target: { backend: "acp:kimi", threadId: "t-kimi" } },
        { threadRef: "pwragent://thread/t-codex?backend=codex", label: "Codex thread", target: { backend: "codex", threadId: "t-codex" } },
      ],
    };
    const catalogs = { local: [makeSummary("acp:kimi", false)] };
    expect(preparationNextAction(
      item,
      { target: { backend: "acp:kimi", threadId: "t-kimi" } },
      { canStartThread: false, canStartReview: true, backendCatalogs: catalogs },
    )).toEqual({ type: "status", status: "unavailable", label: "Start managed review from its thread" });
    expect(preparationNextAction(
      item,
      { target: { backend: "codex", threadId: "t-codex" } },
      { canStartThread: false, canStartReview: true, backendCatalogs: catalogs },
    )).toEqual({ type: "dispatch", action: "start_review", label: "Start managed review" });

    render(
      <FactoryPreparation
        items={[item]}
        submit={vi.fn(async () => ({
          backend: "codex" as const,
          threadId: "t-codex",
          queueEntryId: "q1",
          queueStatus: "started" as const,
        }))}
        startReview={vi.fn(async () => ({ backend: "codex" as const, threadId: "t-codex", reviewThreadId: "r1", turnId: "t1" }))}
        backendCatalogs={catalogs}
      />,
    );
    expect(screen.getByRole("checkbox", { name: "#9 Green PR" })).toBeDisabled();
    expect(screen.getByText("Start managed review from its thread")).toBeVisible();
  });
});
