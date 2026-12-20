import { afterEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { patchWorkflowGraph, validateWorkflowGraph, workflowModelPin, type WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowDesktopRequest } from "@pwragent/shared/workflow-setup";
import type { DesktopApi } from "../../../lib/desktop-api";
import { cleanup, fireEvent, render, screen } from "../../../test/phase-probes";
import { chooseSelectOption, selectOptionLabels } from "../../../test/select";
import { subscribeScriptWorkbench } from "../../scripts/open-script-workbench";
import { WorkflowBrowser } from "../WorkflowBrowser";

afterEach(cleanup);

const button = (name: string) => screen.getByRole("button", { name });
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const select = (name: string, value: string | RegExp) => chooseSelectOption(screen.getByLabelText(name), value);
const agent = { source: "codex", id: "a", agent: { name: "Author" }, executionMode: "full-access" } as NavigationThreadSummary;

function author(threads = [agent], desktopApi = {} as DesktopApi) {
  const saved: WorkflowGraph[] = [];
  const template: WorkflowGraph = {
    id: "check", slug: "check", version: 1, inputs: { ready: "boolean" },
    nodes: [{ type: "wait", id: "start", when: "timer", delayMs: 10, timeoutMs: 1000 }],
    edges: [{ from: "start", port: "ok", exit: "done" }],
    limits: { maxIterations: 5, maxStepsPerRun: 20 },
  };
  let denial = false;
  const request = vi.fn(async ({ operation, args, actor }: WorkflowDesktopRequest) => {
    const latest = saved.at(-1);
    switch (operation) {
      case "workflow_list": return [{ ...template, builtin: true }, ...latest ? [latest] : []];
      case "workflow_get": return args.slug === template.slug ? template : saved.find(g => g.version === args.version);
      case "workflow_versions": return saved.map(g => g.version);
      case "workflow_runs": return { runs: [] };
      case "workflow_setup": return { availability: { scriptPins: true }, version: args.version, revision: 1, values: {}, schema: {}, effective: {}, missing: [], valid: true, history: [] };
      case "workflow_validate": validateWorkflowGraph(args.graph); return { valid: true };
      case "workflow_copy": case "workflow_upsert": case "workflow_patch_node": {
        expect(actor).toEqual({ backend: "codex", threadId: "a" });
        if (denial) throw Error("Workflow requires a full-access Agent");
        const next = operation === "workflow_copy" ? { ...template, id: String(args.newId), slug: String(args.newSlug) }
          : operation === "workflow_upsert" ? validateWorkflowGraph(args.graph) : patchWorkflowGraph(latest!, args);
        expect(next.version).toBe(saved.length + 1);
        saved.push(next);
        return next;
      }
      default: throw Error(operation);
    }
  });
  const view = (rows: NavigationThreadSummary[]) => <WorkflowBrowser desktopApi={desktopApi} request={request} threads={rows} />;
  const { rerender } = render(view(threads));
  const route = (threadId: string) => rerender(<WorkflowBrowser desktopApi={desktopApi} request={request} threads={threads}
    setupTarget={{ actor: { backend: "codex", threadId }, slug: "check", version: 1 }} />);
  return { saved, request, route, inventory: (rows: NavigationThreadSummary[]) => rerender(view(rows)), deny: () => { denial = true; } };
}

it("creates a branched definition without JSON and reopens the owner's exact routes", async () => {
  const { saved } = author();
  fireEvent.click(await screen.findByRole("button", { name: "New workflow" }));
  change("Workflow slug", "release");
  select("First step", "Approval");
  fireEvent.click(button("Start editing"));
  change("Approval message", "Ship?");
  expect(screen.getByLabelText("Destination rejected").matches(":disabled")).toBe(true);
  fireEvent.click(button("Add step after approved"));
  select("Step type", "Wait");
  fireEvent.click(button("Insert step"));
  expect(screen.queryByLabelText("New step JSON")).toBeNull();
  change("Delay (ms)", "1200");
  expect(saved).toHaveLength(0);
  fireEvent.click(button("Create workflow"));
  await screen.findByRole("button", { name: "Edit graph" });
  expect(saved).toHaveLength(1);
  expect(saved[0]!.edges).toEqual([
    { from: "approval-1", port: "approved", to: "wait-1" },
    { from: "approval-1", port: "rejected", exit: "rejected" },
    { from: "wait-1", port: "ok", exit: "approved" },
  ]);
  fireEvent.click(button("All templates"));
  select("Workflow definition", "release · v1");
  fireEvent.click(await screen.findByRole("button", { name: "Edit graph" }));
  select("Edit node", "wait-1 · wait");
  expect(screen.getByDisplayValue("1200")).toBeTruthy();
});

async function copy() {
  select("Workflow definition", "check · v1");
  fireEvent.click(await screen.findByRole("button", { name: "Copy template" }));
  fireEvent.click(button("Create copy"));
  fireEvent.click(await screen.findByRole("button", { name: "Edit graph" }));
}

it("never submits a stale version after a catalog refresh, and preserves the draft", async () => {
  const { saved } = author();
  await screen.findByRole("button", { name: "Inspect" });
  await copy();
  change("Delay (ms)", "800");
  saved.push({ ...saved[0]!, version: 2 });
  fireEvent.click(button("Refresh"));
  await screen.findByText(/newer version is available/);
  expect(screen.getByDisplayValue("800")).toBeTruthy();
  expect(button("Save version").matches(":disabled")).toBe(true);
});

it("keeps a rejected edit and offers no create control to a restricted Agent", async () => {
  const { saved, deny } = author();
  await screen.findByRole("button", { name: "Inspect" });
  await copy();
  deny();
  change("Delay (ms)", "700");
  fireEvent.click(button("Save version"));
  await screen.findByText("Workflow requires a full-access Agent");
  expect(screen.getByDisplayValue("700")).toBeTruthy();
  expect(saved).toHaveLength(1);
  cleanup();
  author([{ ...agent, executionMode: "auto" }]);
  expect((await screen.findByRole("button", { name: "New workflow" })).matches(":disabled")).toBe(true);
});

async function start(kind: string, desktopApi?: DesktopApi) {
  const result = author([agent], desktopApi);
  fireEvent.click(await screen.findByRole("button", { name: "New workflow" }));
  change("Workflow slug", "demo");
  select("First step", kind);
  fireEvent.click(button("Start editing"));
  return result;
}

it("retains named destinations across port renames and uses the keyboard to follow and undo a route", async () => {
  const { saved } = await start("Decision");
  change("Decision name", "triage");
  fireEvent.click(button("Add step after yes"));
  fireEvent.click(button("Insert step"));
  expect(document.activeElement).toBe(screen.getByLabelText("Step ID"));
  fireEvent.keyDown(buttonWithText("wait-1"), { key: "ArrowLeft" });
  change("Port 1", "bug");
  expect(screen.getByLabelText("Destination bug").getAttribute("data-value")).toBe("wait-1");
  fireEvent.click(button("Undo"));
  expect(screen.getByLabelText("Destination yes")).toBeTruthy();
  fireEvent.click(button("Redo"));
  fireEvent.keyDown(buttonWithText("decision-1"), { key: "ArrowRight" });
  fireEvent.keyDown(buttonWithText("wait-1"), { key: "Enter" });
  expect(document.activeElement).toBe(screen.getByLabelText("Step ID"));
  fireEvent.click(button("Create workflow"));
  await screen.findByRole("button", { name: "Edit graph" });
  expect(saved[0]?.edges[0]).toEqual({ from: "decision-1", port: "bug", to: "wait-1" });
});

function buttonWithText(id: string) {
  return screen.getByRole("button", { name: new RegExp("^(Entry|2) · " + id) });
}

it("keeps a nested answer schema and pinned model through JSON and blocks managed identity edits", async () => {
  const { saved } = await start("Structured extraction");
  fireEvent.click(button("Advanced graph JSON"));
  const json = (screen.getByLabelText("Graph JSON") as HTMLTextAreaElement).value;
  const graph = JSON.parse(json);
  change("Graph JSON", JSON.stringify({ ...graph, id: "not-mine" }));
  expect(button("Apply to draft").matches(":disabled")).toBe(true);
  change("Graph JSON", "{");
  expect(button("Create workflow").matches(":disabled")).toBe(true);
  change("Graph JSON", json);
  fireEvent.click(button("Apply to draft"));
  change("Output alias", "answer");
  fireEvent.click(button("Create workflow"));
  await screen.findByRole("button", { name: "Edit graph" });
  expect(saved[0]?.nodes[0]).toEqual({ ...graph.nodes[0], alias: "answer" });
  fireEvent.click(button("Edit graph"));
  change("Timeout (ms)", "");
  expect(button("Advanced graph JSON").matches(":disabled")).toBe(true);
  change("Timeout (ms)", String(graph.nodes[0].timeoutMs));
  change("Output alias", "");
  change("Output alias", "answer");
  expect(button("Save version").matches(":disabled")).toBe(true);
});

it("edits a read retry schedule, validating without a write until explicit save", async () => {
  const { request, saved } = await start("Get pull request");
  fireEvent.click(button("Automatic retry"));
  select("Backoff", "linear");
  change("Total attempts", "4");
  change("Retry delay (ms)", "800");
  fireEvent.click(button("Validate with owner"));
  await screen.findByText("Owner validated definition");
  expect(saved).toHaveLength(0);
  expect(request.mock.calls.filter(([req]) => req.operation === "workflow_validate")).toHaveLength(1);
  change("Tool name", "notify_operator");
  expect(screen.queryByText("Owner validated definition")).toBeNull();
  expect(button("Create workflow").matches(":disabled")).toBe(true);
  change("Tool name", "get_pull_request");
  fireEvent.click(button("Create workflow"));
  await screen.findByRole("button", { name: "Edit graph" });
  expect(saved[0]?.nodes[0]?.retry).toEqual({ backoff: "linear", delayMs: 800, maxAttempts: 4 });
});

it("wires a cycle and edits a typed event filter", async () => {
  const { saved } = await start("Wait");
  fireEvent.click(button("Add step after ok"));
  fireEvent.click(button("Insert step"));
  select("Wait for", "Filtered event");
  change("Output alias", "response");
  fireEvent.click(button("Add filter"));
  change("Filter name 1", "payload.ready");
  select("Equals payload.ready type", "boolean");
  fireEvent.click(button("Equals payload.ready"));
  fireEvent.click(button("Add step after ok"));
  select("Step type", "Match");
  fireEvent.click(button("Insert step"));
  change("Value path", "aliases.response.payload.approved");
  select("Operator", "Equals");
  select("Compare with type", "boolean");
  fireEvent.click(button("Compare with"));
  select("Destination false", "wait-2");
  fireEvent.click(button("Graph preview"));
  expect(screen.getByText(/Dashed loop/)).toBeTruthy();
  fireEvent.click(button("Create workflow"));
  await screen.findByRole("button", { name: "Edit graph" });
  expect(saved[0]?.nodes[1]).toMatchObject({ when: "event", event: "webhook", filter: { "payload.ready": true } });
  expect(saved[0]?.edges).toContainEqual({ from: "match-1", port: "false", to: "wait-2" });
});

it("edits a Factory selection, answer schema and graph limits without JSON", async () => {
  const { saved } = await start("Agent turn");
  select("Worker", "Role");
  change("Role", "reviewer");
  select("Model selection", "Profile");
  change("Profile name", "fast");
  select("Answer format", "Nested schema");
  change("Property name 1", "title");
  change("Cost limit (USD)", "7.5");
  fireEvent.click(button("Create workflow"));
  await screen.findByRole("button", { name: "Edit graph" });
  expect(saved[0]?.nodes[0]).toMatchObject({
    selection: { worker: { kind: "role", role: "reviewer" }, model: { kind: "profile", name: "fast" } },
    answerJsonSchema: { required: ["title"], properties: { title: { type: "string" } } },
  });
  expect(saved[0]?.limits.maxCostUsd).toBe(7.5);
});

it("retains the draft and never transfers it to a replacement implicit Agent", async () => {
  const { inventory, saved } = author();
  await screen.findByRole("button", { name: "Inspect" });
  await copy();
  change("Delay (ms)", "333");
  inventory([{ ...agent, id: "b" }]);
  expect(screen.getByDisplayValue("333")).toBeTruthy();
  expect(button("Save version").matches(":disabled")).toBe(true);
  inventory([agent]);
  fireEvent.click(button("Save version"));
  await screen.findByRole("button", { name: "Edit graph" });
  expect(saved.at(-1)?.nodes[0]).toMatchObject({ delayMs: 333 });
});

it("opens a revision-only model pin without guessing a version or resolving a moving head", async () => {
  const scriptWorkbench = vi.fn();
  const open = vi.fn();
  const unsubscribe = subscribeScriptWorkbench(open);
  try {
    const { inventory } = await start("Raw LLM", { scriptWorkbench } as unknown as DesktopApi);
    fireEvent.click(button("Open pinned script"));
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]![0]).toStrictEqual({
      scriptId: "workflow-model", digest: workflowModelPin.revision,
      scope: "builtin", actor: { backend: "codex", threadId: "a" },
    });
    expect(scriptWorkbench).not.toHaveBeenCalled();
    change("Revision", "invalid");
    expect(button("Open pinned script").matches(":disabled")).toBe(true);
    change("Revision", workflowModelPin.revision);
    inventory([{ ...agent, executionMode: "auto" }]);
    expect(button("Open pinned script").matches(":disabled")).toBe(true);
  } finally {
    unsubscribe();
  }
});

