import { readFile, stat } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { once } from "node:events";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import {
  type CodexModelProviderSettings,
  usesPortableCodexToolDiscovery,
  validateCodexModelProviders,
} from "@pwragent/shared/codex-model-providers";
import { desktopSettingsPatchToEdits, parseDesktopSettingsToml } from "../settings/desktop-config";
import { applyTomlEdits, parseTomlTables } from "../settings/toml-editor";
import { prepareProviderModelRuntime } from "../codex-app-server/provider-model-runtime";
import {
  createProviderRuntimeResourceController,
  preparePortableProviderRuntime,
} from "../codex-app-server/portable-provider-runtime";
import {
  createPortableSseFrameParser,
  portableThreadRequest,
  startPortableCodeModeTransport,
} from "../codex-app-server/portable-code-mode-transport.mjs";
import { CodexModelProviderCatalog } from "../app-server/codex-model-provider-catalog";
import { normalizeConfigDomains } from "../settings/config-store/config-domains";

const provider: CodexModelProviderSettings = {
  id: "flint", name: "Flint", baseUrl: "https://fixture.example/v1", models: ["fixture"], toolDiscovery: "portable",
};

it("invalidates the launch in both discovery-mode directions without invalidating executable discovery", () => {
  fc.assert(fc.property(fc.boolean(), fc.boolean(), (native, verified) => {
    const configured = { ...provider, modelMetadata: [{ id: "fixture", supportsSearchTool: native, supportsPortableDiscovery: verified }] };
    const project = (entry: CodexModelProviderSettings) => normalizeConfigDomains({ config: { models: { codex: { providers: [entry] } } } }).providers;
    const portable = project(configured);
    const direct = project({ ...configured, toolDiscovery: undefined });
    expect(portable.codex.runtimeFingerprint).not.toBe(direct.codex.runtimeFingerprint);
    expect(portable.codex.dependencyFingerprint).toBe(direct.codex.dependencyFingerprint);
    expect(project({ ...configured, toolDiscovery: "portable" })).toEqual(portable);
    expect(portable.gemini).toEqual(direct.gemini);
  }));
});

it("forwards configured provider headers while rebuilding HTTP framing after translation", async () => {
  await fc.assert(fc.asyncProperty(fc.uuid(), fc.uuid(), async (project, token) => {
    const send = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
      return new Response(JSON.stringify({ status: "completed", output: [] }));
    });
    const runtime = await preparePortableProviderRuntime(provider, "fixture-key", { fetch: send });
    try {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const request = httpRequest(`${runtime.baseUrl}/responses`, { method: "POST", headers: {
          Authorization: "Bearer fixture-key", "OpenAI-Project": project, "X-API-Key": token,
          "X-Account": "fixture-account", Connection: "x-local-only", "X-Local-Only": "private",
        } }, response => {
          response.resume();
          response.on("end", () => resolve(response.statusCode));
          response.on("error", reject);
        });
        request.on("error", reject);
        request.end(JSON.stringify({ tools: [{ type: "custom", name: "exec", format: { type: "grammar", syntax: "lark" } }] }));
      });
      expect(status).toBe(200);
      expect(send).toHaveBeenCalledOnce();
      const headers = new Headers(send.mock.calls[0][1]?.headers);
      expect(headers.get("openai-project")).toBe(project);
      expect(headers.get("x-api-key")).toBe(token);
      expect(headers.get("x-account")).toBe("fixture-account");
      expect(headers.get("authorization")).toBe("Bearer fixture-key");
      expect(headers.get("host")).toBeNull();
      expect(headers.get("connection")).toBeNull();
      expect(headers.get("x-local-only")).toBeNull();
      expect(headers.get("content-length")).toBeNull();
      expect(headers.get("content-type")).toBe("application/json");
    } finally { await runtime.close(); }
  }), { numRuns: 5 });
});

