import { EmbeddingError, type EmbeddingService } from "@pwragent/owner-core/embeddings";
import type { SettingsCredentialTestResult } from "@pwragent/shared/contracts/settings";

export async function probeEmbeddings(service: EmbeddingService): Promise<SettingsCredentialTestResult> {
  const startedAt = Date.now();
  const kind = "embeddings";
  const space = service.describe();
  if (!space) return { kind, status: "unset", testedAt: startedAt, durationMs: 0 };
  try {
    await service.embed({
      purpose: "document",
      inputs: ["A synthetic connection test for PwrAgent."],
      expectedSpaceId: space.id,
      allowExternal: true,
    });
    return { kind, status: "ok", testedAt: Date.now(), durationMs: Date.now() - startedAt,
      detail: `Received a ${space.dimensions}-dimension vector.` };
  } catch (error) {
    return { kind, status: "failed", testedAt: Date.now(), durationMs: Date.now() - startedAt,
      errorMessage: error instanceof EmbeddingError ? error.message : "The embedding provider is unavailable." };
  }
}
