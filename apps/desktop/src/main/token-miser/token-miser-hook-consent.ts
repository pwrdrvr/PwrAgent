import type { CodexHookMetadataSummary } from "@pwragent/shared/contracts/agent";
import type { BackendClient } from "../app-server/backend-registry-types";
import { codexTokenMiserHookMatches, isCodexTokenMiserHook } from "./token-miser-codex-hooks";

type Inventory =
  | { kind: "unavailable" }
  | { kind: "ready"; hooks: CodexHookMetadataSummary[] };

export async function readTokenMiserHookInventory(client: BackendClient): Promise<Inventory> {
  const listed = await client.listHooks?.();
  if (!listed?.supported) return { kind: "unavailable" };
  const hooks = listed.data.flatMap((entry) => entry.hooks).filter(isCodexTokenMiserHook);
  if (!hooks.some((hook) => codexTokenMiserHookMatches(hook, "postToolUse"))
      || new Set(hooks.map(({ key }) => key)).size !== hooks.length) {
    return { kind: "unavailable" };
  }
  return { kind: "ready", hooks };
}

export function tokenMiserHooksNeedingConsent(hooks: CodexHookMetadataSummary[]) {
  return hooks.filter((hook) => (hook.trustStatus === "untrusted" || hook.trustStatus === "modified")
    && hook.currentHash.length > 0);
}

export function tokenMiserHooksApproved(hooks: CodexHookMetadataSummary[]): boolean {
  return hooks.length > 0
    && hooks.every((hook) => hook.trustStatus === "trusted" && hook.currentHash.length > 0);
}

export function tokenMiserConsentFingerprint(hooks: CodexHookMetadataSummary[]): string {
  return JSON.stringify(hooks
    .toSorted((left, right) => left.key.localeCompare(right.key))
    .map((hook) => [hook.key, hook.sourcePath, hook.eventName, hook.matcher, hook.command, hook.currentHash]));
}

export async function approveTokenMiserHooks(
  client: BackendClient,
  shown: CodexHookMetadataSummary[],
  isStillEnabled: () => boolean,
  inventoryFingerprint = tokenMiserConsentFingerprint(shown),
): Promise<Inventory> {
  const current = await readTokenMiserHookInventory(client);
  if (current.kind !== "ready" || !client.batchWriteConfig) return current;
  const pending = tokenMiserHooksNeedingConsent(current.hooks);
  const displayed = new Set(shown.map((hook) => hook.key));
  if (!isStillEnabled() || !pending.length
      || tokenMiserConsentFingerprint(current.hooks) !== inventoryFingerprint
      || pending.some((hook) => !displayed.has(hook.key))) {
    return current;
  }
  await client.batchWriteConfig({
    edits: [{
      keyPath: "hooks.state",
      value: Object.fromEntries(pending.map((hook) => [
        hook.key, { trusted_hash: hook.currentHash },
      ])),
      mergeStrategy: "upsert",
    }],
    reloadUserConfig: true,
  });
  return await readTokenMiserHookInventory(client);
}

export type TokenMiserHookPreference = {
  declined?: boolean;
  approvedCommands?: Record<string, string>;
};
