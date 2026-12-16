import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { EMBEDDING_LIMITS } from "@pwragent/shared/embeddings";
import { createEmbeddingService, createEmbeddingSpace, type EmbeddingProvider } from "../embeddings";

const definition = {
  provider: "local",
  model: "fake-encoder",
  dimensions: 2,
  queryPrefix: "query: ",
  documentPrefix: "doc: ",
  configVersion: "1",
  locality: "local",
} as const;
const space = createEmbeddingSpace(definition, "http://127.0.0.1:8080/v1");
const embed = vi.fn<EmbeddingProvider["embed"]>(async (inputs) => ({
  vectors: inputs.map((_, index) => [index, 1]),
}));

describe("embedding service", () => {
  it("keeps the exact input, purpose prefix and corresponding vector order for every valid batch", async () => {
    const service = createEmbeddingService(() => ({ space, embed }));
    await fc.assert(fc.asyncProperty(
      fc.constantFrom("query", "document"),
      fc.array(fc.string({ minLength: 1, maxLength: 40 }).filter((input) => Boolean(input.trim())), {
        minLength: 1, maxLength: EMBEDDING_LIMITS.maxInputs,
      }),
      async (purpose, inputs) => {
        const expectedPrefix = purpose === "query" ? space.queryPrefix : space.documentPrefix;
        const result = await service.embed({ purpose, inputs, expectedSpaceId: space.id });
        expect(embed).toHaveBeenLastCalledWith(inputs.map((input) => expectedPrefix + input), purpose, expect.any(AbortSignal));
        expect(result.vectors).toEqual(inputs.map((_, index) => [index, 1]));
      },
    ));
  });

  it("keeps every identity field isolated", () => {
    const endpoint = "http://127.0.0.1:8080/v1";
    for (const next of [
      { ...definition, queryPrefix: definition.queryPrefix.trimEnd() },
      { ...definition, documentPrefix: "other: " },
      { ...definition, model: "other" },
      { ...definition, dimensions: 3 },
      { ...definition, configVersion: "2" },
      { ...definition, provider: "custom" as const, locality: "external" as const },
    ]) {
      expect(createEmbeddingSpace(next, endpoint).id).not.toBe(space.id);
    }
    expect(createEmbeddingSpace(definition, "http://127.0.0.1:8081/v1").id).not.toBe(space.id);
    expect(createEmbeddingSpace({ ...definition }, endpoint).id).toBe(space.id);
  });

  it.each([
    [[]],
    [Array.from({ length: 17 }, () => "x")],
    [[" "]],
    [["😀".repeat(1024)]],
    [Array.from({ length: 16 }, () => "x".repeat(2048))],
  ])("rejects invalid batches before calling the provider", async (inputs) => {
    const provider = vi.fn(embed.getMockImplementation()!);
    const service = createEmbeddingService(() => ({ space, embed: provider }));
    await expect(service.embed({ purpose: "query", inputs, expectedSpaceId: space.id })).rejects.toMatchObject({ code: "invalid_input" });
    expect(provider).not.toHaveBeenCalled();
  });

  it.each([
    { vector: [1] }, { vector: [1, NaN] }, { vector: [1, Infinity] },
    { vector: [1, -Infinity] }, { vector: [1, "2"] }, { vector: new Array(2) },
  ])("rejects a whole batch if any vector is malformed", async ({ vector }) => {
    const service = createEmbeddingService(() => ({ space, embed: async () => ({ vectors: [vector] }) }));
    await expect(service.embed({ purpose: "query", inputs: ["x"], expectedSpaceId: space.id }))
      .rejects.toMatchObject({ code: "invalid_response" });
  });

  it("rejects a missing provider, stale space or unapproved external request", async () => {
    const provider = vi.fn(embed.getMockImplementation()!);
    const external = createEmbeddingSpace({ ...definition, provider: "openai", locality: "external" }, "https://api.openai.com/v1");
    const service = createEmbeddingService(() => ({ space: external, embed: provider }));
    const request = { purpose: "document", inputs: ["x"], expectedSpaceId: space.id } as const;
    await expect(createEmbeddingService(() => null).embed(request)).rejects.toMatchObject({ code: "unavailable" });
    await expect(service.embed(request)).rejects.toMatchObject({ code: "space_mismatch" });
    await expect(service.embed({ ...request, expectedSpaceId: external.id })).rejects.toMatchObject({ code: "external_not_allowed" });
    expect(provider).not.toHaveBeenCalled();
  });

  it("limits concurrency and releases slots on cancellation", async () => {
    const service = createEmbeddingService(() => ({
      space,
      embed: async (_inputs, _purpose, signal) => await new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    }));
    const request = { purpose: "query", inputs: ["x"], expectedSpaceId: space.id } as const;
    const controller = new AbortController();
    const first = service.embed(request, controller.signal);
    const second = service.embed(request, controller.signal);
    await expect(service.embed(request, controller.signal)).rejects.toMatchObject({ code: "busy" });
    controller.abort("synthetic cancellation");
    for (const promise of [first, second, service.embed(request, controller.signal)]) {
      await expect(promise).rejects.toMatchObject({ code: "cancelled" });
    }
    const next = new AbortController();
    const nextCall = service.embed(request, next.signal);
    next.abort();
    await expect(nextCall).rejects.toMatchObject({ code: "cancelled" });
  });
});
