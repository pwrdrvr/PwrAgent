import { createHash } from "node:crypto";
import fc from "fast-check";
import { expect, it, vi } from "vitest";

const tokenMiserLogMock = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock("../log", () => ({
  getMainLogger: () => tokenMiserLogMock,
}));
import { openAIDecisionSafetyMaterial } from "@pwragent/shared/openai-decisions";
import type { TokenMiserGateProvider } from "@pwragent/shared/contracts/settings";
import { HELPER_MODEL_AUTOMATIC_ORDER } from "@pwragent/shared/helper-models";
import type { BackendClient } from "../app-server/backend-registry-types";
import {
  AUTOMATIC_HELPER_TIMEOUT_MS,
  boundedCommandHelper,
  GATE_TIMEOUT_MS,
  TOKEN_MISER_CAPTURE_USAGE_DECISION_ID,
  type CaptureEvidence,
} from "../token-miser/bounded-command-helper";
import { DEFAULT_MAX_WAIT_ITERATIONS } from "../token-miser/automatic-command-reducer";

const evidence: CaptureEvidence = { command: "git diff", exitCode: 0, bytes: 0, lines: 0, repeatedLines: 0,
  zeroTests: false, intent: "Check what changed", sample: "", detail: "" };

function fixture(gate: TokenMiserGateProvider, summarize: boolean) {
  const settings = {
    resolveTokenMiserGate: () => gate,
    resolveTokenMiserSummarizer: () => summarize ? "configured" as const : "off" as const,
    resolveDecisionModelSettings: () => ({ model: "off" as const, local: { model: "clef-test", endpoint: "http://localhost:8040" }, jev: { model: "jev-test" } }),
    resolveDecisionApiKey: vi.fn(async () => "synthetic"),
    resolveOpenAIDecisionsApiKey: vi.fn(async () => "synthetic-openai"),
    resolveOpenAIDecisionsSettings: () => ({ enabled: true }),
    resolveHelperModelSettings: () => ({ helpers: { token_miser_capture_codex: { backend: "claude", model: "haiku" } } }),
  };
  const claude = {
    generateStructuredObject: vi.fn<NonNullable<BackendClient["generateStructuredObject"]>>(
      async () => ({ status: "ok", object: { summary: "Footer offset changed." } }),
    ),
  };
  const route = { origin: "codex" as const, threadId: "parent", claude, decisions: { profileId: "test", recordUsage: vi.fn() } };
  const run = (bytes: number) => boundedCommandHelper(settings, {}, undefined, route)?.enrich({ ...evidence, bytes }, new AbortController().signal);
  return { run, settings, claude, route };
}

it("routes every capture by the named scores, independently of size and response order", async () => {
  let miss = 0, need = 0, noise = 0;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ answers: [
    { type: "score", name: "noise", score: noise }, { type: "predicate", name: "miss", probability: miss },
    { type: "predicate", name: "summary", probability: need },
  ] }));
  try {
    for (const missed of [0, 0.699, 0.7, 1]) for (const needed of [0, 0.699, 0.7, 1]) for (const bytes of [0, 8191, 8192]) {
      miss = missed; need = needed; noise = bytes === 0 ? 0 : 1;
      const { run, claude, route } = fixture("openai", true);
      const result = await run(bytes);
      expect(route.decisions.recordUsage).toHaveBeenCalledWith(expect.objectContaining({
        caller: { backend: "codex", threadId: "parent" },
        decisionId: TOKEN_MISER_CAPTURE_USAGE_DECISION_ID,
        version: 1,
        apiKey: "synthetic-openai",
      }));
      if (miss >= 0.7) expect(result).toContain("missed its mark");
      else if (need >= 0.7) expect(result).toContain("Footer offset changed.");
      else expect(result).toBeUndefined();
      expect(claude.generateStructuredObject).toHaveBeenCalledTimes(Number(miss < 0.7 && need >= 0.7));
    }
    expect(fetch).toHaveBeenCalledTimes(48);
    const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    expect(body.questions.map((q: { name: string }) => q.name).sort()).toEqual(["miss", "noise", "summary"]);
    expect(body.safety_identifier).toBe(createHash("sha256").update(openAIDecisionSafetyMaterial({
      backend: "codex", threadId: "parent", profileId: "test",
    })).digest("hex"));
    expect(JSON.stringify(body.input)).toContain("Check what changed");
  } finally { fetch.mockRestore(); }
});