it("preserves header authentication and account selection through the real Responses and Bonsai forwarding paths", async () => {
  for (const compatibility of [undefined, "bonsai"] as const) for (const streaming of [false, true]) {
    const received: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
    const upstream = createServer(async (request, response) => {
      response.setHeader("Content-Type", "application/json");
      if (request.url !== "/v1/responses") {
        response.end(JSON.stringify(request.url === "/v1/models" ? { data: [{ id: "fixture" }] }
          : { model_alias: "fixture", modalities: { vision: false } }));
        return;
      }
      let body = "";
      for await (const chunk of request) body += chunk;
      received.push({ headers: request.headers, body });
      const value = { status: "completed", output: [] };
      if (streaming) {
        response.setHeader("Content-Type", "text/event-stream");
        response.end(`data: ${JSON.stringify({ type: "response.completed", response: value })}\n\n`);
      } else response.end(JSON.stringify(value));
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    let runtime: Awaited<ReturnType<typeof preparePortableProviderRuntime>> | undefined;
    try {
      runtime = await preparePortableProviderRuntime({ ...provider, compatibility, baseUrl: `http://127.0.0.1:${address.port}/v1` });
      const result = await fetch(`${runtime.baseUrl}/responses`, { method: "POST", headers: {
        Authorization: "Bearer configured-header", "X-API-Key": "fixture-header-key", "OpenAI-Project": "fixture-project",
      }, body: JSON.stringify({ stream: streaming, tools: [{ type: "custom", name: "exec", format: { type: "grammar", syntax: "lark" } }] }) });
      expect(result.status).toBe(200);
      expect(await result.text()).toContain("completed");
      expect(received).toHaveLength(1);
      expect(received[0].headers).toMatchObject({ authorization: "Bearer configured-header", "x-api-key": "fixture-header-key", "openai-project": "fixture-project" });
      expect(Number(received[0].headers["content-length"])).toBe(Buffer.byteLength(received[0].body));
      expect(received[0].headers.host).toBe(`127.0.0.1:${address.port}`);
    } finally {
      await runtime?.close();
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  }
});

it("round-trips portable selection and its verification independently of native support", () => {
  fc.assert(fc.property(fc.boolean(), fc.boolean(), fc.integer({ min: 1024, max: 2_000_000 }), (native, portable, contextWindowCap) => {
    const configured = { ...provider, contextWindowCap, modelMetadata: [{ id: "fixture", supportsSearchTool: native, supportsPortableDiscovery: portable }] };
    const text = '# Keep this comment\n[models.codex]\nprofile = "work"\n';
    const written = applyTomlEdits(text, desktopSettingsPatchToEdits({ models: { codex: { providers: [configured] } } }, parseTomlTables(text, "test")));
    expect(parseDesktopSettingsToml(written, "test").models?.codex?.providers).toEqual([configured]);
    expect(written).toContain("# Keep this comment");
    expect(written).toContain('profile = "work"');
    expect(validateCodexModelProviders([configured])).toEqual([configured]);
  }));
});

it("preserves portable discovery and native metadata while applying provider context budgets", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({ min: 1024, max: 2_000_000 }), fc.integer({ min: 1024, max: 2_000_000 }), async (native, contextWindow, contextWindowCap) => {
    const configured = { ...provider, contextWindowCap, modelMetadata: [{ id: "fixture", contextWindow, supportsSearchTool: native }] };
    const budget = Math.min(contextWindow, contextWindowCap);
    const runtime = await prepareProviderModelRuntime(configured);
    const file = JSON.parse(runtime.overrides.find(value => value.startsWith("model_catalog_json="))!.slice("model_catalog_json=".length)) as string;
    try {
      expect(JSON.parse(await readFile(file, "utf8")).models[0]).toMatchObject({
        tool_mode: "code_mode_only", supports_search_tool: true,
        context_window: budget, max_context_window: budget, auto_compact_token_limit: Math.floor(budget * 0.75),
      });
      expect(runtime.overrides).toContain(`model_context_window=${budget}`);
      expect(runtime.overrides).toContain(`model_auto_compact_token_limit=${Math.floor(budget * 0.75)}`);
      expect(configured.modelMetadata[0].supportsSearchTool).toBe(native);
      expect(configured.modelMetadata[0].contextWindow).toBe(contextWindow);
      expect(runtime.overrides.some(value => /mcp_servers|apps=false|plugins=false/.test(value))).toBe(false);
    } finally { await runtime.close(); }
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  }), { numRuns: 10, examples: [[false, 1048576, 32768], [true, 32768, 1048576]] });
});

it("retains whole-table request policy while supplying required Code Mode features on every admission path", () => {
  fc.assert(fc.property(fc.constantFrom("thread/start", "thread/resume", "thread/fork"), fc.boolean(), (method, apps) => {
    const config = { features: { apps, hooks: false }, mcp_servers: { private_fixture: { enabled: false } }, notify: [] };
    const request = { id: 17, method, params: { config, model: "fixture" } };
    const result = JSON.parse(portableThreadRequest(JSON.stringify(request)));
    expect(result).toEqual({ ...request, params: { ...request.params, config: { ...config,
      features: { ...config.features, code_mode: true, code_mode_only: true, code_mode_tool_search: true } } } });
  }));
  const configured = JSON.parse(portableThreadRequest(JSON.stringify({ method: "thread/start", params: {
    config: { features: { code_mode: { enabled: false, max_output_tokens_ceiling: 500 } } },
  } })));
  expect(configured.params.config.features.code_mode).toEqual({ enabled: true, max_output_tokens_ceiling: 500 });
});

