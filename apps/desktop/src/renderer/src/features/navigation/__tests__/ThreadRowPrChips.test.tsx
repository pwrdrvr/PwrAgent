import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPullRequestStatusKey,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import type { ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import {
  ThreadPrWatchIndicatorsContext,
  type ThreadPrWatchIndicatorsValue,
} from "../../pr-watches/useThreadPrWatchIndicators";
import { ThreadRowPrChip } from "../ThreadRowPrChips";

afterEach(cleanup);

const pr: PrSummary = {
  provider: "github.com", org: "acme", repo: "orbit", number: 12,
  url: "https://github.com/acme/orbit/pull/12",
  state: "pending", checkState: "pending", lifecycleState: "open", reviewState: "ready_for_review",
};

const thread: NavigationThreadSummary = {
  id: "thread-a", source: "codex", title: "Orbit", titleSource: "explicit",
  linkedDirectories: [], inbox: { inInbox: false }, prs: [pr],
};

const ciWatch: ThreadPullRequestWatchSummary = {
  watchId: "watch-ci", backend: "codex", threadId: thread.id,
  prKey: buildPullRequestStatusKey(pr), prUrl: pr.url, prNumber: pr.number,
  headSha: "0123456789abcdef0123456789abcdef01234567", notifyOn: ["success", "failure"],
  createdAt: 1, failureHandledByAutoFix: false, kind: "checks",
};

function renderChip(context: ThreadPrWatchIndicatorsValue) {
  render(
    <ThreadPrWatchIndicatorsContext.Provider value={context}>
      <ThreadRowPrChip thread={thread} pr={pr} showRepoPrefix={false} cardPlacement="inline" onOpen={() => {}} />
    </ThreadPrWatchIndicatorsContext.Provider>,
  );
  return screen.getByRole("button", { name: /Open acme\/orbit#12/ });
}

const byThreadKey = new Map([[`codex:${thread.id}`, {
  watches: [ciWatch],
  byPrKey: new Map([[ciWatch.prKey, { ci: { createdAt: 1, notifyOn: ciWatch.notifyOn } }]]),
}]]);

describe("ThreadRowPrChip without a row menu", () => {
  // The card tells the operator to right-click to stop a watch only where
  // the chip's own menu can stop one.
  it("offers Stop in its own menu, and says so on the card, where the window can stop watches", () => {
    const stop = vi.fn(async () => {});
    const chip = renderChip({ byThreadKey, stop });

    fireEvent.focus(chip);
    expect(document.querySelector(".pr-status-card")).toHaveTextContent("Right-click the chip to stop a watch.");
    fireEvent.blur(chip);

    fireEvent.contextMenu(chip, { clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole("menuitem", { name: /^Stop Waiting for CI/ }));
    expect(stop).toHaveBeenCalledWith(expect.objectContaining({ watchId: "watch-ci" }), thread);
  });

  it("neither offers Stop nor promises it where the window cannot stop watches", () => {
    const chip = renderChip({ byThreadKey });

    fireEvent.focus(chip);
    const card = document.querySelector(".pr-status-card");
    expect(card).toHaveTextContent("Waiting for CI");
    expect(card).not.toHaveTextContent("Right-click the chip to stop a watch.");
    fireEvent.blur(chip);

    fireEvent.contextMenu(chip, { clientX: 10, clientY: 10 });
    expect(screen.getByRole("menuitem", { name: "Copy Pull Request URL" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /^Stop Waiting for CI/ })).not.toBeInTheDocument();
  });
});