it("pins the selected script and passes its exact revision and actor to the workbench", async () => {
  const pin = { scope: "profile", version: 3, sourceHash: "b".repeat(64), revision: "c".repeat(64) };
  const scriptWorkbench = vi.fn(async () => ({ op: "list", items: [{ ...pin, slug: "audit" }] }));
  const { saved } = author([agent], { scriptWorkbench } as unknown as DesktopApi);
  const open = vi.fn();
  const unsubscribe = subscribeScriptWorkbench(open);
  try {
    fireEvent.click(await screen.findByRole("button", { name: "New workflow" }));
    change("Workflow slug", "audit-flow");
    select("First step", "Script");
    fireEvent.click(button("Start editing"));
    fireEvent.click(button("Browse scripts"));
    await screen.findByLabelText("Pin a script");
    select("Pin a script", /audit · profile · v3/);
    fireEvent.click(button("Open pinned script"));
    expect(open).toHaveBeenCalledWith({
      scriptId: "audit", version: 3, scope: "profile", digest: pin.revision,
      sourceHash: pin.sourceHash, actor: { backend: "codex", threadId: "a" },
    });
    fireEvent.click(button("Create workflow"));
    await screen.findByRole("button", { name: "Edit graph" });
    expect(saved[0]?.nodes[0]).toMatchObject({ slug: "audit", pin });
    expect(scriptWorkbench).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribe();
  }
});