it("only invokes an ungated summarizer for captures of at least 8192 bytes", async () => {
  const { run, claude } = fixture("none", true);
  expect(await run(8191)).toBeUndefined();
  expect(await run(8192)).toContain("Footer offset changed.");
  expect(claude.generateStructuredObject).toHaveBeenCalledTimes(1);
});

it("uses the issuing thread type's model, or the Helper model when it names none", async () => {
  const { settings, route, claude } = fixture("none", true);
  const codex = { generateStructuredObject: vi.fn(async (_request: Parameters<NonNullable<BackendClient["generateStructuredObject"]>>[0]) =>
    ({ status: "ok" as const, object: { summary: "Footer offset changed." } })) };
  const scoped = { ...settings, resolveHelperModelSettings: () => ({ defaultModel: "mini",
    helpers: { token_miser_capture_antigravity: { backend: "claude", model: "haiku" },
      token_miser_capture_opencode: { backend: "claude", model: "haiku" },
      token_miser_capture_codex: { backend: "claude" } } }) };
  const helper = boundedCommandHelper(scoped, codex, undefined, { ...route, origin: "acp:antigravity" })!;
  await helper.enrich({ ...evidence, bytes: 8192 }, new AbortController().signal);
  expect(claude.generateStructuredObject).toHaveBeenCalledWith(expect.objectContaining({
    helper: "token_miser_capture_antigravity", model: "haiku", requireExactModel: true,
  }));
  const openCodeHelper = boundedCommandHelper(scoped, codex, undefined, { ...route, origin: "acp:opencode" })!;
  await openCodeHelper.enrich({ ...evidence, bytes: 8192 }, new AbortController().signal);
  expect(claude.generateStructuredObject).toHaveBeenCalledWith(expect.objectContaining({
    helper: "token_miser_capture_opencode", model: "haiku", requireExactModel: true,
  }));
  // A row that names another backend but no model has chosen nothing to run.
  expect(boundedCommandHelper(scoped, codex, undefined, { ...route, origin: "codex" })).toBeUndefined();
  // A thread type with no row uses the saved Helper model on Codex.
  await boundedCommandHelper(scoped, codex, undefined, { ...route, origin: "claude" })!
    .enrich({ ...evidence, bytes: 8192 }, new AbortController().signal);
  expect(codex.generateStructuredObject).toHaveBeenCalledWith(expect.objectContaining({
    helper: "token_miser_capture_claude", model: "mini", requireExactModel: true,
  }));
});

it("summarizes every thread type with the Helper model in helper mode, ignoring thread-type rows", async () => {
  const { settings, route, claude } = fixture("none", true);
  const codex = { generateStructuredObject: vi.fn(async (_request: Parameters<NonNullable<BackendClient["generateStructuredObject"]>>[0]) =>
    ({ status: "ok" as const, object: { summary: "Footer offset changed." } })) };
  // No Helper model saved: Automatic's first choice, and Codex may fall back.
  const helperMode = { ...settings, resolveTokenMiserSummarizer: () => "helper" as const };
  for (const origin of ["codex", "claude", "acp:antigravity", "acp:opencode"] as const) {
    await boundedCommandHelper(helperMode, codex, undefined, { ...route, origin })!
      .enrich({ ...evidence, bytes: 8192 }, new AbortController().signal);
  }
  expect(claude.generateStructuredObject).not.toHaveBeenCalled();
  expect(codex.generateStructuredObject).toHaveBeenCalledTimes(4);
  for (const [request] of codex.generateStructuredObject.mock.calls) {
    expect(request).toMatchObject({ model: HELPER_MODEL_AUTOMATIC_ORDER[0], requireExactModel: false });
  }
});

it.each(["jev", "local"] as const)("uses the selected %s model and endpoint for one multi-question gate", async gate => {
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ answers: {
    miss: { noul: 0.9 }, summary: { noul: 0.9 }, noise: { probabilities: { clear: 0.2, noisy: 0.8 } },
  } }));
  try {
    const { run, settings, claude } = fixture(gate, true);
    expect(await run(0)).toContain("missed its mark");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]![0])).toContain(gate === "local" ? "localhost:8040" : "api.typesafe.ai");
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body)).model).toBe(gate === "local" ? "clef-test" : "jev-test");
    expect(settings.resolveOpenAIDecisionsApiKey).not.toHaveBeenCalled();
    expect(claude.generateStructuredObject).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});

