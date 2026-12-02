import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { ModelInfo, Query, query } from "@anthropic-ai/claude-agent-sdk";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import { findModelOption } from "@pwragent/shared/model-menu";
import { ClaudeBackend } from "../claude/claude-backend";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import {
  applyClaudeDefaultContextWindow,
  claudeModelOptions,
  expandClaudeContextVariants,
  resolveClaudeWireModel,
  supportsClaude1mContext,
} from "../claude/claude-models";

const model = (value: string, displayName: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({
  value, displayName, description: "Fixture model", ...extra,
});

function createFakeQuery(sessionId: string): {
  queryFn: typeof query;
  launches: Array<{ model: string | undefined; disable1m: string | undefined }>;
  setModels: Array<string | undefined>;
} {
  const launches: Array<{ model: string | undefined; disable1m: string | undefined }> = [];
  const setModels: Array<string | undefined> = [];
  const queryFn = vi.fn(({ prompt, options }: Parameters<typeof query>[0]) => {
    launches.push({
      model: options?.model,
      disable1m: options?.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT,
    });
    const setModel = vi.fn(async (next?: string) => { setModels.push(next); });
    async function* stream() {
      if (typeof prompt === "string") return;
      for await (const message of prompt) {
        yield {
          type: "system", subtype: "init", session_id: sessionId,
          model: options?.model ?? "claude-opus-5-5", tools: [], mcp_servers: [],
          permissionMode: "default", cwd: options?.cwd ?? "/tmp",
        };
        yield {
          type: "result", subtype: "success", is_error: false, result: "ok",
          session_id: sessionId, duration_ms: 1, duration_api_ms: 1, num_turns: 1,
          total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 },
          uuid: (message as { uuid?: string }).uuid,
        };
        yield {
          type: "system", subtype: "session_state_changed", state: "idle", session_id: sessionId,
        };
      }
    }
    const iterator = stream();
    return Object.assign(iterator, {
      setModel,
      initializationResult: vi.fn(async () => ({ mcp_servers_applied: true })),
      applyFlagSettings: vi.fn(async () => {}),
      setPermissionMode: vi.fn(async () => {}),
      setMcpServers: vi.fn(async () => ({})),
      supportedModels: vi.fn(async () => []),
      getContextUsage: vi.fn(async () => ({ totalTokens: 10, maxTokens: 200_000 })),
      close: vi.fn(() => { void iterator.return?.(); }),
      interrupt: vi.fn(async () => {}),
    }) as unknown as Query;
  }) as unknown as typeof query;
  return { queryFn, launches, setModels };
}

type BackendCmd =
  | { kind: "discover" }
  | { kind: "setDefaultWindow"; window: "1m" | "standard" }
  | { kind: "turn"; model: string | undefined };

const TURN_MODELS = [
  undefined,
  "default",
  "opus",
  "opus[1m]",
  "claude-opus-5-5",
  "claude-opus-5-5[1m]",
  "claude-opus-5-5[1M]",
  "claude-opus-5-5[200k]",
  "opus[200k]",
  "claude-sonnet-4-6",
  "claude-sonnet-4-6[200k]",
  "claude-sonnet-4-6[1m]",
  "claude-sonnet-4-6[1M]",
  "custom-gateway-route",
] as const;

const backendCommand: fc.Arbitrary<BackendCmd> = fc.oneof(
  fc.constant({ kind: "discover" as const }),
  fc.record({ kind: fc.constant("setDefaultWindow" as const), window: fc.constantFrom("1m" as const, "standard" as const) }),
  fc.record({ kind: fc.constant("turn" as const), model: fc.constantFrom(...TURN_MODELS) }),
);

const RAW_GATEWAY_CATALOG: ModelInfo[] = [
  model("default", "Default", { resolvedModel: "claude-opus-4-7" }),
  model("opus", "Opus", { resolvedModel: "claude-opus-4-7" }),
  model("claude-opus-5-5", "Opus 5.5"),
  model("claude-sonnet-4-6", "Sonnet 4.6"),
  model("claude-sonnet-4-6[1m]", "Sonnet 4.6 (1M context)"),
  model("custom-gateway-route", "Custom Gateway Route"),
];