it("keeps a new workflow bound to the original Agent as inventory expands or access changes", async () => {
  const { inventory, saved } = await start("Wait");
  const other = { ...agent, id: "b" };
  inventory([other]);
  expect(button("Create workflow").matches(":disabled")).toBe(true);
  inventory([other, { ...agent, executionMode: "auto" }]);
  expect(button("Create workflow").matches(":disabled")).toBe(true);
  inventory([other, agent]);
  expect(button("Create workflow").matches(":disabled")).toBe(false);
  fireEvent.click(button("Create workflow"));
  await screen.findByRole("button", { name: "Edit graph" });
  expect(saved).toHaveLength(1);
});

it("defers a Forge setup link during creation and opens the exact winner after publishing as the original Agent", async () => {
  const { saved, request, route } = await start("Wait");
  route("route-owner");
  expect(request.mock.calls.some(([req]) => req.operation === "workflow_setup")).toBe(false);
  expect.soft(screen.queryByText("Save or discard the current edits to open check.")).toBeTruthy();
  fireEvent.click(button("Create workflow"));
  await screen.findByRole("button", { name: "Setup", pressed: true });
  expect(saved.map(graph => graph.slug)).toEqual(["demo"]);
  expect(request).toHaveBeenCalledWith({ operation: "workflow_setup", actor: { backend: "codex", threadId: "route-owner" },
    args: { action: "read", slug: "check", version: 1 } });
});

