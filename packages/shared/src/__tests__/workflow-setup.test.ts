import { expect, it } from "vitest";
import { validateWorkflowGraph } from "../workflow-graph";
import { effectiveSetup, type WorkflowSchema } from "../workflow-setup";

const schema: WorkflowSchema = {
  enabled: { type: "boolean", label: "Enabled", default: true },
  weight: { type: "number", label: "Weight", min: 0, max: 1, default: 0.5 },
  retries: { type: "integer", label: "Attempts", min: 0, max: 3, required: true },
  script: { type: "scriptRef", label: "Checker" },
  agent: { type: "agentRef", label: "Reviewer" },
  keyId: { type: "apiKeyRef", label: "Key reference" },
  branch: { type: "string", label: "Branch", min: 1, max: 30 },
  lane: { type: "choice", label: "Lane", choices: ["fast", "slow"] },
};
function graph(setup: unknown, arg = "$setup.weight") {
  return validateWorkflowGraph({ id: "new", slug: "new", version: 1, setup, inputs: {},
    nodes: [{ id: "run", type: "tool", name: "check", args: { arg }, timeoutMs: 1000 }],
    edges: [{ from: "run", port: "ok", exit: "done" }], limits: { maxIterations: 1, maxStepsPerRun: 1 } });
}

it("overrides defaults by presence and rejects out-of-domain values for every field kind", () => {
  const setup = graph(schema).setup!;
  expect(effectiveSetup(setup, {})).toEqual({ effective: { weight: 0.5, enabled: true }, missing: ["retries"] });
  for (const enabled of [true, false]) for (const weight of [0, 0.5, 1]) for (const retries of [0, 1, 3]) {
    const values = { enabled, weight, retries };
    expect(effectiveSetup(setup, values)).toEqual({ effective: values, missing: [] });
  }
  for (const values of [{ weight: Infinity }, { weight: -1 }, { retries: 4 }, { retries: 0.5 }, { lane: "faster" },
    { enabled: 0 }, { branch: "" }, { keyId: "sk-abc" }, { agent: "../owner" }, { script: "$input.path" }, { surprise: 1 }]) {
    expect(() => effectiveSetup(setup, values)).toThrow();
  }
});

it("rejects secret fields, invalid defaults and missing aliases at publication", () => {
  for (const field of [{ type: "number", default: "0" }, { type: "choice", choices: [] },
    { type: "string", label: "Password" }, { type: "boolean", min: 1 }]) {
    expect(() => graph({ ...schema, other: { label: "Other", ...field } })).toThrow();
  }
  for (const bad of ["$nodes.missing", "$setup.typo", "$input.missing", "$item", "$setup.weight.constructor"]) {
    expect(() => graph(schema, bad)).toThrow();
  }
});

it("requires uncoerced script pin fields, including each supplied optional hash", () => {
  const revision = "e".repeat(64);
  const validate = (pin: unknown) => validateWorkflowGraph({
    ...graph(schema), nodes: [{ id: "run", type: "script", slug: "pick", pin, timeoutMs: 1000 }],
  });
  for (const extra of [{}, { scope: "agent", sourceHash: "f".repeat(64) }]) {
    const pin = { revision, ...extra };
    expect(validate(pin).nodes[0]).toMatchObject({ pin });
  }
  for (const extra of [{ scope: ["agent"] }, { scope: null }, { sourceHash: null }, { sourceHash: [revision] },
    { sourceHash: revision, revision: "bad" }]) {
    expect(() => validate({ revision, ...extra })).toThrow();
  }
});
