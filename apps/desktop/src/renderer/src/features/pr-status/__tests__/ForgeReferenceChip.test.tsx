import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ForgeReferenceResolution,
  TranscriptForgeReferenceStatuses,
} from "@pwragent/shared/contracts/forge-references";
import type { TranscriptPullRequestStatuses } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { PullRequestLinkProvider } from "../../../lib/pull-request-links";
import { TranscriptForgeReferenceStore } from "../../../lib/transcript-forge-references";
import { ThreadMarkdown } from "../../thread-detail/ThreadMarkdown";

const issueUrl = "https://github.com/pwrdrvr/PwrSnap/issues/889";
const issueKey = "github.com/pwrdrvr/pwrsnap#889";

function harness() {
  let publishReferences!: (statuses: TranscriptForgeReferenceStatuses) => void;
  let publishPullRequests!: (statuses: TranscriptPullRequestStatuses) => void;
  const setReferences = vi.fn().mockResolvedValue({ statuses: [] });
  const setPullRequests = vi.fn().mockResolvedValue({ statuses: [] });
  const api = {
    setTranscriptForgeReferences: setReferences,
    onTranscriptForgeReferenceStatuses: (callback: typeof publishReferences) => {
      publishReferences = callback;
      return () => {};
    },
    setTranscriptPullRequests: setPullRequests,
    onTranscriptPullRequestStatuses: (callback: typeof publishPullRequests) => {
      publishPullRequests = callback;
      return () => {};
    },
  } as unknown as DesktopApi;
  vi.stubGlobal("pwragent", api);
  return {
    api,
    setReferences,
    setPullRequests,
    answer: (key: string, reference: ForgeReferenceResolution, fetchedAt = 100) =>
      act(() => publishReferences({ statuses: [{ key, reference, fetchedAt }] })),
    notPullRequest: (key: string) => act(() => publishPullRequests({ statuses: [], notPullRequests: [key] })),
  };
}

