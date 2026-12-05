import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FactoryUiCommand, FactoryUiCommandResult } from "@pwragent/shared/contracts/factory-tools";
import type { OperatorFocusSnapshot } from "@pwragent/shared/contracts/star-map-tools";
import { defaultFactoryDeliveryLoopConfig } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryBranchProjection, FactoryProjectProjection, FactoryProjectReadRequest } from "@pwragent/shared/factory-projection";
import { factoryWorkItemKey, type FactoryWorkItem } from "@pwragent/shared/factory-work-item";
import { setConfiguredWorktreeFolder } from "@pwragent/shared/worktree-paths";
import { chooseSelectOption } from "../../../test/select";
import { DataTooltipLayer } from "../../../lib/DataTooltipLayer";
import { readFactoryHandoffs, rememberFactoryHandoff } from "../factory-handoffs";
import { FactoryDecisionInbox } from "../FactoryDecisionInbox";
import { FactoryPolicyPanel, semiAutoPolicyPrPrompt } from "../FactoryPolicyPanel";
import { factoryRows } from "../factory-board";
import { FactoryKanbanView } from "../FactoryKanbanView";
import { boardPreparationItems, FactoryPreparation } from "../FactoryPreparation";
import { FactoryProjectBrief, projectBriefMessage } from "../FactoryProjectBrief";
import { FactoryWindow, REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS } from "../FactoryWindow";

const projectKey = "directory:/example/aster";
const repo = { host: "github.com", owner: "northwind-labs", name: "Aster", id: "repo-A" } as const;
const headOid = "a".repeat(40);
const baseOid = "b".repeat(40);
const nextBase = "c".repeat(40);
const observedAt = 1_790_000_000_000;
const aster = { key: projectKey, label: "Aster", path: "/example/aster", origin: { owner: repo.owner, repository: repo.name } };

function list(count: number): FactoryProjectProjection {
  return {
    projectKey, repository: repo, authority: { source: "local_owner_github", observedAt },
    inventory: "observed", truncated: false,
    pullRequests: Array.from({ length: count }, (_, n) => ({
      number: n + 1, title: `Improve cache ${n + 1}`, url: `https://github.com/northwind-labs/Aster/pull/${n + 1}`,
      lifecycle: "open", draft: false, firstParty: true,
    })),
  };
}

function depot(count: number) {
  const model = list(count);
  const read = vi.fn(async (request: FactoryProjectReadRequest): Promise<FactoryProjectProjection> => {
    if (!request.selection) return model;
    const pullRequest = model.pullRequests[request.selection.number - 1]!;
    const changed = !!request.selection.expected;
    return {
      ...model,
      selected: { kind: "observed", evidence: {
        pullRequest, revision: { headOid, baseOid: changed ? nextBase : baseOid },
        revisionState: changed ? "base_changed" : "current",
        ci: "pending", review: "absent", reviewCoverage: "complete", digest: "synthetic",
        candidate: { kind: "none" },
        receipts: [{ kind: "integration", name: "Merge candidate", source: "github", status: "absent" }],
      } },
    };
  });
  const open = vi.fn(async (_reference: string) => {});
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    openFactoryThread: open, readFactoryProject: read,
  });
  render(<FactoryWindow />);
  return { read, open };
}

/** Picks Aster on first run, which reads its pull requests; later calls refresh them. */
async function load() {
  const refresh = screen.queryByRole("button", { name: "Refresh pull requests" });
  if (refresh) return await click(refresh);
  await click(await screen.findByRole("option", { name: /^Aster\b/ }));
}

async function click(button: HTMLElement) {
  await act(async () => { fireEvent.click(button); });
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([5, 10, 20, 25])("uses one inventory request and one selected read for %i rows", async (count) => {
  const { read } = depot(count);
  await load();
  const row = await screen.findByRole("button", { name: /^Improve cache 1\s+#1\b/ });
  expect(read).toHaveBeenCalledTimes(1);
  await click(row);
  await screen.findByText("Checks in progress", { selector: ".factory-row-reason" });
  expect(read).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ selection: expect.objectContaining({ repositoryId: repo.id, number: 1 }) }));
  await act(async () => { fireEvent.keyDown(document.activeElement!, { key: "Escape" }); });
  expect(screen.getByRole("button", { name: /^Improve cache 1\s+#1\b/ })).toHaveFocus();
});

it("retains the original revision on refresh and shows missing proof without an approval control", async () => {
  const { read } = depot(2);
  await load();
  await click(await screen.findByRole("button", { name: /^Improve cache 1\s+#1\b/ }));
  const drawer = await screen.findByRole("complementary");
  expect(within(drawer).getByRole("heading", { level: 2 })).toHaveFocus();
  await within(drawer).findByText("Merge candidate");
  expect(within(drawer).getByText("Landing unavailable.", { exact: false })).toBeVisible();
  expect(within(drawer).queryByRole("button", { name: /land|approve|arm/i })).toBeNull();
  await click(within(drawer).getByRole("button", { name: "Refresh evidence" }));
  await click(within(drawer).getByRole("tab", { name: /^Evidence & CI/ }));
  await within(drawer).findByText("Earlier base");
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({
    selection: expect.objectContaining({ expected: { headOid, baseOid } }),
  }));
  expect(within(drawer).getByText(nextBase)).toBeVisible();
  expect(within(drawer).getByText(baseOid)).toBeVisible();
});

it("keeps last confirmed evidence visible on read failure and when offline", async () => {
  const { read } = depot(2);
  await load();
  const row = await screen.findByRole("button", { name: /^Improve cache 1\s+#1\b/ });
  read.mockRejectedValueOnce(new Error("Forge unavailable"));
  await click(row);
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Forge unavailable Showing last confirmed evidence."));
  expect(row).toBeVisible();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  fireEvent(window, new Event("offline"));
  expect(screen.getByText("Network offline.", { exact: false })).toBeVisible();
  expect(within(screen.getByRole("complementary")).getByRole("button", { name: "Read evidence" })).toBeDisabled();
});

const issueId = "10000000-0000-4000-a000-000000000042";
const mergeBase = "d".repeat(40);
const branch: FactoryBranchProjection = {
  outcomeId: `linear:${issueId}`, issue: { provider: "linear", source: "local_operator", id: issueId },
  workItem: { provider: "linear", id: issueId },
  authority: { source: "local_owner_git", observedAt, profile: "test", runtimeInstanceId: "fixture" },
  branch: "fix/focus", baseRef: "refs/heads/main", stage: "branch", publication: "unobserved", headOid, baseOid,
  receipts: [{ kind: "review", source: "owner_review", name: "Focus review", status: "inconclusive", mergeBaseOid: mergeBase,
    reference: "pwragent://thread/focus-review?backend=codex&messageId=proof", headOid }],
};

function branchResponse(candidate = branch, owner = repo.owner as string): FactoryProjectProjection {
  return {
    ...list(0), repository: { host: repo.host, owner, name: repo.name },
    inventory: "unobserved", authority: { source: "local_owner_git", observedAt }, candidate,
  };
}

function selectionResponse(number: number, candidate?: FactoryBranchProjection, revision = { headOid, baseOid }): FactoryProjectProjection {
  const result = list(2);
  return {
    ...result, candidate,
    selected: { kind: "observed", evidence: {
      pullRequest: result.pullRequests[number - 1]!, revision, revisionState: revision.baseOid === baseOid ? "current" : "base_changed",
      ci: "failed", review: "blocked", reviewCoverage: "complete", digest: "fixture", candidate: { kind: "none" },
      receipts: [{ kind: "test", name: `Check for PR ${number}`, source: "github", status: "failed" }],
    } },
  };
}

function openBranchForm() {
  const options = screen.getByText("Read a local branch", { selector: "summary" });
  if (!options.closest("details")?.open) fireEvent.click(options);
}

async function loadBranch() {
  openBranchForm();
  chooseSelectOption(screen.getByRole("combobox", { name: "Tracking record" }), "Linear issue");
  fireEvent.change(screen.getByLabelText("Linear issue ID"), { target: { value: issueId } });
  fireEvent.change(screen.getByLabelText("Branch"), { target: { value: branch.branch } });
  fireEvent.change(screen.getByLabelText("Base ref"), { target: { value: branch.baseRef } });
  await click(screen.getByRole("button", { name: "Read branch evidence" }));
}

it.each<[string, FactoryWorkItem, string]>([
  ["GitHub issue", { provider: "github", kind: "issue", repositoryId: repo.id, number: 42 }, `${repo.id} #42`],
  ["GitHub pull request", { provider: "github", kind: "pull_request", repositoryId: repo.id, number: 42 }, `${repo.id} #42`],
  ["Jira issue", { provider: "jira", siteId: "fixture-site", id: "10042" }, "fixture-site / 10042"],
  ["Linear issue", { provider: "linear", id: issueId }, issueId],
])("submits and labels a %s as an operator-selected tracking record", async (label, workItem, reference) => {
  const { read } = depot(2);
  await load();
  openBranchForm();
  chooseSelectOption(screen.getByRole("combobox", { name: "Tracking record" }), label);
  if (workItem.provider === "github") {
    expect(screen.getByLabelText("GitHub repository ID")).toHaveValue(repo.id);
    fireEvent.change(screen.getByLabelText(workItem.kind === "issue" ? "Issue number" : "Pull request number"), { target: { value: "42" } });
  } else if (workItem.provider === "jira") {
    fireEvent.change(screen.getByLabelText("Jira site ID"), { target: { value: workItem.siteId } });
    fireEvent.change(screen.getByLabelText("Jira issue ID"), { target: { value: workItem.id } });
  } else {
    fireEvent.change(screen.getByLabelText("Linear issue ID"), { target: { value: workItem.id } });
  }
  fireEvent.change(screen.getByLabelText("Branch"), { target: { value: branch.branch } });
  fireEvent.change(screen.getByLabelText("Base ref"), { target: { value: branch.baseRef } });
  const outcomeId = factoryWorkItemKey(workItem);
  read.mockResolvedValueOnce(branchResponse({ ...branch, workItem, outcomeId, issue: workItem.provider === "linear" ? branch.issue : undefined }));
  await click(screen.getByRole("button", { name: "Read branch evidence" }));
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ candidate: expect.objectContaining({ workItem }) }));
  const row = screen.getByRole("button", { name: /^fix\/focus/ });
  expect(row).toHaveAttribute("data-row-key", outcomeId);
  await click(row);
  const drawer = within(screen.getByRole("complementary"));
  expect(drawer.getByText(reference)).toBeVisible();
  expect(drawer.getByText(/Operator selected/)).toBeVisible();
  await click(drawer.getByRole("tab", { name: /^Evidence & CI/ }));
  expect(drawer.getByText(/Owner review/)).toBeVisible();
});

function prRow(number: number) {
  return boardCard(new RegExp(`^Improve cache ${number}\\s+#${number}\\b`));
}

/**
 * A board card's select button, by its name (title and reference) or by any
 * text on the card. With the drawer open, the board shows one column, so this
 * switches it as an operator would.
 */
function boardCard(name: RegExp) {
  const switcher = screen.queryByRole("group", { name: "Board columns" });
  for (const column of switcher ? within(switcher).getAllByRole("button") : []) {
    if (findCard(name)) break;
    fireEvent.click(column);
  }
  return findCard(name) ?? screen.getByRole("button", { name });
}

function findCard(pattern: RegExp, container: ParentNode = document): HTMLElement | undefined {
  return within(container as HTMLElement).queryAllByRole("button", { name: pattern })
    .find((button) => button.hasAttribute("data-row-key"))
    ?? Array.from(container.querySelectorAll<HTMLElement>("[data-row-key]"))
      .find((button) => pattern.test(cardOf(button).textContent ?? ""));
}

/** The board card for a PR number. */
function cardForPr(number: number): HTMLElement {
  const card = document.querySelector<HTMLElement>(`[data-row-key][data-pr-number="${number}"]`);
  if (!card) throw new Error(`No board card for #${number}`);
  return card;
}

/** The whole card or row a select button belongs to: the button covers its title only. */
function cardOf(button: HTMLElement): HTMLElement {
  return button.closest<HTMLElement>(".factory-card, .factory-row, .factory-timeline__row") ?? button;
}

/** A card in one board region, found by any text on it. */
function regionCard(region: string, pattern: RegExp): HTMLElement {
  const card = findCard(pattern, screen.getByRole("region", { name: region }));
  if (!card) throw new Error(`No card matching ${pattern} in ${region}`);
  return card;
}

async function confirmPublication(read: ReturnType<typeof depot>["read"]) {
  read.mockResolvedValueOnce(branchResponse());
  await loadBranch();
  await click(prRow(1));
  read.mockResolvedValueOnce(selectionResponse(1, { ...branch, publication: "confirmed", stage: "published" }));
  await click(screen.getByRole("button", { name: "Compare with local branch" }));
  const row = prRow(1);
  expect(row).toHaveAttribute("data-row-key", branch.outcomeId);
  return row;
}

it("uses the owner’s repository identity and purges a same-name repository when its owner changes on the branch read", async () => {
  const { read } = depot(2);
  await load();
  await confirmPublication(read);
  read.mockResolvedValueOnce(branchResponse(branch, "replacement-labs"));
  await loadBranch();

  expect(screen.getByText("replacement-labs/Aster")).toBeVisible();
  expect(screen.queryByText(/pwrdrvr\//i)).toBeNull();
  expect(screen.queryByRole("button", { name: /^Improve cache/ })).toBeNull();
  await click(screen.getByRole("button", { name: /^fix\/focus/ }));
  const drawer = within(screen.getByRole("complementary"));
  expect(drawer.queryByRole("link", { name: "Open on GitHub" })).toBeNull();
  await click(drawer.getByRole("tab", { name: /^Evidence & CI/ }));
  expect(drawer.getByText("Reviewed merge base")).toBeVisible();
});

it("discards the comparison and old detail after a same-slug immutable repository ID replacement", async () => {
  const { read } = depot(2);
  await load();
  await confirmPublication(read);
  read.mockResolvedValueOnce({ ...list(2), repository: { ...repo, id: "repo-B" } });
  await load();

  const row = prRow(1);
  expect(row).toHaveAttribute("data-row-key", "github:repo-B:1");
  expect(screen.queryByRole("button", { name: /^fix\/focus/ })).toBeNull();
  await click(row);
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({
    selection: expect.objectContaining({ repositoryId: "repo-B", expected: undefined }),
    candidate: undefined,
  }));
});

it.each(["headOid", "baseOid"] as const)("invalidates a confirmed publication when only the local %s changes", async (field) => {
  const { read } = depot(2);
  await load();
  await confirmPublication(read);
  read.mockResolvedValueOnce(branchResponse({ ...branch, [field]: nextBase }));
  await loadBranch();

  expect(prRow(1)).toHaveAttribute("data-row-key", "github:repo-A:1");
  const local = screen.getByRole("button", { name: /^fix\/focus/ });
  expect(local).toHaveAttribute("data-row-key", branch.outcomeId);
  await click(local);
  const drawer = within(screen.getByRole("complementary"));
  expect(drawer.queryByRole("link", { name: "Open on GitHub" })).toBeNull();
  expect(drawer.queryByText("Check for PR 1")).toBeNull();
  await click(prRow(1));
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({
    selection: expect.objectContaining({ expected: { headOid, baseOid }, number: 1 }),
  }));
});

it("separates a target-only publication change from head drift while retaining adverse PR evidence", async () => {
  const { read } = depot(2);
  await load();
  const published = await confirmPublication(read);
  expect(published).toHaveAttribute("data-row-key", branch.outcomeId);
  read.mockResolvedValueOnce(selectionResponse(1, { ...branch, publication: "revision_changed" }, { headOid, baseOid: nextBase }));
  await click(screen.getByRole("button", { name: "Refresh evidence" }));

  const local = boardCard(/local and published target bases differ/i);
  expect(local).toHaveAttribute("data-row-key", branch.outcomeId);
  expect(cardOf(prRow(1))).toHaveTextContent("Checks failed");
  await click(local);
  const drawer = within(screen.getByRole("complementary"));
  await click(drawer.getByRole("tab", { name: /^Evidence & CI/ }));
  expect(drawer.getByText("Published target at comparison")).toBeVisible();
  expect(drawer.getByText(nextBase)).toBeVisible();
  expect(drawer.queryByRole("link", { name: "Open on GitHub" })).toBeNull();
  await click(prRow(1));
  expect(within(screen.getByRole("complementary")).getByText("The target base changed.", { exact: false })).toBeVisible();
});

it("distinguishes a mismatched candidate from an absent PR and clears the old confirmation", async () => {
  const { read } = depot(2);
  await load();
  await confirmPublication(read);
  read.mockResolvedValueOnce({ ...list(2), candidate: { ...branch, publication: "mismatch" } });
  await click(screen.getByRole("button", { name: "Refresh evidence" }));
  expect(boardCard(/does not match the local branch and target/i)).toBeVisible();
  await click(prRow(1));
  const drawer = within(screen.getByRole("complementary"));
  expect(drawer.getByText("The selected PR does not match the local branch and target.")).toBeVisible();
  expect(drawer.queryByText("GitHub did not confirm this selection.")).toBeNull();

  read.mockResolvedValueOnce({ ...list(2), selected: { kind: "absent" } });
  await click(drawer.getByRole("button", { name: "Read evidence" }));
  expect(drawer.getByText("GitHub did not confirm this selection.")).toBeVisible();
  expect(drawer.queryByRole("link", { name: "Open on GitHub" })).toBeNull();
});

it("loads the latest selection after the pending read without retrying the first or any skipped PR", async () => {
  const { read } = depot(3);
  await load();
  const first = Promise.withResolvers<FactoryProjectProjection>();
  read.mockReturnValueOnce(first.promise);
  await click(prRow(1));
  await click(prRow(2));
  await click(prRow(3));
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("heading", { name: "Improve cache 3" })).toHaveFocus();
  read.mockResolvedValueOnce({
    ...list(3),
    selected: { kind: "observed", evidence: {
      pullRequest: list(3).pullRequests[2]!, revision: { headOid, baseOid }, revisionState: "current",
      ci: "failed", review: "blocked", reviewCoverage: "complete", digest: "third", candidate: { kind: "none" },
      receipts: [{ kind: "test", name: "Check for PR 3", source: "github", status: "failed" }],
    } },
  });
  await act(async () => { first.resolve({ ...selectionResponse(1), pullRequests: list(3).pullRequests }); });
  const drawer = within(screen.getByRole("complementary"));
  await click(drawer.getByRole("tab", { name: /^Evidence & CI/ }));
  expect(drawer.getByText("Check for PR 3")).toBeVisible();
  expect(drawer.queryByText("Check for PR 1")).toBeNull();
  expect(read.mock.calls.map(([request]) => request.selection?.number)).toEqual([undefined, 1, 3]);
});

it.each([false, true])("uses updated draft metadata for cached PR evidence with linked=%s", async (linked) => {
  const { read } = depot(2);
  await load();
  if (linked) await confirmPublication(read);
  else await click(prRow(1));

  const inventory = list(2);
  inventory.pullRequests[0] = { ...inventory.pullRequests[0]!, title: "Improve cache 1", draft: true };
  read.mockResolvedValueOnce(inventory);
  await load();

  expect(regionCard("Draft / Building", /Improve cache 1.*Draft pull request/)).toBeVisible();
  expect(prRow(1)).toHaveAttribute("data-row-key", linked ? branch.outcomeId : "github:repo-A:1");
  await click(within(screen.getByRole("group", { name: "Board view" })).getByRole("button", { name: "List" }));
  expect(regionCard("Waiting", /Improve cache 1.*Draft pull request/)).toBeVisible();
});

it("shows local head divergence even if the published head and target have not moved", async () => {
  const { read } = depot(2);
  await load();
  await confirmPublication(read);
  const result = selectionResponse(1, { ...branch, publication: "revision_changed", headOid: nextBase });
  if (result.selected?.kind !== "observed") throw new Error("Missing fixture evidence.");
  result.selected.evidence.ci = "pending";
  result.selected.evidence.review = "absent";
  read.mockResolvedValueOnce(result);
  await click(screen.getByRole("button", { name: "Refresh evidence" }));

  expect(boardCard(/local and published heads differ/i)).toHaveAttribute("data-row-key", branch.outcomeId);
  expect(cardOf(prRow(1))).toHaveTextContent("Checks in progress");
});

it("keeps a published outcome in Needs you when its linked local review covers an older base", async () => {
  const { read } = depot(2);
  await load();
  await confirmPublication(read);
  const result = selectionResponse(1, {
    ...branch, stage: "published", publication: "confirmed",
    receipts: [{ ...branch.receipts[0]!, status: "stale_base" }],
  });
  if (result.selected?.kind !== "observed") throw new Error("Missing fixture evidence.");
  result.selected.evidence.ci = "pending";
  result.selected.evidence.review = "absent";
  read.mockResolvedValueOnce(result);
  await click(screen.getByRole("button", { name: "Refresh evidence" }));
  expect(regionCard("Needs you", /Improve cache 1.*Review refers to an earlier base/))
    .toHaveAttribute("data-row-key", branch.outcomeId);
});

it("keeps the GitHub comparison baseline when comparing an unrelated branch", async () => {
  const { read } = depot(2);
  await load();
  read.mockResolvedValueOnce(branchResponse({ ...branch, headOid: mergeBase }));
  await loadBranch();
  await click(prRow(1));
  read.mockResolvedValueOnce({ ...list(2), candidate: { ...branch, publication: "mismatch" } });
  await click(screen.getByRole("button", { name: "Compare with local branch" }));

  expect(read.mock.lastCall?.[0].selection?.expected).toEqual({ headOid, baseOid });
  await click(screen.getByRole("button", { name: "Read evidence" }));
  expect(read.mock.lastCall?.[0].selection?.expected).toEqual({ headOid, baseOid });
});

it("retains an applied check policy and the prior PR baseline after a failed selected read", async () => {
  const { read } = depot(2);
  await load();
  await click(prRow(1));
  const drawer = within(screen.getByRole("complementary"));
  await click(drawer.getByRole("tab", { name: /^Evidence & CI/ }));
  fireEvent.click(drawer.getByText("Required CI checks"));
  fireEvent.change(drawer.getByLabelText("Check names, one per line"), { target: { value: "build\nverify" } });
  read.mockRejectedValueOnce(new Error("Forge unavailable"));
  await click(drawer.getByRole("button", { name: "Read with these checks" }));
  expect(screen.queryByText("Merge candidate")).not.toBeInTheDocument();
  await click(drawer.getByRole("tab", { name: "Overview" }));
  await click(drawer.getByRole("button", { name: "Read evidence" }));
  expect(read.mock.lastCall?.[0].selection).toMatchObject({
    repositoryId: repo.id, requiredChecks: ["build", "verify"], expected: { headOid, baseOid },
  });

  read.mockResolvedValueOnce({ ...list(2), repository: { ...repo, id: "repo-B" } });
  await load();
  await click(prRow(1));
  expect(read.mock.lastCall?.[0].selection).toMatchObject({
    repositoryId: "repo-B", requiredChecks: [], expected: undefined,
  });
});

it.each([false, true])("reconciles linked A when reading B from a page with truncated=%s", async (truncated) => {
  const { read } = depot(2);
  await load();
  await confirmPublication(read);
  read.mockResolvedValueOnce({ ...selectionResponse(2), pullRequests: list(2).pullRequests.slice(1), truncated });
  await click(prRow(2));

  if (truncated) {
    expect(prRow(1)).toHaveAttribute("data-row-key", branch.outcomeId);
    expect(cardOf(prRow(1))).not.toHaveTextContent(/merged|closed/i);
  } else {
    for (const column of within(screen.getByRole("group", { name: "Board columns" })).getAllByRole("button")) {
      fireEvent.click(column);
      expect(screen.queryByRole("button", { name: /^Improve cache 1/ })).toBeNull();
    }
    expect(boardCard(/^fix\/focus/)).toHaveAttribute("data-row-key", branch.outcomeId);
  }
  expect(read.mock.calls.map(([args]) => args.selection?.number)).toEqual([undefined, undefined, 1, 1, 2]);
});

it.each([
  { linked: false, revision: { headOid, baseOid: nextBase } },
  { linked: true, revision: { headOid, baseOid: nextBase }, notice: "The local and published target bases differ" },
  { linked: true, revision: { headOid: "d".repeat(40), baseOid }, notice: "The local and published heads differ" },
  { linked: true, revision: null, notice: "Local branch and target observed" },
])("invalidates cached PR evidence on a different row's read ($linked, $notice)", async ({ linked, revision, notice }) => {
  const { read } = depot(2);
  await load();
  if (linked) await confirmPublication(read);
  else await click(prRow(1));
  const oldStatus = linked ? "Checks failed" : "Checks in progress";
  expect(cardOf(prRow(1))).toHaveTextContent(oldStatus);

  const page = list(2);
  page.pullRequests[0] = { ...page.pullRequests[0]!, revision };
  const late = Promise.withResolvers<FactoryProjectProjection>();
  read.mockReturnValueOnce(late.promise);
  await click(prRow(2));
  await act(async () => { late.resolve({ ...selectionResponse(2), pullRequests: page.pullRequests }); });

  expect(cardOf(prRow(1))).not.toHaveTextContent(oldStatus);
  if (linked) {
    expect(cardOf(boardCard(/^fix\/focus/))).toHaveTextContent(notice!);
  }
  await click(prRow(1));
  expect(read.mock.lastCall?.[0].selection).toMatchObject({ number: 1, expected: { headOid, baseOid } });
});

it("displays inventory, PR evidence and local branch times from their own observations", async () => {
  vi.spyOn(Date, "now").mockReturnValue(observedAt + 6 * 60_000);
  render(<DataTooltipLayer />);
  const { read } = depot(2);
  await load();
  await confirmPublication(read);
  read.mockResolvedValueOnce(branchResponse({
    ...branch, authority: { ...branch.authority, observedAt: observedAt + 60_000 },
  }));
  await loadBranch();
  read.mockResolvedValueOnce({
    ...selectionResponse(2), authority: { source: "local_owner_github", observedAt: observedAt + 120_000 },
  });
  await click(prRow(2));
  await click(prRow(1));
  await click(within(screen.getByRole("complementary")).getByRole("tab", { name: /^Evidence & CI/ }));
  for (const [label, offset] of [
    [/Pull requests observed/, 2], [/GitHub evidence observed/, 0], [/Local branch observed/, 1],
  ] as const) {
    const time = screen.getByText(label).querySelector("time");
    expect(time).toHaveAttribute("datetime", new Date(observedAt + offset * 60_000).toISOString());
    expect(time).toHaveAttribute("tabindex", "0");
    expect(time).toHaveAttribute("data-tooltip", expect.any(String));
    expect(time).toHaveTextContent(new Intl.RelativeTimeFormat(undefined, { style: "short" }).format(offset - 6, "minute"));
  }
  const time = screen.getByText(/GitHub evidence observed/).querySelector("time")!;
  const matches = time.matches.bind(time);
  vi.spyOn(time, "matches").mockImplementation((selector) => selector === ":focus-visible" || matches(selector));
  act(() => time.focus());
  expect(await screen.findByRole("tooltip")).toHaveTextContent(time.dataset.tooltip!);
  expect(time).toHaveAccessibleDescription(time.dataset.tooltip!);
});

it("passes refresh only from refresh controls and shows the selected observation age", async () => {
  vi.spyOn(Date, "now").mockReturnValue(observedAt + 6 * 60_000);
  const { read } = depot(2);
  await load();
  expect(read.mock.lastCall?.[0].refresh).toBeUndefined();
  const result = selectionResponse(1);
  if (result.selected?.kind !== "observed") throw new Error("Expected selection fixture");
  read.mockResolvedValueOnce({
    ...result,
    authority: { source: "local_owner_github", observedAt: observedAt + 2 * 60_000 },
    selected: { ...result.selected, observedAt },
  });
  await click(prRow(1));
  expect(read.mock.lastCall?.[0].refresh).toBeUndefined();
  expect(screen.getByText(/GitHub evidence observed/).querySelector("time"))
    .toHaveAttribute("datetime", new Date(observedAt).toISOString());
  await act(async () => { fireEvent.focus(window); });
  expect(read.mock.lastCall?.[0]).toMatchObject({ projectKey, repository: repo.name });
  expect(read.mock.lastCall?.[0].refresh).toBeUndefined();
  await click(screen.getByRole("button", { name: "Refresh evidence" }));
  expect(read.mock.lastCall?.[0]).toMatchObject({ refresh: true, selection: { number: 1 } });
  await load();
  expect(read.mock.lastCall?.[0].refresh).toBe(true);
});

it("withdraws a linked open PR when a truncated inventory confirms it ended", async () => {
  const { read } = depot(2);
  await load();
  await confirmPublication(read);
  const inventory = {
    ...list(2), pullRequests: list(2).pullRequests.slice(1), truncated: true,
    terminalPullRequestNumbers: [1],
  };
  read.mockResolvedValueOnce(inventory);
  await load();
  expect(screen.queryByRole("button", { name: /^Improve cache 1/ })).toBeNull();
  expect(screen.getByRole("button", { name: /^fix\/focus/ })).toBeVisible();
});

it("compares an explicitly tracked off-page PR in one selected read through the local row", async () => {
  const { read } = depot(25);
  await load();
  openBranchForm();
  chooseSelectOption(screen.getByRole("combobox", { name: "Tracking record" }), "GitHub pull request");
  fireEvent.change(screen.getByLabelText("Pull request number"), { target: { value: "42" } });
  fireEvent.change(screen.getByLabelText("Branch"), { target: { value: branch.branch } });
  fireEvent.change(screen.getByLabelText("Base ref"), { target: { value: branch.baseRef } });
  const workItem = { provider: "github", kind: "pull_request", repositoryId: repo.id, number: 42 } as const;
  const candidate = { ...branch, workItem, outcomeId: factoryWorkItemKey(workItem) };
  read.mockResolvedValueOnce(branchResponse(candidate));
  await click(screen.getByRole("button", { name: "Read branch evidence" }));
  await click(screen.getByRole("button", { name: /^fix\/focus/ }));
  const mismatch = selectionResponse(2, { ...candidate, publication: "revision_changed" }, { headOid, baseOid: nextBase });
  if (mismatch.selected?.kind !== "observed") throw new Error("Missing selected evidence.");
  mismatch.selected.evidence.pullRequest = list(42).pullRequests[41]!;
  read.mockResolvedValueOnce({ ...mismatch, pullRequests: list(25).pullRequests, truncated: true });
  await click(screen.getByRole("button", { name: "Compare tracked PR #42" }));
  expect(read.mock.lastCall?.[0].refresh).toBeUndefined();
  const response = selectionResponse(2, { ...candidate, publication: "confirmed", stage: "published" });
  if (response.selected?.kind !== "observed") throw new Error("Missing selected evidence.");
  response.selected.evidence.pullRequest = list(42).pullRequests[41]!;
  read.mockResolvedValueOnce({ ...response, pullRequests: list(25).pullRequests, truncated: true });
  await click(screen.getByRole("button", { name: "Refresh evidence" }));
  expect(read.mock.lastCall?.[0].refresh).toBe(true);

  expect(prRow(42)).toHaveAttribute("data-row-key", candidate.outcomeId);
  expect(read.mock.calls.map(([args]) => args.selection?.number)).toEqual([undefined, undefined, 42, 42]);
  expect(read.mock.lastCall?.[0].selection).toMatchObject({ repositoryId: repo.id, number: 42, expected: { headOid, baseOid: nextBase } });
});

it("re-lists registered projects when the window regains focus without reading GitHub", async () => {
  const read = vi.fn();
  const cedar = { key: "directory:/example/cedar", label: "Cedar", path: "/example/cedar" };
  const projects = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([aster]).mockResolvedValueOnce([aster, cedar]);
  vi.stubGlobal("pwragent", { listFactoryProjects: projects, readFactoryProject: read, openFactoryThread: vi.fn() });
  render(<FactoryWindow />);

  expect(await screen.findByRole("heading", { name: "Watch every change on its way to main" })).toBeVisible();
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  // First run opens the picker on the list it just read.
  expect(await screen.findByRole("option", { name: /^Aster\b/ })).toBeVisible();
  expect(screen.queryByRole("option", { name: /^Cedar\b/ })).toBeNull();
  expect(projects).toHaveBeenCalledTimes(2);

  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(await screen.findByRole("option", { name: /^Cedar\b/ })).toBeVisible();
  expect(projects).toHaveBeenCalledTimes(3);
  expect(read).not.toHaveBeenCalled();
});

it("registers a pinned project only when selected and opens its board after registration", async () => {
  const read = vi.fn(async () => list(2));
  const pick = vi.fn();
  const register = vi.fn()
    .mockResolvedValueOnce({ ok: false, reason: "inaccessible", message: "Folder unavailable." })
    .mockResolvedValueOnce({ ok: true, directoryKey: projectKey });
  const pin = { key: projectKey, label: aster.label, path: aster.path, requiresRegistration: true };
  vi.stubGlobal("pwragent", {
    listFactoryProjects: vi.fn().mockResolvedValueOnce([pin]).mockResolvedValue([aster]),
    readFactoryProject: read, openFactoryThread: vi.fn(), pickDirectoryFromDisk: pick, registerDirectoryFromDisk: register,
  });
  render(<FactoryWindow />);
  const option = () => screen.findByRole("option", { name: /^Aster\b/ });
  await option();
  expect(register).not.toHaveBeenCalled();
  await click(await option());
  expect(await screen.findByRole("alert")).toHaveTextContent("Folder unavailable.");
  expect(read).not.toHaveBeenCalled();
  await click(screen.getByRole("button", { name: "Choose a project" }));
  await click(await option());
  expect(await screen.findByRole("button", { name: "Project: Aster" })).toBeVisible();
  expect(register.mock.calls).toEqual([[{ path: aster.path }], [{ path: aster.path }]]);
  expect(pick).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledWith({ projectKey, repository: repo.name, candidate: undefined });
});

it("clears the active project when only its pin survives a relist", async () => {
  const pin = { ...aster, requiresRegistration: true };
  const projects = vi.fn().mockResolvedValueOnce([pin]).mockResolvedValueOnce([aster]).mockResolvedValue([pin]);
  const autopilot = vi.fn().mockResolvedValue(undefined);
  const publish = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("pwragent", {
    listFactoryProjects: projects, readFactoryProject: async () => list(2), openFactoryThread: vi.fn(),
    pickDirectoryFromDisk: vi.fn(), registerDirectoryFromDisk: async () => ({ ok: true, directoryKey: projectKey }),
    factoryAutopilot: autopilot, publishOperatorFocus: publish,
  });
  render(<FactoryWindow />);
  await click(await screen.findByRole("option", { name: /^Aster\b/ }));
  expect(await screen.findByRole("button", { name: "Project: Aster" })).toBeVisible();
  await waitFor(() => expect(publish.mock.lastCall?.[0]?.factory.projectKey).toBe(projectKey));
  autopilot.mockClear();
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await click(await screen.findByRole("button", { name: "Choose a project" }));
  expect(await screen.findByRole("option", { name: /^Aster\b/ })).toBeVisible();
  expect(autopilot).not.toHaveBeenCalled();
  await waitFor(() => expect(publish.mock.lastCall?.[0]?.factory.projectKey).toBeUndefined());
});

it("selects the canonical checkout on each successful pick of a pinned subfolder", async () => {
  const cedar = { key: "directory:/example/cedar", path: "/example/cedar", label: "Cedar" };
  const pin = { key: projectKey + "/docs", path: aster.path + "/docs", label: "Docs", requiresRegistration: true };
  const register = vi.fn().mockResolvedValue({ ok: true, directoryKey: projectKey });
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster, cedar, pin], readFactoryProject: async () => list(2),
    openFactoryThread: vi.fn(), pickDirectoryFromDisk: vi.fn(), registerDirectoryFromDisk: register,
  });
  render(<FactoryWindow />);
  await click(await screen.findByRole("option", { name: /^Docs\b/ }));
  await click(await screen.findByRole("button", { name: "Project: Aster" }));
  await click(await screen.findByRole("option", { name: /^Cedar\b/ }));
  await click(await screen.findByRole("button", { name: "Project: Cedar" }));
  await click(await screen.findByRole("option", { name: /^Docs\b/ }));
  expect(register).toHaveBeenCalledTimes(2);
  expect(await screen.findByRole("button", { name: "Project: Aster" })).toBeVisible();
});

