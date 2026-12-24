import { vi } from "vitest";
import { createEmbeddingService, createEmbeddingSpace } from "@pwragent/owner-core/embeddings";

export function localModel() {
  const space = createEmbeddingSpace({
    provider: "local", model: "fixture", dimensions: 2, locality: "local",
    queryPrefix: "", documentPrefix: "", configVersion: "1",
  }, "fixture");
  const embed = vi.fn(async (inputs: readonly string[]) => ({
    vectors: inputs.map((text) => /automobile|sedan/i.test(text) ? [2, 0] : [0, 1]),
  }));
  return { embed, service: createEmbeddingService(() => ({ space, embed })) };
}
