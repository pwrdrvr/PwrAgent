import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { ModelInfo, Query, query } from "@anthropic-ai/claude-agent-sdk";
import {
  claudeBootstrapLogLines,
  claudeBootstrapOutcome,
  claudeModelOptions,
  discoverClaudeModels,
  expandClaudeContextVariants,
  isNativeClaude1mModel,
  resolveClaudeWireModel,
  supportsClaude1mContext,
} from "../claude/claude-models";

const catalogLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock("../log", () => ({ getMainLogger: () => catalogLog }));

const model = (value: string, displayName: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({
  value, displayName, description: "Fixture model", ...extra,
});

/*
 * Claude Code 2.1.330's own debug lines, as a promptless metadata session
 * logs them (the first block was captured from the bundled CLI; the gateway
 * lines are the CLI's strings for a gateway sign-in).
 */
const FIRST_PARTY_LOG = [
  "2026-11-30T21:12:29.941Z [DEBUG] [Bootstrap] Fetching",
  "2026-11-30T21:12:29.954Z [DEBUG] [gatewayDiscovery] skipped: ANTHROPIC_BASE_URL is unset",
  "2026-11-30T21:12:30.206Z [DEBUG] [Bootstrap] Fetch ok",
  "2026-11-30T21:12:30.207Z [DEBUG] [Bootstrap] Cache updated, persisting to disk",
].join("\n");
const GATEWAY_LOG = [
  "2026-11-30T21:12:29.941Z [DEBUG] [Bootstrap] Gateway /v1/models → 14 custom options",
  "2026-11-30T21:12:29.950Z [DEBUG] [Bootstrap] Cache updated, persisting to disk",
].join("\n");
const GATEWAY_OFF_LOG = "2026-11-30T21:12:29.941Z [DEBUG] [Bootstrap] Skipped gateway /v1/models (CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY not set)";

describe("Claude Code's start-up model fetch", () => {
  it.each([
    ["a claude.ai bootstrap that stored a new list", FIRST_PARTY_LOG, "changed"],
    ["a gateway /v1/models that stored a new list", GATEWAY_LOG, "changed"],
    ["a gateway list that did not change", "[Bootstrap] Gateway /v1/models → 14 custom options\n[Bootstrap] Cache unchanged, skipping write", "unchanged"],
    ["a gateway with discovery off", GATEWAY_OFF_LOG, "skipped"],
    ["a gateway that refused the list", "[Bootstrap] Gateway /v1/models fetch failed: 401", "failed"],
    ["a gateway answer of the wrong shape", "[Bootstrap] Gateway /v1/models failed validation: data: Required", "failed"],
    ["a fetch still in flight", "[Bootstrap] Fetching", "pending"],
    ["a CLI that logs no bootstrap", "[DEBUG] something else", "none"],
    ["a base-URL gateway's own discovery cache", "[gatewayDiscovery] cached 9 models", "changed"],
  ] as const)("reads %s", (_name, log, outcome) => {
    expect(claudeBootstrapOutcome(log)).toBe(outcome);
  });

  it("keeps the CLI's own lines for the log, without timestamps", () => {
    expect(claudeBootstrapLogLines(GATEWAY_LOG)).toEqual([
      "[Bootstrap] Gateway /v1/models → 14 custom options",
      "[Bootstrap] Cache updated, persisting to disk",
    ]);
  });
});

describe("Claude model discovery under a gateway sign-in", () => {
  /** A session whose CLI stores the gateway's list a moment after initialize. */
  function gatewaySession(log: string, initial: ModelInfo[], fresh: ModelInfo[]) {
    let override: Parameters<Query["applyFlagSettings"]>[0]["modelPicker"];
    const applyFlagSettings = vi.fn(async ({ modelPicker }: Parameters<Query["applyFlagSettings"]>[0]) => {
      override = modelPicker;
    });
    const reinitialize = vi.fn(async () => ({
      models: override?.options.map(({ model: id, label }) => model(id, label ?? id)) ?? fresh,
    }));
    const run = vi.fn((args: Parameters<typeof query>[0]) => {
      const debugFile = args.options!.debugFile!;
      setTimeout(() => { void writeFile(debugFile, log); }, 20);
      return { supportedModels: async () => initial, reinitialize, applyFlagSettings, close: vi.fn() } as unknown as Query;
    });
    return { run, reinitialize };
  }
  const builtIn = [model("opus", "Opus", { resolvedModel: "claude-opus-4-7" }), model("sonnet", "Sonnet", { resolvedModel: "claude-sonnet-4-6" })];
  const fromGateway = [
    ...builtIn,
    model("claude-opus-5-5", "claude-opus-5-5"),
    model("claude-sonnet-5-5", "claude-sonnet-5-5"),
  ];
  const wait = { limitMs: 2_000, quietMs: 500, pollMs: 10 };

  // The gateway decides which wire IDs run. The interactive CLI removes known
  // IDs from its initial picker but reports the selected row after setModel.
  it.each([true, false])("shows the newest runnable version of each family when bootstrap drops known IDs (Opus 5.5 served: %s)", async (servesNewest) => {
    catalogLog.info.mockClear();
    const initial = [
      model("default", "Default", { resolvedModel: "claude-opus-4-7" }),
      builtIn[0],
      model("claude-fable-5-1", "Claude Fable 5.1"),
      model("claude-fable-5-2", "Claude Fable 5.2"),
      model("claude-sonnet-5-5", "Sonnet 5.5"),
      model("haiku", "Haiku", { resolvedModel: "claude-haiku-4-5-20251001" }),
    ];
    const available = new Set(["claude-opus-4-8", "claude-opus-5", "claude-haiku-5-5"]);
    if (servesNewest) available.add("claude-opus-5-5");
    let current: string | undefined;
    let override: Parameters<Query["applyFlagSettings"]>[0]["modelPicker"];
    const initialCatalog = vi.fn();
    const setModel = vi.fn(async (id: string) => {
      // Adding candidates to modelPicker first can bypass server validation.
      expect(override?.options.some((option) => option.model === id)).toBe(false);
      if (!available.has(id)) throw new Error("Model not found");
      current = id;
    });
    const options = await discoverClaudeModels({
      executable: "/fixture/claude",
      env: { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1", CLAUDE_CONFIG_DIR: "/fixture/claude-config" },
      onInitialGatewayModels: initialCatalog,
      query: ({ options }) => ({
        accountInfo: async () => ({ apiProvider: "gateway" }),
        supportedModels: async () => {
          await writeFile(options!.debugFile!, GATEWAY_LOG);
          return initial;
        },
        applyFlagSettings: async (settings: Parameters<Query["applyFlagSettings"]>[0]) => { override = settings.modelPicker; },
        reinitialize: async () => ({
          models: override ? [
            ...override.options.map(({ model: id, label }) => model(id, label ?? id)),
            ...(current ? [model(current, current, { supportsEffort: true, supportedEffortLevels: ["high"] })] : []),
          ] : initial,
        }),
        setModel, close: vi.fn(),
      } as unknown as Query),
      bootstrapWait: { ...wait, quietMs: 0 }, context: { authMethod: "gateway", gatewayUrl: "https://gateway.example.test/api" },
    });
    expect(options.filter((row) => !row.other).map((row) => row.label)).toEqual([
      servesNewest ? "Opus 5.5" : "Opus 5", servesNewest ? "Opus 5.5 1M" : "Opus 5 1M",
      "Fable 5.2", "Fable 5.2 1M", "Sonnet 5.5", "Sonnet 5.5 1M", "Haiku 5.5",
    ]);
    expect(options[0]).toMatchObject({ id: servesNewest ? "claude-opus-5-5[200k]" : "claude-opus-5[200k]", reasoningEfforts: ["default", "high"] });
    expect(options.filter((row) => row.other).map((row) => row.label).sort()).toEqual([
      "Opus 4.7", "Opus 4.7 1M", "Opus 4.8", "Opus 4.8 1M",
      ...(servesNewest ? ["Opus 5", "Opus 5 1M"] : []), "Fable 5.1", "Fable 5.1 1M", "Haiku 4.5",
    ].sort());
    expect(setModel.mock.calls.flat()).not.toContain("claude-sonnet-5-5");
    if (!servesNewest) {
      expect(catalogLog.info).toHaveBeenCalledWith("Claude gateway primary Opus diagnostic", expect.objectContaining({
        sdkProvider: "gateway", presentationReason: "automatic",
        configuredGatewayUrl: "https://gateway.example.test/api", observedModelsRoute: "/v1/models",
        expectedValidationRequest: "POST /v1/messages",
        primary: ["Opus 5", "Opus 5 1M", "Fable 5.2", "Fable 5.2 1M", "Sonnet 5.5", "Sonnet 5.5 1M", "Haiku 5.5"],
      }));
      expect(catalogLog.info).toHaveBeenCalledWith("Claude gateway model switch results", expect.objectContaining({
        checks: expect.arrayContaining([expect.objectContaining({ id: "claude-opus-5-5", result: "setModel rejected", detail: "Model not found" })]),
      }));
      expect(catalogLog.info).toHaveBeenCalledWith("Claude gateway diagnostic rows", expect.objectContaining({
        stage: "supportedModels", rows: expect.arrayContaining([{ id: "opus", name: "Opus", resolved: "claude-opus-4-7" }]),
      }));
    } else {
      expect(catalogLog.info).not.toHaveBeenCalledWith("Claude gateway primary Opus diagnostic", expect.anything());
    }
    expect(initialCatalog).toHaveBeenCalledTimes(1);
    expect(initialCatalog.mock.invocationCallOrder[0]).toBeLessThan(setModel.mock.invocationCallOrder[0]);
  });

  it.each([
    ["gateway", "Opus 5.4", true], ["gateway", "Opus 5.5", false],
    ["gateway", "Claude Opus 5.10", false], ["gateway", "Opus 6", false], ["claude-account", "Opus 4.7", false],
  ] as const)("logs missing primary Opus for %s with %s: %s", async (authMethod, label, expected) => {
    catalogLog.info.mockClear();
    await discoverClaudeModels({
      executable: "/fixture/claude", env: {}, context: { authMethod },
      query: () => ({ supportedModels: async () => [model("opus", label)], close: vi.fn() } as unknown as Query),
    });
    expect(catalogLog.info.mock.calls.some(([message]) => message === "Claude gateway primary Opus diagnostic")).toBe(expected);
  });

  it.each([
    ["claude-opus-5-5", undefined, "Company reasoning", false],
    ["claude-opus-4-7", undefined, "Opus 5.5", true],
    ["opus", "claude-opus-5-10[1m]", "Company reasoning", false],
    ["opus", "claude-opus-4-7", "Opus 5.5", true],
    ["claude-sonnet-5-5", undefined, "Opus 5.5", true],
  ] as const)("uses primary ID %s and resolution %s before the curated label %s", async (id, resolvedModel, label, expected) => {
    catalogLog.info.mockClear();
    await discoverClaudeModels({
      executable: "/fixture/claude", env: {}, context: { authMethod: "gateway" },
      query: () => ({ supportedModels: async () => [model(id, label, { resolvedModel })], close: vi.fn() } as unknown as Query),
    });
    expect(catalogLog.info.mock.calls.some(([message]) => message === "Claude gateway primary Opus diagnostic")).toBe(expected);
  });

  it.each(["dated only", "both IDs", "reported dated ID"] as const)("keeps one runnable wire ID for a release with %s", async (mode) => {
    const alias = "claude-sonnet-4-5";
    const dated = "claude-sonnet-4-5-20250929";
    const catalog = mode === "reported dated ID" ? [...builtIn, model(dated, "Sonnet 4.5")] : builtIn;
    let selected: string | undefined;
    let override: ModelInfo[] | undefined;
    const setModel = vi.fn(async (id: string) => {
      if (id !== dated && !(mode === "both IDs" && id === alias)) throw new Error("model not served");
      selected = id;
    });
    const picker = await discoverClaudeModels({
      executable: "/fixture/claude", context: { authMethod: "gateway" },
      env: { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1", CLAUDE_CONFIG_DIR: "/fixture/claude-config" },
      query: ({ options }) => ({
        supportedModels: async () => { await writeFile(options!.debugFile!, GATEWAY_LOG); return catalog; },
        applyFlagSettings: async ({ modelPicker }: Parameters<Query["applyFlagSettings"]>[0]) => {
          override = modelPicker?.options.map(({ model: id, label }) => model(id, label ?? id));
        },
        reinitialize: async () => ({ models: selected ? [model(selected, selected)] : override ?? catalog }),
        setModel, close: vi.fn(),
      } as unknown as Query),
    });
    expect(picker.filter((row) => row.label === "Sonnet 4.5").map((row) => row.id)).toEqual([mode === "both IDs" ? alias : dated]);
    expect(setModel.mock.calls.flat().filter((id) => id === alias || id === dated))
      .toEqual(mode === "dated only" ? [alias, dated] : mode === "both IDs" ? [alias] : []);
  });

  // The CLI serves a release before the bundled Messages SDK's Model union names it.
  it("offers a gateway release newer than the Messages SDK names", async () => {
    let selected: string | undefined;
    let override: ModelInfo[] | undefined;
    const setModel = vi.fn(async (id: string) => {
      if (id !== "claude-opus-5-6") throw new Error("model not served");
      selected = id;
    });
    const picker = await discoverClaudeModels({
      executable: "/fixture/claude", context: { authMethod: "gateway" },
      env: { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1", CLAUDE_CONFIG_DIR: "/fixture/claude-config" },
      query: ({ options }) => ({
        supportedModels: async () => { await writeFile(options!.debugFile!, GATEWAY_LOG); return builtIn; },
        applyFlagSettings: async ({ modelPicker }: Parameters<Query["applyFlagSettings"]>[0]) => {
          override = modelPicker?.options.map(({ model: id, label }) => model(id, label ?? id));
        },
        reinitialize: async () => ({ models: selected ? [model(selected, selected)] : override ?? builtIn }),
        setModel, close: vi.fn(),
      } as unknown as Query),
    });
    expect(setModel.mock.calls[0]).toEqual(["claude-opus-5-6"]);
    expect(picker.filter((row) => !row.other).map((row) => row.id).slice(0, 2))
      .toEqual(["claude-opus-5-6[200k]", "claude-opus-5-6[1m]"]);
  });

  // Oracle: public releases the bundled Claude Code 2.1.354 serves, written
  // independently of the code's table. The bootstrap drops each of them, so
  // discovery must try every one the catalog does not already represent.
  const SERVED_RELEASES = [
    "claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5",
    "claude-opus-5", "claude-opus-4-8", "claude-sonnet-5", "claude-haiku-4-5",
  ];
  it("tries every served release that the gateway catalog lacks", async () => {
    await fc.assert(fc.asyncProperty(fc.subarray(SERVED_RELEASES), async (listed) => {
      const setModel = vi.fn(async (id: string) => { throw new Error(`${id} not served`); });
      const catalog = [...builtIn, ...listed.map((id) => model(id, id))];
      let override: ModelInfo[] | undefined;
      await discoverClaudeModels({
        executable: "/fixture/claude", context: { authMethod: "gateway" },
        env: { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1", CLAUDE_CONFIG_DIR: "/fixture/claude-config" },
        query: ({ options }) => ({
          supportedModels: async () => { await writeFile(options!.debugFile!, GATEWAY_LOG); return catalog; },
          applyFlagSettings: async ({ modelPicker }: Parameters<Query["applyFlagSettings"]>[0]) => {
            override = modelPicker?.options.map(({ model: id, label }) => model(id, label ?? id));
          },
          reinitialize: async () => ({ models: override ?? catalog }),
          setModel, close: vi.fn(),
        } as unknown as Query),
      });
      const tried = new Set(setModel.mock.calls.flat());
      expect(SERVED_RELEASES.filter((id) => !listed.includes(id) && !tried.has(id))).toEqual([]);
      expect(listed.filter((id) => tried.has(id))).toEqual([]);
    }), { numRuns: 20 });
  });

  it("returns the initial and confirmed models before the discovery deadline after slow initialization", async () => {
    vi.useFakeTimers();
    const stalled = Promise.withResolvers<void>();
    let override: ModelInfo[] | undefined;
    let selected: string | undefined;
    try {
      const discovery = discoverClaudeModels({
        executable: "/fixture/claude", context: { authMethod: "gateway" },
        env: { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1", CLAUDE_CONFIG_DIR: "/fixture/claude-config" },
        query: ({ options }) => ({
          supportedModels: async () => {
            await vi.advanceTimersByTimeAsync(20_000);
            await writeFile(options!.debugFile!, GATEWAY_LOG);
            return builtIn;
          },
          applyFlagSettings: async ({ modelPicker }: Parameters<Query["applyFlagSettings"]>[0]) => {
            override = modelPicker?.options.map(({ model: id, label }) => model(id, label ?? id));
          },
          reinitialize: async () => ({ models: selected ? [model(selected, selected)] : override ?? builtIn }),
          setModel: async (id: string) => {
            if (!selected) { selected = id; return; }
            stalled.resolve();
            await new Promise<void>(() => {});
          },
          close: vi.fn(),
        } as unknown as Query),
      });
      const result = discovery.then((rows) => rows.map((row) => row.id), (error: Error) => error.message);
      await stalled.promise;
      await vi.advanceTimersByTimeAsync(40_000);
      expect(await result).toEqual(["claude-opus-5-6[200k]", "claude-opus-5-6[1m]", "sonnet[200k]", "sonnet[1m]", "opus[200k]", "opus[1m]"]);
    } finally {
      vi.useRealTimers();
    }
  });

  // A CLI without model validation can contribute only its original catalog.
  it.each([false, true])("ranks only models reported before flag settings, latest Opus present: %s", async (offersLatest) => {
    const initial = [
      ...builtIn,
      model("claude-fable-5-1", "Fable 5.1"),
      model("claude-fable-5-2", "Fable 5.2"),
      model("haiku", "Haiku", { resolvedModel: "claude-haiku-4-5-20251001" }),
      model("fixture-claude-custom", "Custom routing"),
      ...(offersLatest ? [model("claude-opus-5-5", "Opus 5.5", {
        supportsEffort: true, supportedEffortLevels: ["high", "max"],
      })] : []),
    ];
    let applied: Parameters<Query["applyFlagSettings"]>[0]["modelPicker"];
    const applyFlagSettings = vi.fn(async ({ modelPicker }: Parameters<Query["applyFlagSettings"]>[0]) => {
      applied = modelPicker;
    });
    const run = vi.fn(({ options }: Parameters<typeof query>[0]) => ({
      supportedModels: async () => {
        await writeFile(options!.debugFile!, GATEWAY_LOG);
        return initial;
      },
      reinitialize: async () => ({
        models: applied?.replaceBuiltInOptions
          ? applied.options.map(({ model: id, label }) => model(id, label ?? id))
          : [...initial, ...(applied?.options.map(({ model: id }) => model(id, id)) ?? [])],
      }),
      applyFlagSettings,
      close: vi.fn(),
    }) as unknown as Query);
    const options = await discoverClaudeModels({
      executable: "/fixture/claude",
      env: { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1", CLAUDE_CONFIG_DIR: "/fixture/claude-config" },
      query: run,
      bootstrapWait: { ...wait, quietMs: 0 }, context: { authMethod: "gateway" },
    });
    expect(options.filter((option) => !option.other).map(({ id }) => id)).toEqual([
      offersLatest ? "claude-opus-5-5[200k]" : "opus[200k]", offersLatest ? "claude-opus-5-5[1m]" : "opus[1m]",
      "claude-fable-5-2[200k]", "claude-fable-5-2[1m]", "sonnet[200k]", "sonnet[1m]", "haiku",
    ]);
    expect(options.filter((option) => option.other).map(({ id }) => id)).toEqual([
      ...(offersLatest ? ["opus[200k]", "opus[1m]"] : []), "claude-fable-5-1[200k]", "claude-fable-5-1[1m]", "fixture-claude-custom",
    ]);
    expect(options.filter((option) => !option.id.endsWith("[1m]")).map(({ id }) => id.replace(/\[200k\]$/, "")).sort())
      .toEqual(initial.map(({ value }) => value).sort());
    if (offersLatest) expect(options[0].reasoningEfforts).toEqual(["default", "high", "max"]);
  });

  it("keeps the SDK's original lineup when the gateway model request fails", async () => {
    const applyFlagSettings = vi.fn();
    const run = vi.fn(({ options }: Parameters<typeof query>[0]) => ({
      supportedModels: async () => {
        await writeFile(options!.debugFile!, "[Bootstrap] Gateway /v1/models fetch failed: 403");
        return builtIn;
      },
      reinitialize: vi.fn(),
      applyFlagSettings,
      close: vi.fn(),
    }) as unknown as Query);
    const options = await discoverClaudeModels({
      executable: "/fixture/claude",
      env: { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1", CLAUDE_CONFIG_DIR: "/fixture/claude-config" },
      query: run, bootstrapWait: { ...wait, quietMs: 0 }, context: { authMethod: "gateway" },
    });
    expect(applyFlagSettings).not.toHaveBeenCalled();
    expect(options.map(({ id }) => id)).toEqual(["opus", "sonnet"]);
  });

  it.each(["user", "managed"])("keeps primary placement, labels, and order in a %s-curated gateway lineup", async (source) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "claude-gateway-lineup-"));
    try {
      const curated = [
        model("claude-sonnet-5", "Company Sonnet"),
        model("claude-opus-4-8", "Opus 4.8"),
        model("claude-opus-5", "Opus 5"),
      ];
      if (source === "user") {
        await writeFile(path.join(root, "settings.json"), JSON.stringify({
          modelPicker: { replaceBuiltInOptions: true, options: curated.map(({ value, displayName }) => ({ model: value, label: displayName })) },
        }));
      }
      const applyFlagSettings = vi.fn(async () => {});
      const setModel = vi.fn();
      const options = await discoverClaudeModels({
        executable: "/fixture/claude",
        env: { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1", CLAUDE_CONFIG_DIR: root },
        query: vi.fn(({ options }: Parameters<typeof query>[0]) => ({
          supportedModels: async () => {
            await writeFile(options!.debugFile!, GATEWAY_LOG);
            return curated;
          },
          reinitialize: async () => ({ models: curated }), applyFlagSettings, setModel, close: vi.fn(),
        }) as unknown as Query),
        bootstrapWait: { ...wait, quietMs: 0 }, context: { authMethod: "gateway" },
      });
      expect(options.map(({ id, label, other }) => ({ id, label, other }))).toEqual(curated.map(({ value, displayName }) => ({
        id: value, label: displayName, other: undefined,
      })));
      if (source === "user") expect(applyFlagSettings).not.toHaveBeenCalled();
      expect(setModel).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("re-reads the list once the gateway's /v1/models has been stored", async () => {
    catalogLog.info.mockClear();
    const { run, reinitialize } = gatewaySession(GATEWAY_LOG, builtIn, fromGateway);
    const options = await discoverClaudeModels({
      executable: "/fixture/claude",
      env: { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1", CLAUDE_CONFIG_DIR: "/fixture/claude-config" },
      query: run, bootstrapWait: wait,
      context: { authMethod: "gateway", gatewayUrl: "https://gateway.example.com" },
    });
    expect(reinitialize).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][0].options?.debugFile).toMatch(/pwragent-claude-models-/);
    expect(options.filter((option) => !option.other).map((option) => option.label))
      .toEqual(["Opus 5.5", "Opus 5.5 1M", "Sonnet 5.5", "Sonnet 5.5 1M"]);
    // The CLI's post-filter count and its SDK catalog describe different
    // stages. Neither gives PwrAgent the raw response size.
    expect(catalogLog.info).toHaveBeenCalledWith("Claude Code start-up model fetch", expect.objectContaining({
      outcome: "changed",
      gatewayCustomOptionCount: 14,
      rawGatewayModelCount: "unavailable",
    }));
    expect(catalogLog.info).toHaveBeenCalledWith("Claude model catalog received", expect.objectContaining({
      modelCount: fromGateway.length,
      pickerModelCount: options.length,
    }));
  });

  it("keeps the first list when Claude Code did not ask the gateway", async () => {
    const { run, reinitialize } = gatewaySession(GATEWAY_OFF_LOG, builtIn, fromGateway);
    const options = await discoverClaudeModels({ executable: "/fixture/claude", env: {}, query: run, bootstrapWait: wait });
    expect(reinitialize).not.toHaveBeenCalled();
    expect(options.map((option) => option.id)).toEqual(["opus[200k]", "opus[1m]", "sonnet[200k]", "sonnet[1m]"]);
  });

  it("removes its debug log folder", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "claude-discovery-test-"));
    try {
      const { run } = gatewaySession(GATEWAY_LOG, builtIn, fromGateway);
      await discoverClaudeModels({ executable: "/fixture/claude", env: {}, query: run, bootstrapWait: wait });
      const folder = path.dirname(run.mock.calls[0][0].options!.debugFile!);
      await expect(import("node:fs/promises").then((fs) => fs.stat(folder))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

const family = fc.constantFrom("opus", "sonnet", "haiku", "fable");
const version = fc.tuple(fc.integer({ min: 4, max: 6 }), fc.integer({ min: 0, max: 9 }));
const baseId = fc.tuple(family, version).map(([name, [major, minor]]) => `claude-${name}-${major}-${minor}`);

describe("paired 200k and 1M context variants", () => {
  it("pairs every 1M-capable model into adjacent X (200k) and X[1m] (1M) rows without duplicates", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.tuple(baseId, fc.constantFrom("standard", "1m", "both")), { selector: ([id]) => id, maxLength: 8 }),
      fc.boolean(),
      (rows, oneMillionFirst) => {
        const catalog: ModelInfo[] = rows.flatMap(([id, kind]) => {
          const standard = model(id, `Standard ${id}`);
          const variant = model(`${id}[1m]`, `Variant ${id} (1M context)`);
          if (kind === "standard") return [standard];
          if (kind === "1m") return [variant];
          return oneMillionFirst ? [variant, standard] : [standard, variant];
        });
        const expanded = expandClaudeContextVariants(catalog);
        const values = expanded.map(({ model: entry }) => entry.value);
        // No duplicate IDs.
        expect(new Set(values).size).toBe(values.length);
        for (const [id, kind] of rows) {
          const standard = expanded.find(({ model: entry }) => entry.value === id);
          const oneMillion = expanded.find(({ model: entry }) => entry.value === `${id}[1m]`);
          if (kind === "1m") {
            expect(standard).toBeUndefined();
            expect(oneMillion?.contextWindow).toBe(1_000_000);
          } else if (kind === "both" || supportsClaude1mContext(model(id, `Standard ${id}`))) {
            expect(standard?.contextWindow).toBe(200_000);
            expect(oneMillion).toMatchObject({
              contextWindow: 1_000_000,
              model: { value: `${id}[1m]`, displayName: `Standard ${id} 1M` },
            });
            // Paired 1M immediately follows its standard row.
            expect(expanded.indexOf(oneMillion!)).toBe(expanded.indexOf(standard!) + 1);
          } else {
            expect(standard).toBeDefined();
            expect(oneMillion).toBeUndefined();
          }
        }
      },
    ));
  });

  it("maps every paired model choice to the right wire model and CLAUDE_CODE_DISABLE_1M_CONTEXT mode", () => {
    fc.assert(fc.property(
      baseId,
      fc.constantFrom("1m", "standard") as fc.Arbitrary<"1m" | "standard">,
      fc.boolean(),
      (id, defaultContextWindow, sdkAdvertised1m) => {
        const sdkCatalogIds = new Set(sdkAdvertised1m ? [id, `${id}[1m]`] : [id]);
        const standardResolved = resolveClaudeWireModel(`${id}[200k]`, { sdkCatalogIds, defaultContextWindow });
        expect(standardResolved).toEqual({ wireModel: id, contextWindow: "standard" });

        // A bare id (a thread saved before the explicit 200k row) runs the Default window.
        const bareResolved = resolveClaudeWireModel(id, { sdkCatalogIds, defaultContextWindow });
        expect(bareResolved).toEqual({ wireModel: id, contextWindow: defaultContextWindow });

        const oneMillionResolved = resolveClaudeWireModel(`${id}[1m]`, { sdkCatalogIds, defaultContextWindow });
        expect(oneMillionResolved.contextWindow).toBe("1m");
        expect(oneMillionResolved.wireModel).toBe(!sdkAdvertised1m && isNativeClaude1mModel(id) ? id : `${id}[1m]`);

        const defaultResolved = resolveClaudeWireModel("default", { sdkCatalogIds, defaultContextWindow });
        expect(defaultResolved).toEqual({ wireModel: "default", contextWindow: defaultContextWindow });

        // Without an SDK catalog, native-1M models still strip [1m] while opt-in models keep it.
        const coldResolved = resolveClaudeWireModel(`${id}[1m]`, { defaultContextWindow });
        expect(coldResolved).toEqual({
          wireModel: isNativeClaude1mModel(id) ? id : `${id}[1m]`,
          contextWindow: "1m",
        });
      },
    ));
  });

  it("names a gateway's raw model ids the way Claude names its models", () => {
    expect(claudeModelOptions([
      model("claude-opus-5-5", "claude-opus-5-5"),
      model("claude-opus-4-7", "claude-opus-4-7"),
      model("claude-haiku-4-5-20251001", "claude-haiku-4-5-20251001"),
      model("claude-sonnet-4-6[1m]", "claude-sonnet-4-6[1m]"),
    ]).map(({ label, other }) => ({ label, other }))).toEqual([
      { label: "Opus 5.5", other: undefined },
      { label: "Opus 5.5 1M", other: undefined },
      { label: "Opus 4.7", other: true },
      { label: "Opus 4.7 1M", other: true },
      { label: "Haiku 4.5", other: undefined },
      { label: "Sonnet 4.6 (1M context)", other: undefined },
    ]);
  });

  it("pairs Sonnet 4.6 and Sonnet 4.6 (1M context) into 200k and 1M options", () => {
    const options = claudeModelOptions([
      model("claude-sonnet-4-6", "Sonnet 4.6"),
      model("claude-sonnet-4-6[1m]", "Sonnet 4.6 (1M context)"),
    ]);
    expect(options.map(({ id, label, contextWindow }) => ({ id, label, contextWindow }))).toEqual([
      { id: "claude-sonnet-4-6[200k]", label: "Sonnet 4.6", contextWindow: 200_000 },
      { id: "claude-sonnet-4-6[1m]", label: "Sonnet 4.6 1M", contextWindow: 1_000_000 },
    ]);
  });
});
