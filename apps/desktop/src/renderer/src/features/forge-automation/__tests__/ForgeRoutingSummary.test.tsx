import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ForgeRoutingSummary as Summary } from "@pwragent/shared/forge-routing";
import type { DesktopApi } from "../../../lib/desktop-api";
import { chooseSelectOption } from "../../../test/select";
import { WorkflowNavigation } from "../../workflows/workflow-navigation";
import { ForgeAutomationDialog } from "../ForgeAutomationDialog";
import { ForgeRoutingSummary } from "../ForgeRoutingSummary";

afterEach(cleanup);

const project = "/one/api";
const actor = { backend: "claude" as const, threadId: "agent-2" };
const workflow = { slug: "resolver-copy", version: 2, actor };
const summary: Summary = {
  project, pullRequests: [], autoFix: true, polling: true, budgetPaused: false, eventsEnabled: true, paused: false,
  routes: [{
    event: "merge-conflict", action: "workflow", overridesDefault: true,
    workflow: { ...workflow, name: "Release", revision: 5, scope: "only", since: 1 },
    migration: { installed: true, previous: { status: "stale" } },
  }],
};

it("links the exact pinned setup once the project draft is clean without polling or saving on navigation", async () => {
  const open = vi.fn();
  const read = vi.fn(async () => summary);
  const cancel = vi.fn();
  const save = vi.fn();
  render(<WorkflowNavigation.Provider value={open}>
    <ForgeAutomationDialog projectLabel="api" automation={undefined} onSubmit={save} onCancel={cancel}
      routing={{ desktopApi: { workflow: read } as unknown as DesktopApi, project }} />
  </WorkflowNavigation.Provider>);
  const title = await screen.findByText("resolver-copy v2 · Release");
  const disclosure = title.closest("summary")!;
  disclosure.focus();
  expect(disclosure).toHaveFocus();
  fireEvent.click(disclosure);
  expect(screen.getByText(/previous result was stale/)).toBeVisible();
  const toggle = screen.getByRole("checkbox", { name: "Merge conflicts" });
  fireEvent.click(toggle);
  const link = screen.getByRole("button", { name: "Open setup" });
  expect(link).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(link);
  expect(open).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  expect(toggle).not.toBeChecked();
  fireEvent.click(toggle);
  fireEvent.click(link);
  expect(open).toHaveBeenCalledExactlyOnceWith(project, undefined, workflow);
  expect(cancel).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledOnce();
});

it("ignores an old answer after switching same-name paths, including a permission failure on refresh", async () => {
  const old = Promise.withResolvers<Summary>();
  const next = "/two/api";
  const read = vi.fn().mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce({ ...summary, project: next, routes: [{ event: "ci-failure", action: "none" }] })
    .mockRejectedValueOnce(new Error("private setup"));
  render(<WorkflowNavigation.Provider value={vi.fn()}>
    <ForgeRoutingSummary desktopApi={{ workflow: read } as unknown as DesktopApi}
      directories={[project, next].map(path => ({ path, label: "api", kind: "directory" }))} />
  </WorkflowNavigation.Provider>);
  const picker = screen.getByLabelText("Routing project");
  chooseSelectOption(picker, project);
  chooseSelectOption(picker, next);
  expect(await screen.findByText("No action")).toBeVisible();
  await act(async () => old.resolve(summary));
  expect(screen.queryByText(/resolver-copy/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Routing unavailable");
  expect(screen.queryByText("No action")).toBeNull();
  expect(read.mock.calls.map(([request]) => request.args.project)).toEqual([project, next, next]);
});