it("keeps the digest after missing, malformed or failed gate results and never retries a paid gate", async () => {
  const fetch = vi.spyOn(globalThis, "fetch");
  try {
    const { run, claude } = fixture("openai", true);
    for (const response of [Response.json({ answers: [] }), Response.json({ error: { code: "server_is_overloaded" } },
      { status: 503, headers: { "retry-after": "0" } })]) {
      fetch.mockResolvedValueOnce(response);
      expect(await run(10000)).toBeUndefined();
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(claude.generateStructuredObject).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});

it("keeps excerpts within the UTF-8 budget and drops an insufficient summary", async () => {
  const { settings, route, claude } = fixture("none", true);
  const helper = boundedCommandHelper(settings, {}, undefined, route)!;
  const long = "界".repeat(15_000) + "private-tail-marker";
  claude.generateStructuredObject.mockResolvedValueOnce({ status: "ok", object: { summary: "" } });
  expect(await helper.enrich({ ...evidence, bytes: 8192, intent: long, detail: long }, new AbortController().signal)).toBeUndefined();
  expect(claude.generateStructuredObject).toHaveBeenCalledWith(expect.objectContaining({
    helper: "token_miser_capture_codex", model: "haiku", requireExactModel: true, disableExecution: true,
  }));
  const [request] = route.claude.generateStructuredObject.mock.calls[0]!;
  expect(Buffer.byteLength(request.prompt + request.system + JSON.stringify(request.schema))).toBeLessThan(4096);
  expect(request.prompt).not.toContain("private-tail-marker");
});

it("fails open on a slow gate even if the transport ignores cancellation and eventually recommends a summary", async () => {
  const late = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => { started.resolve(); return late.promise; });
  const deadline = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  try {
    const { run, claude } = fixture("openai", true);
    const result = run(9000);
    await started.promise;
    deadline.abort();
    expect(await result).toBeUndefined();
    late.resolve(Response.json({ answers: [
      { type: "predicate", name: "miss", probability: 0 }, { type: "predicate", name: "summary", probability: 1 },
      { type: "score", name: "noise", score: 0.5 },
    ] }));
    await new Promise(resolve => setImmediate(resolve));
    expect(claude.generateStructuredObject).not.toHaveBeenCalled();
  } finally { timer.mockRestore(); fetch.mockRestore(); }
});

it("binds consent to the selected gate and model through both stages", async () => {
  const f = fixture("openai", true);
  const helper = boundedCommandHelper(f.settings, {}, undefined, f.route)!;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    vi.spyOn(f.settings, "resolveHelperModelSettings").mockReturnValue({
      helpers: { token_miser_capture_codex: { backend: "claude", model: "different-model" } },
    });
    return Response.json({ answers: [{ type: "predicate", name: "miss", probability: 0 },
      { type: "predicate", name: "summary", probability: 1 }, { type: "score", name: "noise", score: 1 }] });
  });
  try {
    expect(await helper.enrich(evidence, new AbortController().signal)).toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
    expect(f.claude.generateStructuredObject).not.toHaveBeenCalled();
    vi.spyOn(f.settings, "resolveOpenAIDecisionsSettings").mockReturnValue({ enabled: false });
    expect(await f.run(16000)).toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
    expect(f.claude.generateStructuredObject).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});