it("omits portable definitions only from the harness's title requests", async () => {
  const send = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    new Response(JSON.stringify({ status: "completed", output: [] })));
  const runtime = await preparePortableProviderRuntime(provider, undefined, { fetch: send });
  try {
    await fc.assert(fc.asyncProperty(fc.uuid(), fc.boolean(), fc.boolean(), async (threadId, title, sameThread) => {
      const input = [{ type: "message", role: "user", content: "Name this thread" }];
      const text = { format: { type: "json_schema", name: "codex_output_schema", schema: { type: "object" } } };
      const request = {
        model: "fixture", input, text, tool_choice: "auto", parallel_tool_calls: true,
        tools: [{ type: "custom", name: "exec", format: { type: "grammar", syntax: "lark" } },
          { type: "function", name: "wait" }],
      };
      const response = await fetch(`${runtime.baseUrl}/responses`, {
        method: "POST",
        headers: {
          "thread-id": threadId,
          "x-codex-turn-metadata": JSON.stringify({
            thread_source: title ? "thread_title" : "user",
            thread_id: sameThread ? threadId : "different-thread",
            request_kind: "turn",
          }),
        },
        body: JSON.stringify(request),
      });
      await response.text();
      expect(response.status).toBe(200);
      const body = JSON.parse(send.mock.lastCall![1]?.body as string);
      expect(body).toMatchObject({ model: request.model, input, text });
      if (title && sameThread) {
        expect(body).toMatchObject({ tools: [], tool_choice: "none", parallel_tool_calls: false });
      } else {
        expect(body.tools).toHaveLength(2);
        expect(body.tool_choice).toBe("auto");
      }
    }), { numRuns: 5, examples: [["title-thread", true, true]] });
  } finally { await runtime.close(); }
});

it.each(["none", "function_call", "function_call_output", "previous_response_id"] as const)(
  "strips Responses Lite title definitions and rejects actual tool history (%s)",
  async (history) => {
    const send = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({ status: "completed", output: [] })));
    const runtime = await preparePortableProviderRuntime(provider, undefined, { fetch: send });
    const message = { type: "message", role: "user", content: [{ type: "input_text", text: "Name this sample thread." }] };
    const text = { format: { type: "json_schema", name: "codex_output_schema", schema: { type: "object" } } };
    try {
      const response = await fetch(`${runtime.baseUrl}/responses`, {
        method: "POST",
        headers: {
          "thread-id": "title-thread",
          "x-codex-turn-metadata": JSON.stringify({
            thread_source: "thread_title", thread_id: "title-thread", request_kind: "turn",
          }),
        },
        body: JSON.stringify({
          model: "portable-fixture",
          // Codex 0.172.0 with use_responses_lite emits its definitions as a developer input item.
          input: [{
            type: "additional_tools", id: "msg_tools", role: "developer",
            tools: [{ type: "namespace", name: "functions", tools: [
              { type: "custom", name: "exec", format: { type: "grammar", syntax: "lark" } },
              { type: "function", name: "wait" },
            ] }],
          }, message, ...(history === "none" || history === "previous_response_id" ? [] : [{ type: history, call_id: "call_fixture" }])],
          ...(history === "previous_response_id" ? { previous_response_id: "resp_fixture" } : {}),
          text,
        }),
      });
      await response.text();
      if (history === "none") {
        expect(response.status).toBe(200);
        expect(send).toHaveBeenCalledOnce();
        expect(JSON.parse(send.mock.lastCall![1]?.body as string)).toMatchObject({
          model: "portable-fixture", input: [message], text, tools: [], tool_choice: "none",
        });
      } else {
        expect(response.status).toBe(400);
        expect(send).not.toHaveBeenCalled();
      }
    } finally { await runtime.close(); }
  },
);

it("rejects a tool call returned for a tool-free title", async () => {
  const send = vi.fn(async () => new Response(JSON.stringify({
    status: "completed", output: [{ type: "custom_tool_call", name: "exec", input: "" }],
  })));
  const runtime = await preparePortableProviderRuntime(provider, undefined, { fetch: send });
  try {
    const response = await fetch(`${runtime.baseUrl}/responses`, {
      method: "POST",
      headers: {
        "thread-id": "title-thread",
        "x-codex-turn-metadata": JSON.stringify({
          thread_source: "thread_title", thread_id: "title-thread", request_kind: "turn",
        }),
      },
      body: JSON.stringify({ model: "fixture", input: "Name this thread" }),
    }).catch(() => null);
    // The bridge aborts response delivery if the provider returns a tool call.
    expect(send).toHaveBeenCalledOnce();
    expect(response).toBeNull();
  } finally { await runtime.close(); }
});

it("uses the owner's scoped credential and Responses endpoint, then disposes the local transport", async () => {
  const send = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-key");
    expect(init?.redirect).toBe("error");
    const body = JSON.parse(init?.body as string);
    return new Response(JSON.stringify({ status: "completed", output: [{ type: "function_call", name: body.tools[0].name,
      call_id: "fixture-call", arguments: JSON.stringify({ code: "text(1);" }) }] }), { headers: { "Content-Type": "application/json" } });
  });
  const runtime = await preparePortableProviderRuntime(provider, "fixture-key", { fetch: send });
  try {
    expect(runtime.overrides.join(" ")).not.toContain("fixture-key");
    const denied = await fetch(`${runtime.baseUrl}/responses`, { method: "POST", body: "{}" });
    expect(denied.status).toBe(401);
    expect(send).not.toHaveBeenCalled();
    const result = await fetch(`${runtime.baseUrl}/responses`, { method: "POST", headers: { Authorization: "Bearer fixture-key" }, body: JSON.stringify({ model: "fixture", tools: [{
      type: "custom", name: "exec", description: "Run Code Mode", format: { type: "grammar", syntax: "lark" },
    }] }) });
    expect(await result.json()).toMatchObject({ output: [{ type: "custom_tool_call", name: "exec", input: "text(1);", call_id: "fixture-call" }] });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toBe("https://fixture.example/v1/responses");
  } finally { await runtime.close(); }
  await expect(fetch(`${runtime.baseUrl}/responses`)).rejects.toThrow();
});

