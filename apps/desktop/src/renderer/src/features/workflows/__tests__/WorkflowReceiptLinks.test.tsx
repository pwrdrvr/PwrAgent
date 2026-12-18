import { afterEach, expect, it, vi } from "vitest";
import type { WorkflowDesktopRequest, WorkflowReceipt, WorkflowRunInfo } from "@pwragent/shared/workflow-setup";
import type { DesktopApi } from "../../../lib/desktop-api";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "../../../test/phase-probes";
import { subscribeScriptWorkbench } from "../../scripts/open-script-workbench";
import { WorkflowBrowser } from "../WorkflowBrowser";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const actor = { backend: "claude" as const, threadId: "agent" };
const turn = { backend: "codex" as const, threadId: "worker", turnId: "turn-long-id" };
const prKey = "github.com/acme/engine#27";
const headSha = "f".repeat(40);
const run: WorkflowRunInfo = {
  id: "run-with-full-identity", slug: "review", version: 1, status: "failed", node: "inspect",
  count: 108, micros: 0, prKey, headSha, source: "event",
};
const pin = { slug: "check", version: 2, revision: "c".repeat(64), scope: "agent" as const, sourceHash: "d".repeat(64) };
const selection = { key: "review.*", scope: "repository" as const, project: "/repo", version: "a".repeat(64) };
const base = { slug: "review", node: "inspect", version: 1, micros: 0, started: 1, status: "succeeded" };
const receipt: WorkflowReceipt = {
  runs: [run], beforeSeq: 9, steps: [{
    ...base, seq: 108, parentSeq: 3, slug: "child", node: "nested", iteration: 2, script: pin,
    prompts: [{ digest: "b".repeat(64), selections: [selection] }],
    accounting: [{ taskId: "task", turn, measuredMicros: 0, estimatedMicros: 0 }],
  }],
};

function fixture(data = receipt) {
  let access = true;
  const request = vi.fn(async ({ operation, args }: WorkflowDesktopRequest) => {
    switch (operation) {
      case "workflow_list": return [{ slug: "review", version: 4, id: "review" }];
      case "workflow_versions": return [4, 1];
      case "workflow_get": {
        const id = args.slug === "child" ? "nested" : "inspect";
        return { id: args.slug, slug: args.slug, version: args.version, inputs: {},
          nodes: [{ id, type: "approval", timeoutMs: 5000, message: "Approve" }],
          edges: [{ from: id, port: "approved", exit: "ok" }], limits: { maxStepsPerRun: 200, maxIterations: 5 } };
      }
      case "workflow_setup": return { version: args.version, schema: {}, values: {}, effective: {}, revision: 1,
        valid: true, missing: [], history: [], availability: { tasks: true, scriptPins: true } };
      case "workflow_pr_runs": return [{ ...run, actor }, { ...run, id: "other", headSha: "1".repeat(40), actor }];
      case "workflow_runs": return args.beforeSeq === 4
        ? { runs: [run], steps: [{ ...base, seq: 3, childSeq: 108 }] } : data;
      case "workflow_receipt_check": return access && args.runId === run.id;
      case "workflow_task_get": return { taskId: "task", runId: run.id, status: "succeeded", turn: access ? turn : { ...turn, turnId: "changed" } };
      default: throw new Error("Unexpected request");
    }
  });
  const prompt = vi.fn(async () => ({
    version: selection.version, snapshot: { body: "Historical body" }, reason: "Approved", author: "Author", timestamp: 1,
  }));
  const openTurn = vi.fn();
  const desktopApi = { factoryPrompt: prompt } as unknown as DesktopApi;
  const view = (setupTarget?: { actor: typeof actor; slug: string; version: number }) => <WorkflowBrowser
    desktopApi={desktopApi} request={request} onOpenTurn={openTurn} headSha={headSha}
    prKey={setupTarget ? undefined : prKey} threads={[]} setupTarget={setupTarget} />;
  return { view, openTurn, prompt, request, revoke: () => { access = false; } };
}

