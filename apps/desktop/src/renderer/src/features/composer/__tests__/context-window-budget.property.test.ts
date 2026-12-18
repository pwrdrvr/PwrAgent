import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  effectiveAutoCompactionRules,
  measureContextWindowBudget,
  normalizeAutoCompactionRule,
  resolveAutoCompactionThreshold,
  type DesktopAutoCompactionRule,
} from "@pwragent/shared/auto-compaction";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadContextWindowReading } from "@pwragent/shared/thread-context-window";
import { NavigationContextWindows } from "../../../lib/navigation-context-windows";
import type { ThreadContextWindowState } from "../../../lib/useThreadSessionState";
import { applyContextWindowBudget } from "../context-window-budget";

type OwnershipMode = "local" | "remote-ref" | "remote-window";

type Command =
  | {
      kind: "contextUpdate";
      usedTokens: number;
      modelContextWindow: number;
      source?: "session" | "compaction";
    }
  | { kind: "modelChange"; model: string | undefined }
  | { kind: "rulesChange"; savedRules: DesktopAutoCompactionRule[] }
  | { kind: "ownershipChange"; ownership: OwnershipMode }
  | { kind: "check" };

const backendArb: fc.Arbitrary<AppServerBackendKind> = fc.constantFrom(
  "acp:antigravity",
  "codex",
  "claude",
  "acp:gemini",
);

const modelArb: fc.Arbitrary<string | undefined> = fc.constantFrom(
  "gemini-4-neon",
  "gemini-4-neon-high",
  "gemini-3-pro",
  "claude-sonnet-5-5",
  "gpt-5.4",
  undefined,
);

const ruleArb: fc.Arbitrary<DesktopAutoCompactionRule> = fc.record({
  provider: fc.constantFrom("*", "acp:antigravity", "codex", "claude", "acp:gemini"),
  model: fc.constantFrom("*", "gemini-*", "gemini-4-*", "gemini-4-neon", "gpt-*", "claude-*"),
  enabled: fc.boolean(),
  contextWindowTokens: fc.option(fc.integer({ min: 16_384, max: 2_000_000 }), { nil: undefined }),
  compactAtPercent: fc.option(fc.integer({ min: 50, max: 95 }), { nil: undefined }),
}).map((rule) => normalizeAutoCompactionRule(rule)!);

const ownershipArb: fc.Arbitrary<OwnershipMode> = fc.constantFrom(
  "local",
  "remote-ref",
  "remote-window",
);

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant("contextUpdate" as const),
    usedTokens: fc.integer({ min: 0, max: 1_200_000 }),
    modelContextWindow: fc.constantFrom(200_000, 272_000, 512_000, 1_000_000, 1_048_576),
    source: fc.constantFrom(undefined, "session" as const, "compaction" as const),
  }),
  fc.record({
    kind: fc.constant("modelChange" as const),
    model: modelArb,
  }),
  fc.record({
    kind: fc.constant("rulesChange" as const),
    savedRules: fc.array(ruleArb, { maxLength: 6, size: "max" }),
  }),
  fc.record({
    kind: fc.constant("ownershipChange" as const),
    ownership: ownershipArb,
  }),
  fc.constant({ kind: "check" as const }),
);

type Scenario = {
  backend: AppServerBackendKind;
  initialModel: string | undefined;
  initialRules: DesktopAutoCompactionRule[];
  initialOwnership: OwnershipMode;
  commands: Command[];
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  backend: backendArb,
  initialModel: modelArb,
  initialRules: fc.array(ruleArb, { maxLength: 5, size: "max" }),
  initialOwnership: ownershipArb,
  commands: fc.array(commandArb, { minLength: 1, maxLength: 20, size: "max" }),
});

function toSessionState(reading: ThreadContextWindowReading): ThreadContextWindowState {
  const usedPercent = Math.max(0, Math.min(100, (reading.totalTokens / reading.modelContextWindow) * 100));
  const remainingTokens = Math.max(0, reading.modelContextWindow - reading.totalTokens);
  return {
    totalTokens: reading.totalTokens,
    modelContextWindow: reading.modelContextWindow,
    usedPercent,
    remainingTokens,
    remainingPercent: Math.max(0, Math.min(100, (remainingTokens / reading.modelContextWindow) * 100)),
  };
}