it("reports portable success independently when the native discovery route rejects tool_search", async () => {
  const verifyPortable = vi.fn(async () => ({ requests: 3 }));
  const catalog = new CodexModelProviderCatalog({ resolveProviders: () => [], resolveKeys: async () => ({}), verifyPortable,
    fetch: async (url, init) => {
      if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "fixture" }] }));
      const body = JSON.parse(init?.body as string);
      return body.tools[0].type === "tool_search"
        ? new Response("unsupported tool_search", { status: 404 })
        : new Response(JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }] }));
    },
  });
  expect(await catalog.test(provider, "fixture-key")).toMatchObject({
    responses: { ok: true }, discovery: { ok: false }, portableDiscovery: { ok: true, model: "fixture", requests: 3 },
  });
  expect(verifyPortable).toHaveBeenCalledWith(expect.objectContaining({ toolDiscovery: "portable", models: ["fixture"] }), "fixture-key");
});

it("refuses eager third-party catalogs and an oversized core bootstrap before contacting the provider", async () => {
  const send = vi.fn<typeof fetch>();
  const runtime = await preparePortableProviderRuntime(provider, undefined, { fetch: send });
  try {
    const exec = { type: "custom", name: "exec", description: "Run Code Mode", format: { type: "grammar", syntax: "lark" } };
    for (const tools of [[exec, { type: "namespace", name: "mcp__private", tools: [{ type: "function", name: "read" }] }],
      [{ ...exec, description: "x".repeat(32 * 1024) }]]) {
      const result = await fetch(`${runtime.baseUrl}/responses`, { method: "POST", body: JSON.stringify({ tools }) });
      expect(result.status).toBe(400);
    }
    expect(send).not.toHaveBeenCalled();
  } finally { await runtime.close(); }
});

it("defaults every non-Bonsai custom provider without full native search verification to portable discovery", () => {
  fc.assert(fc.property(
    fc.array(fc.record({
      id: fc.constantFrom("glm-5.3-abliterated", "deepseek-v4.1-flash-fast", "kimi-k3.1-pro", "qwen4-35b"),
      supportsSearchTool: fc.option(fc.boolean(), { nil: undefined }),
      supportsPortableDiscovery: fc.option(fc.boolean(), { nil: undefined }),
    }), { minLength: 0, maxLength: 4 }),
    fc.array(fc.constantFrom("glm-5.3-abliterated", "deepseek-v4.1-flash-fast", "kimi-k3.1-pro"), { minLength: 0, maxLength: 3 }),
    (metadata, listed) => {
      const uniqueMeta = [...new Map(metadata.map((entry) => [entry.id, entry])).values()];
      const defaultProvider: CodexModelProviderSettings = {
        id: "refuseless", name: "Refuseless", baseUrl: "https://api.refuseless.com/v1",
        ...(listed.length ? { models: [...new Set(listed)] } : {}),
        ...(uniqueMeta.length ? { modelMetadata: uniqueMeta } : {}),
      };
      const known = [...new Set([...(defaultProvider.models ?? []), ...uniqueMeta.map((entry) => entry.id)])];
      const allNative = known.length > 0 && known.every((id) => uniqueMeta.find((entry) => entry.id === id)?.supportsSearchTool === true);
      expect(usesPortableCodexToolDiscovery(defaultProvider)).toBe(!allNative);
      expect(usesPortableCodexToolDiscovery({ ...defaultProvider, toolDiscovery: "portable" })).toBe(true);
      expect(usesPortableCodexToolDiscovery({ ...defaultProvider, compatibility: "bonsai" })).toBe(false);
      expect(usesPortableCodexToolDiscovery({ ...defaultProvider, compatibility: "bonsai", toolDiscovery: "portable" })).toBe(true);
    },
  ), {
    numRuns: 50,
    examples: [
      [[], []],
      [[{ id: "glm-5.3-abliterated", supportsSearchTool: false, supportsPortableDiscovery: true }, { id: "deepseek-v4.1-flash-fast", supportsSearchTool: undefined, supportsPortableDiscovery: undefined }], []],
      [[{ id: "kimi-k3.1-pro", supportsSearchTool: true, supportsPortableDiscovery: undefined }], ["kimi-k3.1-pro"]],
    ],
  });
});

it("enables Code Mode search in models.json even when portable runtime is auto-selected from default provider settings", async () => {
  const defaultRefuseless: CodexModelProviderSettings = {
    id: "refuseless", name: "Refuseless", baseUrl: "https://api.refuseless.com/v1",
    modelMetadata: [
      { id: "glm-5.3-abliterated", contextWindow: 1048576, supportsSearchTool: false, supportsPortableDiscovery: true },
      { id: "deepseek-v4.1-flash-fast", contextWindow: 1048576 },
    ],
  };
  const send = vi.fn<typeof fetch>();
  const runtime = await preparePortableProviderRuntime(defaultRefuseless, undefined, { fetch: send });
  const file = JSON.parse(runtime.overrides.find((value) => value.startsWith("model_catalog_json="))!.slice("model_catalog_json=".length)) as string;
  try {
    const catalog = JSON.parse(await readFile(file, "utf8")) as { models: Array<{ slug: string; tool_mode?: string; supports_search_tool?: boolean }> };
    expect(catalog.models).toEqual([
      expect.objectContaining({ slug: "glm-5.3-abliterated", tool_mode: "code_mode_only", supports_search_tool: true }),
      expect.objectContaining({ slug: "deepseek-v4.1-flash-fast", tool_mode: "code_mode_only", supports_search_tool: true }),
    ]);
  } finally { await runtime.close(); }
});

