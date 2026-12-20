import fc from "fast-check";
import { expect, it } from "vitest";
import {
  workflowEventCatalog, workflowEventValue, type WorkflowCatalogRule, type WorkflowEventFields,
} from "@pwragent/shared/workflow-event-catalog";
import { WorkflowRead } from "../workflow-draft";
import { eventExample, eventRequest, parseEventRules } from "../workflow-event-draft";

function dstRunCount(defaultRuns: number) {
  const count = Math.trunc(Number(process.env.MBT_RUNS));
  return Number.isFinite(count) && count > 0 ? count : defaultRuns;
}

const webhook: WorkflowCatalogRule = { kind: "event", eventName: "webhook", enabled: true, input: {} };

it("only an explicit save writes and only the newest review in the current revision may publish", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.record({
    edit: fc.boolean(), deny: fc.boolean(), test: fc.boolean(), refresh: fc.boolean(),
  }), { minLength: 2, maxLength: 10 }), async (scheduler, operations) => {
    const lane = new WorkflowRead();
    const published: string[] = [];
    const pending: Promise<void>[] = [];
    let revision = 1;
    let last: string | undefined;
    for (const [id, operation] of operations.entries()) {
      const rows = [{ ...webhook, cooldownMs: id }];
      const sample = { eventName: "webhook", payload: { example: id } };
      const mode = operation.test ? "test" : "validate";
      const args = eventRequest(mode, rows, {}, revision, sample);
      expect(args).toEqual({ action: "preview", revision, triggers: rows, ...(operation.test && { sample }) });
      last = (operation.deny ? "denied" : "ok") + id;
      const result = scheduler.schedule(Promise.resolve(id), mode).then(index => {
        if (operation.deny) throw new Error("denied" + index);
        return "ok" + index;
      });
      pending.push(lane.load(result, value => published.push(value), e => published.push((e as Error).message)));
      if (operation.edit || operation.refresh) {
        if (operation.refresh) revision++;
        lane.invalidate();
        last = undefined;
      }
      const save = eventRequest("save", rows, {}, revision, sample);
      expect(save).toEqual({ action: "bind_events", revision, triggers: rows });
    }
    while (scheduler.count()) await scheduler.waitOne();
    await Promise.all(pending);
    expect(published).toEqual(last ? [last] : []);
  }), { numRuns: dstRunCount(20) });
});

it("round-trips mixed rules without losing order or changing input or filter values", () => {
  fc.assert(fc.property(fc.array(fc.record({
    enabled: fc.boolean(), cooldownMs: fc.integer({ min: 0, max: 604800000 }),
    value: fc.oneof(fc.boolean(), fc.integer(), fc.constant("bug")),
  }), { minLength: 1, maxLength: 15, size: "max" }), data => {
    const rows = [{ kind: "turn_completed" as const, turnId: "one", input: {}, enabled: true },
      ...data.map(({ enabled, cooldownMs, value }) => ({
        ...webhook, enabled, cooldownMs, input: { literal: value }, match: { where: { "issue.label": value } },
      }))];
    const copy = structuredClone(rows);
    for (const rule of rows) {
      if (rule.kind === "event") {
        const sample = eventExample(rule, {});
        expect(workflowEventValue(sample.payload, "issue.label")).toBe(rule.input.literal);
        sample.payload.issue = null;
      }
    }
    expect(parseEventRules(JSON.stringify(rows))).toEqual(copy);
    expect(rows).toEqual(copy);
  }), { numRuns: dstRunCount(20) });
});

it("builds typed examples for the entire owner catalog, including provider-specific label and assignee fields", () => {
  for (const { name, fields, required } of workflowEventCatalog) {
    const match = fields.labels ? { label: "urgent", assignee: "worker" } : {};
    const { payload } = eventExample({ ...webhook, eventName: name, match }, {});
    expect(Object.keys(payload).sort()).toEqual(Object.keys(fields).sort());
    for (const key of required) expect(typeof payload[key]).toBe(fields[key]);
    if (fields.labels) {
      expect(payload.label ?? payload.labels).toContain("urgent");
      expect(payload.assigned_to ?? payload.assignee ?? payload.assignees).toContain("worker");
    }
  }
});

it("blocks secrets, incomplete numeric values, stale mapping types and case-folded duplicate headers before IPC", () => {
  const sample = { eventName: "webhook", payload: { nested: ["whsec_test"] } };
  expect(() => eventRequest("test", [webhook], {}, 1, sample)).toThrow(/credentials/);
  expect(() => eventRequest("save", [{ ...webhook, input: { n: [NaN] } }], {}, 1)).toThrow(/numeric/);
  expect(() => eventRequest("save", [{ ...webhook, mapping: { n: "id" }, schema: { id: "string" } }],
    { n: "number" }, 1)).toThrow(/number path/);
  expect(() => eventRequest("test", [{ ...webhook, headers: { Name: "x", name: "y" } }], {}, 1)).toThrow(/unique/);
  expect(parseEventRules(JSON.stringify([{ ...webhook, headers: { Authorization: "x" } }]))).toBeUndefined();
  expect(parseEventRules(JSON.stringify(Array.from({ length: 17 }, () => webhook)))).toBeUndefined();
});

it("visits each schema field and mapping once while building a dry run", () => {
  for (const count of [8, 16, 32]) {
    let visits = 0;
    const schema: WorkflowEventFields = {};
    const mapping: Record<string, string> = {};
    for (let i = 0; i < count; i++) {
      Object.defineProperty(schema, "id" + i, { enumerable: true, get: () => { visits++; return "number"; } });
      Object.defineProperty(mapping, "id" + i, { enumerable: true, get: () => { visits++; return "id" + i; } });
    }
    const inputs: WorkflowEventFields = Object.fromEntries(Object.keys(schema).map(name => [name, "number" as const]));
    const result = eventExample({ ...webhook, schema, mapping }, inputs);
    expect(Object.keys(result.payload)).toHaveLength(count);
    expect(visits).toBe(2 * count);
  }
});

it("keeps typed alternatives distinct from exact arrays and uses the first option for a sample", () => {
  const rule: WorkflowCatalogRule = { ...webhook, filter: {
    headers: { "x-branch": ["main", "release"] }, body: { ready: [false, true], id: [0, 1] },
  }, match: { where: { tags: ["bug"] } } };
  const example = eventExample(rule, {});
  expect(example).toEqual({ eventName: "webhook", payload: { ready: false, id: 0, tags: ["bug"] }, headers: { "x-branch": "main" } });
  const request = eventRequest("test", [rule], {}, 3, example);
  expect(parseEventRules(JSON.stringify(request.triggers))).toEqual([rule]);
});