function replay(scenario: Scenario): void {
  const threadId = "t-1";
  const threadKey = `${scenario.backend}:${threadId}`;
  const navContextWindows = new NavigationContextWindows();
  let model = scenario.initialModel;
  let savedRules = scenario.initialRules;
  let ownership = scenario.initialOwnership;
  let projected: ThreadContextWindowReading | undefined;

  function check(label: string): void {
    const reading = navContextWindows.read(threadKey, projected);
    if (!reading) return;
    const ownedElsewhere = ownership !== "local";

    const effectiveRules = effectiveAutoCompactionRules(savedRules);

    // Oracle: the owner's auto-compaction monitor threshold (local threads only).
    const monitorThreshold = ownedElsewhere
      ? undefined
      : resolveAutoCompactionThreshold({
          rules: effectiveRules,
          backend: scenario.backend,
          model,
          reportedContextWindow: reading.modelContextWindow,
        });
    const expectedWindow = monitorThreshold?.effectiveContextWindow ?? reading.modelContextWindow;
    const expectedPercent = Math.round(
      Math.max(0, Math.min(100, (reading.totalTokens / expectedWindow) * 100)),
    );
    const expectedCompactAt = monitorThreshold?.compactAtPercent;

    // Surface 1: Composer moon & context budget card.
    const composer = applyContextWindowBudget({
      contextWindow: toSessionState(reading),
      effectiveRules,
      backend: scenario.backend,
      model,
      ownedElsewhere,
    });

    // Surface 2: Sidebar thread hover card.
    const sidebar = measureContextWindowBudget({
      usedTokens: reading.totalTokens,
      reportedContextWindow: reading.modelContextWindow,
      effectiveRules,
      backend: scenario.backend,
      model,
      ownedElsewhere,
    });

    const expected = {
      label,
      effectiveWindow: expectedWindow,
      percent: expectedPercent,
      compactAtPercent: expectedCompactAt,
    };

    expect({
      label,
      effectiveWindow: composer.contextWindow.modelContextWindow,
      percent: Math.round(composer.contextWindow.usedPercent),
      compactAtPercent: composer.budget?.compactAtPercent,
    }).toEqual(expected);

    expect({
      label,
      effectiveWindow: sidebar.effectiveContextWindow,
      percent: Math.round(sidebar.usedPercent),
      compactAtPercent: sidebar.budget?.compactAtPercent,
    }).toEqual(expected);
  }

  for (const [step, cmd] of scenario.commands.entries()) {
    switch (cmd.kind) {
      case "contextUpdate": {
        navContextWindows.observe(
          threadKey,
          scenario.backend,
          {
            method: "thread/contextWindow/updated",
            params: {
              threadId,
              usedTokens: cmd.usedTokens,
              modelContextWindow: cmd.modelContextWindow,
              ...(cmd.source ? { source: cmd.source } : {}),
            },
          },
          projected,
        );
        if (!cmd.source) {
          projected = { totalTokens: cmd.usedTokens, modelContextWindow: cmd.modelContextWindow };
        }
        break;
      }
      case "modelChange":
        model = cmd.model;
        break;
      case "rulesChange":
        savedRules = cmd.savedRules;
        break;
      case "ownershipChange":
        ownership = cmd.ownership;
        break;
      case "check":
        check(`${step}: check`);
        break;
    }
  }
  check("final");
}

describe("cross-surface context window budget reporting", () => {
  it("reports 42% of 512k (not 21% of 1M) for local Antigravity Gemini 4 Neon across composer and sidebar", () => {
    replay({
      backend: "acp:antigravity",
      initialModel: "gemini-4-neon",
      initialRules: [],
      initialOwnership: "local",
      commands: [
        { kind: "contextUpdate", usedTokens: 217_300, modelContextWindow: 1_048_576 },
        { kind: "check" },
      ],
    });
  });

  it("reverts to the raw 1M window on every surface when the built-in Gemini default is disabled", () => {
    replay({
      backend: "acp:antigravity",
      initialModel: "gemini-4-neon",
      initialRules: [{ provider: "acp:antigravity", model: "gemini-*", enabled: false }],
      initialOwnership: "local",
      commands: [
        { kind: "contextUpdate", usedTokens: 217_300, modelContextWindow: 1_048_576 },
        { kind: "check" },
      ],
    });
  });

  it("keeps the reported window for remote-ref and remote-window threads", () => {
    for (const initialOwnership of ["remote-ref", "remote-window"] as const) {
      replay({
        backend: "acp:antigravity",
        initialModel: "gemini-4-neon",
        initialRules: [],
        initialOwnership,
        commands: [
          { kind: "contextUpdate", usedTokens: 217_300, modelContextWindow: 1_048_576 },
          { kind: "check" },
        ],
      });
    }
  });

  it("agrees across monitor, composer, and sidebar over arbitrary event, rule, and ownership sequences", () => {
    fc.assert(fc.property(scenarioArb, replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 50),
    });
  });

  it("avoids per-event rule re-normalization across live context-window bursts", () => {
    const savedRules: DesktopAutoCompactionRule[] = Array.from({ length: 20 }, (_, i) => ({
      provider: i % 2 === 0 ? "codex" : "claude",
      model: `model-${i}-*`,
      enabled: true,
      contextWindowTokens: 256_000,
      compactAtPercent: 80,
    }));
    const effectiveRules = effectiveAutoCompactionRules(savedRules);
    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      for (let i = 0; i < 200; i += 1) {
        const usedTokens = 100_000 + i * 100;
        const composer = applyContextWindowBudget({
          contextWindow: toSessionState({ totalTokens: usedTokens, modelContextWindow: 1_048_576 }),
          effectiveRules,
          backend: "acp:antigravity",
          model: "gemini-4-neon",
        });
        const sidebar = measureContextWindowBudget({
          usedTokens,
          reportedContextWindow: 1_048_576,
          effectiveRules,
          backend: "acp:antigravity",
          model: "gemini-4-neon",
        });
        expect(composer.contextWindow.modelContextWindow).toBe(512_000);
        expect(sidebar.effectiveContextWindow).toBe(512_000);
      }
      // Pre-resolved rules avoid O(E x R) key serialization during event bursts.
      expect(stringifySpy).toHaveBeenCalledTimes(0);

      // Default (empty savedRules) also avoids key serialization on every update.
      for (let i = 0; i < 100; i += 1) {
        const measured = measureContextWindowBudget({
          usedTokens: 217_300 + i,
          reportedContextWindow: 1_048_576,
          savedRules: [],
          backend: "acp:antigravity",
          model: "gemini-4-neon",
        });
        expect(measured.effectiveContextWindow).toBe(512_000);
      }
      expect(stringifySpy).toHaveBeenCalledTimes(0);
    } finally {
      stringifySpy.mockRestore();
    }
  });
});
