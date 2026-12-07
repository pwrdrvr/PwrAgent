import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { CodexHookMetadataSummary } from "@pwragent/shared/contracts/agent";
import type { BackendClient } from "../app-server/backend-registry-types";
import { CODEX_TOKEN_MISER_HOOKS } from "../token-miser/token-miser-codex-hooks";
import { approveTokenMiserHooks, tokenMiserConsentFingerprint } from "../token-miser/token-miser-hook-consent";

function fixture(hashes: string[]): CodexHookMetadataSummary[] {
  return CODEX_TOKEN_MISER_HOOKS.map((hook, index) => ({
    key: hook.key,
    eventName: hook.eventName,
    matcher: hook.matcher,
    command: hook.command,
    statusMessage: hook.status,
    sourcePath: "/<session-flags>/config.toml",
    source: "sessionFlags",
    pluginId: null,
    enabled: false,
    isManaged: false,
    currentHash: hashes[index]!,
    trustStatus: "untrusted",
    handlerType: "command",
  }));
}

it("writes exactly the displayed opaque hashes iff the owner still offers that same hook set", async () => {
  await fc.assert(fc.asyncProperty(
    fc.string({ minLength: 1, maxLength: 48 }),
    fc.constantFrom("unchanged", "reordered", "changed", "missing", "duplicated", "disabled"),
    async (hash, mutation) => {
      const shown = fixture([hash, hash]);
      let current = fixture([hash, mutation === "changed" ? `${hash}-changed` : hash]);
      if (mutation === "reordered") current.reverse();
      if (mutation === "missing") current = current.slice(0, 1);
      if (mutation === "duplicated") current = [...current, current[0]!];
      const alien = { ...shown[0]!, source: "plugin", pluginId: "fixture@third-party" };
      const batchWriteConfig = vi.fn(async () => {
        current = current.map((hook) => ({ ...hook, trustStatus: "trusted" }));
      });
      const client = {
        listHooks: async () => ({
          supported: true,
          data: [{ cwd: "/fixture", warnings: [], errors: [], hooks: [...current, alien] }],
        }),
        batchWriteConfig,
      } as unknown as BackendClient;

      const result = await approveTokenMiserHooks(client, shown, () => mutation !== "disabled");
      if (mutation !== "unchanged" && mutation !== "reordered") {
        expect(batchWriteConfig).not.toHaveBeenCalled();
        return;
      }
      expect(batchWriteConfig).toHaveBeenCalledExactlyOnceWith({
        edits: [{
          keyPath: "hooks.state",
          value: Object.fromEntries(shown.map(({ key, currentHash }) => [key, { trusted_hash: currentHash }])),
          mergeStrategy: "upsert",
        }],
        reloadUserConfig: true,
      });
      expect(result.kind === "ready" && result.hooks.every((hook) => hook.trustStatus === "trusted")).toBe(true);
    },
  ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("asks again if a hook omitted from the card becomes untrusted during review", async () => {
  const current = fixture(["pre", "post"]);
  const client = {
    listHooks: async () => ({
      supported: true,
      data: [{ cwd: "/fixture", warnings: [], errors: [], hooks: current }],
    }),
    batchWriteConfig: vi.fn(),
  } as unknown as BackendClient;
  const before = current.map((hook, index) => index === 0 ? { ...hook, trustStatus: "trusted" as const } : hook);
  const inventory = await approveTokenMiserHooks(client, [before[1]!], () => true, tokenMiserConsentFingerprint(before));
  expect(client.batchWriteConfig).not.toHaveBeenCalled();
  expect(inventory).toEqual({ kind: "ready", hooks: current });
});
