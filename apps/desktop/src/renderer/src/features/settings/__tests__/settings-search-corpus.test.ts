import { describe, expect, it } from "vitest";
import type { EmbeddingSettings } from "@pwragent/shared/embeddings";
import { createSettingsSnapshot } from "../../../test/settings-snapshot";
import { buildSettingsSearchCorpus } from "../settings-search-corpus";

function corpus(embeddings: EmbeddingSettings | undefined, managedAvailable: boolean | undefined) {
  const base = createSettingsSnapshot();
  const snapshot = createSettingsSnapshot({
    models: {
      ...base.models,
      embeddings,
      embeddingsManagedAvailable: managedAvailable,
    },
  });
  return buildSettingsSearchCorpus({ snapshot, acpEntries: [], connections: [] });
}

function result(items: ReturnType<typeof corpus>, label: string, sectionSlug: string) {
  const item = items.find((candidate) => candidate.label === label
    && candidate.id.split(":")[3] === sectionSlug);
  expect(item, `${label} in ${sectionSlug}`).toBeDefined();
  return item!;
}

const MANAGED: EmbeddingSettings = { provider: "local", managedLocal: true };
const MANUAL: EmbeddingSettings = {
  provider: "local",
  model: "qwen3-embedding",
  endpoint: "http://127.0.0.1:8080/v1",
  dimensions: 1024,
};

// Search opens the Embeddings page on the managed card only where the card
// can show, and says why it cannot elsewhere, rather than an empty page.
describe("Settings search for the managed local embedding model", () => {
  it("opens the managed card and its total where this Mac can run it", () => {
    const items = corpus(undefined, true);
    for (const label of ["Managed local model", "Total download", "In use now"]) {
      const item = result(items, label, "embeddings-managed-local");
      expect(item.unavailableReason).toBeUndefined();
      expect(item.target).toMatchObject({
        section: "models",
        sub: "embeddings",
        reveal: { label, sectionSlug: "embeddings-managed-local" },
      });
    }
  });

  it.each([false, undefined])("says it needs Apple silicon when the owner reports %s", (available) => {
    const item = result(corpus(undefined, available), "Model download", "embeddings-managed-local");
    expect(item.unavailableReason).toBe("Needs a Mac with Apple silicon");
    expect(item.target).toEqual({ section: "models", sub: "embeddings" });
  });

  it("sends manual server settings to the switch while the managed model is saved", () => {
    const items = corpus(MANAGED, true);
    for (const [label, slug] of [
      ["Base URL", "embeddings-provider"],
      ["Local setup", "embeddings-local-setup"],
      ["Dimensions", "embeddings-model"],
      ["Connection test", "embeddings-test"],
    ] as const) {
      const item = result(items, label, slug);
      expect(item.unavailableReason, label).toBe("Use a manual server first");
      expect(item.target).toEqual({ section: "models", sub: "embeddings" });
    }
    expect(result(items, "Managed local model", "embeddings-managed-local").unavailableReason).toBeUndefined();
  });

  it("keeps manual server settings findable on a manual Local provider", () => {
    const items = corpus(MANUAL, true);
    for (const [label, slug] of [
      ["Base URL", "embeddings-provider"],
      ["Local setup", "embeddings-local-setup"],
      ["Dimensions", "embeddings-model"],
    ] as const) {
      expect(result(items, label, slug).unavailableReason, label).toBeUndefined();
    }
  });
});
