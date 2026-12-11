import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { codexSpeedOptions, selectedCodexSpeed, type CodexSpeed } from "@pwragent/shared/codex-speed";
import type { ModelSettingsRecent } from "@pwragent/shared/contracts/agent";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { findOfferedModelOption } from "@pwragent/shared/model-context-variant";
import { providerPickerValue } from "@pwragent/shared/provider-picker";
import {
  newThreadModelSettingsRecent,
  newThreadRecentMatchesLaunchpad,
  newThreadRecents,
} from "../model-settings-recents";

function backend(kind: string, models: BackendSummary["launchpadOptions"], options: Partial<BackendSummary> = {}): BackendSummary {
  return {
    kind, label: kind, available: true, methods: [],
    capabilities: { createThread: true },
    executionModes: [],
    launchpadOptions: models,
    ...options,
  } as unknown as BackendSummary;
}

const backendsArbitrary = fc.record({
  claudeAvailable: fc.boolean(),
  acpCanStart: fc.boolean(),
  codexFastAllowed: fc.boolean(),
  claudeDefaultOneMillion: fc.boolean(),
}).map(({ claudeAvailable, acpCanStart, codexFastAllowed, claudeDefaultOneMillion }) => [
  backend("codex", {
    models: [
      { id: "gpt-6.2-astra", label: "GPT-6.2-Astra", supportsReasoning: true, supportsFast: true, serviceTiers: ["priority"],
        reasoningEfforts: ["low", "medium", "high", "xhigh"] },
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", supportsReasoning: true, supportsFast: true, serviceTiers: ["priority", "ultrafast"],
        reasoningEfforts: ["low", "medium", "high", "xhigh"] },
      { id: "gpt-6-luna", label: "GPT-6-Luna", supportsReasoning: true, supportsFast: false, reasoningEfforts: ["low", "medium", "high"] },
      { id: "@bonsai/ternary-8b", providerId: "bonsai", supportsReasoning: false },
    ],
  }, { codexFastAllowed }),
  backend("claude", {
    models: [
      { id: "opus[200k]", label: "Opus 5.5", supportsReasoning: true, reasoningEfforts: ["low", "medium", "high"],
        defaultContextVariant: !claudeDefaultOneMillion },
      { id: "opus[1m]", label: "Opus 5.5 1M", supportsReasoning: true, reasoningEfforts: ["low", "medium", "high", "max"],
        defaultContextVariant: claudeDefaultOneMillion },
      { id: "haiku", supportsReasoning: false },
    ],
  }, { available: claudeAvailable }),
  backend("acp:grok", { models: [{ id: "grok-5" }] }, { capabilities: { createThread: acpCanStart } as never }),
]);

const recentArbitrary: fc.Arbitrary<ModelSettingsRecent> = fc.record({
  backend: fc.constantFrom("codex", "claude", "acp:grok", "acp:gone"),
  model: fc.option(
    fc.constantFrom("gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna", "@bonsai/ternary-8b", "opus", "opus[200k]", "opus[1m]", "haiku", "grok-5", "retired"),
    { nil: undefined },
  ),
  reasoningEffort: fc.option(fc.constantFrom("low", "medium", "high", "xhigh", "max"), { nil: undefined }),
  serviceTier: fc.option(fc.constantFrom("ultrafast", "priority", "fast", "flex"), { nil: undefined }),
  fastMode: fc.option(fc.boolean(), { nil: undefined }),
}, { requiredKeys: ["backend"] }).map((recent) => Object.fromEntries(
  Object.entries(recent).filter(([, value]) => value !== undefined),
) as ModelSettingsRecent);

/** The effective setting a Recent row stands for in this catalog, or undefined if unstartable. */
function effectiveSetting(
  recent: ModelSettingsRecent,
  backends: BackendSummary[],
  codexFastAllowed?: boolean,
): {
  key: string;
  speed: CodexSpeed;
} | undefined {
  const summary = backends.find((entry) => entry.kind === recent.backend);
  if (!summary?.available || !summary.capabilities.createThread) return undefined;
  const models = summary.launchpadOptions?.models ?? [];
  const model = findOfferedModelOption(models, recent.model);
  if (recent.model && !model) return undefined;
  if (recent.reasoningEffort) {
    if (model?.supportsReasoning === false) return undefined;
    const efforts = model?.reasoningEfforts ?? summary.launchpadOptions?.reasoningEfforts ?? [];
    if (efforts.length > 0 && !efforts.includes(recent.reasoningEffort)) return undefined;
  }
  const wanted: CodexSpeed = summary.kind === "codex" ? selectedCodexSpeed(recent) : "standard";
  const fastAllowed = codexFastAllowed ?? (summary.codexFastAllowed !== false);
  const offered = summary.kind === "codex"
    ? codexSpeedOptions(model, fastAllowed, summary.launchpadOptions?.supportsFastMode ?? false)
    : (["standard"] as CodexSpeed[]);
  const speed: CodexSpeed = offered.includes(wanted) ? wanted : "standard";
  return {
    key: JSON.stringify([summary.kind, model?.id ?? recent.model ?? "", recent.reasoningEffort ?? "", speed]),
    speed,
  };
}