it("adds a project from the first run and opens the board on it", async () => {
  const read = vi.fn(async () => list(2));
  const projects = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([aster]);
  const register = vi.fn()
    .mockResolvedValueOnce({ ok: false, reason: "inaccessible", message: "That folder could not be opened." })
    .mockResolvedValueOnce({ ok: true, directoryKey: projectKey, directoryPath: "/example/aster", directoryLabel: "Aster" });
  vi.stubGlobal("pwragent", {
    listFactoryProjects: projects, readFactoryProject: read, openFactoryThread: vi.fn(),
    pickDirectoryFromDisk: async () => ({ canceled: false, path: "/example/aster" }),
    registerDirectoryFromDisk: register,
  });
  render(<FactoryWindow />);

  await click(await screen.findByRole("button", { name: "Add a project…" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("That folder could not be opened.");
  expect(read).not.toHaveBeenCalled();

  await click(screen.getByRole("button", { name: "Add a project…" }));
  expect(await screen.findByRole("button", { name: "Project: Aster" })).toBeVisible();
  await act(async () => {});
  expect(register).toHaveBeenLastCalledWith({ path: "/example/aster" });
  expect(read).toHaveBeenCalledWith({ projectKey, repository: repo.name, candidate: undefined });
  expect(prRow(2)).toBeVisible();
});

it.each([1, 120])("reopens the last project after %i minutes and refreshes a morning-old inventory", async (minutes) => {
  window.localStorage.setItem("pwragent.factory.recentProjects", JSON.stringify({ [projectKey]: Date.now() - minutes * 60_000, "directory:/example/cedar": 1 }));
  const read = vi.fn(async () => list(3));
  const cedar = { key: "directory:/example/cedar", label: "Cedar", path: "/example/cedar", origin: { owner: "o", repository: "Cedar" } };
  vi.stubGlobal("pwragent", { listFactoryProjects: async () => [cedar, aster], readFactoryProject: read, openFactoryThread: vi.fn() });
  await act(async () => { render(<FactoryWindow />); });
  // The list, then the read it starts.
  await act(async () => {});
  await act(async () => {});

  expect(screen.getByRole("button", { name: "Project: Aster" })).toBeVisible();
  expect(prRow(3)).toBeVisible();
  expect(read).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledWith({ projectKey, repository: repo.name, candidate: undefined, ...(minutes === 120 ? { refresh: true } : {}) });
  expect(screen.getByText(`${repo.owner}/${repo.name}`)).toBeVisible();
  expect(screen.queryByRole("textbox", { name: /Repository/ })).toBeNull();
});

it("names a project without a GitHub origin instead of reading it", async () => {
  const read = vi.fn();
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [{ key: projectKey, label: "Aster", path: "/example/aster" }],
    readFactoryProject: read, openFactoryThread: vi.fn(),
  });
  render(<FactoryWindow />);

  await click(await screen.findByRole("option", { name: /^Aster\b/ }));
  expect(screen.getByRole("status")).toHaveTextContent("No GitHub origin");
  expect(screen.queryByRole("button", { name: "Refresh pull requests" })).toBeNull();
  expect(screen.queryByText("Read a local branch")).toBeNull();
  expect(read).not.toHaveBeenCalled();
});

it("sorts unopened rows by what GitHub reported with the list and filters the lanes", async () => {
  const model = list(3);
  model.pullRequests[0]!.activity = { checks: "failed", author: "octo", updatedAt: Date.now() - 5 * 60_000, size: { additions: 12, deletions: 3, files: 2 } };
  model.pullRequests[1]!.activity = { checks: "pending" };
  vi.stubGlobal("pwragent", { listFactoryProjects: async () => [aster], readFactoryProject: vi.fn(async () => model), openFactoryThread: vi.fn() });
  render(<FactoryWindow />);
  await load();

  // Kanban is the default view: failing PR in Needs you, running/unopened PRs in Checks & Review.
  const failing = prRow(1);
  expect(within(screen.getByRole("region", { name: "Needs you" })).getByRole("button", { name: /^Improve cache 1\b/ })).toBe(failing);
  expect(cardOf(failing)).toHaveTextContent("Checks failed on GitHub");
  expect(cardOf(failing)).toHaveTextContent("octo");
  expect(cardOf(failing)).toHaveTextContent("+12 −3");
  // The button names the card; the rest of the card describes it.
  expect(failing).toHaveAccessibleName("Improve cache 1 #1");
  expect(failing).toHaveAccessibleDescription(/Verify needs you/);
  expect(cardOf(within(screen.getByRole("region", { name: "Checks & Review" })).getByRole("button", { name: /^Improve cache 2\b/ }))).toHaveTextContent("Checks in progress");
  expect(cardOf(prRow(3))).toHaveTextContent("Open to read evidence");

  // Switch to List view to use the lane filters.
  const viewSwitch = within(screen.getByRole("group", { name: "Board view" }));
  expect(viewSwitch.getByRole("button", { name: "Kanban" })).toHaveAttribute("aria-pressed", "true");
  await click(viewSwitch.getByRole("button", { name: "List" }));
  expect(viewSwitch.getByRole("button", { name: "List" })).toHaveAttribute("aria-pressed", "true");

  expect(cardOf(within(screen.getByRole("region", { name: "Agents working" })).getByRole("button", { name: /^Improve cache 2\b/ }))).toHaveTextContent("Checks in progress");

  const filters = within(screen.getByRole("group", { name: "Show lanes" }));
  expect(filters.getByRole("button", { name: "All 3" })).toHaveAttribute("aria-pressed", "true");
  await click(filters.getByRole("button", { name: "Needs you 1" }));
  expect(screen.getByRole("region", { name: "Needs you" })).toBeVisible();
  expect(screen.queryByRole("region", { name: "Agents working" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Waiting" })).toBeNull();
});

it("scores landing risk from the selected PR's changed files and checks", async () => {
  const model = list(1);
  const pullRequest = model.pullRequests[0]!;
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster], openFactoryThread: vi.fn(),
    readFactoryProject: vi.fn(async (request: FactoryProjectReadRequest): Promise<FactoryProjectProjection> => request.selection ? {
      ...model,
      selected: {
        kind: "observed",
        evidence: {
          pullRequest, revision: { headOid, baseOid }, revisionState: "current", ci: "passed", review: "absent",
          reviewCoverage: "complete", digest: "synthetic", candidate: { kind: "none" }, receipts: [],
        },
        change: {
          files: [{ path: "packages/sqlite-storage/src/migrations/0193.ts", additions: 40, deletions: 0 }, { path: "docs/cache.md", additions: 4, deletions: 1 }],
          truncated: false, additions: 44, deletions: 1, changedFiles: 2, visualProof: false,
        },
      },
    } : model),
  });
  render(<FactoryWindow />);
  await load();
  await click(prRow(1));

  const risk = within(screen.getByRole("region", { name: "Landing risk" }));
  // Impact large and rollback high from the migration, verification good: 14.5 to 18.5 of 7.5.
  expect(risk.getByText("Medium to high")).toBeVisible();
  expect(risk.getByText("Score 1.93 to 2.47 of 3")).toBeVisible();
  expect(risk.getByText("packages/sqlite-storage/src/migrations/0193.ts · migration")).toBeVisible();
  expect(risk.getAllByText("not assessed")).toHaveLength(2);
  // Nothing moved, so the object IDs stay folded.
  expect(within(screen.getByRole("complementary")).getByText("PR head")).not.toBeVisible();
});

it("waits for the network before reading the project it reopens on", async () => {
  window.localStorage.setItem("pwragent.factory.recentProjects", JSON.stringify({ [projectKey]: 2 }));
  const onLine = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
  const read = vi.fn(async () => list(1));
  vi.stubGlobal("pwragent", { listFactoryProjects: async () => [aster], readFactoryProject: read, openFactoryThread: vi.fn() });
  await act(async () => { render(<FactoryWindow />); });
  await act(async () => {});
  expect(screen.getByRole("button", { name: "Project: Aster" })).toBeVisible();
  expect(read).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();

  onLine.mockReturnValue(true);
  await act(async () => { window.dispatchEvent(new Event("online")); });
  await act(async () => {});
  expect(read).toHaveBeenCalledOnce();
  expect(prRow(1)).toBeVisible();
});

it("displays Autopilot mode pill, spend readout, Policy & Observe Ledger panel, and drawer run timeline controls", async () => {
  const model = list(1);
  const baseSnapshot = {
    projectKey,
    repository: "northwind-labs/Aster",
    policy: {
      source: {
        ref: "refs/remotes/origin/main",
        commitOid: headOid,
        path: ".pwragent/factory.toml",
        found: true,
        rawToml: "[autopilot]\nmode = \"observe\"\n",
      },
      autopilot: { mode: "observe", dailySpendUsd: 30, maxConcurrentRuns: 3 },
      intake: { label: "factory", redMain: true },
      triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
      verify: { commands: [], uiPaths: [] },
      review: { maxRounds: 3, laterRounds: "new_diff" },
      seats: {
        byBand: { low: 0, medium: 1, high: 2 },
        alwaysHuman: ["AGENTS.md", ".pwragent/factory.toml"],
        agentApprovalCounts: false,
      },
    },
    policyWarnings: [],
    todaySpendUsd: 4.2,
    dailySpendCapUsd: 30,
    activeRunCount: 0,
    maxConcurrentRuns: 3,
    runs: [
      {
        id: "run-412",
        projectKey,
        repository: "northwind-labs/Aster",
        sourceKey: "pr:repo-A:1",
        source: {
          kind: "manual_pr",
          repository: "northwind-labs/Aster",
          repositoryId: "repo-A",
          prNumber: 1,
          url: "https://github.com/northwind-labs/Aster/pull/1",
        },
        title: "Improve cache 1",
        referenceLabel: "#1",
        policy: {
          source: { ref: "refs/remotes/origin/main", commitOid: headOid, path: ".pwragent/factory.toml", found: true },
          autopilot: { mode: "observe", dailySpendUsd: 30, maxConcurrentRuns: 3 },
          intake: { label: "factory", redMain: true },
          triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
          verify: { commands: [], uiPaths: [] },
          review: { maxRounds: 3, laterRounds: "new_diff" },
          seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: ["AGENTS.md"], agentApprovalCounts: false },
        },
        stage: "review",
        status: "waiting",
        prNumber: 1,
        prUrl: "https://github.com/northwind-labs/Aster/pull/1",
        headOid,
        baseOid,
        changedFiles: [],
        spec: { required: false, approved: true },
        review: { round: 0, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
        threads: {},
        steps: [
          {
            id: "attached",
            stage: "build",
            kind: "attached_pr",
            status: "done",
            title: "Attached to PR #1",
            detail: "Manual pull request observed by Autopilot",
            undoNote: "git revert aaaaaaa",
            wouldHave: "Start managed review round 1",
            startedAt: observedAt,
            completedAt: observedAt,
          },
        ],
        spendUsd: 0.45,
        revision: 1,
        createdAt: observedAt,
        updatedAt: observedAt,
      },
    ],
    observeSummary: {
      windowDays: 9,
      rows: [
        {
          step: "start_review",
          label: "Managed review",
          wouldHaveCount: 4,
          wouldHaveSummary: "4 reviews",
          personDidSummary: "4 ran",
          agreedPercent: 100,
          resolvedCount: 4,
        },
      ],
      mergedCount: 2,
      revertedCount: 0,
      spendUsd: 4.2,
      capUsd: 270,
    },
    observeEntries: [],
    observedAt,
  };
  let currentStatus: "waiting" | "paused" | "taken_over" = "waiting";
  const autopilot = vi.fn(async (cmd: { action: string }) => {
    if (cmd.action === "pause") currentStatus = "paused";
    if (cmd.action === "take_over") currentStatus = "taken_over";
    return {
      ...baseSnapshot,
      runs: [{ ...baseSnapshot.runs[0]!, status: currentStatus }],
    };
  });
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    readFactoryProject: vi.fn(async () => model),
    factoryAutopilot: autopilot,
    openFactoryThread: vi.fn(),
  });

  render(<FactoryWindow />);
  await load();

  expect(await screen.findByText("Today $4.20 of $30")).toBeVisible();
  const modePill = screen.getByRole("button", { name: /Autopilot · Observe/ });
  expect(modePill).toBeVisible();

  // Open row to see Run timeline, undo note, observe note, and Pause/Take over controls.
  await click(prRow(1));
  const drawer = within(screen.getByRole("complementary"));
  await click(drawer.getByRole("tab", { name: /^Timeline & Threads/ }));
  expect(drawer.getByRole("heading", { name: "Run timeline" })).toBeVisible();
  expect(drawer.getByText(/git revert aaaaaaa/)).toBeVisible();
  expect(drawer.getByText(/Start managed review round 1/)).toBeVisible();
  await click(drawer.getByRole("button", { name: "Pause run" }));
  expect(autopilot).toHaveBeenCalledWith(expect.objectContaining({ action: "pause", runId: "run-412" }));

  // Toggle Policy & Observe Ledger panel via mode pill.
  await click(modePill);
  expect(screen.getByRole("heading", { name: "Autopilot policy & observe ledger" })).toBeVisible();
  expect(screen.getByText("Managed review")).toBeVisible();
  expect(screen.getByText("100%")).toBeVisible();
  const browser = vi.spyOn(window, "open").mockReturnValue(null);
  await click(screen.getByRole("button", { name: "Edit policy on GitHub" }));
  expect(browser).toHaveBeenCalledWith("https://github.com/northwind-labs/Aster/edit/main/.pwragent/factory.toml", "_blank", "noopener,noreferrer");
  await click(screen.getByRole("button", { name: "Back to board" }));
  await click(screen.getByRole("button", { name: "Set up semi-auto" }));
  expect(screen.getByRole("heading", { name: "Set up semi-auto" })).toBeVisible();
});