it("automatically verifies portable discovery on a default provider test when native tool_search is unsupported", async () => {
  const verifyPortable = vi.fn(async () => ({ requests: 3, initialToolBytes: 14_434, initialRequestBytes: 29_530 }));
  const defaultProvider: CodexModelProviderSettings = {
    id: "refuseless", name: "Refuseless", baseUrl: "https://api.refuseless.com/v1", models: ["deepseek-v4.1-flash-fast"],
  };
  const catalog = new CodexModelProviderCatalog({
    resolveProviders: () => [defaultProvider], resolveKeys: async () => ({}), verifyPortable,
    fetch: async (url, init) => {
      if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash-fast" }] }));
      const body = JSON.parse(init?.body as string);
      return body.tools[0].type === "tool_search"
        ? new Response("unsupported tool_search", { status: 400 })
        : new Response(JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }] }));
    },
  });
  expect(await catalog.test(defaultProvider, "fixture-key")).toMatchObject({
    responses: { ok: true },
    discovery: { ok: false, model: "deepseek-v4.1-flash-fast" },
    portableDiscovery: { ok: true, model: "deepseek-v4.1-flash-fast", requests: 3 },
  });
  expect(verifyPortable).toHaveBeenCalledOnce();
});

it("passes freshly discovered contextWindow to verifyPortable over stale saved metadata", async () => {
  const verifyPortable = vi.fn(async () => ({ requests: 3 }));
  const staleProvider: CodexModelProviderSettings = {
    id: "refuseless", name: "Refuseless", baseUrl: "https://api.refuseless.com/v1",
    models: ["deepseek-v4.1-flash-fast"],
    modelMetadata: [{ id: "deepseek-v4.1-flash-fast", contextWindow: 128_000, supportsSearchTool: false }],
  };
  const catalog = new CodexModelProviderCatalog({
    resolveProviders: () => [staleProvider], resolveKeys: async () => ({}), verifyPortable,
    fetch: async (url, init) => {
      if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash-fast", context_window: 1_048_576 }] }));
      const body = JSON.parse(init?.body as string);
      return body.tools[0].type === "tool_search"
        ? new Response("unsupported", { status: 400 })
        : new Response(JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }] }));
    },
  });
  await catalog.test(staleProvider, "fixture-key");
  expect(verifyPortable).toHaveBeenCalledWith(expect.objectContaining({
    modelMetadata: [expect.objectContaining({ id: "deepseek-v4.1-flash-fast", contextWindow: 1_048_576 })],
  }), "fixture-key");
});

it("invalidates Codex runtimeFingerprint for every launch-affecting custom provider field while ignoring rates", () => {
  const project = (entry: CodexModelProviderSettings) =>
    normalizeConfigDomains({ config: { models: { codex: { providers: [entry] } } } }).providers.codex;
  const base: CodexModelProviderSettings = {
    id: "refuseless", name: "Refuseless", baseUrl: "https://api.refuseless.com/v1",
    models: ["deepseek-v4.1-flash-fast"],
  };
  // Pinned counterexamples caught by MBT: default providers without modelMetadata or toolDiscovery.
  const baseProjection = project(base);
  for (const mutated of [
    { ...base, models: ["deepseek-v4.1-flash-fast", "glm-5.3-abliterated"] },
    { ...base, contextWindowCap: 65_536 },
    { ...base, local: true },
    { ...base, discoverModels: false },
  ]) {
    const next = project(mutated);
    expect(next.runtimeFingerprint).not.toBe(baseProjection.runtimeFingerprint);
    expect(next.dependencyFingerprint).toBe(baseProjection.dependencyFingerprint);
  }
  expect(project({ ...base, rates: [{ model: "deepseek-v4.1-flash-fast", inputPerMillion: 0.014 }] }).runtimeFingerprint)
    .toBe(baseProjection.runtimeFingerprint);

  fc.assert(fc.property(
    fc.array(fc.constantFrom("m1", "m2", "m3"), { minLength: 0, maxLength: 3 }),
    fc.option(fc.integer({ min: 1024, max: 512_000 }), { nil: undefined }),
    fc.boolean(),
    fc.boolean(),
    (models, contextWindowCap, local, discoverModels) => {
      const configured: CodexModelProviderSettings = {
        ...base,
        ...(models.length ? { models: [...new Set(models)] } : { models: undefined }),
        ...(contextWindowCap === undefined ? {} : { contextWindowCap }),
        ...(local ? { local: true } : {}),
        discoverModels,
      };
      const before = project(configured);
      const withRates = project({ ...configured, rates: [{ model: "m1", inputPerMillion: 1.5, outputPerMillion: 3 }] });
      expect(withRates.runtimeFingerprint).toBe(before.runtimeFingerprint);
      const withCap = project({ ...configured, contextWindowCap: (contextWindowCap ?? 272_000) === 16_384 ? 32_768 : 16_384 });
      expect(withCap.runtimeFingerprint).not.toBe(before.runtimeFingerprint);
      expect(withCap.dependencyFingerprint).toBe(before.dependencyFingerprint);
    },
  ), { numRuns: Number(process.env.MBT_RUNS ?? 25) });
});