describe("new-thread Recent rows", () => {
  it("are the startable recents, new threads first, each effective setting once, up to the limit", () => {
    fc.assert(fc.property(
      fc.array(recentArbitrary, { maxLength: 10, size: "max" }),
      fc.array(recentArbitrary, { maxLength: 10, size: "max" }),
      backendsArbitrary,
      fc.option(fc.boolean(), { nil: undefined }),
      fc.integer({ min: 1, max: 8 }),
      (composer, todoDispatch, backends, codexFastAllowed, limit) => {
        const rows = newThreadRecents({
          composer,
          todoDispatch,
          backends,
          ...(codexFastAllowed !== undefined ? { codexFastAllowed } : {}),
          limit,
        });
        const expected: ModelSettingsRecent[] = [];
        const seen = new Set<string>();
        for (const recent of [...composer, ...todoDispatch]) {
          if (expected.length >= limit) break;
          const resolved = effectiveSetting(recent, backends, codexFastAllowed);
          if (!resolved || seen.has(resolved.key)) continue;
          seen.add(resolved.key);
          expected.push(recent);
        }
        expect(rows.map((row) => row.recent)).toEqual(expected);
        const visibleKeys = rows.map((row) => JSON.stringify([
          providerPickerValue(row.recent.backend, row.recent.model),
          row.model?.id ?? row.recent.model ?? "",
          row.recent.reasoningEffort ?? "",
          row.speed,
        ]));
        expect(new Set(visibleKeys).size).toBe(visibleKeys.length);
      },
    ), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
  });

  it("claim only a speed the row's model offers", () => {
    fc.assert(fc.property(fc.array(recentArbitrary, { maxLength: 10, size: "max" }), backendsArbitrary, (composer, backends) => {
      for (const row of newThreadRecents({ composer, todoDispatch: [], backends, limit: 10 })) {
        if (row.backend.kind !== "codex") {
          expect(row.speed).toBe("standard");
          continue;
        }
        expect(codexSpeedOptions(row.model, row.backend.codexFastAllowed !== false,
          row.backend.launchpadOptions?.supportsFastMode ?? false)).toContain(row.speed);
      }
    }), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
  });

  it("record speed for Codex starts only, canonically preserving the launchpad's effective speed", () => {
    fc.assert(fc.property(
      fc.constantFrom("codex", "claude", "acp:grok"),
      fc.option(fc.constantFrom("ultrafast", "priority", "fast", "flex"), { nil: undefined }),
      fc.option(fc.boolean(), { nil: undefined }),
      (kind, serviceTier, fastMode) => {
        const launchpad = { backend: kind as never, model: "m", serviceTier, fastMode };
        const recent = newThreadModelSettingsRecent(launchpad);
        if (kind !== "codex") {
          expect(recent).toEqual({ backend: kind, model: "m" });
          return;
        }
        const expectedSpeed = selectedCodexSpeed(launchpad);
        expect(selectedCodexSpeed(recent)).toBe(expectedSpeed);
        expect(recent).toEqual({
          backend: "codex",
          model: "m",
          ...(expectedSpeed === "fast" ? { fastMode: true } : {}),
          ...(expectedSpeed === "ultrafast" ? { serviceTier: "ultrafast" } : {}),
        });
      },
    ), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
  });

  it("mark at most one Recent row selected for any launchpad state", () => {
    fc.assert(fc.property(
      fc.array(recentArbitrary, { minLength: 2, maxLength: 12, size: "max" }),
      fc.array(recentArbitrary, { maxLength: 8, size: "max" }),
      backendsArbitrary,
      recentArbitrary,
      (composer, todoDispatch, backends, launchpad) => {
        const rows = newThreadRecents({ composer, todoDispatch, backends, limit: 10 });
        const activeBackend = backends.find((entry) => entry.kind === launchpad.backend);
        if (!activeBackend) return;
        const modelOptions = activeBackend.launchpadOptions?.models ?? [];
        const activeModel = findOfferedModelOption(modelOptions, launchpad.model);
        const speedOptions = activeBackend.kind === "codex"
          ? codexSpeedOptions(
              activeModel,
              activeBackend.codexFastAllowed !== false,
              activeBackend.launchpadOptions?.supportsFastMode ?? false,
            )
          : ([] as CodexSpeed[]);
        const selected = rows.filter((row) => newThreadRecentMatchesLaunchpad({
          row,
          launchpad,
          providerValue: providerPickerValue(launchpad.backend, launchpad.model),
          backendKind: activeBackend.kind,
          modelOptions,
          speedOptions,
        }));
        expect(selected.length).toBeLessThanOrEqual(1);
      },
    ), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
  });
});

// Pinned counterexamples from MBT against pre-fix code.
describe("new-thread Recent pinned regressions", () => {
  const codexCatalog = (codexFastAllowed = true) => backend("codex", {
    models: [
      { id: "gpt-6.2-astra", label: "GPT-6.2-Astra", supportsReasoning: true, supportsFast: true, serviceTiers: ["priority"],
        reasoningEfforts: ["low", "medium", "high", "xhigh"] },
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", supportsReasoning: true, supportsFast: true, serviceTiers: ["priority", "ultrafast"],
        reasoningEfforts: ["low", "medium", "high", "xhigh"] },
    ],
  }, { codexFastAllowed });

  // Counterexample: fastMode: true alone and serviceTier: "priority" + fastMode: true
  // both run Fast on Codex, so pre-fix dedup showed both rows and checked both.
  it("deduplicates Codex Fast entries encoded with and without serviceTier priority", () => {
    const codex = codexCatalog(true);
    const rows = newThreadRecents({
      composer: [
        { backend: "codex", model: "gpt-6.2-astra", reasoningEffort: "xhigh", fastMode: true },
        { backend: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium", fastMode: true },
        { backend: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium", serviceTier: "priority", fastMode: true },
        { backend: "codex", model: "gpt-6.2-sol", reasoningEffort: "xhigh" },
        { backend: "codex", model: "gpt-6.2-astra", reasoningEffort: "xhigh", serviceTier: "priority", fastMode: true },
      ],
      todoDispatch: [],
      backends: [codex],
    });
    expect(rows.map((row) => [row.model?.id, row.recent.reasoningEffort, row.speed])).toEqual([
      ["gpt-6.2-astra", "xhigh", "fast"],
      ["gpt-6.2-sol", "medium", "fast"],
      ["gpt-6.2-sol", "xhigh", "standard"],
    ]);
    const selected = rows.filter((row) => newThreadRecentMatchesLaunchpad({
      row,
      launchpad: { backend: "codex", model: "gpt-6.2-astra", reasoningEffort: "xhigh", serviceTier: "priority", fastMode: true },
      providerValue: "codex",
      backendKind: "codex",
      modelOptions: codex.launchpadOptions?.models ?? [],
      speedOptions: ["standard", "fast"],
    }));
    expect(selected).toHaveLength(1);
  });

  // Counterexample: a Standard launchpad with a stale serviceTier: "priority" and
  // fastMode: false dropped fastMode: false and kept serviceTier: "priority", turning
  // a Standard start into a Fast recent.
  it("keeps a Standard Codex start Standard even when a stale priority tier is present", () => {
    const recent = newThreadModelSettingsRecent({
      backend: "codex",
      model: "gpt-6.2-sol",
      reasoningEffort: "medium",
      serviceTier: "priority",
      fastMode: false,
    });
    expect(recent).toEqual({ backend: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium" });
    expect(selectedCodexSpeed(recent)).toBe("standard");
  });

  // Counterexample: disabling Fast mode clamps Fast rows to Standard inside resolve(),
  // so pre-fix dedup before resolve() showed two identical Standard rows.
  it("collapses Fast and Standard rows into one Standard row when Fast is disallowed", () => {
    const rows = newThreadRecents({
      composer: [
        { backend: "codex", model: "gpt-6.2-astra", reasoningEffort: "xhigh", fastMode: true },
        { backend: "codex", model: "gpt-6.2-astra", reasoningEffort: "xhigh" },
      ],
      todoDispatch: [],
      backends: [codexCatalog(false)],
    });
    expect(rows.map((row) => [row.model?.id, row.recent.reasoningEffort, row.speed])).toEqual([
      ["gpt-6.2-astra", "xhigh", "standard"],
    ]);
  });

  // Counterexample: enabling Allow Fast mode in Settings passes explicit
  // codexFastAllowed: true before cached backend.codexFastAllowed refreshes;
  // an explicit override must take precedence in both directions.
  it("lets an explicit codexFastAllowed override a stale backend.codexFastAllowed", () => {
    const recents: ModelSettingsRecent[] = [
      { backend: "codex", model: "gpt-6.2-astra", reasoningEffort: "xhigh", fastMode: true },
      { backend: "codex", model: "gpt-6.2-astra", reasoningEffort: "xhigh" },
    ];
    expect(
      newThreadRecents({ composer: recents, todoDispatch: [], backends: [codexCatalog(false)], codexFastAllowed: true })
        .map((row) => [row.model?.id, row.speed]),
    ).toEqual([
      ["gpt-6.2-astra", "fast"],
      ["gpt-6.2-astra", "standard"],
    ]);
    expect(
      newThreadRecents({ composer: recents, todoDispatch: [], backends: [codexCatalog(true)], codexFastAllowed: false })
        .map((row) => [row.model?.id, row.speed]),
    ).toEqual([
      ["gpt-6.2-astra", "standard"],
    ]);
  });

  // Counterexample: a bare Claude id and its Default-window variant resolved to the
  // same catalog row and rendered twice identically.
  it("deduplicates a bare Claude id against its Default-window variant and matches either", () => {
    const claude = backend("claude", {
      models: [
        { id: "opus[200k]", label: "Opus 5.5", supportsReasoning: true, reasoningEfforts: ["low", "high"], defaultContextVariant: false },
        { id: "opus[1m]", label: "Opus 5.5 1M", supportsReasoning: true, reasoningEfforts: ["low", "high", "max"], defaultContextVariant: true },
      ],
    });
    const rows = newThreadRecents({
      composer: [
        { backend: "claude", model: "opus[1m]", reasoningEffort: "high" },
        { backend: "claude", model: "opus", reasoningEffort: "high" },
      ],
      todoDispatch: [],
      backends: [claude],
    });
    expect(rows.map((row) => [row.recent.model, row.model?.id])).toEqual([["opus[1m]", "opus[1m]"]]);
    expect(newThreadRecentMatchesLaunchpad({
      row: rows[0]!,
      launchpad: { backend: "claude", model: "opus", reasoningEffort: "high" },
      providerValue: "claude",
      backendKind: "claude",
      modelOptions: claude.launchpadOptions?.models ?? [],
      speedOptions: [],
    })).toBe(true);
  });

  // Counterexample: a stale speed field on a non-Codex recent caused two identical
  // rows across composer and todo-dispatch scopes.
  it("collapses non-Codex rows that differ only in ignored speed fields", () => {
    const claude = backend("claude", { models: [] });
    const rows = newThreadRecents({
      composer: [{ backend: "claude" }],
      todoDispatch: [{ backend: "claude", fastMode: true }],
      backends: [claude],
    });
    expect(rows).toHaveLength(1);
  });

  // Counterexample: a recent saved with a bare Claude id was dropped once the
  // catalog listed the model only as a 200k / 1M pair.
  it("resolves a bare Claude id to the Default-window row and keeps the id", () => {
    const claude = backend("claude", {
      models: [
        { id: "opus[200k]", supportsReasoning: true, reasoningEfforts: ["low", "high"], defaultContextVariant: true },
        { id: "opus[1m]", supportsReasoning: true, reasoningEfforts: ["low", "high", "max"] },
      ],
    });
    const recent: ModelSettingsRecent = { backend: "claude", model: "opus", reasoningEffort: "high" };
    const rows = newThreadRecents({ composer: [recent], todoDispatch: [], backends: [claude] });
    expect(rows.map((row) => ({ model: row.recent.model, row: row.model?.id }))).toEqual([{ model: "opus", row: "opus[200k]" }]);
    // The 200k Default-window row does not offer max.
    expect(newThreadRecents({ composer: [{ ...recent, reasoningEffort: "max" }], todoDispatch: [], backends: [claude] }))
      .toEqual([]);
  });
});