it("walks through curated semi-auto queues with Pass, Snooze, gated Close & Settle, message + review timing, Squash merge, and client auto-merge", async () => {
  const model: FactoryProjectProjection = {
    projectKey,
    repository: repo,
    authority: { source: "local_owner_github", observedAt },
    inventory: "observed",
    truncated: false,
    pullRequests: [
      {
        number: 1,
        title: "Fix retry backoff",
        url: "https://github.com/northwind-labs/Aster/pull/1",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid, baseOid },
        activity: { author: "alice", checks: "failed", review: "changes_requested", size: { additions: 12, deletions: 4, files: 2 } },
      },
      {
        number: 2,
        title: "Tighten SQLite cache",
        url: "https://github.com/northwind-labs/Aster/pull/2",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid, baseOid },
        activity: { author: "bob", checks: "passed", review: "approved", size: { additions: 30, deletions: 8, files: 3 } },
      },
    ],
  };

  const semiAutoPolicy = {
    source: { ref: "refs/remotes/origin/main", commitOid: headOid, path: ".pwragent/factory.toml", found: true },
    autopilot: { mode: "semi_auto" as const, dailySpendUsd: 30, maxConcurrentRuns: 3 },
    intake: { label: "factory", redMain: true },
    triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
    verify: { commands: [], uiPaths: [] },
    review: { maxRounds: 3, laterRounds: "new_diff" as const },
    seats: { byBand: { low: 0 as const, medium: 1 as const, high: 2 as const }, alwaysHuman: ["AGENTS.md"], agentApprovalCounts: false },
  };

  let armedAutoMerge = false;
  const buildSnap = () => ({
    projectKey,
    repository: "northwind-labs/Aster",
    policy: semiAutoPolicy,
    policyWarnings: [],
    todaySpendUsd: 1.5,
    dailySpendCapUsd: 30,
    activeRunCount: 0,
    maxConcurrentRuns: 3,
    linkedThreadsByPrUrl: {
      "https://github.com/northwind-labs/aster/pull/1": {
        backend: "codex",
        threadId: "thr-1",
        threadRef: "pwragent://thread/thr-1?backend=codex",
        title: "Fix retry thread",
        running: false,
        openPrCount: 1,
        canCloseAndSettle: true,
      },
      "https://github.com/northwind-labs/aster/pull/2": {
        backend: "codex",
        threadId: "thr-2",
        threadRef: "pwragent://thread/thr-2?backend=codex",
        title: "Multi-PR thread",
        running: false,
        openPrCount: 2,
        canCloseAndSettle: false,
      },
    },
    runs: [
      {
        id: "run-1",
        projectKey,
        repository: "northwind-labs/Aster",
        sourceKey: "pr:repo-A:1",
        source: { kind: "manual_pr" as const, repository: "northwind-labs/Aster", repositoryId: "repo-A", prNumber: 1, url: "https://github.com/northwind-labs/Aster/pull/1" },
        title: "Fix retry backoff",
        referenceLabel: "#1",
        policy: semiAutoPolicy,
        stage: "verify" as const,
        status: "needs_you" as const,
        prNumber: 1,
        prUrl: "https://github.com/northwind-labs/Aster/pull/1",
        prLifecycle: "open" as const,
        headOid,
        baseOid,
        changedFiles: ["src/retry.ts"],
        spec: { required: false, approved: true },
        review: { round: 0, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
        threads: {},
        steps: [],
        spendUsd: 0.75,
        revision: 1,
        createdAt: observedAt,
        updatedAt: observedAt,
      },
      {
        id: "run-2",
        projectKey,
        repository: "northwind-labs/Aster",
        sourceKey: "pr:repo-A:2",
        source: { kind: "manual_pr" as const, repository: "northwind-labs/Aster", repositoryId: "repo-A", prNumber: 2, url: "https://github.com/northwind-labs/Aster/pull/2" },
        title: "Tighten SQLite cache",
        referenceLabel: "#2",
        policy: semiAutoPolicy,
        stage: "land" as const,
        status: "waiting" as const,
        prNumber: 2,
        prUrl: "https://github.com/northwind-labs/Aster/pull/2",
        prLifecycle: "open" as const,
        mergeableState: "clean" as const,
        headOid,
        baseOid,
        changedFiles: ["src/cache.ts"],
        spec: { required: false, approved: true },
        review: { round: 1, maxRounds: 3, postedFindingKeys: [], settled: true, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
        threads: {},
        steps: [],
        spendUsd: 0.75,
        clientMergeQueue: armedAutoMerge
          ? { prNumber: 2, prUrl: "https://github.com/northwind-labs/Aster/pull/2", headOid, method: "squash" as const, armedAt: observedAt, armedBy: "operator", status: "waiting" as const, updatedAt: observedAt }
          : undefined,
        revision: 1,
        createdAt: observedAt,
        updatedAt: observedAt,
      },
    ],
    observeSummary: { windowDays: 9, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 1.5, capUsd: 270 },
    observeEntries: [],
    observedAt,
  });

  const autopilot = vi.fn(async (cmd: { action: string }) => {
    if (cmd.action === "queue_client_auto_merge") armedAutoMerge = true;
    if (cmd.action === "cancel_client_auto_merge") armedAutoMerge = false;
    return buildSnap();
  });

  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    readFactoryProject: vi.fn(async () => model),
    factoryAutopilot: autopilot,
    openFactoryThread: vi.fn(),
  });

  render(<FactoryWindow />);
  await load();

  expect(await screen.findByRole("button", { name: /Autopilot · Semi-auto/ })).toBeVisible();

  // Launch "Review needs you" walkthrough queue (scoped to launcher bar so it does not collide with row track text).
  const walkthroughBar = screen.getByRole("group", { name: "Semi-auto walkthrough" });
  await click(within(walkthroughBar).getByRole("button", { name: /Review needs you/ }));
  expect(screen.getByRole("heading", { name: "Fix retry backoff" })).toBeVisible();
  // Sole remaining open PR on thr-1 -> offers "Close PR & settle thread".
  expect(screen.getByRole("button", { name: "Close PR & settle thread" })).toBeVisible();

  // Dispatch message + schedule review after message.
  fireEvent.change(screen.getByLabelText("Message for linked thread"), { target: { value: "Fix the failing retry assertion" } });
  await click(screen.getByRole("button", { name: "Review after message" }));
  await click(screen.getByRole("button", { name: "Send message, then schedule review" }));
  expect(autopilot).toHaveBeenCalledWith(expect.objectContaining({
    action: "dispatch_thread_message",
    threadRef: "pwragent://thread/thr-1?backend=codex",
    message: "Fix the failing retry assertion",
    reviewTiming: "after_message",
  }));

  // Pass for now moves past PR #1 and shows Reset passed.
  await click(screen.getByRole("button", { name: "Pass for now" }));
  expect(screen.getByRole("button", { name: /Reset passed/ })).toBeVisible();

  // Switch to "Ready to merge" queue -> PR #2.
  const queueSwitcher = screen.getByRole("group", { name: "Walkthrough queues" });
  await click(within(queueSwitcher).getByRole("button", { name: /Ready to merge/ }));
  expect(screen.getByRole("heading", { name: "Tighten SQLite cache" })).toBeVisible();
  // Thread has 2 open PRs -> MUST NOT offer "Close PR & settle thread", only "Close PR".
  expect(screen.queryByRole("button", { name: "Close PR & settle thread" })).toBeNull();
  expect(screen.getByRole("button", { name: "Close PR" })).toBeVisible();

  // Queue client-side auto-merge, then cancel it.
  await click(screen.getByRole("button", { name: "Queue client auto-merge" }));
  expect(autopilot).toHaveBeenCalledWith(expect.objectContaining({
    action: "queue_client_auto_merge",
    prNumber: 2,
    headOid,
  }));
  await click(await screen.findByRole("button", { name: "Cancel client auto-merge" }));
  expect(autopilot).toHaveBeenCalledWith(expect.objectContaining({
    action: "cancel_client_auto_merge",
    runId: "run-2",
  }));

  // Snooze PR #2 for 2 hours.
  await click(screen.getByRole("button", { name: "Snooze 2h" }));
  expect(autopilot).toHaveBeenCalledWith(expect.objectContaining({
    action: "snooze_run",
    prNumber: 2,
  }));
});

it("renders live Kanban columns, collapsible Snoozed/Intake shelf, linked thread drawer actions, and 2D keyboard navigation", async () => {
  const model = list(5);
  // PR #1: Needs you (merge conflicts)
  model.pullRequests[0]!.activity = { checks: "passed", author: "alice" };
  model.pullRequests[0]!.localState = {
    threads: [],
    agentRunning: false,
    snoozed: false,
    settled: false,
    mergeable: "conflicting",
  };
  // PR #2: Draft / Building (draft + active local agent thread)
  model.pullRequests[1]!.draft = true;
  model.pullRequests[1]!.localState = {
    threads: [{ threadRef: "pwragent://thread/t-build?backend=codex", running: true, snoozed: false, settled: false }],
    agentRunning: true,
    snoozed: false,
    settled: false,
  };
  // PR #3: Checks & Review (checks running)
  model.pullRequests[2]!.activity = { checks: "pending", author: "bob" };
  // PR #4: Ready to land (checks passed + managed review settled + mergeable)
  model.pullRequests[3]!.activity = { checks: "passed", author: "carol" };
  model.pullRequests[3]!.localState = {
    threads: [{ threadRef: "pwragent://thread/t-ready?backend=codex", running: false, snoozed: false, settled: false }],
    agentRunning: false,
    snoozed: false,
    settled: false,
    managedReview: "settled",
    mergeable: "mergeable",
  };
  // PR #5: Snoozed / Intake (snoozed local thread)
  model.pullRequests[4]!.activity = { checks: "passed", author: "dave" };
  model.pullRequests[4]!.localState = {
    threads: [{ threadRef: "pwragent://thread/t-snoozed?backend=codex", running: false, snoozed: true, snoozedUntil: Date.now() + 3_600_000, settled: false }],
    agentRunning: false,
    snoozed: true,
    snoozedUntil: Date.now() + 3_600_000,
    settled: false,
  };

  const openThread = vi.fn(async () => {});
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    readFactoryProject: vi.fn(async () => model),
    openFactoryThread: openThread,
  });

  render(<FactoryWindow />);
  await load();

  expect(cardOf(within(screen.getByRole("region", { name: "Needs you" })).getByRole("button", { name: /^Improve cache 1\b/ }))).toHaveTextContent("Conflicts");
  expect(cardOf(within(screen.getByRole("region", { name: "Draft / Building" })).getByRole("button", { name: /^Improve cache 2\b/ }))).toHaveTextContent("Draft · Agent running");
  expect(cardOf(within(screen.getByRole("region", { name: "Checks & Review" })).getByRole("button", { name: /^Improve cache 3\b/ }))).toHaveTextContent("Checks running");
  expect(cardOf(within(screen.getByRole("region", { name: "Ready to land" })).getByRole("button", { name: /^Improve cache 4\b/ }))).toHaveTextContent("Mergeable");

  // Snoozed / Intake shelf starts collapsed to stay out of the main visual path.
  const snoozedToggle = screen.getByRole("button", { name: /Snoozed \/ Intake/ });
  expect(snoozedToggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("button", { name: /^Improve cache 5\b/ })).toBeNull();

  // Expand Snoozed / Intake shelf to reveal PR #5.
  await click(snoozedToggle);
  expect(snoozedToggle).toHaveAttribute("aria-expanded", "true");
  expect(cardOf(within(screen.getByRole("region", { name: "Snoozed / Intake" })).getByRole("button", { name: /^Improve cache 5\b/ }))).toHaveTextContent("Snoozed");

  // 2D keyboard navigation across columns with ArrowRight / ArrowLeft.
  const card1 = prRow(1);
  card1.focus();
  fireEvent.keyDown(card1, { key: "ArrowRight" });
  expect(document.activeElement).toBe(prRow(2));
  fireEvent.keyDown(prRow(2), { key: "ArrowRight" });
  expect(document.activeElement).toBe(prRow(3));
  fireEvent.keyDown(prRow(3), { key: "ArrowRight" });
  expect(document.activeElement).toBe(prRow(4));
  fireEvent.keyDown(prRow(4), { key: "ArrowLeft" });
  expect(document.activeElement).toBe(prRow(3));

  // Clicking a Kanban card opens Decision Drawer with linked thread action, and Escape restores focus.
  await click(prRow(4));
  const drawer = within(screen.getByRole("complementary"));
  await click(drawer.getByRole("button", { name: "Open thread" }));
  expect(openThread).toHaveBeenCalledWith("pwragent://thread/t-ready?backend=codex");
  await click(drawer.getByRole("tab", { name: /^Timeline & Threads/ }));
  expect(drawer.getByRole("region", { name: "Linked PwrAgent threads" })).toBeVisible();
  expect(drawer.getByText("Managed review settled at current head")).toBeVisible();

  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(document.activeElement).toBe(prRow(4));
});

it("anchors the selected card's own Kanban column beside the open drawer in every column instead of the wrapped board", async () => {
  const model = list(6);
  model.pullRequests[0]!.activity = { checks: "passed" };
  model.pullRequests[0]!.localState = { threads: [], agentRunning: false, snoozed: false, settled: false, mergeable: "conflicting" };
  model.pullRequests[1]!.draft = true;
  model.pullRequests[2]!.activity = { checks: "pending" };
  model.pullRequests[3]!.activity = { checks: "passed" };
  model.pullRequests[3]!.localState = {
    threads: [], agentRunning: false, snoozed: false, settled: false, managedReview: "settled", mergeable: "mergeable",
  };
  model.pullRequests[4]!.activity = { checks: "pending" };
  model.pullRequests[5]!.localState = {
    threads: [{ threadRef: "pwragent://thread/t-snoozed?backend=codex", running: false, snoozed: true, snoozedUntil: Date.now() + 3_600_000, settled: false }],
    agentRunning: false, snoozed: true, snoozedUntil: Date.now() + 3_600_000, settled: false,
  };
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    readFactoryProject: vi.fn(async () => model),
    openFactoryThread: vi.fn(async () => {}),
  });
  const scrolled: Element[] = [];
  const scrollIntoView = vi.fn(function scrollIntoView(this: Element, options?: ScrollIntoViewOptions | boolean) {
    expect(options).toEqual({ block: "nearest" });
    scrolled.push(this);
  });
  Object.defineProperty(Element.prototype, "scrollIntoView", { value: scrollIntoView, configurable: true, writable: true });

  try {
    render(<FactoryWindow />);
    await load();
    const queue = screen.getByRole("region", { name: "Outcomes" });
    const primary = ["Needs you", "Draft / Building", "Checks & Review", "Ready to land"] as const;
    const placements: [number, (typeof primary)[number]][] = [[1, "Needs you"], [2, "Draft / Building"], [3, "Checks & Review"], [4, "Ready to land"]];

    for (const [number, column] of placements) {
      await click(prRow(number));
      expect(screen.getByRole("complementary")).toBeVisible();
      // The open drawer never leaves the four columns to wrap: only the selected card's column is the board.
      for (const other of primary) {
        if (other === column) expect(within(queue).getByRole("region", { name: other })).toBeVisible();
        else expect(within(queue).queryByRole("region", { name: other })).toBeNull();
      }
      const card = within(within(queue).getByRole("region", { name: column })).getByRole("button", { name: new RegExp(`^Improve cache ${number}\\b`) });
      expect(card).toHaveAttribute("aria-expanded", "true");
      expect(scrolled.at(-1)).toBe(card);
      const switcher = within(queue).getByRole("group", { name: "Board columns" });
      expect(within(switcher).getByRole("button", { pressed: true })).toHaveAccessibleName(new RegExp(`^${column.replace(" / Building", "")}\\b`));

      // Escape restores the four-column board and focuses the selected card on it.
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("complementary")).toBeNull();
      for (const other of primary) expect(within(queue).getByRole("region", { name: other })).toBeVisible();
      expect(document.activeElement).toBe(prRow(number));
    }

    // ArrowUp/ArrowDown stay in the active column; ArrowLeft/ArrowRight move the rail to a neighbouring column.
    await click(prRow(3));
    prRow(3).focus();
    fireEvent.keyDown(prRow(3), { key: "ArrowDown" });
    expect(document.activeElement).toBe(prRow(5));
    fireEvent.keyDown(prRow(5), { key: "ArrowUp" });
    expect(document.activeElement).toBe(prRow(3));
    await act(async () => { fireEvent.keyDown(prRow(3), { key: "ArrowRight" }); });
    expect(within(queue).getByRole("region", { name: "Ready to land" })).toBeVisible();
    expect(document.activeElement).toBe(prRow(4));
    await act(async () => { fireEvent.keyDown(prRow(4), { key: "ArrowLeft" }); });
    expect(document.activeElement).toBe(prRow(3));
    // Escape from a card in the rail closes the drawer as it does from the drawer.
    fireEvent.keyDown(prRow(3), { key: "Escape" });
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(document.activeElement).toBe(prRow(3));
    await click(prRow(3));

    // The switcher shows another column without changing the selection, and a new selection re-anchors the rail.
    const switcher = within(queue).getByRole("group", { name: "Board columns" });
    await click(within(switcher).getByRole("button", { name: /^Needs you\b/ }));
    expect(within(queue).getByRole("region", { name: "Needs you" })).toBeVisible();
    expect(within(screen.getByRole("complementary")).getByRole("heading", { name: "Improve cache 3" })).toBeVisible();
    await click(prRow(1));
    await click(within(switcher).getByRole("button", { name: /^Snoozed\b/ }));
    await click(within(within(queue).getByRole("region", { name: "Snoozed / Intake" })).getByRole("button", { name: /^Improve cache 6\b/ }));
    expect(within(queue).getByRole("region", { name: "Snoozed / Intake" })).toBeVisible();
    expect(within(switcher).getByRole("button", { pressed: true })).toHaveAccessibleName(/^Snoozed\b/);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Improve cache 6\b/ }));
  } finally {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  }
});

it("keeps the Snoozed / Intake shelf open for a shelf card selected without a click, so the closed drawer can return focus to it", () => {
  const model = list(2);
  model.pullRequests[1]!.localState = {
    threads: [{ threadRef: "pwragent://thread/t-snoozed?backend=codex", running: false, snoozed: true, snoozedUntil: Date.now() + 3_600_000, settled: false }],
    agentRunning: false, snoozed: true, snoozedUntil: Date.now() + 3_600_000, settled: false,
  };
  const rows = factoryRows(model, undefined, new Map());
  const snoozed = rows.find((row) => row.pr?.number === 2)!;
  // A voice or UI command selects the snoozed row: no card was clicked.
  const view = render(<FactoryKanbanView rows={rows} selectedKey={snoozed.key} drawerOpen onSelect={() => {}} />);
  expect(within(screen.getByRole("region", { name: "Snoozed / Intake" })).getByRole("button", { name: /^Improve cache 2\b/ })).toBeVisible();

  view.rerender(<FactoryKanbanView rows={rows} onSelect={() => {}} />);
  expect(screen.getByRole("button", { name: /Snoozed \/ Intake/ })).toHaveAttribute("aria-expanded", "true");
  expect(within(screen.getByRole("region", { name: "Snoozed / Intake" })).getByRole("button", { name: /^Improve cache 2\b/ })).toBeVisible();
});

