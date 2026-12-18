import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadArtifactRecord, TurnArtifactItem } from "@pwragent/shared/thread-artifacts";
import { TranscriptActivity } from "../TranscriptActivity";
import { TranscriptTurnArtifacts } from "../TranscriptTurnArtifacts";
import { buildLiveToolDetails, mergeActivityDetails } from "../live-transcript-activity";
import { buildTranscriptRenderItems } from "../transcript-render-items";
import { ThreadArtifactsSection } from "../context-panels/ThreadArtifactsSection";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("TranscriptTurnArtifacts", () => {
  it("renders updated, created, and opened rows, caps at 3, and opens Details on overflow", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const copyText = vi.fn(async () => {});
    const onOpenInDetails = vi.fn();

    const artifacts: TurnArtifactItem[] = [
      {
        key: "a1",
        url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
        title: "PwrGit",
        verb: "updated",
        version: "v49",
        pageName: "Upstream Tags After Moving On – UX Review",
      },
      {
        key: "a2",
        url: "https://claude.ai/artifact/q7Rk2x9LpM3nW8zB",
        title: "Sidebar Density Comparison",
        verb: "new",
      },
      {
        key: "a3",
        url: "https://claude.ai/artifact/Hd81xK9mQ2vR4tY",
        title: "Opened Reference",
      },
      {
        key: "a4",
        url: "https://claude.ai/artifact/FourthArtifactId",
        title: "Fourth Artifact",
        verb: "new",
      },
      {
        key: "a5",
        url: "https://claude.ai/artifact/FifthArtifactId",
        title: "Fifth Artifact",
        verb: "updated",
        version: "v2",
      },
    ];

    render(
      <TranscriptTurnArtifacts
        artifacts={artifacts}
        desktopApi={{ copyText }}
        onOpenInDetails={onOpenInDetails}
      />,
    );

    expect(screen.getByText("PwrGit")).toBeTruthy();
    expect(screen.getByText("Upstream Tags After Moving On – UX Review")).toBeTruthy();
    expect(screen.getByText("Sidebar Density Comparison")).toBeTruthy();
    expect(screen.getByText("claude.ai/artifact/q7Rk2…")).toBeTruthy();
    expect(screen.getByText("Opened Reference")).toBeTruthy();
    expect(screen.queryByText("Fourth Artifact")).toBeNull();
    expect(screen.queryByText("Fifth Artifact")).toBeNull();

    const openPwrGit = screen.getByRole("button", { name: "Open PwrGit" });
    fireEvent.click(openPwrGit);
    expect(openSpy).toHaveBeenCalledWith(
      "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
      "_blank",
      "noopener,noreferrer",
    );

    const copyBtn = screen.getByRole("button", { name: "Copy link for PwrGit" });
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith("https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk");
      expect(screen.getByRole("button", { name: "Copied link for PwrGit" })).toBeTruthy();
    });

    const moreBtn = screen.getByRole("button", { name: "2 more in Details" });
    fireEvent.click(moreBtn);
    expect(onOpenInDetails).toHaveBeenCalledTimes(1);
    expect(onOpenInDetails).toHaveBeenCalledWith("artifacts");
  });
});