it("keeps a required schema property required while replacing the whole name", async () => {
  const { saved } = await start("Structured extraction");
  change("Property name 1", "");
  change("Property name 1", "title");
  fireEvent.click(button("Create workflow"));
  await screen.findByRole("button", { name: "Edit graph" });
  expect(saved[0]?.nodes[0]).toMatchObject({ answerJsonSchema: { required: ["title"] } });
});

it("keeps focus and the value attached to a row while typing an integer-like key", async () => {
  const { saved } = await start("Wait");
  fireEvent.click(screen.getByText(/Inputs \(0\)/));
  fireEvent.click(button("Add input"));
  fireEvent.click(button("Add input"));
  select("input2 type", "boolean");
  const field = screen.getByLabelText("Input name 2") as HTMLInputElement;
  field.focus();
  for (const value of ["2", "2n", "2nd"]) {
    fireEvent.change(field, { target: { value } });
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe(value);
  }
  fireEvent.click(button("Create workflow"));
  await screen.findByRole("button", { name: "Edit graph" });
  expect(saved[0]?.inputs).toEqual({ input1: "string", "2nd": "boolean" });
});

it("compares all publishable JSON edits with the saved version, including earlier typed changes", async () => {
  author();
  await screen.findByRole("button", { name: "Inspect" });
  await copy();
  change("Delay (ms)", "300");
  fireEvent.click(button("Advanced graph JSON"));
  expect(screen.getByText("v1 → v2 · Changes")).toBeTruthy();
  const graph = JSON.parse((screen.getByLabelText("Graph JSON") as HTMLTextAreaElement).value);
  graph.limits.maxIterations = 8;
  change("Graph JSON", JSON.stringify(graph));
  expect(screen.getByText("Node · start · Changed")).toBeTruthy();
  expect(screen.getByText("Limits · Changed")).toBeTruthy();
});