it("persists Kanban / List view selection across remounts", async () => {
  const model = list(1);
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    readFactoryProject: vi.fn(async () => model),
    openFactoryThread: vi.fn(),
  });

  const first = render(<FactoryWindow />);
  await load();
  await click(within(screen.getByRole("group", { name: "Board view" })).getByRole("button", { name: "List" }));
  first.unmount();

  render(<FactoryWindow />);
  expect(await screen.findByRole("group", { name: "Show lanes" })).toBeVisible();
  expect(within(screen.getByRole("group", { name: "Board view" })).getByRole("button", { name: "List" })).toHaveAttribute("aria-pressed", "true");
});

it("resets the Snoozed/Intake shelf on project switch and keeps a conflicting PR in Needs you after opening its drawer", async () => {
  const birch = {
    key: "directory:/example/birch",
    label: "Birch",
    path: "/example/birch",
    origin: { owner: "northwind-labs", repository: "Birch" },
  };
  const asterModel = list(2);
  asterModel.pullRequests[0]!.revision = { headOid, baseOid };
  asterModel.pullRequests[0]!.activity = { checks: "passed", author: "alice" };
  asterModel.pullRequests[0]!.localState = {
    threads: [],
    agentRunning: false,
    snoozed: false,
    settled: false,
    mergeable: "conflicting",
  };
  asterModel.pullRequests[1]!.localState = {
    threads: [{ threadRef: "pwragent://thread/a-snoozed?backend=codex", running: false, snoozed: true, snoozedUntil: Date.now() + 60_000, settled: false }],
    agentRunning: false,
    snoozed: true,
    snoozedUntil: Date.now() + 60_000,
    settled: false,
  };

  const birchModel: FactoryProjectProjection = {
    projectKey: birch.key,
    repository: { host: "github.com", owner: "northwind-labs", name: "Birch", id: "repo-B" },
    authority: { source: "local_owner_github", observedAt },
    inventory: "observed",
    truncated: false,
    pullRequests: [{
      number: 9,
      title: "Birch snoozed PR",
      url: "https://github.com/northwind-labs/Birch/pull/9",
      lifecycle: "open",
      draft: false,
      firstParty: true,
      localState: {
        threads: [{ threadRef: "pwragent://thread/b-snoozed?backend=codex", running: false, snoozed: true, snoozedUntil: Date.now() + 60_000, settled: false }],
        agentRunning: false,
        snoozed: true,
        snoozedUntil: Date.now() + 60_000,
        settled: false,
      },
    }],
  };

  const read = vi.fn(async (request: FactoryProjectReadRequest): Promise<FactoryProjectProjection> => {
    if (request.projectKey === birch.key) return birchModel;
    if (!request.selection) return asterModel;
    return {
      ...asterModel,
      selected: {
        kind: "observed",
        evidence: {
          pullRequest: { ...asterModel.pullRequests[0]!, activity: undefined, localState: undefined },
          revision: { headOid, baseOid },
          revisionState: "current",
          ci: "passed",
          review: "inconclusive",
          reviewCoverage: "complete",
          candidate: { kind: "none" },
          receipts: [],
          digest: "conflicting-fixture",
        },
      },
    };
  });

  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster, birch],
    readFactoryProject: read,
    openFactoryThread: vi.fn(async () => {}),
  });

  render(<FactoryWindow />);
  await load();

  // Clicking the conflicting PR loads evidence and MUST keep it in Needs you.
  await click(prRow(1));
  expect(screen.getByRole("complementary")).toBeVisible();
  expect(cardOf(within(screen.getByRole("region", { name: "Needs you" })).getByRole("button", { name: /^Improve cache 1\b/ }))).toHaveTextContent("Conflicts");

  // Explicitly expand and then collapse Snoozed / Intake on Aster (sets user override = false).
  const asterToggle = screen.getByRole("button", { name: /Snoozed \/ Intake/ });
  await click(asterToggle);
  expect(asterToggle).toHaveAttribute("aria-expanded", "true");
  await click(asterToggle);
  expect(asterToggle).toHaveAttribute("aria-expanded", "false");

  // Switching to Birch (whose ONLY PR is snoozed) must reset the shelf override so Birch auto-expands.
  await click(screen.getByRole("button", { name: /^Project: Aster/ }));
  await click(await screen.findByRole("option", { name: /^Birch\b/ }));
  const birchCard = await screen.findByRole("button", { name: /^Birch snoozed PR\b/ });
  expect(birchCard).toBeVisible();
});

it("omits snoozed indicator on active Autopilot runs and does not mislabel external PRs as intake", async () => {
  const model = list(2);
  // PR #1: snoozed linked thread, but an active Autopilot run is working on it.
  model.pullRequests[0]!.revision = { headOid, baseOid };
  model.pullRequests[0]!.localState = {
    threads: [{ threadRef: "pwragent://thread/t-snoozed?backend=codex", running: false, snoozed: true, snoozedUntil: Date.now() + 60_000, settled: false }],
    agentRunning: false,
    snoozed: true,
    snoozedUntil: Date.now() + 60_000,
    settled: false,
  };
  // PR #2: external fork PR (lands in Snoozed / Intake shelf, but is NOT lane === "Intake").
  model.pullRequests[1]!.firstParty = false;

  const activeRun = {
    id: "run-active-1",
    projectKey,
    repository: `${repo.owner}/${repo.name}`,
    sourceKey: `manual_pr:${repo.id}:1`,
    source: {
      kind: "manual_pr" as const,
      repository: `${repo.owner}/${repo.name}`,
      repositoryId: repo.id,
      prNumber: 1,
      url: model.pullRequests[0]!.url,
    },
    title: "Improve cache 1",
    referenceLabel: "#1",
    prNumber: 1,
    policy: {
      source: { ref: "refs/remotes/origin/main", commitOid: headOid, path: ".pwragent/factory.toml", found: true },
      autopilot: { mode: "enforce" as const, dailySpendUsd: 60, maxConcurrentRuns: 3 },
      intake: { label: "factory", redMain: true },
      triage: { specNeededThreshold: 0.6, sensitiveForcesHuman: true },
      verify: { commands: [], uiPaths: [] },
      review: { maxRounds: 3, laterRounds: "new_diff" as const },
      seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: ["AGENTS.md"], agentApprovalCounts: false },
    },
    stage: "build" as const,
    status: "active" as const,
    activeRole: "Builder" as const,
    activeSummary: "Builder working",
    changedFiles: [],
    spec: { required: false, approved: false },
    review: { round: 0, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
    threads: {},
    steps: [],
    spendUsd: 0,
    revision: 1,
    createdAt: observedAt,
    updatedAt: observedAt,
  };

  const snapshot = {
    projectKey,
    repository: `${repo.owner}/${repo.name}`,
    policy: activeRun.policy,
    todaySpendUsd: 0,
    dailySpendCapUsd: 60,
    runs: [activeRun],
    observeLedger: [],
  };

  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    readFactoryProject: vi.fn(async () => model),
    factoryAutopilot: vi.fn(async () => snapshot),
    openFactoryThread: vi.fn(async () => {}),
  });

  render(<FactoryWindow />);
  await load();

  const card1 = await within(screen.getByRole("region", { name: "Draft / Building" }))
    .findByRole("button", { name: /^Improve cache 1\b/ });
  expect(cardOf(card1)).toHaveTextContent("Builder running");
  expect(cardOf(card1)).not.toHaveTextContent("Snoozed");

  const snoozedToggle = screen.getByRole("button", { name: /Snoozed \/ Intake/ });
  expect(snoozedToggle).not.toHaveTextContent(/intake$/i);
  expect(snoozedToggle).not.toHaveTextContent(/\b1 intake\b/i);
});

it("hands off ten selected PRs once each and retries only the failed delivery", async () => {
  const inventory = list(11);
  for (const pr of inventory.pullRequests) {
    pr.localState = {
      threads: [{ threadRef: `pwragent://thread/t${pr.number}?backend=codex`, running: false, snoozed: false, settled: false }],
      agentRunning: false, snoozed: false, settled: false,
    };
  }
  inventory.pullRequests[10]!.localState = undefined;
  let fail = true;
  const submit = vi.fn(async ({ threadId }: { threadId: string }) => {
    if (fail && threadId === "t2") throw new Error("Owner offline");
    return { queueStatus: "queued" };
  });
  const read = vi.fn(async () => inventory);
  const open = vi.fn(async () => {});
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster], openFactoryThread: open,
    readFactoryProject: read, submitThreadReply: submit, listThreadTodos: async () => ({ todos: [
      { id: "prepared", backend: "codex", threadId: "t2", title: "Decide on cancellation",
        action: { type: "merge_pull_request", pullRequest: inventory.pullRequests[1]!.url },
        sourceProject: { key: "directory:/worktree", path: "/worktree" } },
      { id: "routed", backend: "codex", threadId: "t2", title: "Approval for another project", targetProject: { key: "elsewhere" } },
    ] }),
  });
  const view = render(<FactoryWindow />);
  await load();
  await click(await screen.findByRole("button", { name: "Prepare" }));
  await click(screen.getByRole("button", { name: "Select eligible" }));
  fireEvent.change(screen.getByLabelText("Note for #2"), { target: { value: "Cover cancellation" } });
  fireEvent.change(screen.getByLabelText("Note for #8"), { target: { value: "Verify migration rollback" } });
  await click(screen.getByRole("button", { name: "Send 10 next steps" }));
  await screen.findByText("Owner offline");
  expect(submit).toHaveBeenCalledTimes(10);
  expect(submit.mock.calls[1]?.[0]).toMatchObject({ threadId: "t2", input: [{ text: expect.stringContaining("Cover cancellation") }] });
  expect(submit.mock.calls[7]?.[0]).toMatchObject({ threadId: "t8", input: [{ text: expect.stringContaining("Verify migration rollback") }] });
  fail = false;
  await click(screen.getByRole("button", { name: "Send 1 next step" }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(11));
  expect(submit.mock.calls[10]?.[0].threadId).toBe("t2");
  expect(read).toHaveBeenCalledTimes(1);
  view.unmount();
  render(<FactoryWindow />);
  await click(await screen.findByRole("button", { name: /^To-dos\b/ }));
  const history = within(screen.getByRole("region", { name: "Recent handoffs" }));
  // Each handoff row: its PR chip and one Open thread button.
  expect(history.getAllByRole("button", { name: /^Open thread/ })).toHaveLength(10);
  expect(await screen.findByText("Decide on cancellation")).toBeVisible();
  expect(screen.queryByText("Approval for another project")).toBeNull();
  await click(history.getByRole("button", { name: "Open thread for #2 · Improve cache 2" }));
  expect(open).toHaveBeenCalledWith("pwragent://thread/t2?backend=codex");
});

it("refreshes the project inventory once on returning after hours away", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(observedAt);
  const { read } = depot(10);
  await load();
  act(() => { window.dispatchEvent(new Event("blur")); });
  clock.mockReturnValue(observedAt + 2 * 60 * 60_000);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(read.mock.calls.filter(([request]) => request.refresh)).toEqual([[{
    projectKey, repository: repo.name, candidate: undefined, refresh: true,
  }]]);
});

it("keeps a partially delivered brief on the same planning thread and reads decisions for the selected project", async () => {
  const start = vi.fn(async () => ({ backend: "codex", threadId: "planned", turnStartFailure: { message: "Busy owner" } }));
  const submit = vi.fn().mockResolvedValue({ queueStatus: "started" });
  const todos = vi.fn(async () => ({ todos: [
    { id: "ours", title: "Review cancellation spec", sourceProject: aster, backend: "codex", threadId: "planned" },
    { id: "theirs", title: "Other project approval", sourceProject: { key: "elsewhere" } },
  ] }));
  const open = vi.fn(async () => {});
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster], openFactoryThread: open,
    readFactoryProject: async () => list(0), listThreadTodos: todos,
    getNavigationLaunchpadConfig: async () => ({ defaults: { backend: "codex", executionMode: "default" } }),
    materializeDirectoryLaunchpad: start, submitThreadReply: submit,
  });
  render(<FactoryWindow />);
  await load();
  await click(screen.getByRole("button", { name: "Brief" }));
  fireEvent.change(screen.getByRole("textbox", { name: /What should Aster deliver/ }), { target: { value: "Support cancellation" } });
  await click(screen.getByRole("button", { name: "Draft specification" }));
  expect(await screen.findByText("Busy owner")).toBeVisible();
  await click(screen.getByRole("button", { name: "Draft specification" }));
  expect(screen.getByText("Brief delivered to the planning thread.")).toBeVisible();
  expect(start).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ directoryKey: expect.not.stringMatching(/^directory:/), launchpad: expect.objectContaining({ directoryPath: aster.path, directoryKey: projectKey }) }));
  expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: "planned", input: [
    { type: "text", text: expect.stringContaining("Support cancellation") },
  ] }));
  const todosBtn = await screen.findByRole("button", { name: /^To-dos\s+1$/ });
  await click(todosBtn);
  expect(await screen.findByText("Review cancellation spec")).toBeVisible();
  expect(screen.queryByText("Other project approval")).toBeNull();
  await click(within(screen.getByRole("region", { name: "Decisions and blockers" })).getByRole("button", { name: "Open thread" }));
  expect(open).toHaveBeenCalledWith("pwragent://thread/planned?backend=codex");
});

it("skips drafts, merge-queued, snoozed, and active-agent PRs on Select eligible, lets multi-thread PRs pick a thread, and strips IPC error prefixes", async () => {
  const inventory = list(6);
  inventory.pullRequests[0]!.localState = {
    threads: [{ threadRef: "pwragent://thread/t1?backend=codex", running: false, snoozed: false, settled: false }],
    agentRunning: false, snoozed: false, settled: false,
  };
  inventory.pullRequests[1]!.draft = true;
  inventory.pullRequests[2]!.localState = {
    threads: [{ threadRef: "pwragent://thread/t3?backend=codex", running: true, snoozed: false, settled: false }],
    agentRunning: true, snoozed: false, settled: false,
  };
  inventory.pullRequests[3]!.localState = {
    threads: [], agentRunning: false, snoozed: false, settled: false, mergeQueueState: "queued",
  };
  inventory.pullRequests[4]!.localState = {
    threads: [{ threadRef: "pwragent://thread/t5?backend=codex", running: false, snoozed: true, settled: false }],
    agentRunning: false, snoozed: true, settled: false,
  };
  inventory.pullRequests[5]!.localState = {
    threads: [
      { threadRef: "pwragent://thread/t6a?backend=codex", running: false, snoozed: false, settled: false },
      { threadRef: "pwragent://thread/t6b?backend=codex", running: false, snoozed: false, settled: false },
    ],
    agentRunning: false, snoozed: false, settled: false,
  };
  const submit = vi.fn(async ({ threadId }: { threadId: string }) => {
    if (threadId === "t1") throw new Error("Error invoking remote method 'agent:submit-thread-reply': Error: Owner timed out");
    return { queueStatus: "started" };
  });
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject: vi.fn(async () => inventory),
    submitThreadReply: submit,
  });
  render(<FactoryWindow />);
  await load();
  await click(screen.getByRole("button", { name: "Prepare" }));
  // PR #6 has two local threads and should offer a thread selector instead of being disabled.
  expect(screen.getByRole("combobox", { name: "Thread for #6" })).toBeVisible();
  await click(screen.getByRole("button", { name: "Select eligible" }));
  // Only #1 and #6 should be selected by default (draft #2, running #3, merge-queued #4, snoozed #5 skipped).
  expect(screen.getByRole("button", { name: "Send 2 next steps" })).toBeEnabled();
  await click(screen.getByRole("button", { name: "Send 2 next steps" }));
  expect(await screen.findByText("Owner timed out")).toBeVisible();
  expect(screen.queryByText(/Error invoking remote method/)).toBeNull();
  expect(screen.getByRole("button", { name: "Retry 1 failed" })).toBeVisible();
});

it("keeps Board reachable from a task view whose own tab has gone away", async () => {
  // Prepare is the only task tab here: no to-dos API and no launchpad.
  let inventory = list(1);
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject: vi.fn(async () => inventory),
    submitThreadReply: vi.fn(async () => ({ queueStatus: "started" })),
  });
  render(<FactoryWindow />);
  await load();
  await click(screen.getByRole("button", { name: "Prepare" }));
  expect(screen.queryByRole("group", { name: "Board view" })).toBeNull();
  // The only open pull request merges, which takes the Prepare tab with it.
  inventory = list(0);
  await click(screen.getByRole("button", { name: "Refresh pull requests" }));
  expect(screen.queryByRole("button", { name: "Prepare" })).toBeNull();
  await click(screen.getByRole("button", { name: "Board" }));
  expect(screen.getByRole("group", { name: "Board view" })).toBeVisible();
  expect(screen.getByText("No open pull requests")).toBeVisible();
});

it("separates Ready for final merge from Decisions & blockers and requires inline confirmation before running merge", async () => {
  const runAction = vi.fn(async () => ({ todo: { id: "m1", result: "Squash-merged PR #7" } }));
  const resolveTodo = vi.fn(async () => ({ todo: { id: "b1", status: "done" } }));
  const todos = vi.fn(async () => ({
    todos: [
      {
        id: "m1", backend: "codex", threadId: "t7", kind: "merge", status: "open",
        title: "Merge PR #7", detail: "CI passed · Risk low",
        action: { type: "merge_pull_request", pullRequest: `https://github.com/${repo.owner}/${repo.name}/pull/7` },
        sourceProject: aster, createdAt: observedAt, updatedAt: observedAt,
      },
      {
        id: "b1", backend: "codex", threadId: "t8", kind: "reminder", status: "open",
        title: "Blocker: migration rollback", detail: "Restore proof missing",
        sourceProject: aster, createdAt: observedAt, updatedAt: observedAt,
      },
    ],
    mergeMethods: { defaultMethod: "squash", byProject: {} },
  }));
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject: vi.fn(async () => list(0)),
    listThreadTodos: todos,
    runThreadTodoAction: runAction,
    resolveThreadTodo: resolveTodo,
  });
  render(<FactoryWindow />);
  await load();
  await click(await screen.findByRole("button", { name: /^To-dos\s+2$/ }));
  const mergeRegion = within(screen.getByRole("region", { name: "Ready for final merge" }));
  const blockerRegion = within(screen.getByRole("region", { name: "Decisions and blockers" }));
  expect(mergeRegion.getByText("Merge PR #7")).toBeVisible();
  expect(blockerRegion.getByText("Blocker: migration rollback")).toBeVisible();

  // First click asks for confirmation without calling runThreadTodoAction.
  await click(mergeRegion.getByRole("button", { name: "Squash merge #7" }));
  expect(runAction).not.toHaveBeenCalled();
  await click(mergeRegion.getByRole("button", { name: "Confirm squash merge #7" }));
  expect(runAction).toHaveBeenCalledWith({ id: "m1", mergeMethod: "squash" });

  await click(blockerRegion.getByRole("button", { name: "Mark done" }));
  expect(resolveTodo).toHaveBeenCalledWith({ id: "b1", status: "done" });
});

it("starts unlinked PRs in separate worktrees without replacing the project composer draft", async () => {
  const config = vi.fn(async () => ({ defaults: { backend: "codex", executionMode: "default" } }));
  const start = vi.fn(async () => ({ backend: "codex", threadId: "prepared" }));
  const inventory = list(4);
  inventory.pullRequests[3]!.firstParty = false;
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster], openFactoryThread: vi.fn(), submitThreadReply: vi.fn(),
    readFactoryProject: async () => inventory, getNavigationLaunchpadConfig: config, materializeDirectoryLaunchpad: start,
  });
  render(<FactoryWindow />);
  await load();
  await click(screen.getByRole("button", { name: "Prepare" }));
  await click(screen.getByRole("button", { name: "Select eligible" }));
  await click(screen.getByRole("button", { name: "Send 3 next steps" }));
  expect(config).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledTimes(3);
  for (const pr of inventory.pullRequests.slice(0, 3)) {
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      directoryKey: expect.stringMatching(/^factory:/), requiredWorkMode: "worktree", worktreeBase: "default_branch",
      launchpad: expect.objectContaining({ directoryKey: projectKey, directoryPath: aster.path, workMode: "worktree" }),
      input: [{ type: "text", text: expect.stringContaining(pr.url) }],
    }));
  }
  expect(await screen.findAllByText("Started in new worktree")).toHaveLength(3);
  inventory.pullRequests[0]!.localState = {
    threads: [{ threadRef: "pwragent://thread/prepared?backend=codex", running: true, snoozed: false, settled: false }],
    agentRunning: true, settled: false, snoozed: false,
  };
  await click(screen.getByRole("button", { name: "Refresh pull requests" }));
  expect(screen.getAllByText("Started in new worktree")).toHaveLength(3);
  expect(screen.getByRole("button", { name: "Select eligible" })).toBeDisabled();
});

