import { describe, expect, it, vi } from "vitest";
import {
  evaluateCodexModelProviderTestVerdict,
  formatProviderConnectionError,
  type CodexModelProviderSettings,
} from "@pwragent/shared/codex-model-providers";
import { CodexModelProviderCatalog } from "../app-server/codex-model-provider-catalog";

/**
 * A disposable OpenAI-compatible `/models` endpoint per provider. Each serves
 * its own catalog, in pages when it has more than `pageSize` models, and
 * answers only to its own key.
 */
type FakeEndpoint = {
  baseUrl: string;
  key?: string;
  models?: string[];
  pageSize?: number;
  /** Report `has_more` forever, past the end of `models`. */
  endless?: boolean;
  status?: number;
  errorMessage?: string;
};

function fakeFetch(endpoints: FakeEndpoint[]) {
  const requests: Array<{ url: string; authorization?: string }> = [];
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const authorization = (init?.headers as Record<string, string> | undefined)?.authorization;
    requests.push({ url: input, ...(authorization ? { authorization } : {}) });
    const url = new URL(input);
    const endpoint = endpoints.find((candidate) => input.startsWith(`${candidate.baseUrl}/models`));
    if (!endpoint) return new Response("{}", { status: 404 });
    if (endpoint.status) {
      return new Response(JSON.stringify({ error: { message: endpoint.errorMessage ?? "failed" } }), { status: endpoint.status });
    }
    if (endpoint.key && authorization !== `Bearer ${endpoint.key}`) {
      return new Response(JSON.stringify({ error: { message: "Incorrect API key provided" } }), { status: 401 });
    }
    const after = url.searchParams.get("after");
    const pageSize = endpoint.pageSize ?? endpoint.models?.length ?? 0;
    if (endpoint.endless) {
      const start = after ? Number(after.slice("m-".length)) + 1 : 0;
      const data = Array.from({ length: pageSize }, (_, index) => ({ id: `m-${start + index}`, object: "model" }));
      return new Response(JSON.stringify({ object: "list", data, has_more: true, last_id: data.at(-1)!.id }));
    }
    const models = endpoint.models ?? [];
    const start = after ? models.indexOf(after) + 1 : 0;
    const page = models.slice(start, start + pageSize);
    const hasMore = start + pageSize < models.length;
    return new Response(JSON.stringify({
      object: "list",
      data: page.map((id) => ({ id, object: "model" })),
      ...(endpoint.pageSize ? { has_more: hasMore, ...(page.length ? { last_id: page.at(-1) } : {}) } : {}),
    }));
  });
  return { fetch, requests };
}

const mathos: CodexModelProviderSettings = { id: "mathos", name: "MathOS", baseUrl: "https://mathos.example/v1" };
const refuseless: CodexModelProviderSettings = {
  id: "refuseless",
  name: "Refuseless",
  baseUrl: "https://api.refuseless.example/v1",
  models: ["gpt-oss-120b"],
};

