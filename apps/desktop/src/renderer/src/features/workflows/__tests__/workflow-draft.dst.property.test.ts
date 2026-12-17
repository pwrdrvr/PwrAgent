import fc from "fast-check";
import { expect, it } from "vitest";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { forgeBinding, WorkflowRead } from "../workflow-draft";

function dstRunCount(defaultRuns: number) {
  const count = Math.trunc(Number(process.env.MBT_RUNS));
  return Number.isFinite(count) && count > 0 ? count : defaultRuns;
}

it("a completed write cannot be replaced by an older Agent read", async () => {
  const lane = new WorkflowRead();
  const display = ["revision 2"];
  const read = lane.load(Promise.resolve("revision 2"), result => display.push(result), () => display.push("error"));
  lane.invalidate();
  display.push("revision 3");
  await read;
  expect(display).toEqual(["revision 2", "revision 3"]);
});

it("only the current selection can publish a result or an error, including after writes", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.record({
    fail: fc.boolean(), write: fc.boolean(), deliver: fc.boolean(),
  }), { minLength: 2, maxLength: 10 }), async (scheduler, commands) => {
    const lane = new WorkflowRead();
    const events: string[] = [];
    const expected: string[] = [];
    const pending: Promise<void>[] = [];
    let selected: number | undefined;
    let completed = -1;
    const deliver = async () => {
      await scheduler.waitOne();
      await pending[completed];
      expect(events).toEqual(expected);
    };
    for (const [index, command] of commands.entries()) {
      selected = index;
      const read = scheduler.schedule(Promise.resolve(index), "read " + index).then(value => {
        completed = value;
        if (selected === value) expected.push((command.fail ? "error " : "graph ") + value);
        if (command.fail) throw new Error("unavailable");
        return value;
      });
      pending.push(lane.load(read, value => events.push("graph " + value), () => events.push("error " + index)));
      if (command.write) {
        selected = undefined;
        lane.invalidate();
        expected.push("saved");
        events.push("saved");
      }
      if (command.deliver) await deliver();
    }
    while (scheduler.count()) await deliver();
    await Promise.all(pending);
    expect(events).toEqual(expected);
  }), { numRuns: dstRunCount(25) });
});

it("only static inputs reach the binding, and only explicit scopes carry unique exact paths", () => {
  const graph: WorkflowGraph = {
    slug: "review", id: "review", version: 1, nodes: [], edges: [], limits: { maxStepsPerRun: 1, maxIterations: 1 },
    inputs: { number: "number", project: "string", commentId: "number", url: "string", enabled: "boolean", budget: "number", tags: "array" },
  };
  fc.assert(fc.property(fc.constantFrom("all", "only", "except"), fc.array(fc.constantFrom("/a", "/A", "/a/b", "C:\\b"),
    { minLength: 1 }), fc.boolean(), fc.nat(), (scope, projects, enabled, budget) => {
    const input = { number: 999, commentId: 3, project: "wrong", url: "stale", enabled, budget, tags: "[1,2]", stale: true };
    const result = forgeBinding(graph, { kind: "forge", event: "pr-review", scope, projects, input, enabled: false });
    expect(result.projects).toEqual(scope === "all" ? [] : projects.filter((v, i) => projects.indexOf(v) === i));
    expect(result.input).toEqual({ enabled, budget, tags: [1, 2] });
  }), { numRuns: dstRunCount(30) });
});