it("demotes Squash merge PR on failed checks in Walkthrough and omits contradictory Landing unavailable in Ready to land drawer", async () => {
  const inventory = list(2);
  inventory.pullRequests[0]!.activity = { checks: "failed", author: "mira" };
  inventory.pullRequests[0]!.localState = {
    threads: [{ threadRef: "pwragent://thread/t1?backend=codex", running: false, snoozed: false, settled: false }],
    agentRunning: false,
    snoozed: false,
    settled: false,
  };
  inventory.pullRequests[1]!.activity = { checks: "passed", review: "approved", author: "casey" };
  inventory.pullRequests[1]!.localState = {
    threads: [{ threadRef: "pwragent://thread/t2?backend=codex", running: false, snoozed: false, settled: false }],
    agentRunning: false,
    snoozed: false,
    settled: false,
    managedReview: "settled",
    mergeable: "mergeable",
  };
  const policy = {
    source: { ref: "refs/remotes/origin/main", commitOid: headOid, path: ".pwragent/factory.toml", found: false },
    autopilot: { mode: "off" as const, dailySpendUsd: 60, maxConcurrentRuns: 3 },
    intake: { label: "factory", redMain: true },
    triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
    verify: { commands: [], uiPaths: [] },
    review: { maxRounds: 3, laterRounds: "new_diff" as const },
    seats: { byBand: { low: 0 as const, medium: 1 as const, high: 2 as const }, alwaysHuman: [], agentApprovalCounts: false },
  };
  const autopilotSnapshot = {
    projectKey,
    repository: "northwind-labs/Aster",
    policy,
    policyWarnings: [],
    todaySpendUsd: 0,
    dailySpendCapUsd: 60,
    activeRunCount: 0,
    maxConcurrentRuns: 3,
    linkedThreadsByPrUrl: {},
    runs: [],
    observeSummary: { windowDays: 9, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 0, capUsd: 540 },
    observeEntries: [],
    observedAt,
  };
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    openFactoryThread: vi.fn(async () => {}),
    submitThreadReply: vi.fn(async () => ({ threadId: "t1", backend: "codex", queueStatus: "started" })),
    readFactoryProject: vi.fn(async (req: FactoryProjectReadRequest) => {
      if (req.selection) {
        return {
          ...inventory,
          selected: {
            kind: "observed",
            evidence: {
              pullRequest: inventory.pullRequests[1]!,
              revision: { headOid, baseOid },
              revisionState: "current",
              ci: "passed",
              review: "approved",
              reviewCoverage: "complete",
              digest: "ready",
              candidate: { kind: "none" },
              receipts: [{ kind: "test", name: "CI", source: "github", status: "passed" }],
            },
          },
        };
      }
      return inventory;
    }),
    factoryAutopilot: vi.fn(async () => autopilotSnapshot),
  });
  render(<FactoryWindow />);
  await load();

  // Open Ready to land PR #2 in Decision Drawer: should NOT say "Landing unavailable".
  await click(cardForPr(2));
  const drawer = within(screen.getByRole("complementary"));
  expect(await drawer.findByText(/Ready for your final merge decision/)).toBeVisible();
  expect(drawer.queryByText(/Landing unavailable/)).toBeNull();
  // A PR ready to land gets no preparation step, only its status.
  expect(drawer.getByText("Ready to land", { selector: ".factory-next-step span" })).toBeVisible();
  expect(drawer.queryByRole("button", { name: /merge-ready|Start thread|Fix |Rebase|Check CI|Start managed review/ })).toBeNull();
  await click(drawer.getByRole("button", { name: "Close and return to the board" }));

  // Open Walkthrough on Needs you (PR #1 with failed checks): Squash merge PR must NOT be primary.
  await click(await screen.findByRole("button", { name: /Review needs you/i }));
  expect(screen.getByText(/Required checks have not passed on this commit/)).toBeVisible();
  const failedMergeBtn = screen.getByRole("button", { name: "Squash merge PR" });
  expect(failedMergeBtn).toHaveClass("button--secondary");
  expect(failedMergeBtn).not.toHaveClass("button--primary");

  // Switch to Ready to merge (PR #2): Squash merge PR IS primary.
  await click(screen.getByRole("button", { name: /Ready to merge/i }));
  const readyMergeBtn = screen.getByRole("button", { name: "Squash merge PR" });
  expect(readyMergeBtn).toHaveClass("button--primary");
});

it("surfaces failed merge to-do responses as errors instead of Merged and preserves the alert across reload", async () => {
  const mergeCard = {
    id: "m-fail", backend: "codex" as const, threadId: "t7", kind: "merge" as const, status: "open" as const,
    title: "Merge PR #7", detail: "CI passed · Risk low",
    action: { type: "merge_pull_request" as const, pullRequest: `https://github.com/${repo.owner}/${repo.name}/pull/7` },
    sourceProject: aster, createdAt: observedAt, updatedAt: observedAt,
  };
  let currentCard: typeof mergeCard & { error?: string } = mergeCard;
  const runAction = vi.fn(async () => {
    currentCard = { ...mergeCard, status: "open", error: "Head branch is out of date" };
    return { todo: currentCard };
  });
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject: vi.fn(async () => list(0)),
    listThreadTodos: vi.fn(async () => ({ todos: [currentCard], mergeMethods: { defaultMethod: "squash", byProject: {} } })),
    runThreadTodoAction: runAction,
  });
  render(<FactoryWindow />);
  await load();
  await click(await screen.findByRole("button", { name: /^To-dos\s+1$/ }));
  await click(screen.getByRole("button", { name: "Squash merge #7" }));
  await click(screen.getByRole("button", { name: "Confirm squash merge #7" }));
  expect(runAction).toHaveBeenCalledWith({ id: "m-fail", mergeMethod: "squash" });
  expect((await screen.findAllByRole("alert")).some((el) => /Head branch is out of date/.test(el.textContent ?? ""))).toBe(true);
  expect(screen.queryByText(/Merged:/)).toBeNull();
});

it("strips unsent composer draft fields when factoryTaskStarter creates a worktree thread", async () => {
  const config = vi.fn(async () => ({
    defaults: { backend: "codex", executionMode: "default" },
    launchpad: {
      directoryKey: projectKey,
      directoryKind: "directory",
      directoryLabel: "Aster",
      backend: "codex",
      executionMode: "auto",
      model: "gpt-5.4",
      reasoningEffort: "high",
      codexEnvironmentId: "env-1",
      tokenMiserEnabled: true,
      prAutoDispatchEnabled: false,
      workMode: "local",
      prompt: "Unsent draft prompt",
      branchName: "feat/unrelated-draft",
      agent: { id: "agent-1", name: "Release Bot", instructions: "Do not leak" },
      agentPresetId: "preset-1",
      agentDraftMcpSelection: true,
      mcpConnectionIds: ["mcp-draft-only"],
      parentThreadId: "parent-123",
      parentThreadBackend: "codex",
      parentThreadInstanceId: "pwr_owner",
      sourceThreadId: "source-456",
      editorDocument: { type: "doc", content: [] },
      imageAttachments: [{ id: "img-1", path: "/tmp/a.png", mimeType: "image/png" }],
      fileAttachments: [{ id: "file-1", path: "/tmp/a.txt", name: "a.txt" }],
    },
  }));
  const start = vi.fn(async () => ({ backend: "codex", threadId: "prepared-clean" }));
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    openFactoryThread: vi.fn(),
    submitThreadReply: vi.fn(),
    readFactoryProject: async () => list(1),
    getNavigationLaunchpadConfig: config,
    materializeDirectoryLaunchpad: start,
  });
  render(<FactoryWindow />);
  await load();
  await click(screen.getByRole("button", { name: "Prepare" }));
  await click(screen.getByRole("button", { name: "Select eligible" }));
  await click(screen.getByRole("button", { name: "Send 1 next step" }));
  expect(start).toHaveBeenCalledOnce();
  const materialized = (start.mock.calls[0] as unknown as [{ launchpad: Record<string, unknown> }])[0]!.launchpad;
  expect(materialized.backend).toBe("codex");
  expect(materialized.executionMode).toBe("auto");
  expect(materialized.model).toBe("gpt-5.4");
  expect(materialized.reasoningEffort).toBe("high");
  expect(materialized.codexEnvironmentId).toBe("env-1");
  expect(materialized.tokenMiserEnabled).toBe(true);
  expect(materialized.prAutoDispatchEnabled).toBe(false);
  expect(materialized.workMode).toBe("worktree");
  for (const leaked of [
    "agent", "agentPresetId", "agentDraftMcpSelection", "mcpConnectionIds",
    "parentThreadId", "parentThreadBackend", "parentThreadInstanceId", "sourceThreadId",
    "editorDocument", "imageAttachments", "fileAttachments",
  ]) {
    expect(materialized[leaked]).toBeUndefined();
  }
});

it("normalizes project keys for handoffs/badges and syncs configured worktree folders for custom-worktree to-dos", async () => {
  const varProject = { ...aster, key: "directory:/var/aster", path: "/var/aster" };
  const inventory = { ...list(1), projectKey: varProject.key };
  try {
    // Seed a handoff under macOS /private/var/ with trailing slash and uppercase PR URL.
    await rememberFactoryHandoff(
      "directory:/private/var/aster/",
      { url: `https://github.com/${repo.owner.toUpperCase()}/${repo.name}/pull/1`, number: 1, title: "Improve cache 1" },
      "pwragent://thread/custom-wt-thread?backend=codex",
      { delivery: "new_worktree" },
    );
    // Recording again under normalized key + lowercase URL deduplicates instead of creating a second row.
    await rememberFactoryHandoff(
      "directory:/var/aster",
      { url: `https://github.com/${repo.owner}/${repo.name}/pull/1`, number: 1, title: "Improve cache 1" },
      "pwragent://thread/custom-wt-thread?backend=codex",
      { delivery: "new_worktree" },
    );
    const customWorktreeTodo = {
      id: "wt-blocker-1",
      backend: "codex" as const,
      threadId: "custom-wt-thread",
      kind: "reminder" as const,
      status: "open" as const,
      title: "Custom worktree blocker",
      detail: "Needs human call",
      sourceProject: { key: "directory:/custom/worktrees/ab12cd/aster", label: "aster", path: "/custom/worktrees/ab12cd/aster" },
      createdAt: observedAt,
      updatedAt: observedAt,
    };
    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [varProject],
      openFactoryThread: vi.fn(async () => {}),
      readFactoryProject: vi.fn(async () => inventory),
      readSettings: vi.fn(async () => ({ snapshot: { worktrees: { baseDirectory: "/custom/worktrees" } } })),
      listThreadTodos: vi.fn(async () => ({ todos: [customWorktreeTodo], mergeMethods: { defaultMethod: "squash", byProject: {} } })),
    });
    render(<FactoryWindow />);
    await load();
    // Kanban card picks up the normalized handoff ("Prepared" pill) AND badge includes the custom-worktree blocker.
    expect(await screen.findByText("Prepared")).toBeVisible();
    await click(await screen.findByRole("button", { name: /^To-dos\s+1$/ }));
    expect(await screen.findByText("Custom worktree blocker")).toBeVisible();
    const handoffList = within(screen.getByRole("region", { name: "Recent handoffs" }));
    expect(handoffList.getAllByRole("listitem")).toHaveLength(1);
  } finally {
    setConfiguredWorktreeFolder(undefined);
  }
});

it("demotes Squash merge PR in Walkthrough when checksPending is true or mergeableState is blocked", async () => {
  const inventory = list(2);
  inventory.pullRequests[0]!.activity = { checks: "pending", review: "approved", author: "mira" };
  inventory.pullRequests[1]!.activity = { checks: "passed", review: "approved", author: "casey" };
  const policy = {
    source: { ref: "refs/remotes/origin/main", commitOid: headOid, path: ".pwragent/factory.toml", found: false },
    autopilot: { mode: "off" as const, dailySpendUsd: 60, maxConcurrentRuns: 3 },
    intake: { label: "factory", redMain: true },
    triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
    verify: { commands: [], uiPaths: [] },
    review: { maxRounds: 3, laterRounds: "new_diff" as const },
    seats: { byBand: { low: 0 as const, medium: 1 as const, high: 2 as const }, alwaysHuman: [], agentApprovalCounts: false },
  };
  const blockedRun = {
    id: "run-blocked",
    projectKey,
    repository: "northwind-labs/Aster",
    sourceKey: "pr:repo-A:2",
    source: { kind: "manual_pr" as const, repository: "northwind-labs/Aster", repositoryId: "repo-A", prNumber: 2, url: inventory.pullRequests[1]!.url },
    title: "Improve cache 2",
    referenceLabel: "#2",
    policy,
    stage: "land" as const,
    status: "waiting" as const,
    prNumber: 2,
    prUrl: inventory.pullRequests[1]!.url,
    prLifecycle: "open" as const,
    mergeableState: "blocked" as const,
    headOid,
    baseOid,
    changedFiles: ["src/a.ts"],
    spec: { required: false, approved: true },
    review: { round: 1, maxRounds: 3, postedFindingKeys: [], settled: true, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
    threads: {},
    steps: [],
    spendUsd: 0,
    revision: 1,
    createdAt: observedAt,
    updatedAt: observedAt,
  };
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject: vi.fn(async () => inventory),
    factoryAutopilot: vi.fn(async () => ({
      projectKey,
      repository: "northwind-labs/Aster",
      policy,
      policyWarnings: [],
      todaySpendUsd: 0,
      dailySpendCapUsd: 60,
      activeRunCount: 0,
      maxConcurrentRuns: 3,
      linkedThreadsByPrUrl: {},
      runs: [blockedRun],
      observeSummary: { windowDays: 9, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 0, capUsd: 540 },
      observeEntries: [],
      observedAt,
    })),
  });
  render(<FactoryWindow />);
  await load();

  // PR #1 (checksPending) lands in Backlog / next up; Squash merge PR must stay secondary with pending caution.
  await click(await screen.findByRole("button", { name: /Review backlog \/ next up/i }));
  expect(screen.getByText(/Checks are still running on this commit/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Squash merge PR" })).toHaveClass("button--secondary");

  // Pass PR #1 to reach PR #2 (mergeableState: "blocked"); Squash merge PR must stay secondary with blocked caution.
  await click(screen.getByRole("button", { name: "Pass for now" }));
  expect(screen.getByText(/Branch protection or merge rules currently block merging/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Squash merge PR" })).toHaveClass("button--secondary");
});

it("prevents duplicate worktree creation when retrying or re-clicking Prepare in FactoryDecisionDrawer", async () => {
  const inventory = list(1);
  const start = vi.fn(async () => ({
    backend: "codex" as const,
    threadId: "wt-drawer-1",
    turnStartFailure: { message: "Initial turn timed out" },
  }));
  const submit = vi.fn(async () => ({ threadId: "wt-drawer-1", backend: "codex" as const, queueStatus: "started" as const }));
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    openFactoryThread: vi.fn(async () => {}),
    submitThreadReply: submit,
    readFactoryProject: vi.fn(async (req: FactoryProjectReadRequest) => {
      if (req.selection) {
        return {
          ...inventory,
          selected: {
            kind: "observed",
            evidence: {
              pullRequest: inventory.pullRequests[0]!,
              revision: { headOid, baseOid },
              revisionState: "current",
              ci: "failed",
              review: "absent",
              reviewCoverage: "complete",
              digest: "d1",
              candidate: { kind: "none" },
              receipts: [],
            },
          },
        };
      }
      return inventory;
    }),
    getNavigationLaunchpadConfig: vi.fn(async () => ({ defaults: { backend: "codex", executionMode: "default" } })),
    materializeDirectoryLaunchpad: start,
  });
  render(<FactoryWindow />);
  await load();

  await click(cardForPr(1));
  const drawer = within(screen.getByRole("complementary"));
  // No thread owns the PR yet, so the step says it starts one, for the gate that failed.
  await click(await drawer.findByRole("button", { name: "Start thread to fix CI" }));
  expect(start).toHaveBeenCalledOnce();
  expect(await drawer.findByText(/Initial turn timed out/)).toBeVisible();

  // Retry uses the already-created thread instead of spawning a second worktree.
  await click(drawer.getByRole("button", { name: "Retry in its thread" }));
  expect(start).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ backend: "codex", threadId: "wt-drawer-1" }));

  // The retry repeats the new thread's message: it still has to attach the PR.
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({
    input: [{ type: "text", text: expect.stringContaining("attach_thread_pull_request") }],
  }));

  // Once sent for this head, there is no button to click again, only the status.
  expect(await drawer.findByText(/^Thread started for [0-9a-f]{7}$/)).toBeVisible();
  expect(drawer.queryByRole("button", { name: /Retry in its thread|Start thread/ })).toBeNull();
});

it("encodes slash default branches per segment and hides semi-auto setup in enforce mode in FactoryPolicyPanel", async () => {
  const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
  try {
    const basePolicy = {
      source: { ref: "refs/remotes/origin/release/main", commitOid: headOid, path: ".pwragent/factory.toml" as const, found: false },
      autopilot: { mode: "off" as const, dailySpendUsd: 60, maxConcurrentRuns: 3 },
      intake: { label: "factory", redMain: true },
      triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
      verify: { commands: [], uiPaths: [] },
      review: { maxRounds: 3, laterRounds: "new_diff" as const },
      seats: { byBand: { low: 0 as const, medium: 1 as const, high: 2 as const }, alwaysHuman: [], agentApprovalCounts: false as const },
    };
    const makeSnapshot = (mode: "off" | "enforce") => ({
      projectKey,
      repository: "northwind-labs/Aster",
      policy: { ...basePolicy, autopilot: { ...basePolicy.autopilot, mode } },
      policyWarnings: [],
      todaySpendUsd: 0,
      dailySpendCapUsd: 60,
      activeRunCount: 0,
      maxConcurrentRuns: 3,
      linkedThreadsByPrUrl: {},
      runs: [],
      observeSummary: { windowDays: 9, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 0, capUsd: 540 },
      observeEntries: [],
      observedAt,
    });

    const { rerender } = render(
      <FactoryPolicyPanel snapshot={makeSnapshot("off")} origin={{ owner: repo.owner, repository: repo.name }} onBack={() => {}} />,
    );
    await click(screen.getByRole("button", { name: "Create semi-auto policy on GitHub" }));
    expect(openSpy).toHaveBeenCalledWith(
      expect.stringContaining("https://github.com/northwind-labs/Aster/new/release/main?"),
      "_blank",
      "noopener,noreferrer",
    );
    expect(openSpy).not.toHaveBeenCalledWith(expect.stringContaining("release%2Fmain"), expect.anything(), expect.anything());

    rerender(
      <FactoryPolicyPanel snapshot={makeSnapshot("enforce")} origin={{ owner: repo.owner, repository: repo.name }} onBack={() => {}} />,
    );
    expect(screen.queryByRole("heading", { name: "Set up semi-auto" })).toBeNull();
  } finally {
    openSpy.mockRestore();
  }
});

it("preserves typed feedback across board refreshes and retries worktree turnStartFailure on the created thread in FactoryPreparation", async () => {
  const pr = {
    number: 401,
    title: "Fix retry",
    url: `https://github.com/${repo.owner}/${repo.name}/pull/401`,
    lifecycle: "open" as const,
    draft: false,
    firstParty: true,
    revision: { headOid, baseOid },
  };
  const rowBefore = {
    key: "pr:401",
    lane: "Needs you" as const,
    reason: "Checks failed",
    title: pr.title,
    context: "#401",
    pr,
  };
  const rowAfter = {
    ...rowBefore,
    pr: {
      ...pr,
      localState: {
        threads: [{ threadRef: "pwragent://thread/t401?backend=codex", running: false, snoozed: false, settled: false }],
        agentRunning: false,
        snoozed: false,
        settled: false,
      },
    },
  };
  const startFn = vi.fn(async () => ({
    backend: "codex" as const,
    threadId: "wt-401",
    executionMode: "default" as const,
    workMode: "worktree" as const,
    turnStartFailure: { message: "Codex turn failed to start", phase: "turn" as const },
  }));
  const submit = vi.fn(async () => ({
    threadId: "wt-401",
    backend: "codex" as const,
    queueStatus: "started" as const,
    queueEntryId: "q-401",
  }));

  const { rerender } = render(
    <FactoryPreparation
      items={boardPreparationItems([rowBefore], true, projectKey)}
      submit={submit}
      starter={async () => startFn}
    />,
  );
  await click(screen.getByRole("checkbox"));
  fireEvent.change(screen.getByLabelText("Note for #401"), { target: { value: "Keep backoff capped at 30s" } });

  // Refreshing the board when a thread attaches must not erase selection or typed feedback.
  rerender(
    <FactoryPreparation
      items={boardPreparationItems([rowAfter], true, projectKey)}
      submit={submit}
      starter={async () => startFn}
    />,
  );
  expect(screen.getByRole("checkbox")).toBeChecked();
  expect(screen.getByLabelText("Note for #401")).toHaveValue("Keep backoff capped at 30s");

  // Unlinked worktree turnStartFailure must stay retryable on the created thread without creating a second worktree.
  rerender(
    <FactoryPreparation
      items={boardPreparationItems([rowBefore], true, projectKey)}
      submit={submit}
      starter={async () => startFn}
    />,
  );
  await click(screen.getByRole("button", { name: "Send 1 next step" }));
  const retryBtn = await screen.findByRole("button", { name: "Retry 1 failed" });
  await click(retryBtn);
  expect(startFn).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ backend: "codex", threadId: "wt-401" }));
});

it("batches handoff storage writes for multi-PR preparation and deduplicates trailing-slash/hash PR URLs", async () => {
  await rememberFactoryHandoff(
    "directory:/private/var/aster/",
    { url: "https://github.com/Northwind/Aster/pull/1/", number: 1, title: "A" },
    "pwragent://thread/t1?backend=codex",
  );
  await rememberFactoryHandoff(
    "directory:/var/aster",
    { url: "https://github.com/northwind/aster/pull/1#discussion_r1", number: 1, title: "A" },
    "pwragent://thread/t1?backend=codex",
  );
  expect(readFactoryHandoffs()).toHaveLength(1);
  window.localStorage.clear();

  const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
  try {
    const rows = Array.from({ length: 10 }, (_, i) => ({
      key: `pr:${i + 1}`,
      lane: "Waiting" as const,
      reason: "Checks passed",
      title: `PR ${i + 1}`,
      context: `#${i + 1}`,
      pr: {
        number: i + 1,
        title: `PR ${i + 1}`,
        url: `https://github.com/${repo.owner}/${repo.name}/pull/${i + 1}`,
        lifecycle: "open" as const,
        draft: false,
        firstParty: true,
        localState: {
          threads: [{ threadRef: `pwragent://thread/t${i + 1}?backend=codex`, running: false, snoozed: false, settled: false }],
          agentRunning: false,
          snoozed: false,
          settled: false,
        },
      },
    }));
    const submit = vi.fn(async ({ threadId }: { threadId: string }) => ({
      threadId,
      backend: "codex" as const,
      queueStatus: "queued" as const,
      queueEntryId: `q-${threadId}`,
    }));
    render(<FactoryPreparation items={boardPreparationItems(rows, true, projectKey)} submit={submit} />);
    await click(screen.getByRole("button", { name: "Select eligible" }));
    setItemSpy.mockClear();
    await click(screen.getByRole("button", { name: "Send 10 next steps" }));
    const handoffWrites = setItemSpy.mock.calls.filter(([k]) => k === "pwragent.factory.recentHandoffs.v1").length;
    expect(handoffWrites).toBe(1);
    expect(readFactoryHandoffs()).toHaveLength(10);
  } finally {
    setItemSpy.mockRestore();
  }
});

it("coalesces to-do broadcast bursts with one listener, ignores stale listThreadTodos responses, and skips redundant focus readSettings", async () => {
  const todoListeners = new Set<() => void>();
  const pending: Array<(v: { todos: unknown[]; mergeMethods: { defaultMethod: "squash"; byProject: Record<string, never> } }) => void> = [];
  const listThreadTodos = vi.fn(() => new Promise((resolve) => { pending.push(resolve as never); }));
  const readSettings = vi.fn(async () => ({ snapshot: { worktrees: {} } }));
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    readFactoryProject: vi.fn(async () => list(0)),
    openFactoryThread: vi.fn(async () => {}),
    listThreadTodos,
    onThreadTodosChanged: (cb: () => void) => {
      todoListeners.add(cb);
      return () => { todoListeners.delete(cb); };
    },
    readSettings,
    onSettingsRuntimeChanged: () => () => {},
  });
  render(<FactoryWindow />);
  await load();
  while (pending.length) {
    await act(async () => {
      pending.shift()!({ todos: [], mergeMethods: { defaultMethod: "squash", byProject: {} } });
    });
  }
  await click(screen.getByRole("button", { name: /^To-dos/ }));
  expect(todoListeners.size).toBe(1);

  const callsBeforeBurst = listThreadTodos.mock.calls.length;
  const settingsBeforeFocus = readSettings.mock.calls.length;
  await act(async () => {
    for (let i = 0; i < 10; i++) {
      for (const cb of todoListeners) cb();
    }
    window.dispatchEvent(new Event("focus"));
    await Promise.resolve();
  });
  expect(listThreadTodos.mock.calls.length - callsBeforeBurst).toBe(1);
  expect(readSettings.mock.calls.length - settingsBeforeFocus).toBe(0);

  // Trigger a second refresh while the first is still in flight; resolve fresh BEFORE stale.
  const staleResolver = pending.shift()!;
  await click(screen.getByRole("button", { name: "Refresh to-dos" }));
  const freshResolver = pending.shift()!;
  await act(async () => {
    freshResolver({
      todos: [{
        id: "fresh-1", backend: "codex", threadId: "t1", kind: "reminder", status: "open",
        title: "Fresh blocker", sourceProject: aster, createdAt: observedAt, updatedAt: observedAt,
      }],
      mergeMethods: { defaultMethod: "squash", byProject: {} },
    });
  });
  await act(async () => {
    staleResolver({ todos: [], mergeMethods: { defaultMethod: "squash", byProject: {} } });
  });
  expect(screen.getByText("Fresh blocker")).toBeVisible();
});