it("evaluateAutomatic supports Stage 1 and Stage 2 pass_through, summarize with helperUsage, and 5 KB helper-only review", async () => {
  const f = fixture("openai", true);
  const onUsage = vi.fn(async () => undefined);
  const helper = boundedCommandHelper(f.settings, {}, onUsage, f.route)!;
  const fetch = vi.spyOn(globalThis, "fetch");
  try {
    // 1. Stage 1 decision model: low noise & no summary needed under cap -> pass_through, summarizer skipped.
    fetch.mockResolvedValueOnce(Response.json({
      answers: [
        { type: "predicate", name: "miss", probability: 0.05 },
        { type: "predicate", name: "needs_exact_text", probability: 0.45 },
        { type: "predicate", name: "summary", probability: 0.2 },
        { type: "score", name: "noise", score: 0.25 },
      ],
    }));
    const passDecision = await helper.evaluateAutomatic!(
      { ...evidence, bytes: 6_000, providerCapBytes: 10_240 },
      new AbortController().signal,
    );
    expect(passDecision).toMatchObject({ action: "pass_through" });
    expect(f.claude.generateStructuredObject).not.toHaveBeenCalled();

    // 2. Stage 2 helper LLM can itself choose pass_through (retaining v1 judgment) and return helperUsage.
    fetch.mockResolvedValueOnce(Response.json({
      answers: [
        { type: "predicate", name: "miss", probability: 0.0 },
        { type: "predicate", name: "needs_exact_text", probability: 0.2 },
        { type: "predicate", name: "summary", probability: 0.85 },
        { type: "score", name: "noise", score: 0.6 },
      ],
    }));
    f.claude.generateStructuredObject.mockResolvedValueOnce({
      status: "ok",
      model: "claude-haiku-4-5",
      object: { disposition: "pass_through", summary: "Coherent diff lines needed verbatim." },
      tokenUsage: { inputTokens: 600, outputTokens: 25, totalTokens: 625 },
    });
    const helperPassDecision = await helper.evaluateAutomatic!(
      { ...evidence, bytes: 15_000, providerCapBytes: 30_000 },
      new AbortController().signal,
    );
    expect(helperPassDecision).toMatchObject({
      action: "pass_through",
      summary: "Coherent diff lines needed verbatim.",
      helperRouteReason: "size_threshold",
      helperUsage: {
        helperBackend: "claude",
        model: "claude-haiku-4-5",
        tokenUsage: { inputTokens: 600, outputTokens: 25, totalTokens: 625 },
      },
    });
    expect(onUsage).not.toHaveBeenCalled();

    // 3. Stage 2 helper LLM chooses summarize -> returns Summary + helperUsage, defers onUsage to caller fallback.
    fetch.mockResolvedValueOnce(Response.json({
      answers: [
        { type: "predicate", name: "miss", probability: 0.0 },
        { type: "predicate", name: "needs_exact_text", probability: 0.1 },
        { type: "predicate", name: "summary", probability: 0.9 },
        { type: "score", name: "noise", score: 0.85 },
      ],
    }));
    f.claude.generateStructuredObject.mockResolvedValueOnce({
      status: "ok",
      model: "claude-haiku-4-5",
      object: { disposition: "summarize", summary: "3 tests failed in parser.test.ts." },
      tokenUsage: { inputTokens: 800, outputTokens: 40, totalTokens: 840 },
    });
    const sumDecision = await helper.evaluateAutomatic!(
      { ...evidence, bytes: 20_000, providerCapBytes: 10_240 },
      new AbortController().signal,
    );
    expect(sumDecision).toMatchObject({
      action: "summarize",
      summary: "Summary: 3 tests failed in parser.test.ts.",
      helperRouteReason: "over_cap",
      helperUsage: {
        helperBackend: "claude",
        model: "claude-haiku-4-5",
        tokenUsage: { inputTokens: 800, outputTokens: 40, totalTokens: 840 },
      },
    });
    expect(onUsage).not.toHaveBeenCalled();
    await sumDecision?.recordStandaloneUsage?.();
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ model: "claude-haiku-4-5" }), "claude");

    // 4. With no decision model (gate="none"), helper reviews 5.5 KB outputs directly without waiting for 8 KB.
    const noGate = fixture("none", true);
    const noGateHelper = boundedCommandHelper(noGate.settings, {}, undefined, noGate.route)!;
    noGate.claude.generateStructuredObject.mockResolvedValueOnce({
      status: "ok",
      model: "claude-haiku-4-5",
      object: { disposition: "pass_through", summary: "Short diagnostic output." },
      tokenUsage: { inputTokens: 500, outputTokens: 20, totalTokens: 520 },
    });
    const directHelper = await noGateHelper.evaluateAutomatic!(
      { ...evidence, bytes: 5_500, providerCapBytes: 30_000 },
      new AbortController().signal,
    );
    expect(directHelper).toMatchObject({ action: "pass_through", summary: "Short diagnostic output." });

    // 5. Over providerCapBytes: even when Stage 1 returns summary < 0.7, route to the
    // configured summarizer with up to 48 KB helperInput and block raw pass_through.
    fetch.mockResolvedValueOnce(Response.json({
      answers: [
        { type: "predicate", name: "miss", probability: 0.1 },
        { type: "predicate", name: "needs_exact_text", probability: 0.2 },
        { type: "predicate", name: "summary", probability: 0.35 },
        { type: "score", name: "noise", score: 0.4 },
      ],
    }));
    const fullOverCapOutput = `${"a".repeat(15_000)}\nMARKER_AT_15KB\n${"b".repeat(15_000)}\nMARKER_AT_30KB`;
    const richSummary = "Over-cap summary: " + "detail ".repeat(140);
    f.claude.generateStructuredObject.mockResolvedValueOnce({
      status: "ok",
      model: "claude-haiku-4-5",
      object: { disposition: "summarize", summary: richSummary },
      tokenUsage: { inputTokens: 8_000, outputTokens: 180, totalTokens: 8_180 },
    });
    const overCapDecision = await helper.evaluateAutomatic!(
      {
        ...evidence,
        bytes: Buffer.byteLength(fullOverCapOutput),
        providerCapBytes: 10_240,
        helperInput: fullOverCapOutput,
      },
      new AbortController().signal,
    );
    expect(overCapDecision?.action).toBe("summarize");
    expect(Buffer.byteLength(overCapDecision?.summary ?? "")).toBeGreaterThan(700);
    const lastHelperRequest = f.claude.generateStructuredObject.mock.calls.at(-1)![0];
    expect(lastHelperRequest.prompt).toContain("MARKER_AT_15KB");
    expect(lastHelperRequest.prompt).toContain("MARKER_AT_30KB");

    // 6. Over providerCapBytes: if helper still answers pass_through, fall back to digest
    // instead of letting the harness blindly chop the raw output.
    fetch.mockResolvedValueOnce(Response.json({
      answers: [
        { type: "predicate", name: "miss", probability: 0.05 },
        { type: "predicate", name: "needs_exact_text", probability: 0.2 },
        { type: "predicate", name: "summary", probability: 0.4 },
        { type: "score", name: "noise", score: 0.3 },
      ],
    }));
    f.claude.generateStructuredObject.mockResolvedValueOnce({
      status: "ok",
      model: "claude-haiku-4-5",
      object: { disposition: "pass_through", summary: "Keep raw." },
      tokenUsage: { inputTokens: 4_000, outputTokens: 20, totalTokens: 4_020 },
    });
    const blockedPass = await helper.evaluateAutomatic!(
      { ...evidence, bytes: 18_000, providerCapBytes: 10_240, helperInput: "x".repeat(18_000) },
      new AbortController().signal,
    );
    expect(blockedPass?.action).toBe("digest");
  } finally { fetch.mockRestore(); }
});

