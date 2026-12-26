import { describe, expect, it } from "vitest";
import type { EmbeddingSettings } from "@pwragent/shared/embeddings";
import { createSettingsSnapshot } from "../../../test/settings-snapshot";
import { buildSettingsSearchCorpus } from "../settings-search-corpus";

function corpus(embeddings: EmbeddingSettings | undefined) {
  const base = createSettingsSnapshot();
  const snapshot = createSettingsSnapshot({
    models: {
      ...base.models,
      embeddings,
    },
  });
  return buildSettingsSearchCorpus({ snapshot, acpEntries: [], connections: [] });
}

function result(items: ReturnType<typeof corpus>, label: string, sectionSlug: string) {
  // A section and its lead field can share a label; the field carries the
  // keywords and reason, so prefer it.
  const matches = items.filter((candidate) => candidate.label === label
    && candidate.id.split(":")[3] === sectionSlug);
  const item = matches.find((candidate) => candidate.kind === "field") ?? matches[0];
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

// The Embedding model picker is where every embeddings choice starts, so
// search lands on it for the managed model as for any provider; the cards a
// choice brings say what to choose there first.
describe("Settings search for the Embedding model picker", () => {
  it("opens the picker for the managed model and for providers alike", () => {
    for (const saved of [undefined, MANAGED, MANUAL]) {
      const item = result(corpus(saved), "Embedding model", "embeddings-provider");
      expect(item.unavailableReason).toBeUndefined();
      expect(item.keywords).toEqual(expect.arrayContaining(["BGE Small", "on this device", "on this Mac", "own server"]));
      expect(item.target).toMatchObject({
        section: "models",
        sub: "embeddings",
        reveal: { label: "Embedding model", sectionSlug: "embeddings-provider" },
      });
    }
  });

  it("sends manual server settings to the picker while the managed model is saved", () => {
    const items = corpus(MANAGED);
    for (const [label, slug, reason] of [
      ["Base URL", "embeddings-provider", "Choose Your own server first"],
      ["Local setup", "embeddings-local-setup", "Choose Your own server first"],
      ["Destination", "embeddings-provider", "Choose Your own server or a hosted provider first"],
      ["Dimensions", "embeddings-model", "Choose Your own server or a hosted provider first"],
      ["Connection test", "embeddings-test", "Choose Your own server or a hosted provider first"],
    ] as const) {
      const item = result(items, label, slug);
      expect(item.unavailableReason, label).toBe(reason);
      expect(item.target).toEqual({ section: "models", sub: "embeddings" });
    }
    expect(result(items, "Let agents request embeddings", "embeddings-agent-access").unavailableReason).toBeUndefined();
  });

  it("keeps manual server settings findable on Your own server", () => {
    const items = corpus(MANUAL);
    for (const [label, slug] of [
      ["Base URL", "embeddings-provider"],
      ["Local setup", "embeddings-local-setup"],
      ["Dimensions", "embeddings-model"],
      ["Destination", "embeddings-provider"],
    ] as const) {
      expect(result(items, label, slug).unavailableReason, label).toBeUndefined();
    }
  });
});