it("starts an isolated worktree PR for .pwragent/factory.toml in FactoryPolicyPanel and retries turnStartFailure without a second worktree", async () => {
  const basePolicy = {
    source: { ref: "refs/remotes/origin/main", commitOid: headOid, path: ".pwragent/factory.toml" as const, found: false },
    autopilot: { mode: "off" as const, dailySpendUsd: 60, maxConcurrentRuns: 3 },
    intake: { label: "factory", redMain: true },
    triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
    verify: { commands: [], uiPaths: [] },
    review: { maxRounds: 3, laterRounds: "new_diff" as const },
    seats: { byBand: { low: 0 as const, medium: 1 as const, high: 2 as const }, alwaysHuman: [], agentApprovalCounts: false as const },
  };
  const makeSnapshot = (found: boolean) => ({
    projectKey,
    repository: "northwind-labs/Aster",
    policy: { ...basePolicy, source: { ...basePolicy.source, found } },
    policyWarnings: [],
    todaySpendUsd: 0,
    dailySpendCapUsd: 60,
    activeRunCount: 0,
    maxConcurrentRuns: 3,
    linkedThreadsByPrUrl: {},
    runs: [],
    observeSummary: { windowDays: 9, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 0, capUsd: 540 },
    observeEntries: [],
    observedAt,
  });

  const materializeDirectoryLaunchpad = vi.fn(async () => ({
    backend: "codex" as const,
    threadId: "wt-policy-1",
    executionMode: "default" as const,
    workMode: "worktree" as const,
    turnStartFailure: { message: "Codex busy", phase: "turn" as const },
  }));
  const submitThreadReply = vi.fn(async () => ({
    backend: "codex" as const,
    threadId: "wt-policy-1",
    queueStatus: "started" as const,
    queueEntryId: "q-pol-1",
  }));
  const openFactoryThread = vi.fn(async () => {});
  const onOpenDecisions = vi.fn();
  const api = {
    getNavigationLaunchpadConfig: vi.fn(async () => ({
      defaults: { backend: "codex", executionMode: "default", workMode: "local" },
    })),
    materializeDirectoryLaunchpad,
    submitThreadReply,
    openFactoryThread,
  } as never;

  const { rerender } = render(
    <FactoryPolicyPanel
      snapshot={makeSnapshot(false)}
      origin={{ owner: repo.owner, repository: repo.name }}
      project={aster}
      api={api}
      onOpenDecisions={onOpenDecisions}
      onBack={() => {}}
    />,
  );

  await click(screen.getByRole("button", { name: "Start semi-auto PR in worktree" }));
  expect(materializeDirectoryLaunchpad).toHaveBeenCalledOnce();
  expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
    requiredWorkMode: "worktree",
    worktreeBase: "default_branch",
    launchpad: expect.objectContaining({
      directoryKey: aster.key,
      workMode: "worktree",
    }),
    input: [{ type: "text", text: expect.stringContaining(".pwragent/factory.toml") }],
  }));
  expect(screen.getByRole("alert")).toHaveTextContent("Codex busy");
  // Even on startup/turn failure, record an attention policy handoff so recovery via Open PR thread still surfaces in Project to-dos.
  expect(readFactoryHandoffs()).toEqual([expect.objectContaining({
    kind: "policy",
    projectKey: aster.key,
    threadRef: "pwragent://thread/wt-policy-1?backend=codex",
    delivery: "attention",
  })]);

  // Retrying after turnStartFailure reuses the created worktree thread instead of spawning a second worktree.
  await click(screen.getByRole("button", { name: "Retry starting turn" }));
  expect(materializeDirectoryLaunchpad).toHaveBeenCalledOnce();
  expect(submitThreadReply).toHaveBeenCalledOnce();
  expect(submitThreadReply).toHaveBeenCalledWith(expect.objectContaining({
    backend: "codex",
    threadId: "wt-policy-1",
  }));
  expect(screen.getByRole("status")).toHaveTextContent("Started semi-auto policy PR thread in a worktree.");

  const handoffs = readFactoryHandoffs();
  expect(handoffs).toEqual([expect.objectContaining({
    kind: "policy",
    projectKey: aster.key,
    threadRef: "pwragent://thread/wt-policy-1?backend=codex",
    delivery: "new_worktree",
  })]);

  await click(screen.getByRole("button", { name: "Open PR thread" }));
  expect(openFactoryThread).toHaveBeenCalledWith("pwragent://thread/wt-policy-1?backend=codex");
  await click(screen.getByRole("button", { name: "View Project to-dos" }));
  expect(onOpenDecisions).toHaveBeenCalledOnce();

  // Existing policy file uses the update label and resets when switching projects.
  rerender(
    <FactoryPolicyPanel
      snapshot={{ ...makeSnapshot(true), projectKey: "directory:/example/other" }}
      origin={{ owner: repo.owner, repository: repo.name }}
      project={{ ...aster, key: "directory:/example/other", label: "Other" }}
      api={api}
      onBack={() => {}}
    />,
  );
  expect(screen.getByRole("button", { name: "Update policy via worktree PR" })).toBeEnabled();
});

it("keeps Factory prompts aligned with live agent guardrails (deduplicated merge cards, planning-only briefs)", () => {
  const brief = projectBriefMessage("Aster", "Add exponential backoff");
  expect(brief).toContain("Keep this pass planning-only: do not edit files or start implementation yet");
  expect(brief).toContain("stable key");

  const policyPr = semiAutoPolicyPrPrompt({ projectLabel: "Aster", defaultBranch: "main", policyFound: false });
  expect(policyPr).toContain("action.type=merge_pull_request");
  expect(policyPr).toContain("omit unchecked items");
  expect(policyPr).toContain("prAutomation.reviewReadiness");
  expect(policyPr).toContain("list_todos");
  expect(policyPr).toContain("stable key");
});

it("ignores stale FactoryPolicyPanel submissions after switching away and back to the same project", async () => {
  let rejectFirst!: (reason: unknown) => void;
  const materializeDirectoryLaunchpad = vi.fn(() => new Promise((_, reject) => { rejectFirst = reject; }));
  const api = {
    getNavigationLaunchpadConfig: vi.fn(async () => ({
      defaults: { backend: "codex", executionMode: "default", workMode: "local" },
    })),
    materializeDirectoryLaunchpad,
  } as never;
  const makeSnapshot = (key: string) => ({
    projectKey: key,
    repository: "northwind-labs/Aster",
    policy: {
      source: { ref: "refs/remotes/origin/main", commitOid: headOid, path: ".pwragent/factory.toml" as const, found: false },
      autopilot: { mode: "off" as const, dailySpendUsd: 60, maxConcurrentRuns: 3 },
      intake: { label: "factory", redMain: true },
      triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
      verify: { commands: [], uiPaths: [] },
      review: { maxRounds: 3, laterRounds: "new_diff" as const },
      seats: { byBand: { low: 0 as const, medium: 1 as const, high: 2 as const }, alwaysHuman: [], agentApprovalCounts: false as const },
    },
    policyWarnings: [],
    todaySpendUsd: 0,
    dailySpendCapUsd: 60,
    activeRunCount: 0,
    maxConcurrentRuns: 3,
    linkedThreadsByPrUrl: {},
    runs: [],
    observeSummary: { windowDays: 9, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 0, capUsd: 540 },
    observeEntries: [],
    observedAt,
  });
  const otherProject = { ...aster, key: "directory:/example/other", label: "Other" };
  const { rerender } = render(
    <FactoryPolicyPanel snapshot={makeSnapshot(aster.key)} origin={aster.origin} project={aster} api={api} onBack={() => {}} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Start semi-auto PR in worktree" }));
  await waitFor(() => expect(materializeDirectoryLaunchpad).toHaveBeenCalledOnce());

  // Switch away to another project and back to the original project before the first submission settles.
  rerender(
    <FactoryPolicyPanel snapshot={makeSnapshot(otherProject.key)} origin={otherProject.origin} project={otherProject} api={api} onBack={() => {}} />,
  );
  rerender(
    <FactoryPolicyPanel snapshot={makeSnapshot(aster.key)} origin={aster.origin} project={aster} api={api} onBack={() => {}} />,
  );
  await act(async () => {
    rejectFirst(new Error("Stale launch failure"));
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "Start semi-auto PR in worktree" })).toBeEnabled();
});

it("clears walkthrough queue and open PR drawer when opening Project to-dos from FactoryPolicyPanel, and hides the button without listThreadTodos", async () => {
  const autopilotSnapshot = {
    projectKey,
    repository: "northwind-labs/Aster",
    policy: {
      source: { ref: "refs/remotes/origin/main", commitOid: headOid, path: ".pwragent/factory.toml" as const, found: false },
      autopilot: { mode: "off" as const, dailySpendUsd: 60, maxConcurrentRuns: 3 },
      intake: { label: "factory", redMain: true },
      triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
      verify: { commands: [], uiPaths: [] },
      review: { maxRounds: 3, laterRounds: "new_diff" as const },
      seats: { byBand: { low: 0 as const, medium: 1 as const, high: 2 as const }, alwaysHuman: [], agentApprovalCounts: false as const },
    },
    policyWarnings: [],
    todaySpendUsd: 0,
    dailySpendCapUsd: 60,
    activeRunCount: 0,
    maxConcurrentRuns: 3,
    linkedThreadsByPrUrl: {},
    runs: [],
    observeSummary: { windowDays: 9, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 0, capUsd: 540 },
    observeEntries: [],
    observedAt,
  };
  const baseBridge = {
    listFactoryProjects: async () => [aster],
    readFactoryProject: vi.fn(async () => list(1)),
    openFactoryThread: vi.fn(async () => {}),
    factoryAutopilot: vi.fn(async () => autopilotSnapshot),
    getNavigationLaunchpadConfig: vi.fn(async () => ({
      defaults: { backend: "codex", executionMode: "default", workMode: "local" },
    })),
    materializeDirectoryLaunchpad: vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "wt-pol-nav",
      executionMode: "default" as const,
      workMode: "worktree" as const,
    })),
  };

  // Without listThreadTodos, View Project to-dos must not appear after starting a policy PR.
  vi.stubGlobal("pwragent", baseBridge);
  const firstRender = render(<FactoryWindow />);
  await load();
  await click(await screen.findByRole("button", { name: /Autopilot · Off/ }));
  await click(screen.getByRole("button", { name: "Start semi-auto PR in worktree" }));
  expect(await screen.findByRole("status")).toHaveTextContent("Started semi-auto policy PR thread in a worktree.");
  expect(screen.queryByRole("button", { name: "View Project to-dos" })).toBeNull();
  firstRender.unmount();
  window.localStorage.clear();

  // With listThreadTodos, clicking View Project to-dos from Policy exits both an open PR drawer and an active walkthrough queue.
  vi.stubGlobal("pwragent", {
    ...baseBridge,
    listThreadTodos: vi.fn(async () => ({ todos: [], mergeMethods: { defaultMethod: "squash", byProject: {} } })),
  });
  render(<FactoryWindow />);
  await load();
  await click(await screen.findByRole("button", { name: /^Improve cache 1\s+#1\b/ }));
  expect(await screen.findByRole("complementary")).toBeVisible();
  const walkthroughBar = screen.getByRole("group", { name: "Semi-auto walkthrough" });
  await click(within(walkthroughBar).getByRole("button", { name: /Review needs you/ }));
  await click(screen.getByRole("button", { name: "Set up semi-auto" }));
  await click(screen.getByRole("button", { name: "Start semi-auto PR in worktree" }));
  await click(await screen.findByRole("button", { name: "View Project to-dos" }));
  expect(screen.getByRole("heading", { level: 1, name: "Project to-dos" })).toBeVisible();
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(screen.queryByRole("region", { name: /Walkthrough/i })).toBeNull();
});

it("records an attention brief handoff on turnStartFailure, upgrades on retry, and guards Confirm merge against double-clicks", async () => {
  const materializeDirectoryLaunchpad = vi.fn(async () => ({
    backend: "codex" as const,
    threadId: "brief-fail-1",
    executionMode: "default" as const,
    workMode: "local" as const,
    turnStartFailure: { message: "Provider busy", phase: "turn" as const },
  }));
  const submitThreadReply = vi.fn(async () => ({
    backend: "codex" as const,
    threadId: "brief-fail-1",
    queueStatus: "started" as const,
    queueEntryId: "q-brief-1",
  }));
  const api = {
    getNavigationLaunchpadConfig: vi.fn(async () => ({
      defaults: { backend: "codex", executionMode: "default", workMode: "local" },
    })),
    materializeDirectoryLaunchpad,
    submitThreadReply,
    openFactoryThread: vi.fn(async () => {}),
  } as never;

  const briefView = render(<FactoryProjectBrief project={aster} api={api} />);
  fireEvent.change(screen.getByLabelText(/What should Aster deliver/i), {
    target: { value: "Add graceful shutdown timeout" },
  });
  await click(screen.getByRole("button", { name: "Draft specification" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Provider busy");
  expect(readFactoryHandoffs()).toEqual([expect.objectContaining({
    kind: "brief",
    projectKey: aster.key,
    threadRef: "pwragent://thread/brief-fail-1?backend=codex",
    delivery: "attention",
  })]);

  await click(screen.getByRole("button", { name: "Draft specification" }));
  expect(materializeDirectoryLaunchpad).toHaveBeenCalledOnce();
  expect(submitThreadReply).toHaveBeenCalledOnce();
  expect(readFactoryHandoffs()).toEqual([expect.objectContaining({
    kind: "brief",
    projectKey: aster.key,
    threadRef: "pwragent://thread/brief-fail-1?backend=codex",
    delivery: "started",
  })]);
  briefView.unmount();

  let resolveMerge!: (value: { todo: { status: "done"; result: string } }) => void;
  const runAction = vi.fn(() => new Promise<{ todo: { status: "done"; result: string } }>((resolve) => {
    resolveMerge = resolve;
  }));
  const todo = {
    id: "todo-merge-guard",
    backend: "codex" as const,
    threadId: "t-merge",
    kind: "merge" as const,
    status: "open" as const,
    title: "Merge PR #42",
    sourceProject: { key: aster.key, label: aster.label, path: aster.path },
    action: { type: "merge_pull_request" as const, pullRequest: "https://github.com/northwind-labs/Aster/pull/42" },
    createdAt: observedAt,
    updatedAt: observedAt,
  };
  render(
    <FactoryDecisionInbox
      projectKey={aster.key}
      sharedTodos={{
        todos: [todo],
        mergeMethods: { defaultMethod: "squash", byProject: {} },
        loadError: "",
        refresh: vi.fn(),
      }}
      list={vi.fn(async () => ({ todos: [todo], mergeMethods: { defaultMethod: "squash", byProject: {} } })) as never}
      runAction={runAction as never}
      openThread={vi.fn(async () => {})}
    />,
  );
  await click(screen.getByRole("button", { name: "Squash merge #42" }));
  const confirmBtn = screen.getByRole("button", { name: "Confirm squash merge #42" });
  fireEvent.click(confirmBtn);
  fireEvent.click(confirmBtn);
  expect(runAction).toHaveBeenCalledTimes(1);
  await act(async () => { resolveMerge({ todo: { status: "done", result: "Merged" } }); });
});

it("folds federated PR ownership into Kanban and Prepare, prevents duplicate local worktrees, and routes replies with federationTarget", async () => {
  const inventory = list(3);
  inventory.pullRequests[0]!.localState = {
    threads: [{
      threadRef: "pwragent://thread/remote-1?backend=codex&instanceId=peer-mac",
      running: false,
      snoozed: false,
      settled: false,
      instanceId: "peer-mac",
      instanceLabel: "Mac Studio",
      peerStatus: "connected",
    }],
    agentRunning: false,
    snoozed: false,
    settled: false,
  };
  inventory.pullRequests[1]!.localState = {
    threads: [{
      threadRef: "pwragent://thread/remote-2?backend=codex&instanceId=peer-mac",
      running: true,
      snoozed: false,
      settled: false,
      instanceId: "peer-mac",
      instanceLabel: "Mac Studio",
      peerStatus: "connected",
    }],
    agentRunning: true,
    snoozed: false,
    settled: false,
  };
  inventory.pullRequests[2]!.localState = {
    threads: [{
      threadRef: "pwragent://thread/remote-3?backend=claude&instanceId=peer-linux",
      running: false,
      snoozed: false,
      settled: false,
      instanceId: "peer-linux",
      instanceLabel: "Linux Outpost",
      peerStatus: "disconnected",
    }],
    agentRunning: false,
    snoozed: false,
    settled: false,
  };

  const submit = vi.fn(async () => ({ queueStatus: "started" as const }));
  const start = vi.fn(async () => ({ backend: "codex" as const, threadId: "dup" }));
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [{ ...aster, repositoryKey: "github.com/northwind-labs/aster" }],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject: vi.fn(async () => inventory),
    submitThreadReply: submit,
    getNavigationLaunchpadConfig: async () => ({ defaults: { backend: "codex", executionMode: "default" } }),
    materializeDirectoryLaunchpad: start,
  });

  render(<FactoryWindow />);
  await load();
  expect(screen.getByText("Running on Mac Studio")).toBeVisible();
  expect(screen.getByText("Linux Outpost · offline")).toBeVisible();

  await click(screen.getByRole("button", { name: "Prepare" }));
  // None of the 3 remotely-owned PRs should offer a duplicate local New worktree.
  expect(screen.queryByText("New thread · new worktree")).toBeNull();
  expect(screen.getByText("Its thread · Mac Studio")).toBeVisible();
  expect(screen.getByText("Linux Outpost is offline")).toBeVisible();

  await click(screen.getByRole("button", { name: "Select eligible" }));
  expect(screen.getByRole("button", { name: "Send 1 next step" })).toBeEnabled();
  await click(screen.getByRole("button", { name: "Send 1 next step" }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({
    backend: "codex",
    threadId: "remote-1",
    federationTarget: { scope: "remote", instanceId: "peer-mac" },
  }));
  expect(start).not.toHaveBeenCalled();
});

it("renders three federated Project to-do lanes, excludes basename collisions, gates stale disconnected peers, starts backlog cards on a chosen peer, promotes to brief, and derives cross-host handoffs without localStorage", async () => {
  const inventory = list(1);
  inventory.pullRequests[0]!.localState = {
    threads: [{
      threadRef: "pwragent://thread/live-remote?backend=codex&instanceId=peer-mac",
      running: true,
      snoozed: false,
      settled: false,
      instanceId: "peer-mac",
      instanceLabel: "Mac Studio",
      peerStatus: "connected",
    }],
    agentRunning: true,
    snoozed: false,
    settled: false,
  };

  const runAction = vi.fn(async (req: { id: string }) => ({
    todo: { id: req.id, status: "done" as const, result: "Action completed" },
  }));
  const resolveTodo = vi.fn(async (req: { id: string; status: "done" | "dismissed" }) => ({
    todo: { id: req.id, status: req.status },
  }));
  const openThread = vi.fn(async () => {});
  const listThreadTodoProjects = vi.fn(async () => ({
    projects: [
      {
        key: "directory:/workspace/Aster",
        label: "Aster",
        path: "/workspace/Aster",
        repositoryKey: "github.com/northwind-labs/aster",
      },
    ],
  }));

  const remoteMerge = {
    id: "remote-todo:peer-mac:m-9",
    backend: "codex" as const,
    threadId: "t-merge-9",
    kind: "merge" as const,
    status: "open" as const,
    title: "Merge PR #9 from Mac Studio",
    detail: "Checks green",
    sourceProject: {
      key: "directory:/workspace/Aster",
      label: "Aster",
      path: "/workspace/Aster",
      repositoryKey: "github.com/northwind-labs/aster",
    },
    action: { type: "merge_pull_request" as const, pullRequest: `https://github.com/${repo.owner}/${repo.name}/pull/9` },
    federationTarget: { scope: "remote" as const, instanceId: "peer-mac" },
    createdAt: observedAt,
    updatedAt: observedAt,
  };
  const remoteDecision = {
    id: "remote-todo:peer-mac:d-1",
    backend: "codex" as const,
    threadId: "t-dec-1",
    kind: "review" as const,
    status: "open" as const,
    title: "Approve migration spec on Mac Studio",
    sourceProject: {
      key: "directory:/workspace/Aster",
      label: "Aster",
      path: "/workspace/Aster",
      repositoryKey: "github.com/northwind-labs/aster",
    },
    federationTarget: { scope: "remote" as const, instanceId: "peer-mac" },
    createdAt: observedAt - 10,
    updatedAt: observedAt - 10,
  };
  const localBacklog = {
    id: "backlog-ready",
    backend: "codex" as const,
    threadId: "t-origin-1",
    threadTitle: "Auth refactor thread",
    kind: "handoff" as const,
    status: "open" as const,
    title: "Add OAuth token rotation",
    detail: "Rotate tokens before expiry",
    items: [{ id: "step-1", text: "Wire refresh timer", checked: false }],
    sourceProject: {
      key: aster.key,
      label: aster.label,
      path: aster.path,
      repositoryKey: "github.com/northwind-labs/aster",
    },
    action: {
      type: "start_thread" as const,
      prompt: "Implement OAuth token rotation",
      executionMode: "default" as const,
    },
    createdAt: observedAt - 20,
    updatedAt: observedAt - 20,
  };
  const gatedRemoteBacklog = {
    id: "remote-todo:peer-mac:backlog-gated",
    backend: "codex" as const,
    threadId: "t-origin-2",
    threadTitle: "PR #42 thread",
    kind: "handoff" as const,
    status: "open" as const,
    title: "Clean up legacy adapter",
    sourceProject: {
      key: "directory:/workspace/Aster",
      label: "Aster",
      path: "/workspace/Aster",
      repositoryKey: "github.com/northwind-labs/aster",
    },
    action: {
      type: "start_thread" as const,
      prompt: "Remove legacy adapter",
      continueAfter: {
        mode: "all" as const,
        conditions: [{ when: "pr_merged" as const, prUrl: `https://github.com/${repo.owner}/${repo.name}/pull/42` }],
      },
    },
    federationTarget: { scope: "remote" as const, instanceId: "peer-mac" },
    createdAt: observedAt - 30,
    updatedAt: observedAt - 30,
  };
  const staleOfflineCard = {
    id: "remote-todo:peer-offline:stale-merge",
    backend: "codex" as const,
    threadId: "t-offline",
    kind: "merge" as const,
    status: "open" as const,
    title: "Stale merge on Linux Outpost",
    sourceProject: {
      key: "directory:/srv/Aster",
      label: "Aster",
      path: "/srv/Aster",
      repositoryKey: "github.com/northwind-labs/aster",
    },
    action: { type: "merge_pull_request" as const, pullRequest: `https://github.com/${repo.owner}/${repo.name}/pull/15` },
    federationTarget: { scope: "remote" as const, instanceId: "peer-offline" },
    createdAt: observedAt - 40,
    updatedAt: observedAt - 40,
  };
  const collidingBasenameOtherRepo = {
    id: "remote-todo:peer-mac:wrong-repo",
    backend: "codex" as const,
    threadId: "t-wrong",
    kind: "reminder" as const,
    status: "open" as const,
    title: "Different org same folder basename",
    sourceProject: {
      key: "directory:/workspace/Aster",
      label: "Aster",
      path: "/workspace/Aster",
      repositoryKey: "github.com/other-org/aster",
    },
    federationTarget: { scope: "remote" as const, instanceId: "peer-mac" },
    createdAt: observedAt - 50,
    updatedAt: observedAt - 50,
  };

  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [{ ...aster, repositoryKey: "github.com/northwind-labs/aster" }],
    openFactoryThread: openThread,
    readFactoryProject: vi.fn(async () => inventory),
    submitThreadReply: vi.fn(async () => ({ queueStatus: "started" })),
    getNavigationLaunchpadConfig: async () => ({ defaults: { backend: "codex", executionMode: "default" } }),
    materializeDirectoryLaunchpad: vi.fn(async () => ({ backend: "codex", threadId: "brief-1" })),
    readFederationHealth: vi.fn(async () => ({
      health: {
        enabled: true,
        role: "client",
        status: "connected",
        instanceId: "local-laptop",
        localLabel: "MacBook Pro",
        peers: [
          { id: "peer-mac", label: "Mac Studio", role: "gateway", status: "connected", capabilities: ["thread_detail"] },
          { id: "peer-offline", label: "Linux Outpost", role: "outpost", status: "disconnected", capabilities: ["thread_detail"] },
        ],
      },
    })),
    listThreadTodoProjects,
    listThreadTodos: vi.fn(async (req?: { includeConnectedPeers?: boolean }) => {
      expect(req?.includeConnectedPeers).toBe(true);
      return {
        todos: [
          remoteMerge,
          remoteDecision,
          localBacklog,
          gatedRemoteBacklog,
          staleOfflineCard,
          collidingBasenameOtherRepo,
        ],
        unavailableInstances: [
          { instanceId: "peer-offline", label: "Linux Outpost", reason: "disconnected" as const },
        ],
        mergeMethods: { defaultMethod: "squash" as const, byProject: {} },
      };
    }),
    runThreadTodoAction: runAction,
    resolveThreadTodo: resolveTodo,
  });

  render(<FactoryWindow />);
  await load();
  // 5 matched cards (excluding collidingBasenameOtherRepo).
  await click(await screen.findByRole("button", { name: /^To-dos\s+5$/ }));

  // Colliding basename from another org must NEVER appear.
  expect(screen.queryByText("Different org same folder basename")).toBeNull();

  // Lane 1: Ready for final merge (connected + stale offline).
  const mergeRegion = within(screen.getByRole("region", { name: "Ready for final merge" }));
  expect(mergeRegion.getByText("Merge PR #9 from Mac Studio")).toBeVisible();
  const staleItem = mergeRegion.getByText("Stale merge on Linux Outpost").closest("li")!;
  expect(staleItem).toHaveAttribute("data-stale", "true");
  expect(within(staleItem).getByText("Stale · Linux Outpost offline")).toBeVisible();
  expect(within(staleItem).getByRole("button", { name: "Squash merge #15" })).toBeDisabled();
  expect(within(staleItem).getByRole("button", { name: "Dismiss" })).toBeDisabled();

  // Confirming connected remote merge routes federationTarget.
  await click(mergeRegion.getByRole("button", { name: "Squash merge #9" }));
  await click(mergeRegion.getByRole("button", { name: "Confirm squash merge #9" }));
  expect(runAction).toHaveBeenCalledWith({
    id: remoteMerge.id,
    mergeMethod: "squash",
    federationTarget: { scope: "remote", instanceId: "peer-mac" },
  });

  // Lane 2: Decisions & blockers routes federationTarget on Mark done.
  const decisionRegion = within(screen.getByRole("region", { name: "Decisions and blockers" }));
  expect(decisionRegion.getByText("Approve migration spec on Mac Studio")).toBeVisible();
  await click(decisionRegion.getByRole("button", { name: "Mark done" }));
  expect(resolveTodo).toHaveBeenCalledWith({
    id: remoteDecision.id,
    status: "done",
    federationTarget: { scope: "remote", instanceId: "peer-mac" },
  });

  // Lane 3: Project backlog (from to-dos).
  const backlogRegion = within(screen.getByRole("region", { name: "Project backlog" }));
  expect(backlogRegion.getByText("Ready to start")).toBeVisible();
  expect(backlogRegion.getByText("Waiting on PR #42 merge")).toBeVisible();
  expect(backlogRegion.getByText("○ Wire refresh timer")).toBeVisible();

  // Remote backlog card's Open thread routes remote instanceId.
  const gatedCard = backlogRegion.getByText("Clean up legacy adapter").closest("li")!;
  await click(within(gatedCard).getByRole("button", { name: "Open thread" }));
  expect(openThread).toHaveBeenCalledWith("pwragent://thread/t-origin-2?backend=codex&instanceId=peer-mac");

  // Pick Mac Studio in the host picker and click Start now (defaults to worktree mode).
  const readyCard = backlogRegion.getByText("Add OAuth token rotation").closest("li")!;
  const hostCombo = within(readyCard).getByRole("combobox", { name: "Start host for Add OAuth token rotation" });
  await click(hostCombo);
  await click(await screen.findByRole("option", { name: "Mac Studio" }));
  await click(within(readyCard).getByRole("button", { name: "Start now" }));
  await waitFor(() => expect(runAction).toHaveBeenCalledWith({
    id: localBacklog.id,
    startOnInstanceId: "peer-mac",
    workMode: "worktree",
    seenExecutionMode: "default",
    seenNativeAccessMode: "none",
  }));

  // Derived cross-host handoffs appear in Recent handoffs even with empty localStorage!
  expect(readFactoryHandoffs()).toEqual([]);
  const handoffsRegion = within(screen.getByRole("region", { name: "Recent handoffs" }));
  expect(handoffsRegion.getByText("Running on Mac Studio")).toBeVisible();
  expect(handoffsRegion.getByRole("button", { name: "Open thread for #1 · Improve cache 1" })).toBeVisible();

  // Promote to project brief switches to Brief view with prefilled draft.
  await click(within(readyCard).getByRole("button", { name: "Promote to project brief" }));
  const briefBox = screen.getByRole("textbox", { name: /What should Aster deliver/ }) as HTMLTextAreaElement;
  expect(briefBox.value).toContain("Add OAuth token rotation");
  expect(briefBox.value).toContain("Wire refresh timer");
});

it("updates stale cards and Start-on peer options live when peer connectivity changes while Factory stays focused", async () => {
  const todoListeners = new Set<() => void>();
  let peerMacConnected = true;
  let peerOutpostConnected = false;
  let outpostCards: unknown[] = [];

  const localBacklog = {
    id: "local-backlog-1",
    backend: "codex" as const,
    threadId: "t-local",
    kind: "handoff" as const,
    status: "open" as const,
    title: "Refactor cache eviction",
    sourceProject: { ...aster, repositoryKey: "github.com/northwind-labs/aster" },
    action: { type: "start_thread" as const, prompt: "Refactor cache eviction", executionMode: "default" as const },
    createdAt: observedAt,
    updatedAt: observedAt,
  };
  const outpostCard = {
    id: "remote-todo:peer-outpost:c-1",
    backend: "codex" as const,
    threadId: "t-outpost",
    kind: "reminder" as const,
    status: "open" as const,
    title: "Outpost blocker resolved while offline",
    sourceProject: {
      key: "directory:/srv/Aster",
      label: "Aster",
      path: "/srv/Aster",
      repositoryKey: "github.com/northwind-labs/aster",
    },
    federationTarget: { scope: "remote" as const, instanceId: "peer-outpost" },
    createdAt: observedAt - 5,
    updatedAt: observedAt - 5,
  };
  outpostCards = [outpostCard];

  const readFederationHealth = vi.fn(async () => ({
    health: {
      enabled: true,
      role: "client",
      status: "connected",
      instanceId: "local-laptop",
      localLabel: "MacBook Pro",
      peers: [
        { id: "peer-mac", label: "Mac Studio", role: "gateway", status: peerMacConnected ? "connected" : "disconnected", capabilities: ["thread_detail"] },
        { id: "peer-outpost", label: "Linux Outpost", role: "outpost", status: peerOutpostConnected ? "connected" : "disconnected", capabilities: ["thread_detail"] },
      ],
    },
  }));
  const listThreadTodos = vi.fn(async () => ({
    todos: [localBacklog, ...(peerOutpostConnected ? outpostCards : [])],
    unavailableInstances: [
      ...(!peerMacConnected ? [{ instanceId: "peer-mac", label: "Mac Studio", reason: "disconnected" as const }] : []),
      ...(!peerOutpostConnected ? [{ instanceId: "peer-outpost", label: "Linux Outpost", reason: "disconnected" as const }] : []),
    ],
    mergeMethods: { defaultMethod: "squash" as const, byProject: {} },
  }));

  // First connect peer-outpost briefly so its card is cached, then flip connectivity live.
  peerOutpostConnected = true;
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [{ ...aster, repositoryKey: "github.com/northwind-labs/aster" }],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject: vi.fn(async () => list(0)),
    readFederationHealth,
    listThreadTodoProjects: vi.fn(async () => ({
      projects: [{ key: "directory:/workspace/Aster", label: "Aster", path: "/workspace/Aster", repositoryKey: "github.com/northwind-labs/aster" }],
    })),
    listThreadTodos,
    onThreadTodosChanged: (cb: () => void) => {
      todoListeners.add(cb);
      return () => { todoListeners.delete(cb); };
    },
    runThreadTodoAction: vi.fn(async () => ({ todo: { id: localBacklog.id, status: "done" } })),
    resolveThreadTodo: vi.fn(async () => ({ todo: { id: localBacklog.id, status: "dismissed" } })),
  });

  render(<FactoryWindow />);
  await load();
  await click(await screen.findByRole("button", { name: /^To-dos\s+2$/ }));
  const decisionRegion = within(screen.getByRole("region", { name: "Decisions and blockers" }));
  expect(decisionRegion.getByText("Outpost blocker resolved while offline")).toBeVisible();

  // Outpost disconnects -> its card is retained and flagged stale.
  peerOutpostConnected = false;
  await act(async () => {
    for (const cb of todoListeners) cb();
    await Promise.resolve();
  });
  expect(await decisionRegion.findByText("Stale · Linux Outpost offline")).toBeVisible();

  // Outpost reconnects with 0 open to-dos AND Mac Studio disconnects while window stays focused!
  peerOutpostConnected = true;
  outpostCards = [];
  peerMacConnected = false;
  await act(async () => {
    for (const cb of todoListeners) cb();
    await Promise.resolve();
  });

  // Reconnected zero-card Outpost must clear its stale card immediately.
  await waitFor(() => expect(screen.queryByText("Outpost blocker resolved while offline")).toBeNull());
  expect(screen.queryByText("Stale · Linux Outpost offline")).toBeNull();

  // Disconnected Mac Studio must no longer appear in the Backlog Start-on picker.
  const hostCombo = screen.getByRole("combobox", { name: "Start host for Refactor cache eviction" });
  await click(hostCombo);
  expect(screen.queryByRole("option", { name: "Mac Studio" })).toBeNull();
});

