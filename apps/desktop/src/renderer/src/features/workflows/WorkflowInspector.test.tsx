import { checkLabelContentNameMatch, checkNoNestedInteractive } from "../../test/ui-interaction-invariants";
import { cleanup, fireEvent, render, screen } from "../../test/phase-probes";
import { afterEach, expect, it } from "vitest";
import { validateWorkflowGraph } from "@pwragent/shared/workflow-graph";
import { WorkflowInspector, layoutWorkflow } from "./WorkflowInspector";

afterEach(cleanup);

it("focuses a linked run once and honors explicit jumps without stealing focus on refresh", () => {
  const graph = validateWorkflowGraph({ id: "focus", slug: "focus", version: 1, inputs: { flag: "boolean" },
    nodes: [{ id: "check", type: "match", op: "eq", path: "input.flag", value: true, timeoutMs: 1000 }],
    edges: [{ from: "check", port: "true", exit: "yes" }, { from: "check", port: "false", exit: "no" }],
    limits: { maxIterations: 2, maxStepsPerRun: 5 } });
  const view = (jump?: { node: string }) => <><button>Refresh</button>
    <WorkflowInspector graph={{ ...graph }} current="check" focusCurrent jump={jump} /></>;
  const { container, rerender } = render(view());
  const node = container.querySelector('[data-node-index="0"]');
  expect(document.activeElement).toBe(node);
  const refresh = screen.getByText("Refresh");
  refresh.focus();
  rerender(view());
  expect(document.activeElement).toBe(refresh);
  const jump = { node: "check" };
  rerender(view(jump));
  expect(document.activeElement).toBe(node);
  refresh.focus();
  rerender(view(jump));
  expect(document.activeElement).toBe(refresh);
});

it("keeps every port selectable on a large branched graph with a self-loop and backward edges", () => {
  const nodes = Array.from({ length: 128 }, (_, i) => ({
    id: "stage-" + i, type: "match", op: "eq", path: "input.flag", value: true, timeoutMs: 1000,
  }));
  const edges = nodes.flatMap(({ id }, i) => [
    { from: id, port: "true", ...(i === nodes.length - 1 ? { exit: "finished" } : { to: nodes[i + 1]!.id }) },
    { from: id, port: "false", ...(i === 0 ? { exit: "skipped" } : { to: nodes[Math.max(1, i - 1)]!.id }) },
  ]);
  const graph = validateWorkflowGraph({ id: "triage", slug: "triage", version: 1, nodes, edges,
    inputs: { flag: "boolean" }, limits: { maxIterations: 2, maxStepsPerRun: 500 } });
  const layout = layoutWorkflow(graph);
  expect(layout.nodes).toHaveLength(nodes.length);
  expect(layout.edges).toHaveLength(edges.length);
  expect(layout.edges.filter(e => e.back)).toHaveLength(127);
  const rows = new Map(layout.nodes.map(row => [row.node.id, row]));
  for (const { edge, y, end, lane, back } of layout.edges) {
    const row = rows.get(edge.from)!;
    expect(y).toBeGreaterThan(row.top);
    expect(y).toBeLessThan(row.top + row.ports.length * 32);
    if (edge.to) expect(end + (back ? 24 : 10)).toBe(rows.get(edge.to)?.top);
    expect(338 + lane * 14).toBeLessThan(layout.width);
  }
  const { container } = render(<WorkflowInspector graph={graph} />);
  // The exit column must start beyond every vertical track. A loop that
  // crosses an exit row should remain visible for its entire length.
  const routes = Array.from(container.querySelectorAll("svg > path"), path => path.getAttribute("d")!);
  const trackXs = routes.flatMap(d => d.includes(" V") ? [Number(d.match(/ H(\d+)/)![1])] : []);
  const exits = routes.filter(d => !d.includes(" V"));
  expect(exits).toHaveLength(2);
  for (const exit of exits) {
    const endX = Number(exit.match(/ H(\d+)/)?.[1] ?? (318 + Number(exit.split(" h")[1])));
    expect(endX).toBeGreaterThan(Math.max(...trackXs));
  }
  const first = container.querySelector<HTMLButtonElement>('[data-node-index="0"]')!;
  first.focus();
  fireEvent.keyDown(first, { key: "End" });
  const last = container.querySelector<HTMLButtonElement>('[data-node-index="127"]')!;
  expect(document.activeElement).toBe(last);
  expect(last.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Outline" }));
  expect(screen.getByText("true → Exit finished")).toBeTruthy();
});

it("keeps one keyboard stop in each graph view and follows a recorded branch", () => {
  const graph = validateWorkflowGraph({
    id: "verify", slug: "verify", version: 1, inputs: { flag: "boolean" },
    nodes: [
      { id: "check", type: "match", op: "eq", path: "input.flag", value: true, timeoutMs: 1000 },
      { id: "repair", alias: "fix", type: "tool", name: "repair", timeoutMs: 1000 },
    ],
    edges: [
      { from: "check", port: "true", exit: "done" }, { from: "check", port: "false", to: "repair" },
      { from: "repair", port: "ok", exit: "ready" },
    ],
    limits: { maxIterations: 1, maxStepsPerRun: 2 },
  });
  const { container } = render(<WorkflowInspector graph={graph} steps={[{
    slug: graph.slug, version: 1, seq: 1, node: "check", port: "false", status: "succeeded", started: 1, micros: 0,
  }]} />);
  for (const mode of ["Graph", "Outline"]) {
    fireEvent.click(screen.getByRole("button", { name: mode }));
    const [start, end] = container.querySelectorAll<HTMLButtonElement>("[data-node-index]");
    fireEvent.keyDown(end!, { key: "Home" });
    expect(document.activeElement).toBe(start);
    expect(container.querySelectorAll('[data-node-index][tabindex="0"]')).toHaveLength(1);
    fireEvent.keyDown(start!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(end);
    fireEvent.keyDown(end!, { key: "/" });
    const search = screen.getByLabelText("Find step");
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "fix" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(document.activeElement).toBe(end);
    expect(checkNoNestedInteractive(container)).toEqual([]);
    expect(checkLabelContentNameMatch(container)).toEqual([]);
  }
});

it.each([32, 64, 128])("allocates separated routes in a linear sweep after sorting %i nested loops", count => {
  const nodes = Array.from({ length: count }, (_, i) => ({
    id: "stage-" + i, type: "match", op: "eq", path: "input.flag", value: true, timeoutMs: 1000,
  }));
  const edges = nodes.flatMap(({ id }, i) => [
    { from: id, port: "true", ...(i === count - 1 ? { exit: "finished" } : { to: nodes[i + 1]!.id }) },
    { from: id, port: "false", to: nodes[1]!.id },
  ]);
  const graph = validateWorkflowGraph({ id: "nested", slug: "nested", version: 1, nodes, edges,
    inputs: { flag: "boolean" }, limits: { maxIterations: 2, maxStepsPerRun: 500 } });
  const layout = layoutWorkflow(graph);
  const endByLane = new Map<number, number>();
  for (const { edge, lane, y, end } of layout.edges) {
    if (!edge.to) continue;
    expect(endByLane.get(lane) ?? -1).toBeLessThan(Math.min(y, end));
    endByLane.set(lane, Math.max(y, end));
  }
  expect(layout.laneChecks).toBeLessThanOrEqual(2 * edges.length);
});
