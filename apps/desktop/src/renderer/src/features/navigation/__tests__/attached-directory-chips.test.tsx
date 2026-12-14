import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { materializeNavigationThreads } from "@pwragent/shared/navigation-state";
import {
  type AppServerThreadSummary,
  type LinkedDirectorySummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import { type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { ThreadMetaChips } from "../ThreadMetaChips";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it.each([false, true])("merges attachment metadata before rendering unique directory chips (remote=%s)", (remote) => {
  const directory: LinkedDirectorySummary = { id: "/worktrees/task/repo", path: "/repos/repo", label: "repo", kind: "local" };
  const attachment: LinkedDirectorySummary = { ...directory, kind: "worktree", worktreePath: directory.id };
  const other: LinkedDirectorySummary = { ...attachment, id: "/worktrees/other/repo", worktreePath: "/worktrees/other/repo", label: "other" };
  const provider: AppServerThreadSummary = { id: "attachment-thread", source: "codex", title: "Attachment", titleSource: "explicit",
    linkedDirectories: [directory, other] };
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const materialize = (attached: boolean): NavigationThreadSummary => {
    const thread = materializeNavigationThreads({ firstSnapshot: false, previousKnownThreadKeys: [], threads: [provider],
      overlayByThreadKey: { "codex:attachment-thread": { backend: "codex", threadId: provider.id, executionMode: "default",
        extraLinkedDirectories: attached ? [attachment] : [] } } })[0]!;
    // Federation transports this owner materialization without a second merge.
    return remote ? { ...(JSON.parse(JSON.stringify(thread)) as NavigationThreadSummary), federation: { ref: { backend: "codex", threadId: provider.id,
      target: { scope: "remote", instanceId: "fixture-owner" } }, instanceLabel: "Owner" } } : thread;
  };
  const view = render(<ThreadMetaChips thread={materialize(false)} includeLinkedDirectories />);
  view.rerender(<ThreadMetaChips thread={materialize(true)} includeLinkedDirectories />);
  expect(view.container.querySelectorAll(".path-copy-target")).toHaveLength(2);
  expect(materialize(true).linkedDirectories).toEqual([attachment, other]);
  view.rerender(<ThreadMetaChips thread={materialize(true)} includeLinkedDirectories />);
  expect(error.mock.calls.filter((args) => args.some((arg) => String(arg).includes("same key")))).toEqual([]);
});

// The owner sends at most 16 folders and flags the rest as cut. A 17-folder
// thread drew 16 folder chips and nothing to say one was missing.
it.each([false, true])("ends a cut folder list with a more chip (truncated=%s)", (truncated) => {
  const linkedDirectories: LinkedDirectorySummary[] = Array.from({ length: 16 }, (_, index) => (
    { id: `/repos/repo-${index}`, path: `/repos/repo-${index}`, label: `repo-${index}`, kind: "local" }));
  const thread = { id: "cut", source: "codex", title: "Cut", titleSource: "explicit", inbox: { unread: false },
    linkedDirectories, ...(truncated ? { linkedDirectoriesTruncated: true } : {}) } as unknown as NavigationThreadSummary;
  const view = render(<ThreadMetaChips thread={thread} includeLinkedDirectories />);
  const folderChips = [...view.container.querySelectorAll("[data-card-fact='folder']")];
  expect(folderChips.filter((chip) => chip.matches(".path-copy-target"))).toHaveLength(16);
  const last = folderChips.at(-1);
  expect(last?.textContent).toBe(truncated ? "+ more" : "repo-15");
});