async function replayBackend(commands: BackendCmd[]): Promise<{ discoverCalls: number }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-1m-mbt-"));
  let defaultWindow: "1m" | "standard" = "1m";
  const fake = createFakeQuery("sess-mbt-1");
  const discoverModels = vi.fn(async (params: Parameters<NonNullable<ConstructorParameters<typeof ClaudeBackend>[0]["discoverModels"]>>[0]) => {
    // Invariant: discovery never disables 1M context in Claude Code's env.
    expect(params.env.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBeUndefined();
    params.onRawCatalog?.(RAW_GATEWAY_CATALOG);
    return claudeModelOptions(RAW_GATEWAY_CATALOG, {
      source: "discovery",
      gatewayPresentation: "grouped",
      defaultContextWindow: params.defaultContextWindow,
    });
  });

  const completedTurns: Array<() => void> = [];
  let completedCount = 0;
  const waitForTurn = async (target: number) => {
    while (completedCount < target) {
      await new Promise<void>((resolve) => { completedTurns.push(resolve); });
    }
  };

  const backend = new ClaudeBackend({
    store: new ClaudeSessionStore(root),
    query: fake.queryFn,
    getSessionInfo: vi.fn().mockResolvedValue(undefined),
    emit: async (event) => {
      if (event.notification.method === "turn/completed") {
        completedCount += 1;
        while (completedTurns.length > 0) completedTurns.shift()!();
      }
    },
    request: async () => ({}),
    cancelRequest: async () => {},
    resolveEnv: async () => ({ PATH: "/fixture" }),
    readContextWindow: () => defaultWindow,
    discoverModels,
    inspectInstallation: async () => ({
      executable: "/fixture/claude",
      version: "2.1.330",
      authStatus: "signed-in",
      authMethod: "gateway",
      gatewayUrl: "https://gateway.example.test",
    }),
  });

  let activeWindow: "1m" | "standard" | undefined;
  let activeWireModel: string | undefined;
  let activeSelectedModel: string | undefined;
  let rawCatalogReceived = false;
  let discoversAfterFirst = 0;

  try {
    const { threadId } = await backend.startThread({ cwd: root, executionMode: "default" });
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "discover") {
        await backend.discover();
        rawCatalogReceived = true;
      } else if (cmd.kind === "setDefaultWindow") {
        const alreadyVerified = rawCatalogReceived || discoverModels.mock.calls.length > 0;
        const before = discoverModels.mock.calls.length;
        defaultWindow = cmd.window;
        await backend.contextWindowChanged();
        if (alreadyVerified) {
          discoversAfterFirst += discoverModels.mock.calls.length - before;
          const currentIds = (backend.summary().launchpadOptions?.models ?? [])
            .filter((entry) => entry.current)
            .map((entry) => entry.id);
          expect({ step, defaultWindow, currentIds }).toEqual({
            step,
            defaultWindow,
            currentIds: [defaultWindow === "1m" ? "opus[1m]" : "opus[200k]"],
          });
        }
      } else {
        const launchesBefore = fake.launches.length;
        const setModelsBefore = fake.setModels.length;
        const hasCatalogBeforeTurn = rawCatalogReceived || discoverModels.mock.calls.length > 0;
        const nextCompleted = completedCount + 1;
        await backend.startTurn({
          threadId,
          input: [{ type: "text", text: `turn ${step}` }],
          model: cmd.model,
        });
        await waitForTurn(nextCompleted);
        if (discoverModels.mock.calls.length > 0) rawCatalogReceived = true;

        // Oracle: startTurn receives a per-turn model override (or falls back to session.thread.model, here undefined).
        // `[1m]` and `[200k]` choose a window; every other id, a bare model
        // saved before the picker offered both windows included, runs the
        // Default context window.
        const selected = cmd.model;
        const expectedWindow: "1m" | "standard" = !selected
          ? defaultWindow
          : /\[1m\]$/i.test(selected)
            ? "1m"
            : /\[200k\]$/i.test(selected)
              ? "standard"
              : defaultWindow;
        const expectedDisable1m = expectedWindow === "standard" ? "1" : undefined;
        const expectedWireModel = !selected
          ? undefined
          : /^claude-opus-5-5\[1m\]$/i.test(selected)
            ? "claude-opus-5-5"
            : /^claude-sonnet-4-6\[1m\]$/i.test(selected)
              ? "claude-sonnet-4-6[1m]"
              : /^opus\[1m\]$/i.test(selected)
                ? (hasCatalogBeforeTurn ? "opus" : "opus[1m]")
                : selected.replace(/\[200k\]$/i, "");

        const relaunched = fake.launches.length > launchesBefore;
        if (relaunched) {
          const launch = fake.launches.at(-1)!;
          expect({ step, cmd, disable1m: launch.disable1m, wire: launch.model }).toEqual({
            step, cmd, disable1m: expectedDisable1m, wire: expectedWireModel,
          });
        } else {
          // A reused live process must never run with the wrong context window.
          expect({ step, cmd, activeWindow, expectedWindow }).toEqual({
            step, cmd, activeWindow: expectedWindow, expectedWindow,
          });
          if (expectedWireModel !== activeWireModel && selected !== activeSelectedModel) {
            expect(fake.setModels.length).toBe(setModelsBefore + 1);
            expect(fake.setModels.at(-1)).toBe(expectedWireModel);
          }
        }
        activeWindow = expectedWindow;
        activeWireModel = expectedWireModel;
        activeSelectedModel = selected;
      }
    }
    // Scaling invariant: toggling Default context window after initial gateway discovery
    // must not re-run gateway model discovery (0 extra spawns / 0 billed probes).
    expect(discoversAfterFirst).toBe(0);
    return { discoverCalls: discoverModels.mock.calls.length };
  } finally {
    await backend.close();
    await rm(root, { recursive: true, force: true });
  }
}