it("decouples >=10 KiB helper routing from providerCapBytes across Codex, Claude, Antigravity, and OpenCode and honors needs_exact_text pass-through", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom<"codex" | "claude" | "acp:antigravity" | "acp:opencode">("codex", "claude", "acp:antigravity", "acp:opencode"),
      fc.integer({ min: 10_240, max: 39_500 }),
      fc.double({ min: 0.29, max: 0.64, noNaN: true }),
      async (origin, bytes, jevSummaryScore) => {
        const providerCapBytes = origin === "acp:antigravity"
          ? 10_240
          : origin === "acp:opencode"
            ? 51_200
            : origin === "claude"
              ? 30_000
              : 40_000;
        const f = fixture("jev", true);
        const codex = {
          generateStructuredObject: vi.fn<NonNullable<BackendClient["generateStructuredObject"]>>(
            async () => ({
              status: "ok",
              model: "gpt-6-luna",
              object: { disposition: "summarize", summary: "Real helper summary preserving failures and filenames." },
              tokenUsage: { inputTokens: 2_500, outputTokens: 80, totalTokens: 2_580 },
            }),
          ),
        };
        const settings = {
          ...f.settings,
          resolveTokenMiserSummarizer: () => "helper" as const,
          resolveDecisionModelSettings: () => ({
            model: "jev" as const,
            local: { model: "clef-test", endpoint: "http://localhost:8040" },
            jev: { model: "jev-1.14.0" },
          }),
        };
        const helper = boundedCommandHelper(settings, codex, undefined, { ...f.route, origin })!;
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({
          model: "jev-1.14.0",
          answers: {
            miss: { noul: 0.05 },
            needs_exact_text: { noul: 0.1 },
            summary: { noul: jevSummaryScore },
            noise: { probabilities: { clear: 0.25, noisy: 0.75 } },
          },
        }));
        try {
          const decision = await helper.evaluateAutomatic!(
            {
              ...evidence,
              command: "cargo test",
              bytes,
              providerCapBytes,
              helperInput: "x".repeat(Math.min(bytes, 16_000)),
            },
            new AbortController().signal,
          );
          expect(codex.generateStructuredObject).toHaveBeenCalledTimes(1);
          expect(decision?.action).toBe("summarize");
          expect(decision?.summary).toContain("Real helper summary");
          expect(decision?.helperUsage).toMatchObject({
            helperBackend: "codex",
            model: "gpt-6-luna",
          });
          expect(decision?.helperRouteReason).toBe(bytes > providerCapBytes ? "over_cap" : "size_threshold");
        } finally {
          fetchSpy.mockRestore();
        }
      },
    ),
    { numRuns: 15 },
  );

  // Clean source/diff under provider cap with high needs_exact_text passes through directly without invoking helper.
  const f = fixture("jev", true);
  const codex = {
    generateStructuredObject: vi.fn<NonNullable<BackendClient["generateStructuredObject"]>>(),
  };
  const settings = {
    ...f.settings,
    resolveTokenMiserSummarizer: () => "helper" as const,
    resolveDecisionModelSettings: () => ({
      model: "jev" as const,
      local: { model: "clef-test", endpoint: "http://localhost:8040" },
      jev: { model: "jev-1.14.0" },
    }),
  };
  const helper = boundedCommandHelper(settings, codex, undefined, { ...f.route, origin: "codex" })!;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({
    model: "jev-1.14.0",
    answers: {
      miss: { noul: 0.02 },
      needs_exact_text: { noul: 0.85 },
      summary: { noul: 0.45 },
      noise: { probabilities: { clear: 0.45, noisy: 0.55 } },
    },
  }));
  try {
    const decision = await helper.evaluateAutomatic!(
      { ...evidence, command: "git diff", bytes: 18_000, providerCapBytes: 40_000 },
      new AbortController().signal,
    );
    expect(decision?.action).toBe("pass_through");
    expect(codex.generateStructuredObject).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }

  // Transient gate failure (503 / timeout) on >=10 KiB output must fall through to the
  // configured helper instead of degrading into a raw head/tail digest.
  const fFail = fixture("jev", true);
  const codexFallback = {
    generateStructuredObject: vi.fn<NonNullable<BackendClient["generateStructuredObject"]>>(
      async () => ({
        status: "ok",
        model: "gpt-6-luna",
        object: { disposition: "summarize", summary: "Recovered helper summary after gate 503." },
        tokenUsage: { inputTokens: 2_000, outputTokens: 60, totalTokens: 2_060 },
      }),
    ),
  };
  const fallbackSettings = {
    ...fFail.settings,
    resolveTokenMiserSummarizer: () => "helper" as const,
    resolveDecisionModelSettings: () => ({
      model: "jev" as const,
      local: { model: "clef-test", endpoint: "http://localhost:8040" },
      jev: { model: "jev-1.14.0" },
    }),
  };
  const fallbackHelper = boundedCommandHelper(fallbackSettings, codexFallback, undefined, { ...fFail.route, origin: "codex" })!;
  const failFetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({ error: { code: "overloaded" } }, { status: 503 }),
  );
  try {
    const recovered = await fallbackHelper.evaluateAutomatic!(
      { ...evidence, command: "cargo test", bytes: 18_000, providerCapBytes: 40_000, helperInput: "x".repeat(18_000) },
      new AbortController().signal,
    );
    expect(codexFallback.generateStructuredObject).toHaveBeenCalledTimes(1);
    expect(recovered?.action).toBe("summarize");
    expect(recovered?.helperRouteReason).toBe("size_threshold");
    expect(recovered?.summary).toContain("Recovered helper summary");
  } finally {
    failFetch.mockRestore();
  }
});