async function expanded() {
  const f = fixture();
  const { container } = render(f.view());
  await screen.findByText(/#108 child/);
  const step = container.querySelector<HTMLElement>(".wf-step")!;
  fireEvent.click(step.querySelector("summary")!);
  await within(step).findByText("Open turn");
  return { ...f, step: within(step) };
}

it("opens only the pinned head, turn, scoped history snapshot and script revision, and copies the full digest", async () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const copy = vi.fn(async () => undefined);
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
  const workbench = vi.fn();
  const remove = subscribeScriptWorkbench(workbench);
  try {
    const { step, request, prompt, openTurn } = await expanded();
    expect(request).toHaveBeenCalledWith({ actor, operation: "workflow_get", args: { slug: run.slug, version: 1 } });
    expect(screen.queryByText("Rerun from entry")).toBeNull();
    fireEvent.click(screen.getByText("Open commit"));
    await waitFor(() => expect(open).toHaveBeenCalledWith("https://github.com/acme/engine/commit/" + headSha, "_blank", "noopener,noreferrer"));
    fireEvent.click(step.getByText("Open turn"));
    await waitFor(() => expect(openTurn).toHaveBeenCalledWith(turn));
    fireEvent.click(step.getByText("Inspect revision"));
    await step.findByText("Historical body");
    expect(prompt).toHaveBeenCalledExactlyOnceWith({
      action: "get", actor, project: selection.project, args: { name: selection.key, scope: selection.scope, version: selection.version },
    });
    fireEvent.click(step.getByText("Open in workbench"));
    await waitFor(() => expect(workbench).toHaveBeenCalledExactlyOnceWith({
      scriptId: pin.slug, actor, version: pin.version, digest: pin.revision, sourceHash: pin.sourceHash, scope: pin.scope,
    }));
    fireEvent.click(step.getByRole("button", { name: "Copy Digest" }));
    await step.findByText("Copied");
    expect(copy).toHaveBeenCalledExactlyOnceWith("b".repeat(64));
  } finally {
    act(() => remove());
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("keeps the pin readable and offers navigation only while the workbench host is mounted", async () => {
  const { step } = await expanded();
  expect(step.queryByText("Open in workbench")).toBeNull();
  let unsubscribe: () => void;
  act(() => { unsubscribe = subscribeScriptWorkbench(vi.fn()); });
  try {
    await step.findByText("Open in workbench");
  } finally {
    act(() => unsubscribe());
  }
  await waitFor(() => expect(step.queryByText("Open in workbench")).toBeNull());
});

it("sends a revision-only script pin to the owner without inventing a version or scope", async () => {
  const workbench = vi.fn();
  const remove = subscribeScriptWorkbench(workbench);
  try {
    const { view } = fixture({ runs: [run], steps: [{ ...base, seq: 108,
      script: { slug: pin.slug, revision: pin.revision } }] });
    const { container } = render(view());
    await screen.findByText(/#108 review/);
    fireEvent.click(container.querySelector(".wf-step > summary")!);
    fireEvent.click(await screen.findByText("Open in workbench"));
    await waitFor(() => expect(workbench).toHaveBeenCalledExactlyOnceWith({
      scriptId: pin.slug, actor, digest: pin.revision, scope: undefined, version: undefined, sourceHash: undefined,
    }));
  } finally {
    act(() => remove());
  }
});

it("leaves transient worker identities copyable without navigating away", async () => {
  const { view } = fixture({ runs: [run], steps: [{ ...base, seq: 108,
    accounting: [{ turn, measuredMicros: 0, estimatedMicros: 0 }] }] });
  const { container } = render(view());
  await screen.findByText(/#108 review/);
  fireEvent.click(container.querySelector(".wf-step > summary")!);
  await screen.findByText(turn.turnId);
  expect(screen.queryByText("Open turn")).toBeNull();
});

it("reveals the active child from Savings on the Runs tab", async () => {
  const { view } = fixture({ ...receipt, runs: [{ ...run, status: "waiting",
    activeChild: { slug: "child", node: "nested", version: 1, seq: 108 } }] });
  render(view());
  await screen.findByText(/#108 child/);
  fireEvent.click(screen.getByRole("button", { name: "Savings" }));
  fireEvent.click(await screen.findByText("Show child step #108"));
  await waitFor(() => expect(document.activeElement?.textContent).toContain("#108 child"));
  expect(screen.getByRole("button", { name: "Runs" }).getAttribute("aria-pressed")).toBe("true");
});

it("clears a child graph when Refresh moves the implicit selection to a newer run", async () => {
  const data = { ...receipt };
  const { view } = fixture(data);
  const { container } = render(view({ actor, slug: "review", version: 1 }));
  fireEvent.click(await screen.findByRole("button", { name: "Runs" }));
  await screen.findByText(/#108 child/);
  fireEvent.click(container.querySelector(".wf-step > summary")!);
  fireEvent.click(await screen.findByText("Show child graph"));
  await screen.findByText("Return to root graph");
  data.runs = [{ ...run, id: "newer-run" }];
  data.steps = [{ ...base, seq: 1 }];
  fireEvent.click(screen.getByText("Refresh"));
  await screen.findByText(/#1 review/);
  expect(screen.queryByText("Return to root graph")).toBeNull();
});

it("fails closed when the owner revokes a run or the recorded turn no longer matches", async () => {
  const { revoke, openTurn, prompt, step } = await expanded();
  revoke();
  fireEvent.click(step.getByText("Inspect revision"));
  fireEvent.click(step.getByText("Open turn"));
  await waitFor(() => expect(step.getAllByText(/Check access/)).toHaveLength(2));
  expect(openTurn).not.toHaveBeenCalled();
  expect(prompt).not.toHaveBeenCalled();
});

it("cannot replace a recorded turn with a different task response before navigation", async () => {
  const { revoke, openTurn, step } = await expanded();
  revoke();
  fireEvent.click(step.getByText("Open task"));
  await step.findByText(/Couldn’t read this task/);
  expect(step.getByText(turn.turnId)).toBeTruthy();
  fireEvent.click(step.getByText("Open turn"));
  await step.findByText(/Check access/);
  expect(openTurn).not.toHaveBeenCalled();
});

it("jumps between nested receipts by sequence across pages and returns keyboard focus to the exact summary", async () => {
  const { step, request } = await expanded();
  fireEvent.click(step.getByText("Show child graph"));
  await screen.findByText("Return to root graph");
  expect(request).toHaveBeenCalledWith({ actor, operation: "workflow_get", args: { slug: "child", version: 1 } });
  fireEvent.click(step.getByText("Parent step #3"));
  fireEvent.click(await screen.findByText("Child workflow · step #108"));
  await waitFor(() => expect(document.activeElement?.textContent).toContain("#108 child"));
  expect(request.mock.calls.filter(([req]) => req.operation === "workflow_runs" && req.args.beforeSeq)
    .map(([req]) => req.args.beforeSeq)).toEqual([4, 109]);
});

it("targets the winning setup version and Agent even outside the first Agent page", async () => {
  const { view, request } = fixture();
  render(view({ actor, slug: "review", version: 1 }));
  await waitFor(() => expect(request).toHaveBeenCalledWith({ actor, operation: "workflow_setup",
    args: { slug: "review", version: 1, action: "read" } }));
  expect(screen.getByRole("button", { name: "Setup" }).getAttribute("aria-pressed")).toBe("true");
});