function oracleSseFrames(text: string): string[] {
  const normalized = text.replace(/\r\n|\r/g, "\n");
  const raw = normalized.split("\n\n");
  const frames = raw.slice(0, -1);
  const tail = raw[raw.length - 1] ?? "";
  if (tail.trim()) frames.push(tail);
  return frames;
}

it("parses chunked SSE frames identically to a single-buffer oracle in linear scanned chars", () => {
  fc.assert(fc.property(
    fc.array(
      fc.record({
        payload: fc.constantFrom('{"type":"response.output_text.delta","delta":"hello"}', '{"type":"response.completed","response":{"status":"completed","output":[{"text":"🎉日本語"}]}}', "[DONE]"),
        eol: fc.constantFrom("\n", "\r\n", "\r"),
        blank: fc.boolean(),
      }),
      { minLength: 1, maxLength: 8 },
    ),
    fc.array(fc.integer({ min: 1, max: 19 }), { minLength: 1, maxLength: 64 }),
    (entries, chunkSizes) => {
      const streamText = entries
        .map((entry) => `data: ${entry.payload}${entry.eol}${entry.blank ? entry.eol : ""}`)
        .join("");
      const bytes = Buffer.from(streamText, "utf8");
      const parser = createPortableSseFrameParser();
      const got: string[] = [];
      let offset = 0;
      let index = 0;
      while (offset < bytes.length) {
        const step = chunkSizes[index % chunkSizes.length]!;
        got.push(...parser.push(bytes.subarray(offset, offset + step)));
        offset += step;
        index += 1;
      }
      got.push(...parser.finish());
      expect(got).toEqual(oracleSseFrames(streamText));
      // Incremental parser scans each decoded character at most once (O(n), never O(n^2)).
      expect(parser.scannedChars).toBeLessThanOrEqual(streamText.length);
    },
  ), {
    numRuns: Number(process.env.MBT_RUNS ?? 40),
    examples: [
      [[{ payload: '{"ok":true}', eol: "\r\n", blank: true }, { payload: "[DONE]", eol: "\r", blank: false }], [1]],
      [[{ payload: '{"text":"🎉日本語"}', eol: "\r\n", blank: true }], [1, 2, 1]],
    ],
  });

  // Deterministic scaling check: 256 KiB single frame arriving in 128-byte chunks stays O(n).
  const largeFrame = `data: ${JSON.stringify({ type: "response.completed", text: "a".repeat(256 * 1024) })}\r\n\r\n`;
  const buf = Buffer.from(largeFrame, "utf8");
  const parser = createPortableSseFrameParser();
  const out: string[] = [];
  for (let i = 0; i < buf.length; i += 128) out.push(...parser.push(buf.subarray(i, i + 128)));
  out.push(...parser.finish());
  expect(out).toHaveLength(1);
  expect(parser.scannedChars).toBeLessThanOrEqual(largeFrame.length);
});

it("handles trailing [DONE] with CR ending cleanly over live SSE transport and skips diagnostic body serialization when unset", async () => {
  const execTool = { type: "custom", name: "exec", description: "Run Code Mode", format: { type: "grammar", syntax: "lark" } };
  const rawSse = `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [] } })}\n\ndata: [DONE]\r`;
  const largeRequestBody = JSON.stringify({ model: "fixture", stream: true, tools: [execTool], input: "x".repeat(64 * 1024) });
  const runRequest = async (withDiagnostic: boolean) => {
    let largeStringifiesBeforeSend = 0;
    let sendSeen = false;
    const origStringify = JSON.stringify.bind(JSON);
    const stringifySpy = vi.spyOn(JSON, "stringify");
    stringifySpy.mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
      const out = origStringify(...args);
      if (!sendSeen && typeof out === "string" && out.length > 50_000) largeStringifiesBeforeSend += 1;
      return out;
    });
    const transport = await startPortableCodeModeTransport({
      requireNestedDiscovery: true,
      ...(withDiagnostic ? { onDiagnostic: () => {} } : {}),
      send: async () => {
        sendSeen = true;
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from(rawSse, "utf8"));
            controller.close();
          },
        }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
      },
    });
    try {
      const address = transport.address();
      if (!address || typeof address === "string") throw new Error("Missing transport address");
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: largeRequestBody,
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("response.completed");
      return largeStringifiesBeforeSend;
    } finally {
      stringifySpy.mockRestore();
      transport.closeAllConnections();
      await new Promise<void>((resolve) => transport.close(() => resolve()));
    }
  };
  expect(await runRequest(false)).toBe(0);
  expect(await runRequest(true)).toBe(1);
});

