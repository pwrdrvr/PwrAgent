import { afterEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { patchWorkflowGraph, type WorkflowGraph } from "@pwragent/shared/workflow-graph";
import {
  effectiveSetup, type WorkflowDesktopRequest, type WorkflowPreview,
} from "@pwragent/shared/workflow-setup";
import type { DesktopApi } from "../../../lib/desktop-api";
import { cleanup, fireEvent, render, screen, waitFor, within } from "../../../test/phase-probes";
import { chooseSelectOption } from "../../../test/select";
import { AutomationsScreen } from "../../automations/AutomationsScreen";
import { WorkflowBrowser } from "../WorkflowBrowser";

afterEach(cleanup);

const defaultPaths = ["**/migrations/**", "**/auth/**", ".github/workflows/**", "**/*lock*"].join("\n");
const stock: WorkflowGraph = {
  slug: "pr-merge-conflict-resolution", id: "stock", version: 1,
  setup: {
    attempts: { type: "integer", default: 3, label: "Maximum repair attempts", min: 0 },
    requireDatabaseMigrationCheck: { type: "boolean", default: false, label: "Require database migration check" },
    highRiskPathPatterns: { type: "string", default: defaultPaths, label: "High-risk paths", description: "Enter one glob per line." },
    resolveTemplate: { type: "string", default: "resolve", label: "Resolver template" },
    verifySelector: { type: "string", default: "merge-verify", label: "Verification model selector" },
    continuation: { type: "string", default: "", label: "Continuation" },
  },
  inputs: { project: "string", number: "number", headSha: "string", notify: "boolean" },
  nodes: [{ id: "approve", type: "approval", message: "Proceed?", timeoutMs: 1000 }],
  edges: [{ from: "approve", port: "approved", exit: "ok" }, { from: "approve", port: "rejected", exit: "stop" }],
  limits: { maxStepsPerRun: 1, maxIterations: 1 },
};
const button = (name: string) => screen.getByRole("button", { name });

async function expandReceipt() {
  await waitFor(() => expect(document.querySelector(".wf-step > summary")).toBeTruthy());
  fireEvent.click(document.querySelector(".wf-step > summary")!);
  await waitFor(() => expect(document.querySelector(".wf-step > small")).toBeTruthy());
}

function fixture(options: {
  prior?: boolean | "paused" | "schedule";
  importedAttempts?: number;
  invalidPaths?: boolean;
  custom?: { version: number; revision: number; event: "pr-review" | "ci-failure" };
  onOpenAgent?: () => void;
  runs?: boolean;
  prKey?: string;
  window?: boolean;
  linkedId?: string;
  refuseEntry?: boolean;
  task?: "denied" | "unknown" | "unavailable";
  prFails?: boolean;
  nested?: boolean;
  second?: boolean;
  unavailable?: boolean;
  project?: string;
  onOpenPrompts?: (section: string) => void;
} = {}) {
  const custom = { ...stock, slug: "review-copy", id: "review-copy" };
  const graphs = [stock, custom];
  let retried = false;
  let rejectPr = options.prFails;
  const schema = stock.setup!;
  const imported = options.importedAttempts === undefined ? {} : { attempts: options.importedAttempts };
  const bySlug = new Map<string, WorkflowPreview>();
  const initial: WorkflowPreview = {
    version: 1, revision: 0, schema, values: imported, ...effectiveSetup(schema, imported), valid: true,
    ...(options.invalidPaths ? { legacy: { revision: "legacy-one", invalid: ["highRiskPathPatterns"] } } : {}),
    ...(options.prior === "schedule" ? { priorBinding: true, activeVersion: 1 } : options.prior ? {
      priorBinding: options.prior !== "paused", activeVersion: 1,
      priorForgeValues: { attempts: 0, resolveTemplate: "mine" },
      priorForge: { kind: "forge" as const, enabled: options.prior !== "paused", event: "merge-conflict" as const, scope: "only" as const,
        projects: ["/src/Example"], input: { notify: false } },
    } : {}),
    scope: "agent", availability: { tasks: options.task !== "unavailable", scriptPins: true, forge: true, schedule: true, turn_completed: true }, history: [],
  };
  const request = vi.fn(async ({ operation, args }: WorkflowDesktopRequest) => {
    const graph = graphs.find(item => item.slug === args.slug && item.version === args.version);
    switch (operation) {
      case "workflow_list":
        if (options.prFails) await Promise.resolve();
        return [
          { slug: stock.slug, version: options.prior ? 2 : 1, id: stock.id, builtin: true },
          ...(options.custom ? [{ slug: custom.slug, version: options.custom.version, id: custom.id }] : []),
        ];
      case "workflow_get":
        if (options.unavailable) throw new Error("Definition unavailable.");
        if (options.custom && args.slug === custom.slug) return { ...custom, version: args.version };
        return options.prior ? { ...stock, version: 2 } : graph;
      case "workflow_versions": return graphs.filter(item => item.slug === args.slug).map(item => item.version);
      case "workflow_copy": {
        const copy = { ...stock, slug: String(args.newSlug), id: String(args.newId) };
        graphs.push(copy);
        return copy;
      }
      case "workflow_patch_node": {
        if (!graph || graph.slug === stock.slug) throw new Error("Built-in workflow.");
        const patched = patchWorkflowGraph(graph, args);
        graphs.push(patched);
        return patched;
      }
      case "workflow_upsert":
        graphs.push(args.graph as WorkflowGraph);
        return args.graph;
      case "workflow_pr_runs":
        if (rejectPr) {
          rejectPr = false;
          throw new Error("Lookup failed");
        }
        if (args.prKey === "github.com/owner/repo#9") return [];
        return [{ slug: stock.slug, version: 1, id: options.linkedId ?? (args.prKey === "github.com/owner/repo#8" ? "run-2" : "run-1"), status: "failed", actor: { backend: "codex", threadId: "agent-1" } }];
      case "workflow_runs":
        if (!args.runId && options.second && !retried) return { runs: ["run-1", "run-2"].map(id =>
          ({ slug: stock.slug, version: 1, id, status: "failed", node: "approve", count: 1, micros: 0 })) };
        if (args.beforeSeq === 101) return {
          runs: [{ id: "run-1", slug: stock.slug, version: 1, status: "failed", count: 200, micros: 0 }],
          steps: [{ slug: stock.slug, node: "approve", seq: 1, started: 1, version: 1, recovered: 1,
            status: "succeeded", port: "approved", inputPreview: '{"approved":false}', outputPreview: "[redacted]",
            prompts: [{ selections: [{ key: "check", scope: "agent", version: "v3" }], digest: "digest-one", itemIndex: 0 }],
            routes: [{ original: { backend: "codex" }, effective: { backend: "codex", model: "fallback" },
              trace: { itemIndex: 0, requested: {}, source: "caller", chosenIndex: 1, phase: "dispatch",
                worker: { kind: "role", role: "reviewer" }, defaults: {}, skipped: [], hops: [1] },
              matchedRuleIds: [], matchedRules: [], changed: true, auditReason: "fallback", diagnostics: [] }],
            accounting: [{ measuredMicros: 20, estimatedMicros: 0, promptCacheSavedMicros: 7, taskStatus: "running", taskId: "task-one" }] }],
        };
        if (retried && !args.runId) throw new Error("Run list unavailable.");
        if (args.runId === "run-2") return {
          runs: [{ slug: stock.slug, version: 1, id: "run-2", status: "running", node: "approve", count: 1, micros: 0,
            retryOf: "run-1" }],
        };
        if (!options.runs) return { runs: [] };
        return {
          runs: [{ slug: stock.slug, version: 1, id: "run-1", status: "failed", failedStepRetry: !options.refuseEntry,
            ...(options.nested ? { rootNode: "approve", node: "child-action",
              activeChild: { slug: "child", version: 1, node: "child-action" } } : { node: "approve" }), count: 1, micros: 132000, completion: "Merge acknowledged" }],
          proposal: "Prepare release notes", beforeSeq: 101,
          spend: { baseline: args.baseline, saved: 450000, measured: 12300, estimated: 21000, promptCacheSavedMicros: 9 },
          steps: [{ seq: 1, slug: stock.slug, version: 1, node: "approve", status: "failed", started: 1, micros: 0,
            accounting: [{
              measuredMicros: 12300, estimatedMicros: 20000, promptCacheSavedMicros: 9,
              scriptSteps: [{ kind: "agentTask", labelDigest: "b".repeat(64), outcome: "failed", replayed: true }],
              requested: { template: "merge-verify", selector: "team-verify", backend: "codex", model: "initial",
                reasoningEffort: "medium", effective: { backend: "claude", model: "routed", reasoningEffort: "high" } },
            }, { measuredMicros: 0, estimatedMicros: 1000 }] }],
        };
      case "workflow_retry":
        if (options.refuseEntry) throw new Error("Unsafe effect may already have committed.");
        retried = true;
        return { id: "run-2" };
      case "workflow_setup": {
        const slug = String(args.slug);
        const setup = bySlug.get(slug) ?? initial;
        if (args.action === "read" && options.custom && slug === custom.slug) return {
          ...setup, version: args.version, revision: options.custom.revision,
          binding: { kind: "forge", event: options.custom.event, enabled: true, scope: "all", projects: [], input: { notify: false } },
        };
        if (args.action === "read") return { ...setup, version: args.version };
        const values = { ...setup.values, ...setup.priorForgeValues, ...args.values as object };
        for (const [key, value] of Object.entries(values)) if (value === null) delete values[key];
        const next = { ...setup, revision: Number(args.revision), version: Number(args.version), values, ...effectiveSetup(schema, values), binding: args.binding as WorkflowPreview["binding"] };
        if (args.action === "preview") return next.effective.requireDatabaseMigrationCheck
          ? { ...next, availability: { ...next.availability, databaseMigrationCheck: false } } : next;
        const saved = { ...next, revision: setup.revision + 1 };
        bySlug.set(slug, saved);
        return saved;
      }
      default:
        if (options.task === "denied") throw new Error("private message from owner");
        if (String(operation).startsWith("workflow_task_")) return {
          taskId: "task-one", status: options.task ?? (String(operation).endsWith("get") ? "running" : "cancelled"),
          runId: "run-1", stepId: "approve", iteration: 1, itemIndex: 0, version: 1, deadline: 1000,
        };
        throw new Error(operation);
    }
  });
  const threads = [{ source: "codex", id: "agent-1", agent: { name: "Reviewer" } }] as NavigationThreadSummary[];
  const api = { workflow: request, listAutomations: async () => ({ automations: [] }) } as unknown as DesktopApi;
  const destination = (prKey?: string) => <AutomationsScreen desktopApi={api} threads={threads}
    agents={<div>Agent directory</div>} destination={{ section: "workflows", prKey }} />;
  const view = render(options.window ? destination(options.prKey) : <WorkflowBrowser desktopApi={{} as DesktopApi} request={request} threads={threads} prKey={options.prKey} project={options.project}
    onOpenPrompts={options.onOpenPrompts} onOpenAgent={options.onOpenAgent}
    directories={[{ kind: "directory", label: "Example", path: "/src/Example" },
      { kind: "unlinked", label: "Unlinked" },
      { kind: "directory", label: "Unmounted", path: "/remote", localAvailability: "unconfigured" }]} />);
  return Object.assign(request, { visit: (prKey?: string) => view.rerender(destination(prKey)) });
}

it("keeps the receipt and scope together across refreshes, repeated visits and empty destinations", async () => {
  const a = "github.com/owner/repo#7";
  const b = "github.com/owner/repo#8";
  const request = fixture({ window: true, runs: true, second: true, prKey: a });
  await screen.findByText("Prepare release notes");
  fireEvent.click(button("Refresh"));
  await waitFor(() => expect(request.mock.calls.filter(([r]) => r.operation === "workflow_pr_runs")).toHaveLength(2));
  request.visit(b);
  await screen.findByTitle(b);
  expect(screen.queryByText("Prepare release notes")).toBeNull();
  await screen.findByRole("button", { name: "Copy Retry of" });
  chooseSelectOption(screen.getByLabelText("Workflow run"), /run-1/);
  await screen.findByText("Prepare release notes");
  request.visit(b);
  await screen.findByRole("button", { name: "Copy Retry of" });
  request.visit("github.com/owner/repo#9");
  await screen.findByText("No accessible workflow runs for this pull request.");
  expect(screen.queryByLabelText("Workflow run")).toBeNull();
  request.visit();
  await screen.findByRole("button", { name: "Inspect" });
  expect(screen.queryByTitle("github.com/owner/repo#9")).toBeNull();
});

it("does not substitute a different linked run when refresh loses the selection", async () => {
  const options = { runs: true, prKey: "github.com/owner/repo#7", linkedId: "run-1" };
  fixture(options);
  await screen.findByText("Prepare release notes");
  options.linkedId = "run-2";
  fireEvent.click(button("Refresh"));
  await screen.findByText("Choose an exact run to inspect.");
  expect(screen.queryByLabelText("Workflow run")).toBeNull();
  expect(screen.queryByText("Prepare release notes")).toBeNull();
});

it.each(["Workflows", "Agents"])("shows the held PR beside the intact setup draft from %s", async origin => {
  const request = fixture({ window: true, runs: true, custom: customVersion() });
  fireEvent.click(await screen.findByRole("button", { name: "Set up" }));
  fireEvent.change(await screen.findByLabelText("Resolver template"), { target: { value: "unsaved" } });
  if (origin === "Agents") {
    fireEvent.click(button("Agents"));
    expect(screen.getByText("Agent directory").closest("[hidden]")).toBeNull();
  }
  const key = "github.com/owner/repo#7";
  const notice = "Save or discard the current edits to open #7 · repo.";
  request.visit(key);
  expect(screen.getByText(notice).closest("[hidden]")).toBeNull();
  expect(button("Workflows").getAttribute("aria-current")).toBe("page");
  expect(screen.queryByTitle(key)).toBeNull();
  expect((screen.getByLabelText("Resolver template") as HTMLInputElement).value).toBe("unsaved");
  expect(request.mock.calls.some(([r]) => r.operation === "workflow_pr_runs")).toBe(false);
  fireEvent.click(button("Discard edits"));
  await screen.findByTitle(key);
  expect(screen.queryByText(notice)).toBeNull();
  await screen.findByText("Prepare release notes");
});

it("previews and enables exactly the typed setup and linked paths the operator reviewed", async () => {
  const request = fixture();
  fireEvent.click(within(await screen.findByRole("article", { name: stock.slug })).getByRole("button", { name: "Use template" }));
  chooseSelectOption(await screen.findByLabelText("Project scope"), "Only selected projects");
  expect(screen.queryByRole("button", { name: /\/remote/ })).toBeNull();
  fireEvent.click(button("Preview applicability"));
  expect(await screen.findByText("Select at least one project.")).toBeTruthy();
  fireEvent.click(button("Example /src/Example Select"));
  chooseSelectOption(screen.getByRole("combobox", { name: "notify" }), "false");
  fireEvent.change(screen.getByLabelText("Maximum repair attempts"), { target: { value: "0" } });
  fireEvent.click(button("Preview applicability"));
  await screen.findByText("Applicability preview");
  expect(button("Enable workflow").matches(":disabled")).toBe(false);
  fireEvent.change(screen.getByLabelText("Resolver template"), { target: { value: "team-resolve" } });
  expect(button("Enable workflow").matches(":disabled")).toBe(true);
  fireEvent.click(button("Preview applicability"));
  await screen.findByText("Applicability preview");
  fireEvent.click(button("Enable workflow"));
  await screen.findByText("Agent setup · revision 1");
  const binding = { kind: "forge", enabled: true, event: "merge-conflict", scope: "only",
    projects: ["/src/Example"], input: { notify: false } };
  expect(request).toHaveBeenCalledWith({ operation: "workflow_setup", actor: { backend: "codex", threadId: "agent-1" },
    args: { action: "bind", version: 1, slug: stock.slug, binding, revision: 0,
      values: { attempts: 0, resolveTemplate: "team-resolve" } } });
  fireEvent.click(button("Pause workflow"));
  await screen.findByText("Agent setup · revision 2");
  expect(request.mock.lastCall?.[0].args.binding).toEqual({ ...binding, enabled: false });
});

it("warns before enabling a required but missing checker and invalidates the warning on edit", async () => {
  const request = fixture({ project: "/src/Example" });
  fireEvent.click(await screen.findByRole("button", { name: "Use template" }));
  const check = await screen.findByLabelText("Require database migration check");
  expect(screen.getByText(/Keep Merge conflicts on in Forge Automation/)).toBeTruthy();
  expect(check.textContent).toBe("Off");
  chooseSelectOption(check, "On");
  chooseSelectOption(screen.getByRole("combobox", { name: "notify" }), "false");
  fireEvent.click(button("Preview applicability"));
  const preview = await screen.findByRole("status");
  expect(preview.textContent).toContain("/src/Example");
  expect(preview.textContent).toContain("Push blocked");
  expect(preview.textContent).toContain("checks/database-migration");
  expect(within(preview).getByText("Require database migration check · On").closest("details")).toBeNull();
  expect(within(preview).getByText("Maximum repair attempts · 3").closest("details")?.open).toBe(false);
  expect(button("Enable workflow").matches(":disabled")).toBe(false);
  expect(request.mock.lastCall?.[0].args.values).toEqual({ requireDatabaseMigrationCheck: true });
  chooseSelectOption(check, "Off");
  expect(screen.queryByText(/Push blocked/)).toBeNull();
  expect(button("Enable workflow").matches(":disabled")).toBe(true);
});

it("binds the reviewed Git Settings revision after correcting an incompatible import", async () => {
  const request = fixture({ invalidPaths: true });
  fireEvent.click(await screen.findByRole("button", { name: "Use template" }));
  await screen.findByLabelText("High-risk paths");
  expect(screen.getByRole("alert").textContent).toContain("Git Settings");
  fireEvent.click(button("Reset High-risk paths to default"));
  expect(screen.queryByRole("alert")).toBeNull();
  chooseSelectOption(screen.getByRole("combobox", { name: "notify" }), "false");
  fireEvent.click(button("Preview applicability"));
  await screen.findByRole("status");
  fireEvent.click(button("Enable workflow"));
  await screen.findByText("Agent setup · revision 1");
  expect(request.mock.lastCall?.[0].args).toMatchObject({ action: "bind", legacyRevision: "legacy-one",
    values: { highRiskPathPatterns: null } });
});

it("keeps an explicit Off visible even when the current default is Off", async () => {
  fixture();
  fireEvent.click(await screen.findByRole("button", { name: "Use template" }));
  const check = await screen.findByLabelText("Require database migration check");
  chooseSelectOption(check, "On");
  chooseSelectOption(check, "Off");
  chooseSelectOption(screen.getByRole("combobox", { name: "notify" }), "false");
  fireEvent.click(button("Preview applicability"));
  const preview = await screen.findByRole("status");
  expect(within(preview).getByText("Require database migration check · Off").closest("details")).toBeNull();
  expect(within(preview).getByText("Maximum repair attempts · 3").closest("details")?.open).toBe(false);
});

it("preselects the project from the Forge shortcut but allows a deliberate change to all projects", async () => {
  const request = fixture({ project: "/src/Example" });
  fireEvent.click(await screen.findByRole("button", { name: "Use template" }));
  expect((await screen.findByRole("button", { name: "Example /src/Example Selected" })).getAttribute("aria-pressed")).toBe("true");
  chooseSelectOption(screen.getByLabelText("Project scope"), "All projects");
  chooseSelectOption(screen.getByRole("combobox", { name: "notify" }), "true");
  fireEvent.click(button("Preview applicability"));
  await screen.findByText("Applicability preview");
  expect(request.mock.lastCall?.[0].args.binding).toMatchObject({ scope: "all", projects: [] });
});

it("preserves multiline and empty defaults on the actual controls", async () => {
  fixture();
  fireEvent.click(await screen.findByRole("button", { name: "Use template" }));
  const paths = await screen.findByLabelText("High-risk paths") as HTMLTextAreaElement;
  expect(paths.value).toBe(defaultPaths);
  expect((screen.getByLabelText("Continuation") as HTMLTextAreaElement).value).toBe("");
  expect((screen.getByLabelText("Verification model selector") as HTMLInputElement).value).toBe("merge-verify");
});

it("links to the relevant prompt and selector settings only from a clean draft", async () => {
  const onOpenPrompts = vi.fn();
  fixture({ onOpenPrompts });
  fireEvent.click(await screen.findByRole("button", { name: "Use template" }));
  const prompts = await screen.findByRole("button", { name: "Open saved prompts" });
  const selectors = button("Open model selectors");
  fireEvent.click(prompts);
  fireEvent.click(selectors);
  expect(onOpenPrompts.mock.calls).toEqual([["saved-prompts-stock"], ["model-selectors"]]);
  fireEvent.change(screen.getByLabelText("Verification model selector"), { target: { value: "team-verify" } });
  expect(prompts.matches(":disabled")).toBe(true);
  expect(selectors.matches(":disabled")).toBe(true);
});

it("keeps navigation available if a copy cannot load its source", async () => {
  fixture({ unavailable: true });
  fireEvent.click(await screen.findByRole("button", { name: "Copy template" }));
  await screen.findByText("Definition unavailable.");
  expect(button("All templates").matches(":disabled")).toBe(false);
  fireEvent.click(button("All templates"));
  await within(screen.getByRole("article", { name: stock.slug })).findByText("Not set up");
});

it("keeps each glob on its own line through copy, edit, preview, enable and reopen", async () => {
  const request = fixture();
  fireEvent.click(await screen.findByRole("button", { name: "Copy template" }));
  fireEvent.click(await screen.findByRole("button", { name: "Create copy" }));
  await screen.findByRole("button", { name: "Edit graph" });
  fireEvent.click(button("Setup"));
  const paths = await screen.findByLabelText("High-risk paths") as HTMLTextAreaElement;
  expect(paths.value).toBe(defaultPaths);
  const edited = "**/auth/**\ninfra/**/*.tf\n.github/workflows/**";
  fireEvent.change(paths, { target: { value: edited } });
  expect(paths.value).toBe(edited);
  chooseSelectOption(screen.getByRole("combobox", { name: "notify" }), "false");
  fireEvent.click(button("Preview applicability"));
  await screen.findByText("Applicability preview");
  fireEvent.click(button("Enable workflow"));
  await screen.findByText("Agent setup · revision 1");
  const slug = stock.slug + "-copy";
  const proposals = request.mock.calls.flatMap(([req]) => req.operation === "workflow_setup"
    && req.args.action !== "read" ? [req.args] : []);
  expect(proposals).toMatchObject(["preview", "bind"].map(action => ({ action, slug, values: { highRiskPathPatterns: edited } })));
  await waitFor(() => expect(button("All templates").matches(":disabled")).toBe(false));
  fireEvent.click(button("All templates"));
  fireEvent.click(within(screen.getByRole("article", { name: slug })).getByRole("button", { name: "Set up" }));
  expect((await screen.findByLabelText("High-risk paths") as HTMLTextAreaElement).value).toBe(edited);
  fireEvent.click(button("All templates"));
  fireEvent.click(button("Use template"));
  expect((await screen.findByLabelText("High-risk paths") as HTMLTextAreaElement).value).toBe(defaultPaths);
});

it("keeps stock read-only and publishes the copy’s node and route together in a new version", async () => {
  const request = fixture();
  fireEvent.click(await screen.findByRole("button", { name: "Inspect" }));
  fireEvent.click(await screen.findByRole("button", { name: "Copy template" }));
  expect(screen.queryByRole("button", { name: "Edit graph" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Workflow slug"), { target: { value: "mine" } });
  fireEvent.click(button("Create copy"));
  fireEvent.click(await screen.findByRole("button", { name: "Edit graph" }));
  fireEvent.change(screen.getByLabelText("Timeout (ms)"), { target: { value: "4200" } });
  const exit = screen.getByLabelText("Exit approved");
  fireEvent.change(exit, { target: { value: "bad exit" } });
  expect(button("Save version").matches(":disabled")).toBe(true);
  fireEvent.change(exit, { target: { value: "done" } });
  fireEvent.click(button("Save version"));
  await screen.findByRole("button", { name: "Edit graph" });
  fireEvent.click(await screen.findByRole("button", { name: "Versions" }));
  fireEvent.click(await screen.findByRole("button", { name: "v1" }));
  await screen.findByText("Node · approve · Changed");
  expect(screen.getByText("Route · approve / approved · Changed")).toBeTruthy();
  const writes = request.mock.calls.filter(([req]) => req.operation === "workflow_patch_node");
  expect(writes).toHaveLength(1);
  expect(writes[0]![0].args).toMatchObject({ slug: "mine", version: 1, changes: [
    { id: "approve", node: { timeoutMs: 4200 }, edges: [{ exit: "done" }, { exit: "stop" }] },
  ] });
  expect(stock.nodes[0]!.timeoutMs).toBe(1000);
});

it("edits a single inspected node only on the new copy", async () => {
  const request = fixture();
  fireEvent.click(await screen.findByRole("button", { name: "Copy template" }));
  fireEvent.click(await screen.findByRole("button", { name: "Create copy" }));
  fireEvent.click(await screen.findByRole("button", { name: "Edit approve" }));
  fireEvent.change(screen.getByLabelText("Approval message"), { target: { value: "Deploy?\nCheck CI first." } });
  fireEvent.click(button("Save version"));
  await screen.findByRole("button", { name: "Edit graph" });
  expect(request).toHaveBeenCalledWith({ operation: "workflow_patch_node", actor: { backend: "codex", threadId: "agent-1" },
    args: { slug: stock.slug + "-copy", version: 1, node: { ...stock.nodes[0], message: "Deploy?\nCheck CI first." } } });
});

it("labels only effective imported values as coming from Git Settings", async () => {
  fixture({ importedAttempts: 5 });
  fireEvent.click(await screen.findByRole("button", { name: "Use template" }));
  const attempts = await screen.findByLabelText("Maximum repair attempts") as HTMLInputElement;
  expect(attempts.value).toBe("5");
  expect(screen.getByText("From Git Settings")).toBeTruthy();
  fireEvent.change(attempts, { target: { value: "4" } });
  expect(screen.queryByText("From Git Settings")).toBeNull();
});

it("shows the active version's choices before an explicit upgrade and preserves a zero override", async () => {
  const request = fixture({ prior: true, importedAttempts: 5 });
  fireEvent.click(await screen.findByRole("button", { name: "Move trigger to v2" }));
  expect((await screen.findByLabelText("Maximum repair attempts") as HTMLInputElement).value).toBe("0");
  expect(screen.queryByText("From Git Settings")).toBeNull();
  expect((screen.getByLabelText("Resolver template") as HTMLInputElement).value).toBe("mine");
  expect(button("Example /src/Example Selected").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button("Reset Resolver template to default"));
  fireEvent.click(button("Preview applicability"));
  await screen.findByText("Replaces the trigger on v1.");
  expect(request.mock.lastCall?.[0].args).toMatchObject({ action: "preview", version: 2,
    values: { resolveTemplate: null }, binding: { projects: ["/src/Example"], input: { notify: false } } });
  expect(request.mock.calls.some(([req]) => req.args.action === "bind")).toBe(false);
});

it("displays the selected receipt and retries at a failed step only with owner eligibility", async () => {
  const request = fixture({ runs: true });
  fireEvent.click(await screen.findByRole("button", { name: "Inspect" }));
  fireEvent.click(await screen.findByRole("button", { name: "Runs" }));
  await screen.findByText("Prepare release notes");
  expect(screen.getByText(/1 node · 2 edges · 1 iteration · 1 step$/)).toBeTruthy();
  expect(screen.getByText(/approve · 1 step$/)).toBeTruthy();
  expect(screen.getByText("Merge acknowledged")).toBeTruthy();
  fireEvent.click(button("Retry approve"));
  expect(request).toHaveBeenCalledWith({ operation: "workflow_retry", actor: { backend: "codex", threadId: "agent-1" },
    args: { runId: "run-1", from: "failed_step" } });
  await screen.findByText("Run list unavailable.");
  const retry = await screen.findByRole("button", { name: "Copy Retry of" });
  expect(retry.closest(".wf-identity")?.textContent).toContain("run-1");
  expect(screen.queryByText("Prepare release notes")).toBeNull();
  expect(screen.queryByText("Merge acknowledged")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry approve" })).toBeNull();
});

it("warns about repeated effects and displays the owner's entry refusal", async () => {
  const request = fixture({ runs: true, refuseEntry: true });
  fireEvent.click(await screen.findByRole("button", { name: "Inspect" }));
  fireEvent.click(await screen.findByRole("button", { name: "Runs" }));
  await screen.findByText(/may repeat earlier effects/);
  fireEvent.click(button("Rerun from entry"));
  await screen.findByText("Unsafe effect may already have committed.");
  expect(request.mock.lastCall?.[0].args).toEqual({ runId: "run-1", from: "entry" });
});

it("pairs requested and routed models with the cost on the accounted step only", async () => {
  fixture({ runs: true });
  fireEvent.click(await screen.findByRole("button", { name: "Inspect" }));
  fireEvent.click(await screen.findByRole("button", { name: "Runs" }));
  await screen.findByText("Prepare release notes");
  await expandReceipt();
  const measured = screen.getByText(/Measured \$0\.0123/);
  const summary = measured.parentElement!;
  expect(summary.textContent).toContain("Requested · codex / initial / medium");
  expect(summary.textContent).toContain("Template merge-verify · Selector team-verify");
  expect(summary.textContent).toContain("Routed · claude / routed / high");
  expect(summary.textContent).toContain("agentTask · Failed · Replayed");
  expect(summary.textContent).toContain("b".repeat(64));
  expect(screen.getAllByText(/Requested ·/)).toHaveLength(1);
});

it("separates the measured run cost and cache discount from reservations and modeled savings", async () => {
  fixture({ runs: true });
  fireEvent.click(await screen.findByRole("button", { name: "Inspect" }));
  fireEvent.click(await screen.findByRole("button", { name: "Savings" }));
  await screen.findByText("Prepare release notes");
  expect(screen.getByText(/Cost cap usage.*\$0.1320/)).toBeTruthy();
  expect(screen.queryByText(/Admission estimate.*\$0.1320/)).toBeNull();
  expect(screen.getByText(/Measured spend.*\$0.0123/)).toBeTruthy();
  expect(screen.getByText(/Prompt cache.*\$0.000009/)).toBeTruthy();
  expect(screen.getByText(/Estimated.*\$0.0210/)).toBeTruthy();
  expect(screen.getByText(/\$0.4500 modeled savings/)).toBeTruthy();
});

it("keeps a paused Forge upgrade paused with its prior inputs, scope and the new values", async () => {
  const request = fixture({ prior: "paused" });
  fireEvent.click(await screen.findByRole("button", { name: "Use template" }));
  fireEvent.change(await screen.findByLabelText("Resolver template"), { target: { value: "override" } });
  expect(screen.queryByRole("button", { name: "Save setup" })).toBeNull();
  fireEvent.click(button("Save paused workflow"));
  await screen.findByText("Agent setup · revision 1");
  expect(request.mock.lastCall?.[0].args).toMatchObject({ action: "bind", version: 2, values: { resolveTemplate: "override" },
    binding: { enabled: false, scope: "only", projects: ["/src/Example"], input: { notify: false }, event: "merge-conflict" } });
  expect((screen.getByLabelText("Maximum repair attempts") as HTMLInputElement).value).toBe("0");
});

it("routes a previous non-Forge trigger to Triggers", async () => {
  fixture({ prior: "schedule" });
  fireEvent.click(await screen.findByRole("button", { name: "Move trigger to v2" }));
  await screen.findByRole("combobox", { name: "Trigger source" });
  expect(button("Triggers").getAttribute("aria-pressed")).toBe("true");
});

function customVersion() {
  return { version: 1, revision: 1, event: "pr-review" as "pr-review" | "ci-failure" };
}

it("shows the event retained in a stale scope draft and sends that event after keeping edits", async () => {
  const custom = customVersion();
  const request = fixture({ custom });
  fireEvent.click(await screen.findByRole("button", { name: "Set up" }));
  chooseSelectOption(await screen.findByLabelText("Project scope"), "All except selected projects");
  fireEvent.click(screen.getByRole("button", { name: /\/src\/Example/ }));
  custom.event = "ci-failure";
  custom.revision++;
  fireEvent.click(button("Refresh"));
  fireEvent.click(await screen.findByRole("button", { name: "Keep edits on revision 2" }));
  expect(screen.getByLabelText("Forge event").textContent).toContain("Pull request review");
  expect(screen.queryByText(/Allow Auto-fix PR/)).toBeNull();
  fireEvent.click(button("Preview applicability"));
  await screen.findByText("Applicability preview");
  expect(request.mock.lastCall?.[0].args.binding).toMatchObject({ event: "pr-review", scope: "except", projects: ["/src/Example"] });
});

it("keeps all three drafts on their original version until the operator chooses to discard them", async () => {
  const custom = customVersion();
  fixture({ custom });
  fireEvent.click(await screen.findByRole("button", { name: "Set up" }));
  fireEvent.change(await screen.findByLabelText("Resolver template"), { target: { value: "my-draft" } });
  fireEvent.click(button("Triggers"));
  fireEvent.change(screen.getByLabelText("project"), { target: { value: "/draft/path" } });
  fireEvent.click(button("Definition"));
  fireEvent.click(button("Edit graph"));
  fireEvent.change(screen.getByLabelText("Approval message"), { target: { value: "New approval" } });
  custom.version++;
  fireEvent.click(button("Refresh"));
  const discard = await screen.findByRole("button", { name: "Discard edits and open v2" });
  expect((screen.getByLabelText("Approval message") as HTMLTextAreaElement).value).toBe("New approval");
  fireEvent.click(button("Triggers"));
  expect((screen.getByLabelText("project") as HTMLInputElement).value).toBe("/draft/path");
  fireEvent.click(button("Setup"));
  expect((screen.getByLabelText("Resolver template") as HTMLInputElement).value).toBe("my-draft");
  fireEvent.click(discard);
  await screen.findByText(/v2 · Custom/);
  expect((await screen.findByLabelText("Resolver template") as HTMLInputElement).value).toBe("resolve");
});

it("guards prompt and Agent links while another tab owns a draft", async () => {
  const onOpenAgent = vi.fn();
  const onOpenPrompts = vi.fn();
  fixture({ custom: customVersion(), onOpenAgent, onOpenPrompts });
  fireEvent.click(await screen.findByRole("button", { name: "Set up" }));
  fireEvent.click(await screen.findByRole("button", { name: "Definition" }));
  fireEvent.click(button("Edit graph"));
  fireEvent.change(screen.getByLabelText("Approval message"), { target: { value: "Graph draft" } });
  fireEvent.click(button("Setup"));
  fireEvent.click(button("Open model selectors"));
  fireEvent.click(button("Open saved prompts"));
  expect(onOpenPrompts).not.toHaveBeenCalled();
  fireEvent.click(button("Definition"));
  fireEvent.click(button("Cancel editing"));
  fireEvent.click(button("Discard changes"));
  fireEvent.click(button("Triggers"));
  fireEvent.change(screen.getByLabelText("project"), { target: { value: "/draft/path" } });
  fireEvent.click(button("Definition"));
  fireEvent.click(screen.getByText("Customize with an Agent"));
  fireEvent.click(button("Open Agent thread"));
  expect(onOpenAgent).not.toHaveBeenCalled();
  fireEvent.click(button("Triggers"));
  fireEvent.click(button("Discard trigger edits"));
  fireEvent.click(button("Setup"));
  fireEvent.change(screen.getByLabelText("Resolver template"), { target: { value: "my-draft" } });
  fireEvent.click(button("Definition"));
  fireEvent.click(screen.getByText("Customize with an Agent"));
  fireEvent.click(button("Open Agent thread"));
  expect(onOpenAgent).not.toHaveBeenCalled();
  fireEvent.click(button("Setup"));
  fireEvent.click(button("Discard edits"));
  fireEvent.click(button("Open saved prompts"));
  expect(onOpenPrompts).toHaveBeenCalledOnce();
});

it("opens the PR-selected run, reads earlier receipts and inspects a child without adding its spend again", async () => {
  const request = fixture({ runs: true, prKey: "github.com/owner/repo#7" });
  expect((await screen.findByLabelText("Pull request workflow run")).textContent).toContain("run-1");
  fireEvent.click(await screen.findByRole("button", { name: "Earlier steps" }));
  await screen.findByText(/1 recovered failure/);
  await expandReceipt();
  expect(request).toHaveBeenCalledWith({ operation: "workflow_runs", actor: { backend: "codex", threadId: "agent-1" },
    args: { slug: stock.slug, runId: "run-1", baseline: "regular", beforeSeq: 101 } });
  expect(screen.getAllByText("check · agent · v3").length).toBeGreaterThan(0);
  expect(screen.getAllByText(/Prompt cache savings.*[$]0.000007/)).toHaveLength(1);
  const inspector = within(screen.getByRole("region", { name: "Node inspector" }));
  fireEvent.click(inspector.getByText(/Step 1 · succeeded/));
  fireEvent.click(await inspector.findByText("Model route · item 1"));
  expect(inspector.getByText("Why this model")).toBeTruthy();
  expect(inspector.getByText(/Role reviewer/)).toBeTruthy();
  fireEvent.click(button("Open task"));
  await screen.findByText(/Run run-1 · approve v1/);
  fireEvent.click(button("Cancel task"));
  await screen.findByText("Task task-one · cancelled");
  fireEvent.click(button("Later steps"));
  await screen.findByText("Prepare release notes");
});

it("keeps the last task status and suppresses owner exceptions on both actions", async () => {
  fixture({ runs: true, prKey: "github.com/owner/repo#7", task: "denied" });
  fireEvent.click(await screen.findByRole("button", { name: "Earlier steps" }));
  await screen.findByText(/1 recovered failure/);
  await expandReceipt();
  fireEvent.click(await screen.findByRole("button", { name: "Open task" }));
  await screen.findByText(/Couldn’t read this task/);
  fireEvent.click(button("Cancel task"));
  await screen.findByText(/Couldn’t cancel this task/);
  expect(screen.getByText("Task task-one · running")).toBeTruthy();
  expect(document.body.textContent).not.toContain("private message from owner");
});

it("treats unknown task outcomes as terminal and never retries automatically", async () => {
  const request = fixture({ runs: true, prKey: "github.com/owner/repo#7", task: "unknown" });
  fireEvent.click(await screen.findByRole("button", { name: "Earlier steps" }));
  await screen.findByText(/1 recovered failure/);
  await expandReceipt();
  fireEvent.click(await screen.findByRole("button", { name: "Open task" }));
  await screen.findByText("Task task-one · Unconfirmed outcome");
  expect(screen.queryByRole("button", { name: "Cancel task" })).toBeNull();
  expect(request.mock.calls.filter(([call]) => call.operation === "workflow_retry")).toHaveLength(0);
});

it.each(["picker", "retry"])("clears PR selection after a %s and permits returning to that run", async method => {
  fixture({ runs: true, prKey: "github.com/owner/repo#7", second: true });
  await screen.findByText("Prepare release notes");
  const pr = () => screen.getByLabelText("Pull request workflow run");
  if (method === "picker") chooseSelectOption(screen.getByLabelText("Workflow run"), /run-2/);
  else fireEvent.click(button("Retry approve"));
  const retry = await screen.findByRole("button", { name: "Copy Retry of" });
  expect(retry.closest(".wf-identity")?.textContent).toContain("run-1");
  expect(pr().textContent).not.toContain("run-1");
  chooseSelectOption(pr(), /run-1/);
  await screen.findByText("Prepare release notes");
  expect(screen.getByLabelText("Workflow run").textContent).toContain("run-1");
});

it("does not lose a PR lookup failure when the catalog loads afterward", async () => {
  fixture({ runs: true, prKey: "github.com/owner/repo#7", prFails: true });
  await screen.findByRole("alert");
  expect(button("Refresh")).toBeTruthy();
  expect(screen.queryByText("Loading pull request runs…")).toBeNull();
  fireEvent.click(button("Refresh"));
  const picker = await screen.findByLabelText("Pull request workflow run");
  expect(screen.queryByText(/Couldn’t load pull request runs/)).toBeNull();
  chooseSelectOption(picker, /run-1/);
  await screen.findByText("Prepare release notes");
});

it("shows the root call site when the active step belongs to a child graph", async () => {
  fixture({ runs: true, prKey: "github.com/owner/repo#7", nested: true });
  await screen.findByText(/Running sub-workflow/);
  expect(document.querySelector('[aria-current="step"]')?.textContent).toContain("approve");
});

it("does not offer task operations on an owner without the registered task contract", async () => {
  fixture({ runs: true, prKey: "github.com/owner/repo#7", task: "unavailable" });
  fireEvent.click(await screen.findByRole("button", { name: "Earlier steps" }));
  await screen.findByText(/1 recovered failure/);
  await expandReceipt();
  expect(screen.queryByRole("button", { name: "Cancel task" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Open task" })).toBeNull();
  expect(screen.getByText("Task task-one · running")).toBeTruthy();
});
