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
  mergeClaudeContextVariants,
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

  // The gateway lineup can promote only choices already present in the
  // SDK catalog. Explicit SDK picker rows can describe unsupported routes.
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
      offersLatest ? "claude-opus-5-5" : "opus", "claude-fable-5-2", "sonnet", "haiku",
    ]);
    expect(options.filter((option) => option.other).map(({ id }) => id)).toEqual([
      ...(offersLatest ? ["opus"] : []), "claude-fable-5-1", "fixture-claude-custom",
    ]);
    expect(options.map(({ id }) => id).sort()).toEqual(initial.map(({ value }) => value).sort());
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
      const options = await discoverClaudeModels({
        executable: "/fixture/claude",
        env: { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1", CLAUDE_CONFIG_DIR: root },
        query: vi.fn(({ options }: Parameters<typeof query>[0]) => ({
          supportedModels: async () => {
            await writeFile(options!.debugFile!, GATEWAY_LOG);
            return curated;
          },
          reinitialize: async () => ({ models: curated }), applyFlagSettings, close: vi.fn(),
        }) as unknown as Query),
        bootstrapWait: { ...wait, quietMs: 0 }, context: { authMethod: "gateway" },
      });
      expect(options.map(({ id, label, other }) => ({ id, label, other }))).toEqual(curated.map(({ value, displayName }) => ({
        id: value, label: displayName, other: undefined,
      })));
      if (source === "user") expect(applyFlagSettings).not.toHaveBeenCalled();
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
    expect(options.filter((option) => !option.other).map((option) => option.label)).toEqual(["Opus 5.5", "Sonnet 5.5"]);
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
    expect(options.map((option) => option.id)).toEqual(["opus", "sonnet"]);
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

describe("one picker row per model, whatever Claude Code splits", () => {
  it("merges each X / X[1m] pair into one row named after X, and changes nothing else", () => {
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
        const merged = mergeClaudeContextVariants(catalog);
        const values = merged.map((row) => row.value);
        // Every row is one of the CLI's, and no model is offered twice.
        expect(new Set(values).size).toBe(values.length);
        expect(values.every((value) => catalog.some((row) => row.value === value))).toBe(true);
        expect(merged).toHaveLength(rows.length);
        for (const [id, kind] of rows) {
          const row = merged.find((candidate) => candidate.value.replace(/\[1m\]$/, "") === id)!;
          if (kind === "both") {
            // The pair runs the 1M variant under the standard row's name.
            expect(row).toMatchObject({ value: `${id}[1m]`, displayName: `Standard ${id}` });
          } else {
            expect(row).toBe(catalog.find((candidate) => candidate.value.replace(/\[1m\]$/, "") === id));
          }
        }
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
      { label: "Opus 4.7", other: true },
      { label: "Haiku 4.5", other: undefined },
      { label: "Sonnet 4.6 (1M context)", other: undefined },
    ]);
  });

  it("shows the built-in gateway list's Sonnet 4.6 and Sonnet 4.6 (1M context) as one row", () => {
    const options = claudeModelOptions([
      model("claude-sonnet-4-6", "Sonnet 4.6"),
      model("claude-sonnet-4-6[1m]", "Sonnet 4.6 (1M context)"),
    ]);
    expect(options.map(({ id, label }) => ({ id, label }))).toEqual([{ id: "claude-sonnet-4-6[1m]", label: "Sonnet 4.6" }]);
  });
});