describe("Claude 1M context MBT and scaling invariants", () => {
  // Pinned shrunk counterexample (MBT): toggling Default context window after
  // gateway discovery previously re-ran discoverModels() (spawning the CLI and
  // issuing billed gateway probes) instead of re-projecting locally.
  it("pinned: toggling Default context window after discovery performs 0 extra gateway probes", async () => {
    const result = await replayBackend([
      { kind: "discover" },
      { kind: "setDefaultWindow", window: "standard" },
      { kind: "setDefaultWindow", window: "1m" },
      { kind: "setDefaultWindow", window: "standard" },
    ]);
    expect(result.discoverCalls).toBe(1);
  });

  // Pinned shrunk counterexamples (MBT): duplicate IDs and already-1M-labeled
  // gateway rows previously caused duplicate picker IDs or "Model 0 1M 1M".
  it("pinned: deduplicates duplicate gateway IDs and avoids double-1M labels", () => {
    const dupes = claudeModelOptions([
      model("claude-opus-5-5", "Opus 5.5"),
      model("claude-opus-5-5", "Opus 5.5"),
    ]);
    expect(dupes.map((o) => o.id)).toEqual(["claude-opus-5-5[200k]", "claude-opus-5-5[1m]"]);

    const preLabeled = claudeModelOptions([
      model("claude-opus-5-5", "Model 0 1M"),
    ]);
    expect(preLabeled.map((o) => ({ id: o.id, label: o.label }))).toEqual([
      { id: "claude-opus-5-5", label: "Model 0 1M" },
    ]);
  });

  it("never duplicates already-1M-labeled gateway rows or drops case-colliding entries", () => {
    fc.assert(fc.property(
      fc.array(fc.record({
        id: fc.constantFrom("claude-opus-5-5", "claude-sonnet-4-6", "custom-1m", "opus"),
        suffix: fc.constantFrom("", "[1m]", "[1M]"),
        labelSuffix: fc.constantFrom("", " (1M context)", " 1M"),
      }), { minLength: 1, maxLength: 10 }),
      (specs) => {
        const catalog = specs.map(({ id, suffix, labelSuffix }, index) =>
          model(`${id}${suffix}`, `${id === "custom-1m" ? "Opus 5.5" : `Model ${index}`}${labelSuffix}`),
        );
        const options = claudeModelOptions(catalog);
        // Every emitted option has a unique lowercase id and never double-labels "1M 1M".
        const ids = options.map((o) => o.id.toLowerCase());
        expect(new Set(ids).size).toBe(ids.length);
        for (const option of options) {
          expect(option.label).not.toMatch(/1M\s+1M/i);
          expect(option.label).not.toMatch(/\(1M context\)\s+1M/i);
        }
      },
    ), { numRuns: Number(process.env.MBT_RUNS ?? 25) });
  });

  it("matches the live session context-window oracle and avoids redundant gateway discovery", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(backendCommand, { minLength: 1, maxLength: 12, size: "max" }),
        async (commands) => { await replayBackend(commands); },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 5) },
    );
  });

  it("normalizes uppercase [1M] suffixes and resolves bare aliases consistently before discovery", () => {
    expect(resolveClaudeWireModel("claude-sonnet-4-6[1M]")).toEqual({
      wireModel: "claude-sonnet-4-6[1m]",
      contextWindow: "1m",
    });
    expect(resolveClaudeWireModel("claude-opus-5-5[1M]")).toEqual({
      wireModel: "claude-opus-5-5",
      contextWindow: "1m",
    });
    // Non-native 1M models (Sonnet 4.6, Opus 4.6) must keep `[1m]` on the wire
    // even when gateway validation only recorded the base ID in the SDK catalog.
    const gatewayValidated = new Map<string, string | undefined>([
      ["claude-sonnet-4-6", undefined],
      ["claude-opus-4-6", undefined],
      ["claude-opus-5-5", undefined],
      ["opus", "claude-opus-4-7"],
    ]);
    expect(resolveClaudeWireModel("claude-sonnet-4-6[1m]", { sdkCatalogResolutions: gatewayValidated })).toEqual({
      wireModel: "claude-sonnet-4-6[1m]",
      contextWindow: "1m",
    });
    expect(resolveClaudeWireModel("claude-opus-4-6[1m]", { sdkCatalogResolutions: gatewayValidated })).toEqual({
      wireModel: "claude-opus-4-6[1m]",
      contextWindow: "1m",
    });
    expect(resolveClaudeWireModel("claude-opus-5-5[1m]", { sdkCatalogResolutions: gatewayValidated })).toEqual({
      wireModel: "claude-opus-5-5",
      contextWindow: "1m",
    });
    expect(resolveClaudeWireModel("opus[1m]", { sdkCatalogResolutions: gatewayValidated })).toEqual({
      wireModel: "opus",
      contextWindow: "1m",
    });
    expect(resolveClaudeWireModel("opus[1m]", {
      sdkCatalogResolutions: new Map([["opus", "claude-opus-4-6"]]),
    })).toEqual({
      wireModel: "opus[1m]",
      contextWindow: "1m",
    });
    // A bare id inherits defaultContextWindow; only `[200k]` chooses 200k.
    expect(resolveClaudeWireModel("opus", { defaultContextWindow: "1m" })).toEqual({
      wireModel: "opus",
      contextWindow: "1m",
    });
    expect(resolveClaudeWireModel("opus[200k]", { defaultContextWindow: "1m" })).toEqual({
      wireModel: "opus",
      contextWindow: "standard",
    });
    expect(resolveClaudeWireModel("claude-sonnet-4-6[200K]", { defaultContextWindow: "1m" })).toEqual({
      wireModel: "claude-sonnet-4-6",
      contextWindow: "standard",
    });
    expect(supportsClaude1mContext(model("custom-1m", "Opus 5.5 (1M context)"))).toBe(false);
    expect(expandClaudeContextVariants([model("custom-1m", "Opus 5.5 (1M context)")]).length).toBe(1);
  });

  it("keeps a current default row when SDK standard and [1m] rows differ by [1m] in resolvedModel", () => {
    for (const defaultResolved of ["claude-sonnet-4-6", "claude-sonnet-4-6[1m]"]) {
      const catalog = [
        model("default", "Default", { resolvedModel: defaultResolved }),
        model("sonnet", "Sonnet 4.6", { resolvedModel: "claude-sonnet-4-6" }),
        model("sonnet[1m]", "Sonnet 4.6 (1M context)", { resolvedModel: "claude-sonnet-4-6[1m]" }),
      ];
      const oneMillionDefault = claudeModelOptions(catalog, { source: "discovery", defaultContextWindow: "1m" });
      expect(oneMillionDefault.filter((o) => o.current).map((o) => o.id)).toEqual(["sonnet[1m]"]);
      const standardDefault = claudeModelOptions(catalog, { source: "discovery", defaultContextWindow: "standard" });
      expect(standardDefault.filter((o) => o.current).map((o) => o.id)).toEqual(["sonnet[200k]"]);
      expect(applyClaudeDefaultContextWindow(oneMillionDefault, "standard").filter((o) => o.current).map((o) => o.id))
        .toEqual(["sonnet[200k]"]);
      expect(applyClaudeDefaultContextWindow(standardDefault, "1m").filter((o) => o.current).map((o) => o.id))
        .toEqual(["sonnet[1m]"]);
    }
  });

  it("scales with O(1) discovery probes across repeated default-window toggles (n, 4n, 16n) and linear catalog expansion", async () => {
    for (const toggles of [1, 4, 16]) {
      const commands: BackendCmd[] = [
        { kind: "discover" },
        ...Array.from({ length: toggles }, (_, i): BackendCmd => ({
          kind: "setDefaultWindow",
          window: i % 2 === 0 ? "standard" : "1m",
        })),
      ];
      const { discoverCalls } = await replayBackend(commands);
      expect(discoverCalls).toBe(1);
    }
    for (const n of [50, 200, 400]) {
      const catalog: ModelInfo[] = Array.from({ length: n }, (_, i) =>
        model(`claude-opus-${5 + Math.floor(i / 10)}-${i % 10}`, `Opus ${5 + Math.floor(i / 10)}.${i % 10}`),
      );
      const options: BackendModelOption[] = claudeModelOptions(catalog, { source: "discovery", gatewayPresentation: "grouped" });
      expect(options.length).toBe(2 * n);
    }
  });

  // Pinned counterexample (#4925 regression): a thread saved as bare
  // `claude-opus-5-5` before the picker offered 200k and 1M ran 1M under the
  // default Default context window. Once the catalog paired it with
  // `claude-opus-5-5[1m]`, the same saved id resolved to 200k.
  it("pinned: a saved bare id keeps the Default context window after pairing", () => {
    const options = claudeModelOptions([model("claude-opus-5-5", "Opus 5.5")], {
      source: "discovery", defaultContextWindow: "1m",
    });
    expect(options.map((o) => o.id)).toEqual(["claude-opus-5-5[200k]", "claude-opus-5-5[1m]"]);
    expect(resolveClaudeWireModel("claude-opus-5-5", { defaultContextWindow: "1m" })).toEqual({
      wireModel: "claude-opus-5-5", contextWindow: "1m",
    });
    expect(findModelOption(options, "claude-opus-5-5")?.id).toBe("claude-opus-5-5[1m]");
  });

  // Differential oracle: the picker row a saved id selects and the backend's
  // resolution of that id must run the same window, and a bare id must run
  // the Default context window, whatever the catalog shape and setting.
  it("the row a saved id selects runs the window the backend runs for that id", () => {
    const ids = ["claude-opus-5-5", "claude-sonnet-4-6", "opus", "claude-haiku-4-5", "custom-route"];
    fc.assert(fc.property(
      fc.subarray(ids, { minLength: 1 }),
      fc.subarray(["claude-sonnet-4-6", "opus"]),
      fc.constantFrom("1m" as const, "standard" as const),
      fc.constantFrom("1m" as const, "standard" as const),
      fc.boolean(),
      fc.constantFrom("", "[1m]", "[200k]"),
      (present, sdk1m, discoveredUnder, defaultContextWindow, sdkOrder, savedSuffix) => {
        const catalog = present.flatMap((id) => [
          model(id, id === "opus" ? "Opus" : id, id === "opus" ? { resolvedModel: "claude-opus-4-7" } : {}),
          ...(sdk1m.includes(id) ? [model(`${id}[1m]`, `${id} (1M context)`)] : []),
        ]);
        const discovered = claudeModelOptions(catalog, {
          source: "discovery",
          defaultContextWindow: discoveredUnder,
          ...(sdkOrder ? { gatewayPresentation: "sdk-order" as const } : {}),
        });
        const options = applyClaudeDefaultContextWindow(discovered, defaultContextWindow);
        for (const id of present) {
          const saved = `${id}${savedSuffix}`;
          const backend = resolveClaudeWireModel(saved, { defaultContextWindow });
          if (savedSuffix === "") expect(backend.contextWindow).toBe(defaultContextWindow);
          const row = findModelOption(options, saved);
          if (!row || row.id.toLowerCase().replace(/\[(?:1m|200k)\]$/, "") !== id) continue;
          const paired = options.filter((o) => o.id.replace(/\[(?:1m|200k)\]$/, "") === id).length === 2;
          if (!paired) continue;
          expect({ saved, row: row.id, window: resolveClaudeWireModel(row.id, { defaultContextWindow }).contextWindow })
            .toEqual({ saved, row: row.id, window: backend.contextWindow });
        }
      },
    ), { numRuns: Number(process.env.MBT_RUNS ?? 50) });
  });
});