it("scopes board rows to the active project so switching projects never bleeds the previous project's repo or to-dos", async () => {
  const projectA = { ...aster, repositoryKey: "github.com/northwind-labs/aster" };
  const projectB = { key: "directory:/example/local-only", label: "LocalOnly", path: "/example/local-only" };
  const inventoryA = list(1);
  const remoteAsterTodo = {
    id: "remote-todo:peer-mac:aster-only",
    backend: "codex" as const,
    threadId: "t-aster-only",
    kind: "reminder" as const,
    status: "open" as const,
    title: "Aster-only federated blocker",
    sourceProject: {
      key: "directory:/workspace/Aster",
      label: "Aster",
      path: "/workspace/Aster",
      repositoryKey: "github.com/northwind-labs/aster",
    },
    federationTarget: { scope: "remote" as const, instanceId: "peer-mac" },
    createdAt: observedAt,
    updatedAt: observedAt,
  };

  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [projectA, projectB],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject: vi.fn(async () => inventoryA),
    listThreadTodos: vi.fn(async () => ({
      todos: [remoteAsterTodo],
      mergeMethods: { defaultMethod: "squash" as const, byProject: {} },
    })),
  });

  render(<FactoryWindow />);
  await load();
  // Project A shows the 1 matched federated to-do.
  expect(await screen.findByRole("button", { name: /^To-dos\s+1$/ })).toBeVisible();

  // Switch to Project B (no GitHub origin, so board still holds Project A's inventory).
  await click(screen.getByRole("button", { name: "Project: Aster" }));
  await click(await screen.findByRole("option", { name: /LocalOnly/ }));

  // Project A's board rows must NOT bleed Aster's repo or federated to-do into LocalOnly.
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "To-dos" })).toBeVisible();
  });
  await click(screen.getByRole("button", { name: "To-dos" }));
  expect(screen.queryByText("Aster-only federated blocker")).toBeNull();
  expect(screen.getByText("All clear in Project to-dos")).toBeVisible();
});

it("mounts DirectorVoiceButton, publishes view='factory' focus on selection/mode changes, and handles focus_factory_item commands before resolving", async () => {
  const publishOperatorFocus = vi.fn(async () => {});
  const reportFactoryUiCommandResult = vi.fn(async () => {});
  const callOrder: string[] = [];
  publishOperatorFocus.mockImplementation(async () => {
    callOrder.push("publishOperatorFocus");
  });
  reportFactoryUiCommandResult.mockImplementation(async () => {
    callOrder.push("reportFactoryUiCommandResult");
  });

  let commandHandler: ((command: unknown) => void) | undefined;
  const openVoiceManager = vi.fn(async () => ({ status: "ready", threadId: "voice-manager-1", created: false }));

  const inventory = list(2);
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject: vi.fn(async () => inventory),
    publishOperatorFocus,
    onFactoryUiCommand: (listener: (command: unknown) => void) => {
      commandHandler = listener;
      return () => { commandHandler = undefined; };
    },
    reportFactoryUiCommandResult,
    nativeVoiceCapability: vi.fn(async () => ({ supported: true, platform: "darwin" })),
    openVoiceManager,
    startNativeVoice: vi.fn(async () => ({ sessionId: "s-1" })),
    stopNativeVoice: vi.fn(async () => ({})),
    sendNativeVoiceText: vi.fn(async () => ({})),
    sendNativeVoiceAudio: vi.fn(async () => ({})),
    onNativeVoiceEvent: vi.fn(() => () => {}),
    onAgentEvent: vi.fn(() => () => {}),
  });

  render(<FactoryWindow />);
  await load();

  // DirectorVoiceButton is mounted in the Factory titlebar.
  expect(screen.getByRole("button", { name: /director voice/i })).toBeVisible();

  // Initial Factory focus snapshot was published with view="factory".
  await waitFor(() => {
    expect(publishOperatorFocus).toHaveBeenCalledWith(expect.objectContaining({
      view: "factory",
      factory: expect.objectContaining({
        projectKey: aster.key,
        repository: "northwind-labs/Aster",
        mode: "board",
      }),
    }));
  });

  // Drive FactoryWindow via focus_item to open PR #2 and check order:
  // publishOperatorFocus MUST happen before reportFactoryUiCommandResult!
  callOrder.length = 0;
  expect(commandHandler).toBeDefined();
  await act(async () => {
    commandHandler!({
      requestId: "cmd-pr-2",
      kind: "focus_item",
      args: { prNumber: 2 },
    });
    await Promise.resolve();
  });

  await waitFor(() => {
    expect(reportFactoryUiCommandResult).toHaveBeenCalledWith(expect.objectContaining({
      requestId: "cmd-pr-2",
      kind: "focus_item",
      response: expect.objectContaining({
        ok: true,
        data: expect.objectContaining({
          focus: expect.objectContaining({
            view: "factory",
            factory: expect.objectContaining({
              mode: "board",
              focusedPr: expect.objectContaining({ number: 2 }),
            }),
          }),
        }),
      }),
    }));
  });
  expect(callOrder.indexOf("publishOperatorFocus")).toBeGreaterThanOrEqual(0);
  expect(callOrder.indexOf("publishOperatorFocus")).toBeLessThan(callOrder.indexOf("reportFactoryUiCommandResult"));

  // Drive mode switch to "todos".
  await act(async () => {
    commandHandler!({
      requestId: "cmd-todos",
      kind: "focus_item",
      args: { mode: "todos" },
    });
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(reportFactoryUiCommandResult).toHaveBeenCalledWith(expect.objectContaining({
      requestId: "cmd-todos",
      kind: "focus_item",
      response: expect.objectContaining({
        ok: true,
        data: expect.objectContaining({
          focus: expect.objectContaining({
            view: "factory",
            factory: expect.objectContaining({ mode: "todos" }),
          }),
        }),
      }),
    }));
  });
});

it("queues cold-open focus_factory_item commands arriving before listFactoryProjects resolves and answers not_found when no projects exist", async () => {
  let resolveProjects!: (projects: Array<typeof aster>) => void;
  const projectsPromise = new Promise<Array<typeof aster>>((resolve) => { resolveProjects = resolve; });
  const reportFactoryUiCommandResult = vi.fn(async () => {});
  let commandHandler: ((command: unknown) => void) | undefined;

  vi.stubGlobal("pwragent", {
    listFactoryProjects: () => projectsPromise,
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject: vi.fn(async () => list(2)),
    publishOperatorFocus: vi.fn(async () => {}),
    onFactoryUiCommand: (listener: (command: unknown) => void) => {
      commandHandler = listener;
      return () => { commandHandler = undefined; };
    },
    reportFactoryUiCommandResult,
  });

  render(<FactoryWindow />);
  expect(commandHandler).toBeDefined();

  // Command arrives during cold open while projects are still loading -> must be queued, not dropped!
  await act(async () => {
    commandHandler!({
      requestId: "cmd-cold-open",
      kind: "focus_item",
      args: { mode: "policy" },
    });
    await Promise.resolve();
  });
  expect(reportFactoryUiCommandResult).not.toHaveBeenCalled();

  // Projects finish loading -> FactoryBoard mounts and drains the queued command immediately!
  await act(async () => {
    resolveProjects([aster]);
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(reportFactoryUiCommandResult).toHaveBeenCalledWith(expect.objectContaining({
      requestId: "cmd-cold-open",
      kind: "focus_item",
      response: expect.objectContaining({
        ok: true,
        data: expect.objectContaining({
          focus: expect.objectContaining({
            view: "factory",
            factory: expect.objectContaining({ mode: "policy" }),
          }),
        }),
      }),
    }));
  });

  // Clean up and verify empty projects list answers not_found immediately instead of hanging.
  cleanup();
  reportFactoryUiCommandResult.mockClear();
  commandHandler = undefined;
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject: vi.fn(async () => list(0)),
    publishOperatorFocus: vi.fn(async () => {}),
    onFactoryUiCommand: (listener: (command: unknown) => void) => {
      commandHandler = listener;
      return () => { commandHandler = undefined; };
    },
    reportFactoryUiCommandResult,
  });

  render(<FactoryWindow />);
  await waitFor(() => expect(screen.getByText(/Add a project/i)).toBeVisible());
  await act(async () => {
    commandHandler!({
      requestId: "cmd-empty",
      kind: "focus_item",
      args: { prNumber: 1 },
    });
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(reportFactoryUiCommandResult).toHaveBeenCalledWith(expect.objectContaining({
      requestId: "cmd-empty",
      kind: "focus_item",
      response: expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: "not_found" }),
      }),
    }));
  });
});

it("resets Delivery loop surface when switching to a non-Linear project and isolates panel state by projectKey", async () => {
  const birchKey = "directory:/example/birch";
  const cedarKey = "directory:/example/cedar";
  const birch = { key: birchKey, label: "Birch", path: "/example/birch", origin: { owner: "northwind-labs", repository: "Birch" } };
  const cedar = { key: cedarKey, label: "Cedar", path: "/example/cedar", origin: { owner: "northwind-labs", repository: "Cedar" } };
  const factoryDeliveryLoop = vi.fn(async (req: { action: string; projectKey: string }) => {
    if (req.projectKey === projectKey) {
      return {
        projectKey,
        linearConnected: true,
        liveExecutionAvailable: false,
        config: { ...defaultFactoryDeliveryLoopConfig(projectKey, { linearTeamKey: "AST" }), enrolled: true },
        issues: [],
      };
    }
    if (req.projectKey === cedarKey) {
      return {
        projectKey: cedarKey,
        linearConnected: true,
        liveExecutionAvailable: false,
        config: { ...defaultFactoryDeliveryLoopConfig(cedarKey, { linearTeamKey: "CDR" }), enrolled: true },
        issues: [],
      };
    }
    return {
      projectKey: birchKey,
      linearConnected: false,
      liveExecutionAvailable: false,
      config: defaultFactoryDeliveryLoopConfig(birchKey),
      issues: [],
    };
  });

  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster, cedar, birch],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject: vi.fn(async (req: FactoryProjectReadRequest) => ({
      ...list(0),
      projectKey: req.projectKey,
    })),
    factoryDeliveryLoop,
  });

  render(<FactoryWindow />);
  // Pick Aster from the multi-project picker, then open Delivery loop.
  fireEvent.click(await screen.findByRole("option", { name: /Aster/ }));
  const dlBtn = await screen.findByRole("button", { name: "Delivery loop" });
  fireEvent.click(dlBtn);
  expect(await screen.findByRole("heading", { name: /Delivery loop · Linear team AST/ })).toBeVisible();

  // Start editing caps on Aster.
  fireEvent.click(screen.getByRole("button", { name: "Edit caps" }));
  fireEvent.click(screen.getByRole("button", { name: "Raise CI fixes (failed checks, conflicts) cap" }));
  expect(screen.getByRole("button", { name: "Save caps" })).toBeEnabled();

  // Switch to another Linear-connected project (Cedar): panel remounts by projectKey so dirty Edit caps resets.
  fireEvent.click(screen.getByRole("button", { name: "Project: Aster" }));
  fireEvent.click(await screen.findByRole("option", { name: /Cedar/ }));
  expect(await screen.findByRole("heading", { name: /Delivery loop · Linear team CDR/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Save caps" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Edit caps" })).toBeVisible();

  // Switch to non-Linear project (Birch): showDeliveryLoop automatically resets back to the board.
  fireEvent.click(screen.getByRole("button", { name: "Project: Cedar" }));
  fireEvent.click(await screen.findByRole("option", { name: /Birch/ }));
  await waitFor(() => {
    expect(screen.queryByRole("region", { name: "Delivery loop" })).not.toBeInTheDocument();
  });
  expect(screen.queryByRole("button", { name: "Delivery loop" })).not.toBeInTheDocument();
});

