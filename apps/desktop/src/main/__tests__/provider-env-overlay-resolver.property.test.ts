import { inspect } from "node:util";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ApiKeyRecord } from "@pwragent/shared/api-keys";
import type { ProviderEnvOverlay } from "@pwragent/shared/provider-env-overlays";
import {
  providerEnvOverlayRevision,
  resolveProviderEnvOverlay,
  type ProviderEnvOverlaySource,
} from "../settings/provider-env-overlay-resolver";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");

function record(id: string, overrides: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
  return {
    id,
    provider: "custom",
    name: `Key ${id}`,
    fingerprint: "ABSK…7Qf2",
    valueSha256Prefix: "0123abcd",
    allowedFeatures: ["agent_environment"],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function source(
  overlay: ProviderEnvOverlay | undefined,
  records: ApiKeyRecord[],
  secrets: Record<string, string>,
): ProviderEnvOverlaySource {
  return {
    readOverlay: () => overlay,
    readApiKeyRecords: () => records,
    readSecret: async (id) => secrets[id],
    now: () => NOW,
  };
}

const BEDROCK: ProviderEnvOverlay = {
  env: [
    { name: "CLAUDE_CODE_USE_BEDROCK", value: { kind: "literal", value: "1" } },
    { name: "AWS_BEARER_TOKEN_BEDROCK", value: { kind: "secretRef", apiKeyId: "ak_bedrock0001" } },
  ],
  customModels: [],
};

describe("resolveProviderEnvOverlay", () => {
  it("adds literals and vault values to the launch environment", async () => {
    const { overlay, problems } = await resolveProviderEnvOverlay("claude", source(
      BEDROCK, [record("ak_bedrock0001")], { ak_bedrock0001: "ABSKsecretvalue" },
    ));
    expect(problems).toEqual([]);
    expect(overlay?.applyTo({ HOME: "/home/dev", AWS_BEARER_TOKEN_BEDROCK: "inherited" }, "darwin")).toEqual({
      HOME: "/home/dev",
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_BEARER_TOKEN_BEDROCK: "ABSKsecretvalue",
    });
    expect(overlay?.secretNames).toEqual(["AWS_BEARER_TOKEN_BEDROCK"]);
  });

  it.each([
    ["deleted", [], {}, "its vault key was deleted"],
    ["not enabled", [record("ak_bedrock0001", { allowedFeatures: [] })], { ak_bedrock0001: "v" }, "not enabled for Agent environment"],
    ["expired", [record("ak_bedrock0001", { expiresAt: "2026-12-01T00:00:00.000Z" })], { ak_bedrock0001: "v" }, "has expired"],
    ["no stored value", [record("ak_bedrock0001")], {}, "has no stored value"],
    ["pinned elsewhere", [record("ak_bedrock0001", { baseUrl: "https://llm.corp.example" })], { ak_bedrock0001: "v" }, "pinned to another address"],
  ])("leaves out a %s key and says why", async (_case, records, secrets, message) => {
    const { overlay, problems } = await resolveProviderEnvOverlay("claude", source(BEDROCK, records, secrets));
    expect(problems).toEqual([expect.stringContaining(message)]);
    expect(problems[0]).toMatch(/^AWS_BEARER_TOKEN_BEDROCK: /);
    expect(overlay?.names).toEqual(["CLAUDE_CODE_USE_BEDROCK"]);
  });

  it("never shows a vault value when the overlay is logged, serialized or inspected", async () => {
    await fc.assert(fc.asyncProperty(
      fc.stringMatching(/^[A-Za-z0-9_-]{8,40}$/),
      async (secret) => {
        const { overlay } = await resolveProviderEnvOverlay("claude", source(
          BEDROCK, [record("ak_bedrock0001")], { ak_bedrock0001: secret },
        ));
        expect(overlay).toBeDefined();
        for (const view of [JSON.stringify(overlay), inspect(overlay, { depth: 5, showHidden: true }), String(overlay), JSON.stringify({ overlay })]) {
          expect(view.includes(secret)).toBe(false);
        }
        expect(overlay!.redact(`denied: ${secret}`).includes(secret)).toBe(false);
      },
    ), { numRuns: 50 });
  });
});

describe("providerEnvOverlayRevision", () => {
  it("changes when a referenced key rotates and never contains a value", () => {
    const before = providerEnvOverlayRevision(BEDROCK, [record("ak_bedrock0001")]);
    const rotated = providerEnvOverlayRevision(BEDROCK, [record("ak_bedrock0001", {
      updatedAt: "2026-12-10T00:00:00.000Z",
      valueSha256Prefix: "ffff0000",
    })]);
    expect(before).toMatch(/^[0-9a-f]{16}$/);
    expect(rotated).not.toBe(before);
    expect(providerEnvOverlayRevision(BEDROCK, [record("ak_bedrock0001")])).toBe(before);
  });

  it("is absent when there are no rows", () => {
    expect(providerEnvOverlayRevision({ env: [], customModels: [{ id: "m" }] }, [])).toBeUndefined();
    expect(providerEnvOverlayRevision(undefined, [])).toBeUndefined();
  });
});

/** Rows wrapped so the test counts how often the resolver reads one. */
function countingRows(count: number): { overlay: ProviderEnvOverlay; reads: () => number; records: ApiKeyRecord[] } {
  let reads = 0;
  const rows = Array.from({ length: count }, (_, index) => ({
    name: `ROW${index}_TOKEN`,
    value: { kind: "secretRef" as const, apiKeyId: `ak_${String(index).padStart(10, "0")}` },
  }));
  const env = new Proxy(rows, {
    get(target, property, receiver) {
      if (typeof property === "string" && /^\d+$/.test(property)) reads++;
      return Reflect.get(target, property, receiver);
    },
  });
  return {
    overlay: { env, customModels: [] },
    reads: () => reads,
    records: rows.map((row) => record(row.value.apiKeyId)),
  };
}

describe("resolveProviderEnvOverlay work", () => {
  // Each vault row used to look the base URL up across every row: 400, 1,568
  // and 6,208 row reads at 8, 16 and 32 rows. Every launch resolves the rows.
  it.each([8, 16, 32])("reads %i rows a fixed number of times each", async (count) => {
    const rows = countingRows(count);
    await resolveProviderEnvOverlay("claude", source(rows.overlay, rows.records, {}));
    expect(rows.reads()).toBeLessThanOrEqual(8 * count);
  });
});