it("routes a decision by the first compact answer when switching to a batch and back", async () => {
  await start("Decision");
  change("Decision name", "label");
  change("Decision input", "$input");
  fireEvent.click(button("Batch"));
  expect((screen.getByLabelText("Result path") as HTMLInputElement).value).toBe("results.0.answers.0.choice");
  fireEvent.click(button("Batch"));
  expect((screen.getByLabelText("Result path") as HTMLInputElement).value).toBe("answers.0.choice");
});

async function pickScript(manifest: object) {
  const item = { slug: "audit", scope: "profile", version: 3, revision: "c".repeat(64), sourceHash: "b".repeat(64),
    capabilities: {}, ...manifest };
  const scriptWorkbench = async () => ({ op: "list", items: [item] });
  await start("Script", { scriptWorkbench } as unknown as DesktopApi);
  fireEvent.click(button("Browse scripts"));
  await screen.findByLabelText("Pin a script");
  select("Pin a script", /audit · profile · v3/);
}

it("offers only explicitly workflow-exposed service actions", async () => {
  await pickScript({ services: { actions: [
    { name: "private" }, { name: "external", expose: ["api", "mcp"] }, { name: "allowed", expose: ["workflow"] },
  ] } });
  expect(selectOptionLabels(screen.getByLabelText("Service action"))).toEqual(["Choose an action", "allowed"]);
  select("Service action", "allowed");
  expect(button("Create workflow").matches(":disabled")).toBe(false);
  fireEvent.click(button("Advanced graph JSON"));
  const graph = JSON.parse((screen.getByLabelText("Graph JSON") as HTMLTextAreaElement).value);
  graph.nodes[0].args.action = "private";
  change("Graph JSON", JSON.stringify(graph));
  expect(button("Create workflow").matches(":disabled")).toBe(true);
});

it("explains why a script with no exposed actions is unavailable", async () => {
  await pickScript({ services: { actions: [{ name: "private" }] } });
  expect(screen.queryByLabelText("Service action")).toBeNull();
  expect(screen.getByText(/no actions exposed to workflows/i)).toBeTruthy();
  expect(button("Create workflow").matches(":disabled")).toBe(true);
});

it.each(["agentPrompt", "decisions"])("requires bounded inference for %s pins even away from their form", async capability => {
  await pickScript({ capabilities: { [capability]: true } });
  expect(button("Create workflow").matches(":disabled")).toBe(true);
  fireEvent.click(button("Add step after ok"));
  fireEvent.click(button("Insert step"));
  fireEvent.click(button("Advanced graph JSON"));
  expect(button("Create workflow").matches(":disabled")).toBe(true);
  fireEvent.click(button("Discard JSON edits"));
  select("Edit node", "script-1 · script");
  fireEvent.click(button("Bounded inference"));
  expect(button("Create workflow").matches(":disabled")).toBe(false);
});

it("rejects a selected script with capabilities in an event-wait workflow", async () => {
  await pickScript({ capabilities: { tools: ["get_forge_status"] } });
  fireEvent.click(button("Add step after ok"));
  fireEvent.click(button("Insert step"));
  select("Wait for", "Filtered event");
  expect(button("Create workflow").matches(":disabled")).toBe(true);
  expect(screen.getByText(/script-1.*capability-free/i)).toBeTruthy();
  select("Wait for", "Timer");
  expect(button("Create workflow").matches(":disabled")).toBe(false);
});

it("requires a fresh removal confirmation for the successor at the same array position", async () => {
  await start("Wait");
  fireEvent.click(button("Add step after ok"));
  fireEvent.click(button("Insert step"));
  fireEvent.click(button("Add step after ok"));
  fireEvent.click(button("Insert step"));
  select("Edit node", "wait-2 · wait");
  fireEvent.click(button("Remove wait-2"));
  fireEvent.click(button("Remove and reconnect"));
  expect(screen.queryByRole("button", { name: "Remove and reconnect" })).toBeNull();
  expect(button("Remove wait-3")).toBeTruthy();
});

it("distinguishes the closing edge budget from the whole run limit", async () => {
  await start("Wait");
  expect(screen.getByText(/each cycle-closing route.*5.*100 steps per run/i)).toBeTruthy();
});
