import { afterEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import {
  effectiveSetup, type WorkflowDesktopRequest, type WorkflowPreview,
} from "@pwragent/shared/workflow-setup";
import type { DesktopApi } from "../../../lib/desktop-api";
import { cleanup, fireEvent, render, screen, within } from "../../../test/phase-probes";
import { chooseSelectOption } from "../../../test/select";
import { WorkflowBrowser } from "../WorkflowBrowser";

afterEach(cleanup);

const defaultPaths = ["**/migrations/**", "**/auth/**", ".github/workflows/**", "**/*lock*"].join("\n");
const stock: WorkflowGraph = {
  slug: "pr-merge-conflict-resolution", id: "stock", version: 1,
  setup: {
    attempts: { type: "integer", default: 3, label: "Maximum repair attempts", min: 0 },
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

function fixture(options: {
  prior?: boolean;
  runs?: boolean;
  refuseEntry?: boolean;
  project?: string;
  onOpenPrompts?: (section: string) => void;
} = {}) {
  const graphs = [stock];
  const schema = stock.setup!;
  const bySlug = new Map<string, WorkflowPreview>();
  const initial: WorkflowPreview = {
    version: 1, revision: 0, schema, values: {}, ...effectiveSetup(schema, {}), valid: true,
    ...(options.prior ? {
      priorBinding: true, activeVersion: 1,
      priorForgeValues: { attempts: 0, resolveTemplate: "mine" },
      priorForge: { kind: "forge" as const, enabled: true, event: "merge-conflict" as const, scope: "only" as const,
        projects: ["/src/Example"], input: { notify: false } },
    } : {}),
    scope: "agent", availability: { scriptPins: true, forge: true, schedule: true, turn_completed: true }, history: [],
  };
  const request = vi.fn(async ({ operation, args }: WorkflowDesktopRequest) => {
    const graph = graphs.find(item => item.slug === args.slug && item.version === args.version);
    switch (operation) {
      case "workflow_list": return [{ slug: stock.slug, version: options.prior ? 2 : 1, id: stock.id, builtin: true }];
      case "workflow_get": return options.prior ? { ...stock, version: 2 } : graph;
      case "workflow_versions": return graphs.filter(item => item.slug === args.slug).map(item => item.version);
      case "workflow_copy": {
        const copy = { ...stock, slug: String(args.newSlug), id: String(args.newId) };
        graphs.push(copy);
        return copy;
      }
      case "workflow_patch_node": {
        if (!graph || graph.slug === stock.slug) throw new Error("Built-in workflow.");
        const patched = { ...graph, version: graph.version + 1, nodes: [args.node as WorkflowGraph["nodes"][number]] };
        graphs.push(patched);
        return patched;
      }
      case "workflow_upsert":
        graphs.push(args.graph as WorkflowGraph);
        return args.graph;
      case "workflow_runs": return options.runs ? {
        runs: [{ slug: stock.slug, version: 1, id: "run-1", status: "failed", failedStepRetry: !options.refuseEntry,
          node: "approve", count: 1, micros: 0, completion: "Merge acknowledged" }],
        proposal: "Prepare release notes",
      } : { runs: [] };
      case "workflow_retry":
        if (options.refuseEntry) throw new Error("Unsafe effect may already have committed.");
        return { id: "run-2" };
      case "workflow_setup": {
        const slug = String(args.slug);
        const setup = bySlug.get(slug) ?? initial;
        if (args.action === "read") return { ...setup, version: args.version };
        const values = { ...setup.priorForgeValues, ...setup.values, ...args.values as object };
        for (const [key, value] of Object.entries(values)) if (value === null) delete values[key];
        const next = { ...setup, version: Number(args.version), values, ...effectiveSetup(schema, values), binding: args.binding as WorkflowPreview["binding"] };
        if (args.action === "preview") return next;
        const saved = { ...next, revision: setup.revision + 1 };
        bySlug.set(slug, saved);
        return saved;
      }
      default: throw new Error(operation);
    }
  });
  const threads = [{ source: "codex", id: "agent-1", agent: { name: "Reviewer" } }] as NavigationThreadSummary[];
  render(<WorkflowBrowser desktopApi={{} as DesktopApi} request={request} threads={threads} project={options.project}
    onOpenPrompts={options.onOpenPrompts}
    directories={[{ kind: "directory", label: "Example", path: "/src/Example" },
      { kind: "unlinked", label: "Unlinked" },
      { kind: "directory", label: "Unmounted", path: "/remote", localAvailability: "unconfigured" }]} />);
  return request;
}

it("previews and enables exactly the typed setup and linked paths the operator reviewed", async () => {
  const request = fixture();
  fireEvent.click(within(await screen.findByRole("article", { name: stock.slug })).getByRole("button", { name: "Use template" }));
  chooseSelectOption(await screen.findByLabelText("Project scope"), "Only selected projects");
  expect(screen.queryByRole("button", { name: "/remote" })).toBeNull();
  fireEvent.click(button("Preview applicability"));
  expect(await screen.findByText("Select at least one project.")).toBeTruthy();
  fireEvent.click(button("/src/Example"));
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

it("preselects the project from the Forge shortcut but allows a deliberate change to all projects", async () => {
  const request = fixture({ project: "/src/Example" });
  fireEvent.click(await screen.findByRole("button", { name: "Use template" }));
  expect((await screen.findByRole("button", { name: "/src/Example" })).getAttribute("aria-pressed")).toBe("true");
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
  const writes = request.mock.calls.filter(([req]) => req.operation === "workflow_upsert");
  expect(writes).toHaveLength(1);
  expect(writes[0]![0].args.graph).toMatchObject({ id: "mine", slug: "mine", version: 2,
    nodes: [{ timeoutMs: 4200 }], edges: [{ exit: "done" }, { exit: "stop" }] });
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

it("shows the active version's choices before an explicit upgrade and preserves a zero override", async () => {
  const request = fixture({ prior: true });
  fireEvent.click(await screen.findByRole("button", { name: "Move trigger to v2" }));
  expect((await screen.findByLabelText("Maximum repair attempts") as HTMLInputElement).value).toBe("0");
  expect((screen.getByLabelText("Resolver template") as HTMLInputElement).value).toBe("mine");
  expect(button("/src/Example").getAttribute("aria-pressed")).toBe("true");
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
  expect(screen.getByText("Merge acknowledged")).toBeTruthy();
  fireEvent.click(button("Retry approve"));
  expect(request).toHaveBeenCalledWith({ operation: "workflow_retry", actor: { backend: "codex", threadId: "agent-1" },
    args: { runId: "run-1", from: "failed_step" } });
  await screen.findByText("Prepare release notes");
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