describe("CodexModelProviderCatalog catalogs", () => {
  it("lists a provider's whole catalog across pages", async () => {
    const models = Array.from({ length: 450 }, (_, index) => `mathos-model-${index}`);
    const { fetch, requests } = fakeFetch([{ baseUrl: mathos.baseUrl, key: "mathos-key", models, pageSize: 100 }]);
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [mathos],
      resolveKeys: async () => ({ mathos: "mathos-key" }),
      fetch,
    });
    const options = await catalog.listModelOptions();
    expect(options.map((option) => option.id)).toEqual(models.map((model) => `@mathos/${model}`));
    expect(requests).toHaveLength(5);
    expect(requests[1].url).toBe(`${mathos.baseUrl}/models?after=mathos-model-99`);
    expect(catalog.catalogStates()).toEqual([
      { id: "mathos", name: "MathOS", status: "ready", listedCount: 0, discoveredCount: 450, readAt: expect.any(Number) },
    ]);
  });

  it("lists a large single-page catalog past 200 models", async () => {
    const models = Array.from({ length: 640 }, (_, index) => `m-${index}`);
    const { fetch } = fakeFetch([{ baseUrl: mathos.baseUrl, models }]);
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [mathos],
      resolveKeys: async () => ({}),
      fetch,
    });
    expect(await catalog.listModelOptions()).toHaveLength(640);
  });

  it("stops at its model limit and says the catalog has more", async () => {
    const { fetch, requests } = fakeFetch([{ baseUrl: mathos.baseUrl, models: [], pageSize: 100, endless: true }]);
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [mathos],
      resolveKeys: async () => ({}),
      fetch,
    });
    expect(await catalog.listModelOptions()).toHaveLength(2_000);
    expect(requests.length).toBeLessThanOrEqual(20);
    expect(catalog.catalogStates()[0]).toMatchObject({ status: "ready", discoveredCount: 2_000, truncated: true });
  });

  it("keeps two providers' identical model ids apart and reads each with its own key and URL", async () => {
    const { fetch, requests } = fakeFetch([
      { baseUrl: mathos.baseUrl, key: "mathos-key", models: ["gpt-oss-120b", "mathos-coder"] },
      { baseUrl: refuseless.baseUrl, key: "refuseless-key", models: ["gpt-oss-120b"] },
    ]);
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [mathos, refuseless],
      resolveKeys: async () => ({ mathos: "mathos-key", refuseless: "refuseless-key" }),
      fetch,
    });
    const options = await catalog.listModelOptions();
    expect(options.map((option) => [option.id, option.label, option.providerLabel])).toEqual([
      ["@mathos/gpt-oss-120b", "gpt-oss-120b", "MathOS"],
      ["@mathos/mathos-coder", "mathos-coder", "MathOS"],
      ["@refuseless/gpt-oss-120b", "gpt-oss-120b", "Refuseless"],
    ]);
    for (const request of requests) {
      const key = request.url.startsWith(mathos.baseUrl) ? "mathos-key" : "refuseless-key";
      expect(request.authorization).toBe(`Bearer ${key}`);
    }
  });

  // Counterexample: a key saved before named keys sat beside a hand-edited
  // Authorization header, and fetch merged both into one header value.
  it("sends a provider's own key alone as its Authorization, leaving out a gateway Authorization", async () => {
    const sent: Array<[string, string][]> = [];
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [{ ...mathos, headers: [{ name: "Authorization", source: "value", value: "Bearer gateway" }] }],
      resolveKeys: async () => ({ mathos: "mathos-key" }),
      resolveGateway: async () => ({ headers: { Authorization: "Bearer gateway", "X-Team": "tools" }, query: [] }),
      fetch: async (_input: string, init?: RequestInit) => {
        sent.push([...new Headers(init?.headers as Record<string, string>).entries()]);
        return new Response(JSON.stringify({ data: [{ id: "m" }] }), { status: 200 });
      },
    });
    await catalog.listModelOptions();
    expect(sent.length).toBeGreaterThan(0);
    for (const headers of sent) {
      expect(Object.fromEntries(headers)).toMatchObject({ authorization: "Bearer mathos-key", "x-team": "tools" });
    }
  });

  it("reports a failed read truthfully, keeps the listed models, and never returns the key", async () => {
    const { fetch } = fakeFetch([
      { baseUrl: mathos.baseUrl, status: 401, errorMessage: "Incorrect API key provided: sk-live-ABCDEFGH1234. Check it." },
      { baseUrl: refuseless.baseUrl, status: 503, errorMessage: "upstream unavailable for sk-live-ABCDEFGH1234" },
    ]);
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [mathos, refuseless, { ...refuseless, id: "listed", name: "Listed", discoverModels: false }],
      resolveKeys: async () => ({ mathos: "sk-live-ABCDEFGH1234", refuseless: "sk-live-ABCDEFGH1234" }),
      fetch,
    });
    const options = await catalog.listModelOptions();
    expect(options.map((option) => option.id)).toEqual(["@refuseless/gpt-oss-120b", "@listed/gpt-oss-120b"]);
    const states = catalog.catalogStates();
    expect(states).toEqual([
      { id: "mathos", name: "MathOS", status: "unavailable", listedCount: 0, error: "HTTP 401: Incorrect API key provided: [key]. Check it." },
      { id: "refuseless", name: "Refuseless", status: "unavailable", listedCount: 1, error: "HTTP 503: upstream unavailable for [key]" },
      { id: "listed", name: "Listed", status: "off", listedCount: 1 },
    ]);
    expect(JSON.stringify(states)).not.toContain("ABCDEFGH");
  });

  it("offers only the listed models after a later read fails, then recovers", async () => {
    let now = 0;
    let down = false;
    const fetch = vi.fn(async () => down
      ? new Response(JSON.stringify({ error: { message: "maintenance" } }), { status: 503 })
      : new Response(JSON.stringify({ data: [{ id: "gpt-oss-120b" }, { id: "mathos-coder" }] })));
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [{ ...mathos, models: ["gpt-oss-120b"] }],
      resolveKeys: async () => ({}),
      fetch,
      now: () => now,
    });
    expect(await catalog.listModelOptions()).toHaveLength(2);
    down = true;
    now += 11 * 60_000;
    expect((await catalog.listModelOptions()).map((option) => option.id)).toEqual(["@mathos/gpt-oss-120b"]);
    expect(catalog.catalogStates()[0]).toMatchObject({ status: "unavailable", error: "HTTP 503: maintenance" });
    down = false;
    now += 2 * 60_000;
    expect(await catalog.listModelOptions()).toHaveLength(2);
    expect(catalog.catalogStates()[0]).toMatchObject({ status: "ready", discoveredCount: 2 });
  });

  it("keeps an invalidated read waiting for keys out of the current catalog", async () => {
    const oldKeys = Promise.withResolvers<{ mathos: string }>();
    const endpoint = { baseUrl: mathos.baseUrl, models: ["current"], key: "new-key" };
    const { fetch } = fakeFetch([endpoint]);
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [mathos],
      resolveKeys: vi.fn(async () => ({ mathos: endpoint.key })).mockReturnValueOnce(oldKeys.promise),
      fetch,
    });

    const oldRead = catalog.listModelOptions();
    catalog.invalidate();
    oldKeys.resolve({ mathos: "old-key" });
    await oldRead;

    expect((await catalog.listModelOptions()).map(({ id }) => id)).toEqual(["@mathos/current"]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("discards a provider reply that arrives after its read was invalidated", async () => {
    const oldReply = Promise.withResolvers<Response>();
    const oldRequestStarted = Promise.withResolvers<void>();
    const fetch = vi.fn(async () => new Response("{}", { status: 503 }))
      .mockImplementationOnce(() => {
        oldRequestStarted.resolve();
        return oldReply.promise;
      });
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [mathos],
      resolveKeys: async () => ({}),
      fetch,
    });

    const oldRead = catalog.listModelOptions();
    await oldRequestStarted.promise;
    catalog.invalidate();
    expect(await catalog.listModelOptions()).toEqual([]);
    oldReply.resolve(new Response(JSON.stringify({ data: [{ id: "old" }] })));

    expect(await oldRead).toEqual([]);
    expect(catalog.knownCatalog()).toMatchObject({ models: [], states: [{ status: "unavailable" }] });
  });

  it("reports a provider as pending before its first read", () => {
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [mathos],
      resolveKeys: async () => ({}),
      fetch: vi.fn(),
    });
    expect(catalog.catalogStates()).toEqual([{ id: "mathos", name: "MathOS", status: "pending", listedCount: 0 }]);
  });

  it("stops paging when an endpoint repeats a page", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "same" }], has_more: true, last_id: "same" })));
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [mathos],
      resolveKeys: async () => ({}),
      fetch,
    });
    expect((await catalog.listModelOptions()).map((option) => option.id)).toEqual(["@mathos/same"]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("probes /chat/completions with reasoning_content detection and records harnessSupport verdict", async () => {
    const fetch = vi.fn(async (input: string) => {
      if (input.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "refuseless-r2" }] }), { status: 200 });
      }
      if (input.endsWith("/responses")) {
        return new Response(JSON.stringify({ error: { message: "Not found" } }), { status: 404 });
      }
      if (input.endsWith("/chat/completions")) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: "OK",
              reasoning_content: "Checking compatibility.",
            },
          }],
        }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [refuseless],
      resolveKeys: async () => ({ refuseless: "sk-secret-value-1234" }),
      fetch,
    });
    const result = await catalog.test(refuseless, "sk-secret-value-1234");
    expect(result.models.ok).toBe(true);
    expect(result.responses.ok).toBe(false);
    expect(result.chatCompletions).toMatchObject({
      ok: true,
      model: "gpt-oss-120b",
      reasoningContent: true,
    });
    expect(evaluateCodexModelProviderTestVerdict(result, refuseless.name)).toMatchObject({
      kind: "opencode-only",
      tone: "ok",
      chipLabel: "OpenCode only",
    });
    expect(catalog.catalogStates()[0]).toMatchObject({
      harnessSupport: "opencode-only",
    });
  });

  it("counts a chat completion cut off by the probe's token cap as a pass", async () => {
    // A reasoning model that spends all 16 tokens on hidden reasoning answers
    // with `content: null` and `finish_reason: "length"`: OpenCode can run it.
    const fetch = vi.fn(async (input: string) => {
      if (input.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "refuseless-r2" }] }), { status: 200 });
      }
      if (input.endsWith("/chat/completions")) {
        return new Response(JSON.stringify({
          choices: [{ finish_reason: "length", message: { role: "assistant", content: null } }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { message: "Not found" } }), { status: 404 });
    });
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [refuseless],
      resolveKeys: async () => ({ refuseless: "sk-secret-value-1234" }),
      fetch,
    });
    const result = await catalog.test(refuseless, "sk-secret-value-1234");
    expect(result.chatCompletions).toMatchObject({ ok: true });
    expect(result.chatCompletions?.reasoningContent).toBeUndefined();
  });

  it("oracle: evaluates every {responses, chatCompletions} verdict combination", () => {
    const cases: Array<{
      responsesOk: boolean;
      chatOk: boolean;
      expectedKind: string;
      expectedText: RegExp;
    }> = [
      { responsesOk: true, chatOk: true, expectedKind: "both", expectedText: /Works on Codex and OpenCode/u },
      { responsesOk: false, chatOk: true, expectedKind: "opencode-only", expectedText: /Works on OpenCode as OC Refuseless/u },
      { responsesOk: true, chatOk: false, expectedKind: "codex-only", expectedText: /Works on Codex\. OpenCode needs \/chat\/completions/u },
      { responsesOk: false, chatOk: false, expectedKind: "neither", expectedText: /Neither harness can use it/u },
    ];
    for (const c of cases) {
      const verdict = evaluateCodexModelProviderTestVerdict(
        {
          responses: c.responsesOk ? { ok: true, model: "m1" } : { ok: false, error: "HTTP 404" },
          chatCompletions: c.chatOk ? { ok: true, model: "m1" } : { ok: false, error: "HTTP 404" },
        },
        "Refuseless",
      );
      expect(verdict.kind).toBe(c.expectedKind);
      expect(verdict.text).toMatch(c.expectedText);
    }
    expect(
      evaluateCodexModelProviderTestVerdict({
        responses: { ok: false, skipped: true },
        chatCompletions: { ok: false, skipped: true },
      }).kind,
    ).toBe("skipped");
  });

  it("maps 401/403, 429, network, and redirect errors to user-facing wording without leaking keys", async () => {
    expect(formatProviderConnectionError("HTTP 401: invalid key", "https://api.example.com/v1"))
      .toContain("rejected the API key");
    expect(formatProviderConnectionError("HTTP 429", "https://api.example.com/v1"))
      .toContain("is rate-limiting requests");
    expect(formatProviderConnectionError("fetch failed (ECONNREFUSED)", "https://api.example.com/v1"))
      .toBe("Couldn't reach api.example.com. Check the base URL and your connection.");
    expect(formatProviderConnectionError("unexpected redirect", "https://api.example.com/v1"))
      .toContain("refuses redirects");

    const fetch = vi.fn(async () => new Response(
      JSON.stringify({ error: { message: "bad key sk-secret-value-9999" } }),
      { status: 401 },
    ));
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [refuseless],
      resolveKeys: async () => ({}),
      fetch,
    });
    const result = await catalog.test(refuseless, "sk-secret-value-9999");
    expect(result.responses.error).toContain("rejected the API key");
    expect(result.responses.error).not.toContain("sk-secret-value-9999");
    expect(result.chatCompletions?.error).toContain("rejected the API key");
    expect(result.chatCompletions?.error).not.toContain("sk-secret-value-9999");
  });

  it("exposes standaloneCatalogState after discoverStandaloneEndpointModels", async () => {
    const { fetch } = fakeFetch([{ baseUrl: mathos.baseUrl, key: "mk", models: ["m-1", "m-2"] }]);
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [],
      resolveKeys: async () => ({}),
      fetch,
    });
    expect(catalog.standaloneCatalogState(mathos.baseUrl)).toEqual({ status: "pending" });
    await catalog.discoverStandaloneEndpointModels(mathos.baseUrl, "mk");
    expect(catalog.standaloneCatalogState(mathos.baseUrl)).toMatchObject({
      status: "ready",
      discoveredCount: 2,
    });
    // Default port and host casing normalize to the same endpoint key.
    expect(catalog.standaloneCatalogState("https://MATHOS.EXAMPLE:443/v1/")).toMatchObject({
      status: "ready",
      discoveredCount: 2,
    });
    catalog.invalidateStandaloneDiscovery("https://MATHOS.EXAMPLE:443/v1/");
    expect(catalog.standaloneCatalogState(mathos.baseUrl)).toEqual({ status: "pending" });
  });

  it("prunes stale testObservations on invalidate() while keeping configured providers", async () => {
    let activeProviders = [refuseless];
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "deepseek-v4" }] }), { status: 200 });
      }
      if (url.endsWith("/responses")) {
        return new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404 });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }),
        { status: 200 },
      );
    });
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => activeProviders,
      resolveKeys: async () => ({}),
      fetch,
    });
    await catalog.test(refuseless, "rk");
    await catalog.test({ id: "ephemeral-draft", name: "Draft", baseUrl: refuseless.baseUrl, models: ["deepseek-v4"] }, "rk");
    expect(catalog.catalogStates()[0]?.harnessSupport).toBe("opencode-only");

    catalog.invalidate();
    expect(catalog.catalogStates()[0]?.harnessSupport).toBe("opencode-only");

    // Removing the provider and invalidating drops its stale observation.
    activeProviders = [];
    catalog.invalidate();
    activeProviders = [refuseless];
    expect(catalog.catalogStates()[0]?.harnessSupport).toBeUndefined();
  });

  it("excludes OpenCode-only providers from Codex catalog reads while preserving OpenCode state lookup", async () => {
    const openCodeOnly = { ...refuseless, harnesses: ["opencode" as const] };
    const codexOnly = { ...mathos, harnesses: ["codex" as const] };
    const { fetch } = fakeFetch([
      { baseUrl: refuseless.baseUrl, key: "rk", models: ["glm-5.3"] },
      { baseUrl: mathos.baseUrl, key: "mk", models: ["mathos-1"] },
    ]);
    const catalog = new CodexModelProviderCatalog({
      resolveProviders: () => [openCodeOnly, codexOnly],
      resolveKeys: async () => ({ [refuseless.id]: "rk", [mathos.id]: "mk" }),
      fetch,
    });

    const codexModels = await catalog.listModelOptions();
    expect(codexModels.map((model) => model.providerId)).toEqual([mathos.id]);
    expect(catalog.catalogStates().map((state) => state.id)).toEqual([mathos.id]);
    expect(catalog.knownCatalog().states.map((state) => state.id)).toEqual([mathos.id]);

    // Resolving runtime discovery for the OpenCode-only provider populates state for OpenCode
    // without exposing it in Codex's catalogStates().
    await catalog.resolveRuntimeProvider(openCodeOnly);
    expect(catalog.catalogStates().map((state) => state.id)).toEqual([mathos.id]);
    const allStates = catalog.catalogStatesForProviders([openCodeOnly, codexOnly]);
    expect(allStates.find((state) => state.id === refuseless.id)).toMatchObject({
      id: refuseless.id,
      status: "ready",
      discoveredCount: 1,
    });
  });
});