it("gives automatic helper summarization at least a 30s budget and emits at most one warning per outcome", async () => {
  expect(AUTOMATIC_HELPER_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
  expect(DEFAULT_MAX_WAIT_ITERATIONS * 25).toBeGreaterThan(
    GATE_TIMEOUT_MS + AUTOMATIC_HELPER_TIMEOUT_MS,
  );

  vi.useFakeTimers();
  try {
    // 1. A 15s helper turn must NOT time out (pre-fix 10s timeout failed here).
    tokenMiserLogMock.warn.mockClear();
    const slow = fixture("none", true);
    const slowHelper = boundedCommandHelper(slow.settings, {}, undefined, slow.route)!;
    slow.claude.generateStructuredObject.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      return {
        status: "ok",
        model: "gpt-6-luna",
        object: { disposition: "summarize", summary: "Completed in 15s." },
        tokenUsage: { inputTokens: 8_000, outputTokens: 120, totalTokens: 8_120 },
      };
    });
    const slowPromise = slowHelper.evaluateAutomatic!(
      { ...evidence, bytes: 20_000, providerCapBytes: 10_240, helperInput: "x".repeat(20_000) },
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(15_000);
    const slowDecision = await slowPromise;
    expect(slowDecision?.action).toBe("summarize");
    expect(slowDecision?.summary).toBe("Summary: Completed in 15s.");
    expect(tokenMiserLogMock.warn).not.toHaveBeenCalled();

    // 2. Property over helper outcomes: warning count invariant
    //    - ok / lifetime_abort -> 0 warnings
    //    - timeout / non_abort_failure -> exactly 1 warning (never duplicate timeout + cancelled)
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("ok", "non_abort_failure", "timeout", "lifetime_abort"),
        fc.integer({ min: 1, max: 25 }),
        async (outcome, cleanupDelayMs) => {
          tokenMiserLogMock.warn.mockClear();
          const onUsage = vi.fn(async () => undefined);
          const f = fixture("none", true);
          const helper = boundedCommandHelper(f.settings, {}, onUsage, f.route)!;
          const controller = new AbortController();

          f.claude.generateStructuredObject.mockImplementationOnce(async (req) => {
            if (outcome === "ok") {
              return {
                status: "ok",
                model: "gpt-6-luna",
                object: { disposition: "summarize", summary: "Concise summary." },
                tokenUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
              };
            }
            if (outcome === "non_abort_failure") {
              return { status: "failed", reason: "codex_title_turn_failed" };
            }
            // Simulate Codex helper turn cancellation cleanup finishing slightly after abort.
            return await new Promise((resolve) => {
              const finish = () => {
                setTimeout(() => {
                  resolve({ status: "failed", reason: "codex_helper_turn_cancelled" });
                }, cleanupDelayMs);
              };
              if (req.signal?.aborted) finish();
              else req.signal?.addEventListener("abort", finish, { once: true });
            });
          });

          const promise = helper.evaluateAutomatic!(
            { ...evidence, bytes: 20_000, providerCapBytes: 10_240, helperInput: "x".repeat(20_000) },
            controller.signal,
          );

          if (outcome === "timeout") {
            await vi.advanceTimersByTimeAsync(AUTOMATIC_HELPER_TIMEOUT_MS + 10);
          } else if (outcome === "lifetime_abort") {
            controller.abort();
            await vi.advanceTimersByTimeAsync(cleanupDelayMs + 5);
          }

          const decision = await promise;
          // Flush post-abort helper cleanup to catch duplicate logging from orphaned promise.
          await vi.advanceTimersByTimeAsync(cleanupDelayMs + 50);

          if (outcome === "ok") {
            expect(decision?.action).toBe("summarize");
            expect(tokenMiserLogMock.warn).toHaveBeenCalledTimes(0);
          } else if (outcome === "lifetime_abort") {
            expect(decision?.action).toBe("digest");
            expect(tokenMiserLogMock.warn).toHaveBeenCalledTimes(0);
          } else if (outcome === "timeout") {
            expect(decision?.action).toBe("digest");
            expect(tokenMiserLogMock.warn).toHaveBeenCalledTimes(1);
            expect(String(tokenMiserLogMock.warn.mock.calls[0]?.[0])).toContain("timed out");
          } else {
            expect(decision?.action).toBe("digest");
            expect(tokenMiserLogMock.warn).toHaveBeenCalledTimes(1);
            expect(String(tokenMiserLogMock.warn.mock.calls[0]?.[0])).toContain("did not complete");
          }
        },
      ),
      { numRuns: 20 },
    );
  } finally {
    vi.useRealTimers();
  }
});