it("keeps provider runtime portableDiscovery, failure rollback, key rotation, and cleanup aligned across lifecycles", async () => {
  type RuntimeCmd =
    | { kind: "acquire"; apiKey?: string; discoveredNativeOnly: boolean; failPrepare: boolean }
    | { kind: "release" }
    | { kind: "concurrentReleaseDuringResolve"; apiKey?: string }
    | { kind: "concurrentReleaseDuringPrepare"; apiKey?: string };

  const baseProvider: CodexModelProviderSettings = {
    id: "custom", name: "Custom", baseUrl: "https://custom.example/v1",
    models: ["m1"],
    modelMetadata: [{ id: "m1", supportsSearchTool: true }],
  };

  async function replay(commands: RuntimeCmd[]) {
    let openCount = 0;
    let peakOpenDuringPrepareRelease = 0;
    let totalCreated = 0;
    let currentKey: string | undefined;
    let hasActive = false;
    let expectedPortable = false;
    let nextDiscoveredNativeOnly = true;
    let nextFailPrepare = false;
    let pauseResolve: (() => void) | undefined;
    let pausePrepare: (() => void) | undefined;

    const makePrepared = (key: string | undefined) => {
      openCount += 1;
      totalCreated += 1;
      let closed = false;
      return {
        overrides: [`key=${key ?? "none"}`],
        close: async () => {
          if (!closed) { closed = true; openCount -= 1; }
        },
      };
    };

    const controller = createProviderRuntimeResourceController({
      provider: baseProvider,
      resolveProvider: async (target) => {
        if (pauseResolve) {
          await new Promise<void>((resolve) => {
            const finish = pauseResolve!;
            pauseResolve = undefined;
            finish();
            setImmediate(resolve);
          });
        }
        return nextDiscoveredNativeOnly
          ? target
          : { ...target, modelMetadata: [...(target.modelMetadata ?? []), { id: "m2" }] };
      },
      preparePortable: async (_target, key) => {
        if (nextFailPrepare) throw new Error("portable prepare failed");
        const prepared = makePrepared(key);
        if (pausePrepare) {
          peakOpenDuringPrepareRelease = openCount;
          await new Promise<void>((resolve) => {
            const finish = pausePrepare!;
            pausePrepare = undefined;
            finish();
            setImmediate(resolve);
          });
        }
        return prepared;
      },
      prepareDirect: async () => {
        if (nextFailPrepare) throw new Error("direct prepare failed");
        return makePrepared(undefined);
      },
    });

    try {
      for (const cmd of commands) {
        if (cmd.kind === "release") {
          await controller.release();
          hasActive = false;
          currentKey = undefined;
          expectedPortable = false;
          expect({ openCount, portable: controller.isPortableDiscovery() }).toEqual({ openCount: 0, portable: false });
        } else if (cmd.kind === "acquire") {
          const willReuse = hasActive && currentKey === cmd.apiKey;
          nextDiscoveredNativeOnly = cmd.discoveredNativeOnly;
          nextFailPrepare = cmd.failPrepare;
          if (!willReuse && cmd.failPrepare) {
            await expect(controller.acquire(cmd.apiKey)).rejects.toThrow(/prepare failed/);
            hasActive = false;
            currentKey = undefined;
            expectedPortable = false;
            expect({ openCount, portable: controller.isPortableDiscovery() }).toEqual({ openCount: 0, portable: false });
          } else {
            const prepared = await controller.acquire(cmd.apiKey);
            if (!willReuse) {
              hasActive = true;
              currentKey = cmd.apiKey;
              expectedPortable = !cmd.discoveredNativeOnly;
            }
            expect(prepared.portableDiscovery).toBe(expectedPortable);
            expect(controller.isPortableDiscovery()).toBe(expectedPortable);
            expect(openCount).toBe(1);
          }
        } else if (cmd.kind === "concurrentReleaseDuringResolve") {
          await controller.release();
          hasActive = false;
          currentKey = undefined;
          expectedPortable = false;
          nextDiscoveredNativeOnly = false;
          nextFailPrepare = false;
          let released!: Promise<void>;
          pauseResolve = () => { released = controller.release(); };
          await expect(controller.acquire(cmd.apiKey)).rejects.toThrow(/released during preparation/);
          await released;
          expect({ openCount, portable: controller.isPortableDiscovery() }).toEqual({ openCount: 0, portable: false });
        } else {
          await controller.release();
          hasActive = false;
          currentKey = undefined;
          expectedPortable = false;
          nextDiscoveredNativeOnly = false;
          nextFailPrepare = false;
          peakOpenDuringPrepareRelease = 0;
          let released!: Promise<void>;
          pausePrepare = () => { released = controller.release(); };
          await expect(controller.acquire(cmd.apiKey)).rejects.toThrow(/released during preparation/);
          await released;
          expect(peakOpenDuringPrepareRelease).toBe(1);
          expect({ openCount, portable: controller.isPortableDiscovery() }).toEqual({ openCount: 0, portable: false });
        }
      }
      await controller.release();
      expect(openCount).toBe(0);
      expect(totalCreated).toBeGreaterThanOrEqual(0);
    } finally {
      await controller.release();
    }
  }

  // Pinned counterexample 1: prepare failure after discovery flips portableDiscovery must roll back to false.
  await replay([{ kind: "acquire", apiKey: "k1", discoveredNativeOnly: false, failPrepare: true }]);
  // Pinned counterexample 2: rotating API key without an intervening release must close old runtime and re-prepare.
  await replay([
    { kind: "acquire", apiKey: "k1", discoveredNativeOnly: false, failPrepare: false },
    { kind: "acquire", apiKey: "k2", discoveredNativeOnly: false, failPrepare: false },
  ]);
  // Pinned counterexample 3: concurrent release during resolveProvider must reject and skip prepare.
  await replay([{ kind: "concurrentReleaseDuringResolve", apiKey: "k1" }]);
  // Pinned counterexample 4: concurrent release during preparePortable must close the prepared runtime and reset state.
  await replay([{ kind: "concurrentReleaseDuringPrepare", apiKey: "k1" }]);

  const cmdArb: fc.Arbitrary<RuntimeCmd> = fc.oneof(
    fc.record({
      kind: fc.constant("acquire" as const),
      apiKey: fc.constantFrom("k1", "k2", undefined),
      discoveredNativeOnly: fc.boolean(),
      failPrepare: fc.boolean(),
    }),
    fc.constant({ kind: "release" as const }),
    fc.record({ kind: fc.constant("concurrentReleaseDuringResolve" as const), apiKey: fc.constantFrom("k1", "k2") }),
    fc.record({ kind: fc.constant("concurrentReleaseDuringPrepare" as const), apiKey: fc.constantFrom("k1", "k2") }),
  );
  await fc.assert(fc.asyncProperty(fc.array(cmdArb, { minLength: 1, maxLength: 15, size: "max" }), replay), {
    numRuns: Number(process.env.MBT_RUNS ?? 20),
  });
});