const identity = { forge: "github" as const, host: "github.com", owner: "pwrdrvr", repo: "PwrSnap" };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-12-13T12:00:00Z"));
  vi.stubGlobal("IntersectionObserver", undefined);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
});
afterEach(() => {
  cleanup();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("issue and stack chips in a transcript", () => {
  it("turns an issue link into a chip that reports its state and copies the authored URL", async () => {
    const h = harness();
    render(<ThreadMarkdown text={`Tracked in [#889](${issueUrl}).`} />);
    const chip = screen.getByRole("button", { name: "Open pwrdrvr/PwrSnap#889 (issue) in browser" });
    expect(chip).toHaveAttribute("data-pr-chip");
    expect(chip).toHaveAttribute("data-pr-url", issueUrl);
    expect(chip).toHaveClass("pr-chip", "pr-chip--issue-unknown");
    await vi.advanceTimersByTimeAsync(50);
    expect(h.setReferences).toHaveBeenCalledWith({ removedUrls: [], updates: [{ url: issueUrl, visible: true }] });

    h.answer(issueKey, {
      ...identity, number: 889, kind: "issue", url: issueUrl, state: "open",
      title: "Sign Linux packages", createdAt: Date.parse("2026-12-13T10:00:00Z"), labels: ["linux"],
    });
    const open = screen.getByRole("button", { name: "Open pwrdrvr/PwrSnap#889 (issue, open) in browser" });
    expect(open).toHaveClass("pr-chip--issue-open");
    fireEvent.focus(open);
    const card = within(screen.getByRole("tooltip"));
    expect(card.getByText("Issue")).toBeInTheDocument();
    expect(card.getByText("Sign Linux packages")).toBeInTheDocument();
    expect(card.getByText("Open · opened 2h ago")).toBeInTheDocument();
    expect(card.getByText("linux")).toBeInTheDocument();
  });

  it.each([
    ["completed", "pr-chip--issue-completed", "Closed as completed"],
    ["not_planned", "pr-chip--issue-not-planned", "Closed as not planned"],
  ] as const)("marks a %s issue", (state, className, status) => {
    const h = harness();
    render(<ThreadMarkdown text={`See ${issueUrl}.`} />);
    h.answer(issueKey, { ...identity, number: 889, kind: "issue", url: issueUrl, state });
    const chip = screen.getByRole("button", { name: /issue, closed/ });
    expect(chip).toHaveClass(className);
    fireEvent.focus(chip);
    expect(within(screen.getByRole("tooltip")).getByText(status)).toBeInTheDocument();
  });

  it("draws a stack's layers bottom first and opens a layer's PR from the card", () => {
    const h = harness();
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const stackUrl = "https://github.com/pwrdrvr/PwrAgent/stack/4487";
    render(<ThreadMarkdown text={`Stack: ${stackUrl}`} />);
    const stackIdentity = { ...identity, repo: "PwrAgent", number: 4487 };
    const layer = (number: number, state: "open" | "merged", title: string) => ({
      number, state, title, url: `https://github.com/pwrdrvr/PwrAgent/pull/${number}`,
    });
    h.answer("github.com/pwrdrvr/pwragent#4487", {
      ...stackIdentity, kind: "stack", url: stackUrl, open: true, trunk: "main",
      layers: [layer(4368, "merged", "contract"), layer(4371, "merged", "owner"), layer(4372, "open", "issue chips"), layer(4375, "open", "stack chips")],
    });
    const chip = screen.getByRole("button", { name: "Open pwrdrvr/PwrAgent#4487 (stack, 2 of 4 merged) in browser" });
    const tones = [...chip.querySelectorAll(".pr-chip__layers .stack-display__node")].map((node) => node.getAttribute("data-tone"));
    expect(tones).toEqual(["merged", "merged", "unknown", "unknown"]);
    fireEvent.click(chip);
    expect(open).toHaveBeenLastCalledWith(stackUrl, "_blank", "noopener,noreferrer");
    fireEvent.focus(chip);
    const card = within(screen.getByRole("tooltip"));
    expect(card.getByText("pwrdrvr/PwrAgent#4487 · 4 PRs into main")).toBeInTheDocument();
    expect(card.getAllByRole("button").map((button) => button.textContent)).toEqual(["stack chips", "issue chips", "owner", "contract", "Copy URL"]);
    fireEvent.click(card.getByRole("button", { name: "issue chips" }));
    expect(open).toHaveBeenLastCalledWith("https://github.com/pwrdrvr/PwrAgent/pull/4372", "_blank", "noopener,noreferrer");
  });

  it("caps a long stack at six layers and counts the rest", () => {
    const h = harness();
    render(<ThreadMarkdown text="https://github.com/o/r/stack/9" />);
    h.answer("github.com/o/r#9", {
      forge: "github", host: "github.com", owner: "o", repo: "r", number: 9, kind: "stack", url: "https://github.com/o/r/stack/9", open: true,
      layers: Array.from({ length: 9 }, (_, index) => ({ number: index + 10, state: "open" as const, url: `https://github.com/o/r/pull/${index + 10}` })),
    });
    const chip = screen.getByRole("button", { name: /stack/ });
    expect(chip.querySelectorAll(".pr-chip__layers .stack-display__node")).toHaveLength(6);
    expect(chip.querySelector(".pr-chip__layers-more")).toHaveTextContent("+3");
  });

  it("keeps the authored link when the number names nothing the viewer can read", () => {
    const h = harness();
    render(<ThreadMarkdown text={`Tracked in [#889](${issueUrl}).`} />);
    h.answer(issueKey, { ...identity, number: 889, kind: "missing" });
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("link", { name: "#889" })).toHaveAttribute("href", issueUrl);
  });

  it("becomes a PR chip when an issue path names a PR", () => {
    const h = harness();
    render(<PullRequestLinkProvider threads={[]}><ThreadMarkdown text={issueUrl} /></PullRequestLinkProvider>);
    h.answer(issueKey, { ...identity, number: 889, kind: "pull_request", url: "https://github.com/pwrdrvr/PwrSnap/pull/889" });
    expect(screen.getByRole("button", { name: /Open pwrdrvr\/PwrSnap#889 \(.*\) in browser/ })).toHaveAttribute(
      "data-pr-url", "https://github.com/pwrdrvr/PwrSnap/pull/889",
    );
    expect(screen.getByRole("button").querySelector(".pr-chip__dot")).not.toBeNull();
  });

  it("resolves a PR link that main found to name an issue, without looping back to a PR chip", async () => {
    const h = harness();
    const pullUrl = "https://github.com/pwrdrvr/PwrSnap/pull/889";
    render(<PullRequestLinkProvider threads={[]}><ThreadMarkdown text={pullUrl} /></PullRequestLinkProvider>);
    expect(screen.getByRole("button").querySelector(".pr-chip__dot")).not.toBeNull();
    h.notPullRequest(issueKey);
    await vi.advanceTimersByTimeAsync(50);
    expect(h.setReferences).toHaveBeenCalledWith({ removedUrls: [], updates: [{ url: pullUrl, visible: true }] });
    h.answer(issueKey, { ...identity, number: 889, kind: "issue", url: issueUrl, state: "open" });
    const chip = screen.getByRole("button", { name: /issue, open/ });
    expect(chip).toHaveAttribute("data-pr-url", pullUrl);
    fireEvent.focus(chip);
    expect(within(screen.getByRole("tooltip")).getByText("Issue")).toBeInTheDocument();
    // A contradictory answer keeps the authored link rather than a PR chip.
    h.answer(issueKey, { ...identity, number: 889, kind: "pull_request", url: pullUrl }, 200);
    expect(screen.getByRole("link")).toHaveAttribute("href", pullUrl);
  });

  it("keeps the authored text when a PR link names nothing", async () => {
    const h = harness();
    const pullUrl = "https://github.com/pwrdrvr/PwrSnap/pull/9999";
    render(<PullRequestLinkProvider threads={[]}><ThreadMarkdown text={`[the signing follow-up](${pullUrl})`} /></PullRequestLinkProvider>);
    h.notPullRequest("github.com/pwrdrvr/pwrsnap#9999");
    h.answer("github.com/pwrdrvr/pwrsnap#9999", { ...identity, number: 9999, kind: "missing" });
    expect(screen.getByRole("link", { name: "the signing follow-up" })).toHaveAttribute("href", pullUrl);
  });

  it.each([
    "https://gitlab.example.com/group/project/-/issues/3",
    "https://github.example.com/o/r/issues/3",
  ])("leaves the self-hosted link %s plain and fetches nothing", async (url) => {
    const h = harness();
    render(<ThreadMarkdown text={url} />);
    await vi.advanceTimersByTimeAsync(50);
    expect(screen.queryByRole("button")).toBeNull();
    expect(h.setReferences).not.toHaveBeenCalled();
  });

  it("chips a gitlab.com issue with the GitLab project path", () => {
    const h = harness();
    const url = "https://gitlab.com/pwrdrvr/mirrors/pwrsnap/-/issues/14";
    render(<ThreadMarkdown text={url} />);
    h.answer("gitlab.com/pwrdrvr/mirrors/pwrsnap/issues#14", {
      forge: "gitlab", host: "gitlab.com", owner: "pwrdrvr/mirrors", repo: "pwrsnap", number: 14, kind: "issue", url, state: "closed",
    });
    expect(screen.getByRole("button", { name: "Open pwrdrvr/mirrors/pwrsnap#14 (issue, closed) in browser" })).toHaveClass("pr-chip--issue-completed");
  });
});

describe("transcript forge reference store", () => {
  it("reports two links to one number once, and releases it with the last chip", async () => {
    const h = harness();
    const store = new TranscriptForgeReferenceStore(h.api);
    const releaseFirst = store.subscribe(issueKey, issueUrl, false, vi.fn());
    const releaseSecond = store.subscribe(issueKey, `${issueUrl}#issuecomment-1`, true, vi.fn());
    await vi.advanceTimersByTimeAsync(50);
    expect(h.setReferences).toHaveBeenCalledTimes(1);
    expect(h.setReferences).toHaveBeenLastCalledWith({ removedUrls: [], updates: [{ url: issueUrl, visible: true }] });
    releaseSecond();
    releaseFirst();
    await vi.advanceTimersByTimeAsync(50);
    expect(h.setReferences).toHaveBeenLastCalledWith({ removedUrls: [issueUrl], updates: [] });
  });
});