it("updates a pending review-coverage row to covered when the verdict notification arrives, without a manual refresh", async () => {
  vi.useFakeTimers();
  try {
    const reviewedHead = "1".repeat(40);
    const pendingProjection: FactoryProjectProjection = {
      projectKey,
      repository: repo,
      authority: { source: "local_owner_github", observedAt },
      inventory: "observed",
      truncated: false,
      pullRequests: [{
        number: 10,
        title: "Factory review coverage",
        url: "https://github.com/northwind-labs/Aster/pull/10",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid, baseOid },
        activity: { checks: "passed" },
        localState: {
          threads: [],
          agentRunning: false,
          snoozed: false,
          settled: false,
          reviewCoverage: {
            mode: "substantial",
            verdict: "needs_review",
            reasonCode: "decision_model_pending",
            reason: "Checking whether the review covers the new head",
            reviewedHead,
            currentHead: headOid,
            judgedBy: "pending",
          },
        },
      }],
    };
    const coveredReason = "Review covers head — follow-up fix inside reviewed files (decision model, low risk)";
    const coveredProjection: FactoryProjectProjection = {
      ...pendingProjection,
      pullRequests: [{
        ...pendingProjection.pullRequests[0]!,
        localState: {
          ...pendingProjection.pullRequests[0]!.localState!,
          managedReview: "settled",
          reviewCoverage: {
            mode: "substantial",
            verdict: "covered",
            reasonCode: "decision_model_covered",
            reason: coveredReason,
            reviewedHead,
            currentHead: headOid,
            judgedBy: "decision_model",
          },
        },
      }],
    };

    let currentProjection = pendingProjection;
    const readFactoryProject = vi.fn(async (_request: FactoryProjectReadRequest) => currentProjection);
    const agentListeners = new Set<(event: AgentEvent) => void>();
    const emitAgentEvent = (event: AgentEvent) => {
      for (const listener of agentListeners) listener(event);
    };

    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [aster],
      openFactoryThread: vi.fn(async () => {}),
      readFactoryProject,
      onAgentEvent: (listener: (event: AgentEvent) => void) => {
        agentListeners.add(listener);
        return () => { agentListeners.delete(listener); };
      },
    });

    render(<FactoryWindow />);
    await act(async () => { await Promise.resolve(); });
    await click(screen.getByRole("option", { name: /^Aster\b/ }));
    await act(async () => { await Promise.resolve(); });

    expect(readFactoryProject).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Checks passed on GitHub. Open to read clearance")).toBeVisible();
    expect(screen.queryByText(coveredReason, { exact: false })).toBeNull();

    // Events for another project or remote federation targets do not trigger a re-read.
    act(() => {
      emitAgentEvent({
        backend: "codex",
        notification: {
          method: "factory/reviewCoverage/updated",
          params: { projectKey: "directory:/example/other", prKey: "github.com/northwind-labs/other#1", prNumber: 1 },
        },
      });
      emitAgentEvent({
        backend: "codex",
        federationTarget: { scope: "remote", instanceId: "peer-1" },
        notification: {
          method: "factory/reviewCoverage/updated",
          params: { projectKey, prKey: "github.com/northwind-labs/aster#10", prNumber: 10 },
        },
      });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS * 2); });
    expect(readFactoryProject).toHaveBeenCalledTimes(1);

    // Burst of verdicts for this project debounces into a single cached inventory re-read.
    currentProjection = coveredProjection;
    act(() => {
      emitAgentEvent({
        backend: "codex",
        notification: {
          method: "factory/reviewCoverage/updated",
          params: { projectKey, prKey: "github.com/northwind-labs/aster#10", prNumber: 10 },
        },
      });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS - 10); });
    expect(readFactoryProject).toHaveBeenCalledTimes(1);

    act(() => {
      emitAgentEvent({
        backend: "codex",
        notification: {
          method: "factory/reviewCoverage/updated",
          params: { projectKey, prKey: "github.com/northwind-labs/aster#11", prNumber: 11 },
        },
      });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS); });

    expect(readFactoryProject).toHaveBeenCalledTimes(2);
    expect(readFactoryProject).toHaveBeenLastCalledWith({
      projectKey,
      repository: repo.name,
      candidate: undefined,
      waitForReviewCoverage: false,
    });
    expect(screen.getByText(`Checks passed · ${coveredReason}`)).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

it("queues a review-coverage re-read when a notification lands while another read is still in flight", async () => {
  vi.useFakeTimers();
  try {
    const reviewedHead = "1".repeat(40);
    const pendingProjection: FactoryProjectProjection = {
      projectKey,
      repository: repo,
      authority: { source: "local_owner_github", observedAt },
      inventory: "observed",
      truncated: false,
      pullRequests: [{
        number: 10,
        title: "Factory review coverage",
        url: "https://github.com/northwind-labs/Aster/pull/10",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid, baseOid },
        activity: { checks: "passed" },
        localState: {
          threads: [],
          agentRunning: false,
          snoozed: false,
          settled: false,
          reviewCoverage: {
            mode: "substantial",
            verdict: "needs_review",
            reasonCode: "decision_model_pending",
            reason: "Checking whether the review covers the new head",
            reviewedHead,
            currentHead: headOid,
            judgedBy: "pending",
          },
        },
      }],
    };
    const coveredReason = "Review covers head — test fix inside reviewed files (decision model, low risk)";
    const coveredProjection: FactoryProjectProjection = {
      ...pendingProjection,
      pullRequests: [{
        ...pendingProjection.pullRequests[0]!,
        localState: {
          ...pendingProjection.pullRequests[0]!.localState!,
          managedReview: "settled",
          reviewCoverage: {
            mode: "substantial",
            verdict: "covered",
            reasonCode: "decision_model_covered",
            reason: coveredReason,
            reviewedHead,
            currentHead: headOid,
            judgedBy: "decision_model",
          },
        },
      }],
    };

    const initialRead = Promise.withResolvers<FactoryProjectProjection>();
    let calls = 0;
    const readFactoryProject = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return await initialRead.promise;
      return coveredProjection;
    });
    const agentListeners = new Set<(event: AgentEvent) => void>();

    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [aster],
      openFactoryThread: vi.fn(async () => {}),
      readFactoryProject,
      onAgentEvent: (listener: (event: AgentEvent) => void) => {
        agentListeners.add(listener);
        return () => { agentListeners.delete(listener); };
      },
    });

    render(<FactoryWindow />);
    await act(async () => { await Promise.resolve(); });
    await click(screen.getByRole("option", { name: /^Aster\b/ }));
    expect(readFactoryProject).toHaveBeenCalledTimes(1);

    // Notification arrives and its debounce expires while the first read is still in flight.
    act(() => {
      for (const listener of agentListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "factory/reviewCoverage/updated",
            params: { projectKey, prKey: "github.com/northwind-labs/aster#10", prNumber: 10 },
          },
        });
      }
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS); });
    expect(readFactoryProject).toHaveBeenCalledTimes(1);

    // Once the first read finishes with pending, the queued re-read runs automatically and lands covered.
    await act(async () => {
      initialRead.resolve(pendingProjection);
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });

    expect(readFactoryProject).toHaveBeenCalledTimes(2);
    expect(screen.getByText(`Checks passed · ${coveredReason}`)).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

// Broken rule (pre-fix): when an in-flight read finished while both a queued
// review-coverage refresh and a newly selected PR detail fetch were waiting,
// the refresh effect started readScope() and set busy.current = true, and in
// the same commit the detail effect saw stale pending === false, recorded
// attempted.current = selection, and had readPr() silently dropped.
it("does not drop a waiting PR detail fetch when a queued review-coverage refresh flushes on the same commit", async () => {
  vi.useFakeTimers();
  try {
    const reviewedHead = "1".repeat(40);
    const pr10Pending = {
      number: 10,
      title: "Factory review coverage",
      url: "https://github.com/northwind-labs/Aster/pull/10",
      lifecycle: "open" as const,
      draft: false,
      firstParty: true,
      revision: { headOid, baseOid },
      activity: { checks: "passed" as const },
      localState: {
        threads: [],
        agentRunning: false,
        snoozed: false,
        settled: false,
        reviewCoverage: {
          mode: "substantial" as const,
          verdict: "needs_review" as const,
          reasonCode: "decision_model_pending" as const,
          reason: "Checking whether the review covers the new head",
          reviewedHead,
          currentHead: headOid,
          judgedBy: "pending" as const,
        },
      },
    };
    const pr11 = {
      number: 11,
      title: "Neighbor PR",
      url: "https://github.com/northwind-labs/Aster/pull/11",
      lifecycle: "open" as const,
      draft: false,
      firstParty: true,
      revision: { headOid, baseOid },
      activity: { checks: "passed" as const },
    };
    const coveredReason = "Review covers head — follow-up fix inside reviewed files (decision model, low risk)";
    const pr10Covered = {
      ...pr10Pending,
      localState: {
        ...pr10Pending.localState,
        managedReview: "settled" as const,
        reviewCoverage: {
          ...pr10Pending.localState.reviewCoverage,
          verdict: "covered" as const,
          reasonCode: "decision_model_covered" as const,
          reason: coveredReason,
          judgedBy: "decision_model" as const,
        },
      },
    };
    const pendingProjection: FactoryProjectProjection = {
      projectKey,
      repository: repo,
      authority: { source: "local_owner_github", observedAt },
      inventory: "observed",
      truncated: false,
      pullRequests: [pr10Pending, pr11],
    };
    const coveredProjection: FactoryProjectProjection = {
      ...pendingProjection,
      pullRequests: [pr10Covered, pr11],
    };

    const pr11Read = Promise.withResolvers<FactoryProjectProjection>();
    const coverageRefreshRead = Promise.withResolvers<FactoryProjectProjection>();
    let covered = false;
    const readFactoryProject = vi.fn(async (request: FactoryProjectReadRequest): Promise<FactoryProjectProjection> => {
      if (request.selection?.number === 11) return await pr11Read.promise;
      if (request.selection?.number === 10) {
        return {
          ...(covered ? coveredProjection : pendingProjection),
          selected: {
            kind: "observed",
            evidence: {
              pullRequest: covered ? pr10Covered : pr10Pending,
              revision: { headOid, baseOid },
              revisionState: "current",
              ci: "passed",
              review: "absent",
              reviewCoverage: "complete",
              candidate: { kind: "none" },
              digest: "pr10-evidence",
              receipts: [{ kind: "test", name: "pr10-ci-receipt", source: "github", status: "current", headOid }],
            },
          },
        };
      }
      if (covered) return await coverageRefreshRead.promise;
      return pendingProjection;
    });

    const agentListeners = new Set<(event: AgentEvent) => void>();
    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [aster],
      openFactoryThread: vi.fn(async () => {}),
      readFactoryProject,
      onAgentEvent: (listener: (event: AgentEvent) => void) => {
        agentListeners.add(listener);
        return () => { agentListeners.delete(listener); };
      },
    });

    render(<FactoryWindow />);
    await act(async () => { await Promise.resolve(); });
    await click(screen.getByRole("option", { name: /^Aster\b/ }));
    await act(async () => { await Promise.resolve(); });

    // Start an in-flight detail read for PR #11.
    await click(screen.getByRole("button", { name: /^Neighbor PR\s+#11\b/ }));
    expect(readFactoryProject).toHaveBeenCalledTimes(2);

    // While PR #11's read is in flight, queue a review-coverage refresh AND switch selection to PR #10.
    covered = true;
    act(() => {
      for (const listener of agentListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "factory/reviewCoverage/updated",
            params: { projectKey, prKey: "github.com/northwind-labs/aster#10", prNumber: 10 },
          },
        });
      }
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS); });
    await click(screen.getByRole("button", { name: /^Factory review coverage\s+#10\b/ }));
    expect(readFactoryProject).toHaveBeenCalledTimes(2);

    // Finish PR #11's read: the queued review-coverage refresh starts first.
    await act(async () => {
      pr11Read.resolve({
        ...pendingProjection,
        selected: {
          kind: "observed",
          evidence: {
            pullRequest: pr11,
            revision: { headOid, baseOid },
            revisionState: "current",
            ci: "passed",
            review: "absent",
            reviewCoverage: "complete",
            candidate: { kind: "none" },
            digest: "pr11-evidence",
            receipts: [],
          },
        },
      });
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });

    expect(readFactoryProject).toHaveBeenCalledTimes(3);
    expect(readFactoryProject).toHaveBeenLastCalledWith({
      projectKey,
      repository: repo.name,
      candidate: undefined,
      waitForReviewCoverage: false,
    });

    // Finish the queued review-coverage refresh: PR #10's detail fetch must now run instead of being dropped.
    await act(async () => {
      coverageRefreshRead.resolve(coveredProjection);
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });

    expect(readFactoryProject).toHaveBeenCalledTimes(4);
    expect(readFactoryProject).toHaveBeenLastCalledWith(expect.objectContaining({
      selection: expect.objectContaining({ repositoryId: repo.id, number: 10 }),
    }));
  } finally {
    vi.useRealTimers();
  }
});

it("closes the walkthrough drawer on pass, queue switch, or snooze, and keeps project switches isolated from previous walkthrough rows", async () => {
  const beaconKey = "directory:/example/beacon";
  const beacon = {
    key: beaconKey,
    label: "Beacon",
    path: "/example/beacon",
    origin: { owner: "northwind-labs", repository: "Beacon" },
  };
  const asterModel: FactoryProjectProjection = {
    projectKey,
    repository: repo,
    authority: { source: "local_owner_github", observedAt },
    inventory: "observed",
    truncated: false,
    pullRequests: [
      {
        number: 1,
        title: "Fix retry backoff",
        url: "https://github.com/northwind-labs/Aster/pull/1",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid, baseOid },
        activity: { author: "alice", checks: "failed", review: "changes_requested", size: { additions: 12, deletions: 4, files: 2 } },
      },
      {
        number: 2,
        title: "Tighten SQLite cache",
        url: "https://github.com/northwind-labs/Aster/pull/2",
        lifecycle: "open",
        draft: false,
        firstParty: true,
        revision: { headOid, baseOid },
        activity: { author: "bob", checks: "passed", review: "approved", size: { additions: 30, deletions: 8, files: 3 } },
      },
    ],
  };
  const semiAutoPolicy = {
    source: { ref: "refs/remotes/origin/main", commitOid: headOid, path: ".pwragent/factory.toml", found: true },
    autopilot: { mode: "semi_auto" as const, dailySpendUsd: 30, maxConcurrentRuns: 3 },
    intake: { label: "factory", redMain: true },
    triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
    verify: { commands: [], uiPaths: [] },
    review: { maxRounds: 3, laterRounds: "new_diff" as const },
    seats: { byBand: { low: 0 as const, medium: 1 as const, high: 2 as const }, alwaysHuman: ["AGENTS.md"], agentApprovalCounts: false },
  };

  let run2SnoozedUntil: number | undefined;
  const buildAsterAutopilot = () => ({
    projectKey,
    repository: "northwind-labs/Aster",
    policy: semiAutoPolicy,
    policyWarnings: [],
    todaySpendUsd: 1.5,
    dailySpendCapUsd: 30,
    activeRunCount: 0,
    maxConcurrentRuns: 3,
    linkedThreadsByPrUrl: {},
    runs: [
      {
        id: "run-1",
        projectKey,
        repository: "northwind-labs/Aster",
        sourceKey: "pr:repo-A:1",
        source: { kind: "manual_pr" as const, repository: "northwind-labs/Aster", repositoryId: "repo-A", prNumber: 1, url: "https://github.com/northwind-labs/Aster/pull/1" },
        title: "Fix retry backoff",
        referenceLabel: "#1",
        policy: semiAutoPolicy,
        stage: "verify" as const,
        status: "needs_you" as const,
        prNumber: 1,
        prUrl: "https://github.com/northwind-labs/Aster/pull/1",
        prLifecycle: "open" as const,
        headOid,
        baseOid,
        changedFiles: ["src/retry.ts"],
        spec: { required: false, approved: true },
        review: { round: 0, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
        threads: {},
        steps: [],
        spendUsd: 0.75,
        revision: 1,
        createdAt: observedAt,
        updatedAt: observedAt,
      },
      {
        id: "run-2",
        projectKey,
        repository: "northwind-labs/Aster",
        sourceKey: "pr:repo-A:2",
        source: { kind: "manual_pr" as const, repository: "northwind-labs/Aster", repositoryId: "repo-A", prNumber: 2, url: "https://github.com/northwind-labs/Aster/pull/2" },
        title: "Tighten SQLite cache",
        referenceLabel: "#2",
        policy: semiAutoPolicy,
        stage: "land" as const,
        status: "waiting" as const,
        prNumber: 2,
        prUrl: "https://github.com/northwind-labs/Aster/pull/2",
        prLifecycle: "open" as const,
        mergeableState: "clean" as const,
        snoozedUntil: run2SnoozedUntil,
        headOid,
        baseOid,
        changedFiles: ["src/cache.ts"],
        spec: { required: false, approved: true },
        review: { round: 1, maxRounds: 3, postedFindingKeys: [], settled: true, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
        threads: {},
        steps: [],
        spendUsd: 0.75,
        revision: 1,
        createdAt: observedAt,
        updatedAt: observedAt,
      },
    ],
    observeSummary: { windowDays: 9, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 1.5, capUsd: 270 },
    observeEntries: [],
    observedAt,
  });

  let commandHandler: ((command: FactoryUiCommand) => void) | undefined;
  const reportedResults: FactoryUiCommandResult[] = [];
  const publishedSnapshots: OperatorFocusSnapshot[] = [];
  let resolveBeaconRead: ((value: FactoryProjectProjection) => void) | undefined;

  const readFactoryProject = vi.fn((req: FactoryProjectReadRequest) => {
    if (req.projectKey === beaconKey) {
      return new Promise<FactoryProjectProjection>((resolve) => {
        resolveBeaconRead = resolve;
      });
    }
    return Promise.resolve(asterModel);
  });
  const factoryAutopilot = vi.fn(async (cmd: { action: string; projectKey?: string; snoozedUntil?: number }) => {
    if (cmd.projectKey === beaconKey) {
      return {
        ...buildAsterAutopilot(),
        projectKey: beaconKey,
        repository: "northwind-labs/Beacon",
        runs: [],
      };
    }
    if (cmd.action === "snooze_run") {
      run2SnoozedUntil = Date.now() + 2 * 60 * 60 * 1000;
    }
    return buildAsterAutopilot();
  });

  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster, beacon],
    readFactoryProject,
    factoryAutopilot,
    openFactoryThread: vi.fn(),
    onFactoryUiCommand: (listener: (command: FactoryUiCommand) => void) => {
      commandHandler = listener;
      return () => { commandHandler = undefined; };
    },
    reportFactoryUiCommandResult: vi.fn(async (result: FactoryUiCommandResult) => {
      reportedResults.push(result);
    }),
    publishOperatorFocus: vi.fn(async (snapshot: OperatorFocusSnapshot) => {
      publishedSnapshots.push(snapshot);
    }),
  });

  render(<FactoryWindow />);
  await load();
  expect(await screen.findByRole("button", { name: /Autopilot · Semi-auto/ })).toBeVisible();

  // Launch walkthrough and open the Full evidence drawer on PR #1.
  const walkthroughBar = screen.getByRole("group", { name: "Semi-auto walkthrough" });
  await click(within(walkthroughBar).getByRole("button", { name: /Review needs you/ }));
  await click(screen.getByRole("button", { name: "Full evidence" }));
  expect(await screen.findByRole("complementary")).toBeVisible();

  // Passing the focused PR closes the open decision drawer.
  await click(screen.getByRole("button", { name: "Pass for now" }));
  expect(screen.queryByRole("complementary")).toBeNull();

  // Switch to Ready to merge, open Full evidence on PR #2, then switch queues -> drawer closes.
  const queueSwitcher = screen.getByRole("group", { name: "Walkthrough queues" });
  await click(within(queueSwitcher).getByRole("button", { name: /Ready to merge/ }));
  await click(screen.getByRole("button", { name: "Full evidence" }));
  expect(await screen.findByRole("complementary")).toBeVisible();
  await click(within(queueSwitcher).getByRole("button", { name: /Needs you/ }));
  expect(screen.queryByRole("complementary")).toBeNull();

  // Reopen Full evidence on Ready to merge (PR #2) and snooze it out of the active queue -> drawer closes.
  await click(within(queueSwitcher).getByRole("button", { name: /Ready to merge/ }));
  await click(screen.getByRole("button", { name: "Full evidence" }));
  expect(await screen.findByRole("complementary")).toBeVisible();
  await click(screen.getByRole("button", { name: "Snooze 2h" }));
  await waitFor(() => {
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  // Switch to Beacon and enter walkthrough in one command while Beacon's readFactoryProject is still pending.
  publishedSnapshots.length = 0;
  expect(commandHandler).toBeDefined();
  await act(async () => {
    commandHandler!({
      requestId: "req-switch-beacon-wt",
      kind: "focus_item",
      args: { projectKey: beaconKey, mode: "walkthrough" },
    });
  });
  await waitFor(() => {
    expect(reportedResults.some((result) => result.requestId === "req-switch-beacon-wt")).toBe(true);
  });

  // Walkthrough panel and published focus for Beacon must never leak Aster's PRs while Beacon is loading.
  expect(screen.queryByRole("heading", { name: "Fix retry backoff" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "Tighten SQLite cache" })).toBeNull();
  const beaconSnapshots = publishedSnapshots.filter((snap) => snap.factory?.projectKey === beaconKey);
  expect(beaconSnapshots.length).toBeGreaterThan(0);
  for (const snap of beaconSnapshots) {
    expect(snap.factory?.focusedPr).toBeUndefined();
    expect(snap.factory?.queuePrNumbers).toBeUndefined();
  }

  // Resolve the pending Beacon read cleanly before unmount.
  await act(async () => {
    resolveBeaconRead?.({
      projectKey: beaconKey,
      repository: { host: "github.com", owner: "northwind-labs", name: "Beacon", id: "repo-B" },
      authority: { source: "local_owner_github", observedAt },
      inventory: "observed",
      truncated: false,
      pullRequests: [],
    });
  });
});