describe("ThreadArtifactsSection", () => {
  it("renders nothing when empty", () => {
    const { container } = render(<ThreadArtifactsSection artifacts={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders published, read-only, and deleted rows with hover actions and no link on deleted", () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const copyText = vi.fn(async () => {});
    const onScrollToTurn = vi.fn();

    const artifacts: ThreadArtifactRecord[] = [
      {
        key: "a1",
        url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
        title: "PwrGit",
        state: "updated",
        version: "v49",
        touchedAt: Date.now(),
        lastTurnId: "turn-4",
        lastTurnTimeMs: 1_700_000_004_000,
      },
      {
        key: "a2",
        url: "https://claude.ai/artifact/read12345678",
        title: "PwrAgent UX Reviews",
        state: "read",
        touchedAt: Date.now() - 60_000,
        lastTurnId: "turn-2",
        lastTurnTimeMs: 1_700_000_002_000,
      },
      {
        key: "a3",
        title: "Draft Sidebar Notes",
        state: "deleted",
        touchedAt: Date.now() - 120_000,
        lastTurnId: "turn-3",
        lastTurnTimeMs: 1_700_000_003_000,
      },
    ];

    render(
      <ThreadArtifactsSection
        artifacts={artifacts}
        desktopApi={{ copyText }}
        onScrollToTurn={onScrollToTurn}
      />,
    );

    expect(screen.getByText("Artifacts")).toBeTruthy();
    expect(screen.getByText("3")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open PwrGit" }));
    expect(openSpy).toHaveBeenCalledWith(
      "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
      "_blank",
      "noopener,noreferrer",
    );

    fireEvent.click(screen.getByRole("button", { name: "Show PwrGit in transcript" }));
    expect(onScrollToTurn).toHaveBeenCalledWith("turn-4", 1_700_000_004_000);

    // Deleted row has no Open or Copy link button.
    expect(screen.queryByRole("button", { name: "Open Draft Sidebar Notes" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy link for Draft Sidebar Notes" })).toBeNull();
  });
});

describe("buildTranscriptRenderItems turn artifact card placement", () => {
  it("places the card after answer and trailing file diff, before usage, and survives collapsed detailsRef", () => {
    const entries: AppServerThreadEntry[] = [
      {
        type: "message",
        id: "u1",
        role: "user",
        text: "commit and push",
        createdAt: 1000,
        turn: { id: "turn-1", status: "completed", startedAt: 1000, completedAt: 2000 },
      },
      // Collapsed publish activity with detailsRef and empty inline details!
      {
        type: "activity",
        id: "act-1",
        summary: "Used 14 tools",
        createdAt: 1500,
        status: "completed",
        details: [],
        detailsRef: {
          backend: "claude",
          threadId: "thread-long",
          turnId: "turn-1",
          entryId: "act-1",
          revision: "rev-1",
        },
        artifacts: [{
          id: "483c1a30-1111-4222-8333-444444444444",
          url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
          title: "PwrGit",
          version: "v49",
          pageName: "Upstream Tags After Moving On – UX Review",
          change: "updated",
          touchedAt: 1500,
        }],
        turn: { id: "turn-1", status: "completed", startedAt: 1000, completedAt: 2000 },
      },
      {
        type: "message",
        id: "a1",
        role: "assistant",
        phase: "final",
        text: "Republished to the design canvas.",
        createdAt: 1800,
        turn: { id: "turn-1", status: "completed", startedAt: 1000, completedAt: 2000 },
      },
      {
        type: "activity",
        id: "diff-1",
        summary: "Edited 1 file",
        createdAt: 1900,
        status: "completed",
        details: [{
          id: "d1",
          kind: "write",
          label: "Edited a.ts",
          path: "/w/a.ts",
          fileDiff: { kind: "update", diff: "+a", additions: 1, removals: 0 },
          status: "completed",
        }],
        turn: { id: "turn-1", status: "completed", startedAt: 1000, completedAt: 2000 },
      },
      {
        type: "activity",
        id: "live-turn-usage-1",
        summary: "Turn usage: 41.2k in · 3.1k out",
        createdAt: 2000,
        status: "completed",
        details: [],
        turn: { id: "turn-1", status: "completed", startedAt: 1000, completedAt: 2000 },
      },
    ];

    const items = buildTranscriptRenderItems({ entries, backend: "claude" });
    const typesAndIds = items.map((item) =>
      item.type === "entry"
        ? `entry:${item.entry.id}`
        : item.type === "workPhaseGroup"
          ? `group:${item.id}`
          : `turnArtifacts:${item.turnId}`,
    );

    const answerIdx = typesAndIds.indexOf("entry:a1");
    const diffIdx = typesAndIds.indexOf("entry:diff-1");
    const cardIdx = typesAndIds.indexOf("turnArtifacts:turn-1");
    const usageIdx = typesAndIds.indexOf("entry:live-turn-usage-1");

    expect(answerIdx).toBeGreaterThan(-1);
    expect(diffIdx).toBeGreaterThan(answerIdx);
    expect(cardIdx).toBe(diffIdx + 1);
    expect(usageIdx).toBeGreaterThan(cardIdx);
  });

  it("omits the turn card while the turn is running, and shows it for a finished turn with no answer", () => {
    const runningEntries: AppServerThreadEntry[] = [
      {
        type: "activity",
        id: "act-running",
        summary: "Published Deck",
        createdAt: 1000,
        status: "completed",
        details: [],
        artifacts: [{
          url: "https://claude.ai/artifact/q7Rk2x9LpM3nW8zB",
          title: "Deck",
          change: "created",
        }],
        turn: { id: "turn-live", status: "in_progress", startedAt: 900 },
      },
    ];
    const liveItems = buildTranscriptRenderItems({
      entries: runningEntries,
      backend: "claude",
      activeTurnId: "turn-live",
    });
    expect(liveItems.some((item) => item.type === "turnArtifacts")).toBe(false);

    const finishedNoAnswerEntries: AppServerThreadEntry[] = [
      {
        ...runningEntries[0]!,
        turn: { id: "turn-live", status: "completed", startedAt: 900, completedAt: 1200 },
      },
    ];
    const finishedItems = buildTranscriptRenderItems({
      entries: finishedNoAnswerEntries,
      backend: "claude",
    });
    expect(finishedItems.at(-1)).toMatchObject({
      type: "turnArtifacts",
      turnId: "turn-live",
    });
  });
});

describe("TranscriptActivity artifact work row", () => {
  it("renders linked title, version, and page name for updated and read rows, and no link for deleted", () => {
    render(
      <TranscriptActivity
        expanded
        entry={{
          type: "activity",
          id: "tools-1",
          summary: "Used 3 tools",
          status: "completed",
          details: [
            {
              id: "d-read",
              kind: "read",
              label: "Read PwrAgent UX Reviews",
              url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
              status: "completed",
              artifact: {
                url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
                title: "PwrAgent UX Reviews",
                change: "read",
              },
            },
            {
              id: "d-upd",
              kind: "write",
              label: "Updated PwrGit · v49 · Upstream Tags After Moving On – UX Review",
              url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
              status: "completed",
              artifact: {
                url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
                title: "PwrGit",
                version: "v49",
                pageName: "Upstream Tags After Moving On – UX Review",
                change: "updated",
              },
            },
            {
              id: "d-del",
              kind: "write",
              label: "Deleted Draft Sidebar Notes",
              status: "completed",
              artifact: {
                url: "https://claude.ai/artifact/deleted123",
                title: "Draft Sidebar Notes",
                change: "deleted",
              },
            },
          ],
        }}
      />,
    );

    const readLink = screen.getByRole("link", { name: "PwrAgent UX Reviews" });
    expect(readLink.getAttribute("href")).toBe("https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk");

    const updLink = screen.getByRole("link", { name: "Updated PwrGit" });
    expect(updLink.getAttribute("href")).toBe("https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk");
    expect(screen.getByText("Upstream Tags After Moving On – UX Review")).toBeTruthy();

    expect(screen.getByText("Deleted Draft Sidebar Notes")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Draft Sidebar Notes/i })).toBeNull();
  });

  it("does not duplicate '· no changes' on untitled unchanged artifact publish work rows", () => {
    render(
      <TranscriptActivity
        expanded
        entry={{
          type: "activity",
          id: "tools-unchanged",
          summary: "Published an artifact · no changes",
          status: "completed",
          details: [
            {
              id: "d-unchanged",
              kind: "write",
              label: "Published an artifact · no changes",
              url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
              status: "completed",
              artifact: {
                url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
                change: "unchanged",
              },
            },
          ],
        }}
      />,
    );

    const link = screen.getByRole("link", { name: "Published an artifact" });
    expect(link.getAttribute("href")).toBe("https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk");
    expect(link.parentElement?.textContent).toBe("Published an artifact · no changes");
  });

  it("replaces started tool command detail on live artifact completion and retains operator output on touched actions", () => {
    const publishStarted = buildLiveToolDetails({
      id: "pub-1",
      type: "dynamicToolCall",
      tool: "Publishing PwrGit",
      status: "in_progress",
      arguments: { file_path: "/repo/compat.json" },
    }, undefined, "item/started");
    expect(publishStarted[0]?.command).toBeDefined();

    const publishCompleted = buildLiveToolDetails({
      id: "pub-1",
      type: "dynamicToolCall",
      tool: "Updated PwrGit · v49",
      status: "completed",
      artifactUrl: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
      artifact: {
        id: "483c1a30-1111-4222-8333-444444444444",
        url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
        title: "PwrGit",
        version: "v49",
        pageName: "Overview",
        change: "updated",
      },
    }, undefined, "item/completed");
    const mergedPublish = mergeActivityDetails(publishStarted, publishCompleted);
    expect(mergedPublish[0]?.command).toBeUndefined();
    expect(mergedPublish[0]?.artifact?.change).toBe("updated");

    const { unmount } = render(
      <TranscriptActivity
        expanded
        entry={{
          type: "activity",
          id: "live-pub",
          summary: "Used 1 tool",
          status: "completed",
          details: mergedPublish,
        }}
      />,
    );
    expect(screen.getByRole("link", { name: "Updated PwrGit" })).toBeTruthy();
    expect(screen.getByText("Overview")).toBeTruthy();
    unmount();

    const commentsStarted = buildLiveToolDetails({
      id: "comments-1",
      type: "dynamicToolCall",
      tool: "Reading artifact comments",
      status: "in_progress",
      arguments: { action: "comments", url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk" },
    }, undefined, "item/started");
    const commentsCompleted = buildLiveToolDetails({
      id: "comments-1",
      type: "dynamicToolCall",
      tool: "Read artifact comments",
      status: "completed",
      artifactUrl: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
      artifact: {
        url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
        change: "touched",
      },
      contentItems: [{ type: "inputText", text: "1. Looks good" }],
    }, undefined, "item/completed");
    const mergedComments = mergeActivityDetails(commentsStarted, commentsCompleted);
    expect(mergedComments[0]?.command?.output).toContain("1. Looks good");
    expect(mergedComments[0]?.artifact?.change).toBe("touched");
  });

  it("renders non-interactive overflow text when onOpenInDetails is not supplied", () => {
    render(
      <TranscriptTurnArtifacts
        artifacts={[
          { key: "1", url: "https://claude.ai/artifact/a", title: "A", verb: "new" },
          { key: "2", url: "https://claude.ai/artifact/b", title: "B", verb: "new" },
          { key: "3", url: "https://claude.ai/artifact/c", title: "C", verb: "new" },
          { key: "4", url: "https://claude.ai/artifact/d", title: "D", verb: "new" },
        ]}
      />,
    );
    expect(screen.getByText("1 more in Details")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "1 more in Details" })).toBeNull();
  });
});
