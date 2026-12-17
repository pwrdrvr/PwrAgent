import { cleanup, fireEvent, render, screen } from "../../test/phase-probes";
import { afterEach, expect, it } from "vitest";
import { validateWorkflowGraph } from "@pwragent/shared/workflow-graph";
import { WorkflowInspector, layoutWorkflow } from "./WorkflowInspector";

afterEach(cleanup);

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