it("recovers cleanly after a rejected runtime.close() and re-checks API keys across pending cleanup", async () => {
  const defaultProvider: CodexModelProviderSettings = {
    id: "refuseless", name: "Refuseless", baseUrl: "https://api.refuseless.com/v1", models: ["m1"],
  };
  let openCount = 0;
  let failFirstClose = true;
  let releaseBlocker: (() => void) | undefined;
  let blockNextClose = false;
  const controller = createProviderRuntimeResourceController({
    provider: defaultProvider,
    resolveProvider: async (target) => target,
    preparePortable: async (_target, key) => {
      openCount += 1;
      let closed = false;
      return {
        overrides: [`key=${key ?? "none"}`],
        close: async () => {
          if (closed) return;
          closed = true;
          openCount -= 1;
          if (failFirstClose) {
            failFirstClose = false;
            throw new Error("transient close error");
          }
          if (blockNextClose) {
            blockNextClose = false;
            await new Promise<void>((resolve) => { releaseBlocker = resolve; });
          }
        },
      };
    },
  });

  // 1. A rejected runtime.close() surfaces to the failing release() caller without poisoning future acquires/releases.
  await controller.acquire("k1");
  expect(openCount).toBe(1);
  await expect(controller.release()).rejects.toThrow(/transient close error/);
  expect(openCount).toBe(0);
  const recovered = await controller.acquire("k2");
  expect(recovered.overrides).toEqual(["key=k2"]);
  expect(openCount).toBe(1);

  // 2. Concurrent acquire("k1") and acquire("k2") arriving during pending cleanup never hand k1's runtime to k2.
  blockNextClose = true;
  const releasing = controller.release();
  const first = controller.acquire("k1").then(
    (value) => ({ status: "fulfilled" as const, value }),
    (reason: unknown) => ({ status: "rejected" as const, reason }),
  );
  const second = controller.acquire("k2").then(
    (value) => ({ status: "fulfilled" as const, value }),
    (reason: unknown) => ({ status: "rejected" as const, reason }),
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  releaseBlocker?.();
  await releasing;
  const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
  if (firstOutcome.status === "fulfilled") expect(firstOutcome.value.overrides).toEqual(["key=k1"]);
  if (secondOutcome.status === "fulfilled") expect(secondOutcome.value.overrides).toEqual(["key=k2"]);
  expect(secondOutcome.status === "fulfilled" || firstOutcome.status === "fulfilled").toBe(true);
  await controller.release();
  expect(openCount).toBe(0);
});

it("does not charge a split blank line to a full portable SSE frame", () => {
  const data = "data: 🐈";
  const parser = createPortableSseFrameParser(Buffer.byteLength(data));
  expect(parser.push(Buffer.from(data + "\r\n"))).toEqual([]);
  expect(parser.push(Buffer.from("\r\ndata: 2\n\n"))).toEqual([data, "data: 2"]);
  expect(() => parser.push(Buffer.from(data + "x\n\n"))).toThrow(/frame exceeds/);
  const truncated = createPortableSseFrameParser(Buffer.byteLength(data));
  truncated.push(Buffer.from(data + "\n"));
  expect(() => truncated.finish()).toThrow(/frame exceeds/);
});
