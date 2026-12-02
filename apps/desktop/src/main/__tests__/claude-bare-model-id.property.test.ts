import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { BackendLaunchpadOptions, BackendModelOption } from "@pwragent/shared/contracts/backend";
import { resolveHelperModel } from "@pwragent/shared/helper-models";
import { assertThreadModelSettingsAvailable } from "../app-server/thread-model-admission";
import { resolveModelSettingsFromOptions } from "../app-server/thread-model-options";
import { resolveThreadTodoModel } from "../thread-todos/thread-todo-models";

/**
 * Rule: a Claude catalog offers each model as an `X[200k]` / `X[1m]` pair, and
 * a bare `X` saved before the pair existed (on a thread, a to-do card, a
 * setting) still names that model and runs the Default context window. Every
 * layer that admits or resolves a saved id accepts the bare id, checks its
 * effort against the pair's Default-window row, and keeps the id bare so it
 * goes on following the Default window. A suffixed id the catalog does not
 * list is not quietly traded for the other window.
 */

type Pair = { base: string; oneMillionDefault: boolean; oneMillionFirst: boolean };
type Query = { pair: number; form: "bare" | "[1m]" | "[200k]" | "[1M]" | "unknown" };
type Scenario = { pairs: Pair[]; query: Query; effort: "low" | "max" | "bogus" };

// The Default-window row offers "max"; the other row does not, so an effort
// checked against the wrong row is caught.
function catalog(pairs: readonly Pair[]): BackendModelOption[] {
  return pairs.flatMap(({ base, oneMillionDefault, oneMillionFirst }) => {
    const row = (oneMillion: boolean): BackendModelOption => {
      const isDefault = oneMillion === oneMillionDefault;
      return {
        id: `${base}${oneMillion ? "[1m]" : "[200k]"}`,
        label: `${base} ${oneMillion ? "1M" : "200k"}`,
        supportsReasoning: true,
        reasoningEfforts: isDefault ? ["low", "max"] : ["low"],
        ...(isDefault ? { defaultContextVariant: true } : {}),
      };
    };
    return oneMillionFirst ? [row(true), row(false)] : [row(false), row(true)];
  });
}

function savedId({ pairs, query }: Scenario): string {
  const base = pairs[query.pair % pairs.length]!.base;
  return query.form === "bare" ? base : query.form === "unknown" ? `${base}-gone` : `${base}${query.form}`;
}

/** The row the catalog runs for `id`, or undefined when it cannot run it. */
function oracleRow(models: readonly BackendModelOption[], scenario: Scenario): BackendModelOption | undefined {
  const id = savedId(scenario);
  const pair = scenario.pairs[scenario.query.pair % scenario.pairs.length]!;
  switch (scenario.query.form) {
    case "bare": return models.find((model) => model.id === `${pair.base}${pair.oneMillionDefault ? "[1m]" : "[200k]"}`);
    case "[1m]":
    case "[200k]": return models.find((model) => model.id === id);
    // Upper case is not a catalog id; strict admission never folds case.
    case "[1M]":
    case "unknown": return undefined;
  }
}

function replay(scenario: Scenario) {
  const models = catalog(scenario.pairs);
  const options: BackendLaunchpadOptions = { models, reasoningEfforts: ["low"] };
  const id = savedId(scenario);
  const row = oracleRow(models, scenario);
  const effortOffered = row?.reasoningEfforts?.includes(scenario.effort) ?? false;

  // Thread admission: a start or settings change naming the id.
  const admit = () => assertThreadModelSettingsAvailable("claude", options, { model: id, reasoningEffort: scenario.effort });
  if (row && effortOffered) expect(admit).not.toThrow();
  else expect(admit).toThrow();

  // Existing thread settings: the bare id stays bare and its effort is the
  // Default-window row's to give.
  const settings = resolveModelSettingsFromOptions("claude", options, { model: id, reasoningEffort: scenario.effort });
  expect(settings.model).toBe(id);
  if (row) expect(settings.reasoningEffort).toBe(effortOffered ? scenario.effort : "low");

  // Helper models (a Token Miser capture row on Claude): an offered id runs
  // as asked rather than falling through to another model.
  const helper = resolveHelperModel({
    helper: "token_miser_evaluation",
    backend: "claude",
    models,
    requestedModel: id,
  });
  expect({ model: helper.model, source: helper.source }).toEqual(
    row ? { model: id, source: "requested" } : { model: models[0]!.id, source: "backend_current" },
  );

  // To-do cards: the card keeps the id it was given when the catalog runs it.
  if (scenario.query.form !== "[1M]") {
    const todo = resolveThreadTodoModel(options, { model: id, reasoningEffort: scenario.effort });
    if (row && effortOffered) expect(todo).toEqual({ ok: true, model: id, reasoningEffort: scenario.effort });
    else expect(todo.ok).toBe(false);
  }
}

const pair: fc.Arbitrary<Pair> = fc.record({
  base: fc.stringMatching(/^claude-[a-z]{1,8}-[0-9]$/u),
  oneMillionDefault: fc.boolean(),
  oneMillionFirst: fc.boolean(),
});
const scenario: fc.Arbitrary<Scenario> = fc.record({
  pairs: fc.uniqueArray(pair, { minLength: 1, maxLength: 3, selector: (entry) => entry.base }),
  query: fc.record({
    pair: fc.nat({ max: 2 }),
    form: fc.constantFrom("bare", "[1m]", "[200k]", "[1M]", "unknown"),
  }),
  effort: fc.constantFrom("low", "max", "bogus"),
});

describe("a bare Claude id across the model-admitting layers", () => {
  // Counterexample: admission, to-do cards and helper models rejected a bare
  // id the catalog listed only as a pair, and thread settings passed an
  // effort through unchecked.
  it("admits a bare id on its 1M Default-window row and keeps it bare", () => {
    replay({
      pairs: [{ base: "claude-opus-5", oneMillionDefault: true, oneMillionFirst: false }],
      query: { pair: 0, form: "bare" },
      effort: "max",
    });
  });

  // Counterexample: the effort a bare id may take is the Default-window
  // row's, here the 200k row's, not the first row listed.
  it("checks a bare id's effort against a 200k Default-window row", () => {
    replay({
      pairs: [{ base: "claude-opus-5", oneMillionDefault: false, oneMillionFirst: true }],
      query: { pair: 0, form: "bare" },
      effort: "max",
    });
  });

  // Counterexample: thread settings passed a bare id through as an unknown
  // model, so an effort its row does not offer reached the backend.
  it("replaces an effort a bare id's Default-window row does not offer", () => {
    replay({
      pairs: [{ base: "claude-opus-5", oneMillionDefault: true, oneMillionFirst: false }],
      query: { pair: 0, form: "bare" },
      effort: "bogus",
    });
  });

  it("refuses a suffix the catalog does not list rather than trading windows", () => {
    replay({
      pairs: [{ base: "claude-opus-5", oneMillionDefault: true, oneMillionFirst: true }],
      query: { pair: 0, form: "[1M]" },
      effort: "low",
    });
  });

  it("agrees with the catalog oracle for generated pairs and saved ids", () => {
    fc.assert(fc.property(scenario, (generated) => replay(generated)), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });
});
