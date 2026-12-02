import { describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import type { ModelInfo, Query, query } from "@anthropic-ai/claude-agent-sdk";
import { claudeModelOptions, discoverClaudeModels, readClaudeMetadata } from "../claude/claude-models";

const catalogLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock("../log", () => ({ getMainLogger: () => catalogLog }));

const model = (value: string, displayName: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({
  value, displayName, description: "Fixture model", ...extra,
});

describe("Claude model catalog", () => {
  it("labels the SDK's generic catalog using resolved versions and pairs 1M variants", () => {
    const options = claudeModelOptions([
      model("default", "Default (recommended)", { resolvedModel: "claude-opus-5-5" }),
      model("opus", "Opus", { resolvedModel: "claude-opus-5-5" }),
      model("claude-fable-5-1[1m]", "Fable", { resolvedModel: "claude-fable-5-1" }),
      model("sonnet", "Sonnet", { resolvedModel: "claude-sonnet-5-5" }),
      model("haiku", "Haiku", { resolvedModel: "claude-haiku-5-5" }),
    ]);
    expect(options.map(({ id, label }) => ({ id, label }))).toEqual([
      { id: "opus[200k]", label: "Opus 5.5" },
      { id: "opus[1m]", label: "Opus 5.5 1M" },
      { id: "claude-fable-5-1[1m]", label: "Fable 5.1 (1M context)" },
      { id: "sonnet[200k]", label: "Sonnet 5.5" },
      { id: "sonnet[1m]", label: "Sonnet 5.5 1M" },
      { id: "haiku", label: "Haiku 5.5" },
    ]);
    expect(options.filter((option) => option.current).map((option) => option.id)).toEqual(["opus[1m]"]);
    const standardDefault = claudeModelOptions([
      model("default", "Default (recommended)", { resolvedModel: "claude-opus-5-5" }),
      model("opus", "Opus", { resolvedModel: "claude-opus-5-5" }),
    ], { source: "discovery", defaultContextWindow: "standard" });
    expect(standardDefault.filter((option) => option.current).map((option) => option.id)).toEqual(["opus[200k]"]);
  });

  it("groups resolved older versions and preserves explicit, custom, and unresolved labels", () => {
    const options = claudeModelOptions([
      model("opus", "Opus", { resolvedModel: "claude-opus-5-5" }),
      model("claude-opus-5", "Claude Opus"),
      model("claude-opus-4-8-20260101", "Opus"),
      model("explicit", "Opus 5.5 (extended context)", { resolvedModel: "claude-opus-5-5[1m]" }),
      model("custom", "My organization model", { resolvedModel: "claude-opus-5-5" }),
      model("unresolved", "Haiku"),
      model("opaque", "Sonnet", { resolvedModel: "provider-specific-id" }),
    ]);
    expect(options.slice(0, 6).map(({ label, other }) => ({ label, other }))).toEqual([
      { label: "Opus 5.5", other: undefined },
      { label: "Opus 5.5 1M", other: undefined },
      { label: "Claude Opus 5", other: true },
      { label: "Claude Opus 5 1M", other: true },
      { label: "Opus 4.8", other: true },
      { label: "Opus 4.8 1M", other: true },
    ]);
    expect(options.slice(6).map((option) => option.label)).toEqual([
      "Opus 5.5 (extended context)", "My organization model", "My organization model 1M", "Haiku", "Sonnet",
    ]);
  });

  it("logs which model ids Claude Code served, without their display names", () => {
    catalogLog.info.mockClear();
    claudeModelOptions([
      model("opus", "Opus", { resolvedModel: "claude-opus-5-5" }),
      model("sonnet", "Sonnet 5.5"),
      model("private-deployment-id", "Private organization model"),
    ], { source: "session", cliVersion: "2.1.296" });
    expect(catalogLog.info.mock.calls).toEqual([["Claude model catalog received", {
      source: "session", cliVersion: "2.1.296", modelCount: 3,
      modelIds: ["opus", "sonnet", "private-deployment-id"],
      modelResolutions: ["opus=claude-opus-5-5"],
      pickerModelCount: 5, otherModelCount: 0, duplicateDefaultCount: 0, addedContextVariantCount: 2,
    }]]);
    expect(JSON.stringify(catalogLog.info.mock.calls)).not.toContain("Private organization model");
  });

  // Each input row remains selectable and 1M-capable models expose paired
  // standard (200k) and 1M rows.
  it.each([false, true])("accounts for all SDK rows with a 1M variant: %s", (withVariant) => {
    catalogLog.info.mockClear();
    const catalog = [
      model("default", "Default", { resolvedModel: "claude-opus-5-5" }),
      model("opus", "Opus", { resolvedModel: "claude-opus-5-5" }),
      model("claude-opus-5", "Opus 5"),
      model("claude-sonnet-4-6", "Sonnet 4.6"),
      ...(withVariant ? [model("claude-sonnet-4-6[1m]", "Sonnet 4.6 (1M context)")] : []),
    ];
    const options = claudeModelOptions(catalog, { source: "discovery" });
    expect(catalogLog.info).toHaveBeenCalledWith("Claude model catalog received", expect.objectContaining({
      modelCount: catalog.length,
      modelResolutions: ["default=claude-opus-5-5", "opus=claude-opus-5-5"],
      pickerModelCount: options.length,
      otherModelCount: options.filter((option) => option.other).length,
      duplicateDefaultCount: 1,
      addedContextVariantCount: withVariant ? 2 : 3,
    }));
    expect(options.map(({ id }) => id)).toEqual([
      "opus[200k]", "opus[1m]", "claude-opus-5[200k]", "claude-opus-5[1m]", "claude-sonnet-4-6[200k]", "claude-sonnet-4-6[1m]",
    ]);
  });

  it("uses versioned CLI names, keeps the latest family versions primary, and removes the duplicate default row", () => {
    const options = claudeModelOptions([
      model("default", "Default (recommended)", { resolvedModel: "claude-fable-5-1" }),
      model("opus", "Opus 5.5"),
      model("fable", "Fable 5.1", { resolvedModel: "claude-fable-5-1" }),
      model("sonnet", "Sonnet 5.5"),
      model("haiku", "Haiku 5.5"),
      model("claude-opus-4-8", "Opus 4.8"),
      model("claude-sonnet-5", "Sonnet 5"),
      model("claude-fable-5", "Fable 5"),
      model("claude-haiku-4-5-20251001", "Haiku 4.5"),
    ]);
    expect(options.filter((option) => !option.other).map((option) => option.label))
      .toEqual(["Opus 5.5", "Opus 5.5 1M", "Fable 5.1", "Fable 5.1 1M", "Sonnet 5.5", "Sonnet 5.5 1M", "Haiku 5.5"]);
    expect(options.filter((option) => option.other).map((option) => option.id))
      .toEqual([
        "claude-opus-4-8[200k]", "claude-opus-4-8[1m]", "claude-sonnet-5[200k]", "claude-sonnet-5[1m]",
        "claude-fable-5[200k]", "claude-fable-5[1m]", "claude-haiku-4-5-20251001",
      ]);
    expect(options.filter((option) => option.current).map((option) => option.id)).toEqual(["fable[1m]"]);
  });

  it("compares numeric versions in any catalog order and preserves unknown/custom models", () => {
    const options = claudeModelOptions([
      model("old", "Claude Future 6.9"), model("new", "Future 6.10"),
      model("custom", "My organization model"), model("default", "Default (recommended)"),
    ]);
    expect(options.filter((option) => option.other).map((option) => option.id)).toEqual(["old"]);
    expect(options.find((option) => option.id === "default")?.current).toBe(true);
  });

  it("exposes only the effort levels advertised for each model", () => {
    const options = claudeModelOptions([
      model("opus", "Opus 5.5", { supportsEffort: true, supportedEffortLevels: ["low", "high", "max"] }),
      model("older", "Haiku 4.5"),
    ]);
    expect(options[0]).toMatchObject({ supportsReasoning: true, defaultReasoningEffort: "default", reasoningEfforts: ["default", "low", "high", "max"] });
    expect(options[1]).toMatchObject({ id: "opus[1m]", supportsReasoning: true, defaultReasoningEffort: "default", reasoningEfforts: ["default", "low", "high", "max"] });
    expect(options[2]).toMatchObject({ supportsReasoning: false, reasoningEfforts: [] });
  });

  it("reads metadata through the official executable without sending a prompt, and closes the session", async () => {
    const close = vi.fn();
    const run = vi.fn(() => ({ supportedModels: async () => [model("fable", "Fable 5.1")], close }) as unknown as Query);
    await expect(discoverClaudeModels({ executable: "/fixture/claude", env: { PATH: "/fixture" }, query: run }))
      .resolves.toMatchObject([{ id: "fable[200k]", label: "Fable 5.1" }, { id: "fable[1m]", label: "Fable 5.1 1M" }]);
    const args = (run.mock.calls as unknown as [Parameters<typeof query>[0]][])[0][0];
    expect(args.options).toMatchObject({ pathToClaudeCodeExecutable: "/fixture/claude", persistSession: false,
      systemPrompt: { type: "preset", preset: "claude_code" }, settingSources: ["user"],
      tools: [], strictMcpConfig: true,
    });
    expect(typeof args.prompt).not.toBe("string");
    if (typeof args.prompt !== "string") expect(await args.prompt[Symbol.asyncIterator]().next()).toEqual({ done: true, value: undefined });
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps project/local availableModels out of global discovery while retaining them for project metadata", async () => {
    const globalModels = [model("opus", "Opus 5.5"), model("haiku", "Haiku 5.5")];
    const projectModels = [globalModels[1]];
    const run = vi.fn((args: Parameters<typeof query>[0]) => ({
      supportedModels: async () => args.options?.settingSources?.some((source) => source !== "user") ? projectModels : globalModels,
      close: vi.fn(),
    }) as unknown as Query);
    await expect(discoverClaudeModels({ executable: "/fixture/claude", env: {}, query: run }))
      .resolves.toMatchObject([{ id: "opus[200k]" }, { id: "opus[1m]" }, { id: "haiku" }]);
    await expect(readClaudeMetadata({ executable: "/fixture/claude", env: {}, query: run,
      cwd: "/fixture/restricted-project", read: (session) => session.supportedModels(), timeoutMessage: "Fixture timeout",
    })).resolves.toEqual(projectModels);
    expect(run.mock.calls[1][0].options).toMatchObject({
      cwd: "/fixture/restricted-project", settingSources: ["user", "project", "local"],
    });
  });

  it.each(["complete", "cancel"])("waits for metadata process/stdio close after %s requests graceful shutdown", async (outcome) => {
    let child: ChildProcess | undefined;
    let childClosed: Promise<void> | undefined;
    let spawnAgain: (() => void) | undefined;
    const closing = Promise.withResolvers<void>();
    const controller = new AbortController();
    const source = [
      "process.stdin.setEncoding('utf8'); let input = '';",
      "process.stdin.on('data', chunk => { input += chunk;",
      "if (input.includes('close\\n')) process.stdout.write('closing\\n');",
      "if (input.includes('release\\n')) process.exit(0); });",
    ].join("\n");
    const run: typeof query = (args) => {
      const spawn = args.options!.spawnClaudeCodeProcess!;
      const options = { command: process.execPath, args: ["-e", source], env: process.env,
        signal: new AbortController().signal };
      child = spawn(options) as ChildProcess;
      childClosed = new Promise((resolve) => child!.once("close", () => resolve()));
      child.stdout!.once("data", () => closing.resolve());
      spawnAgain = () => { spawn(options); };
      return {
        supportedModels: async () => outcome === "cancel"
          ? await new Promise<ModelInfo[]>(() => {}) : [model("fable", "Fable 5.1")],
        close: () => { child!.stdin!.write("close\n"); },
      } as unknown as Query;
    };
    const pending = discoverClaudeModels({ executable: "/fixture/claude", env: {}, query: run, signal: controller.signal });
    const assertion = outcome === "cancel"
      ? expect(pending).rejects.toThrow("Metadata cancelled")
      : expect(pending).resolves.toMatchObject([{ id: "fable[200k]" }, { id: "fable[1m]" }]);
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    if (outcome === "cancel") controller.abort(new Error("Metadata cancelled"));
    try {
      await closing.promise;
      expect(settled).toBe(false);
      expect(() => spawnAgain!()).toThrow("Claude metadata query is closed");
      child!.stdin!.write("release\n");
      await assertion;
      expect(child!.exitCode).toBe(0);
    } finally {
      if (child && child.exitCode === null) child.kill();
      await childClosed;
      await assertion;
    }
  });

  it.each(["empty", "failure", "timeout"])("closes discovery on %s", async (failure) => {
    vi.useFakeTimers();
    const close = vi.fn();
    const supportedModels = async () => {
      if (failure === "failure") throw new Error("CLI unavailable");
      if (failure === "timeout") return await new Promise<ModelInfo[]>(() => {});
      return [];
    };
    try {
      const pending = discoverClaudeModels({ executable: "/fixture/claude", env: {},
        query: () => ({ supportedModels, close }) as unknown as Query });
      const assertion = expect(pending).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(25_000);
      await assertion;
      expect(close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});
