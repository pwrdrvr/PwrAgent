import { createHash } from "node:crypto";
import type { ScriptData, ScriptManifest, ScriptPin, ScriptScope } from "@pwragent/shared/scripts";

export type ScriptAccess = { author: string; canShare: boolean };

export function scriptScopeValue(value: unknown): ScriptScope | undefined {
  if (value === undefined || value === "agent" || value === "profile"
    || value === "builtin" || value === "repository") return value;
  throw new Error("Invalid script scope");
}

export function versionNumber(value: unknown, minimum = 1): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error("Invalid script version");
  }
  return value;
}

export function scriptPin({ scope, version, sourceHash, revision }: ScriptData): ScriptPin {
  for (const digest of [revision, sourceHash]) {
    if (digest !== undefined && (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))) {
      throw new Error("Invalid script digest");
    }
  }
  return {
    scope: scriptScopeValue(scope),
    version: version === undefined ? undefined : versionNumber(version),
    sourceHash: sourceHash as string | undefined,
    revision: revision as string | undefined,
  };
}

export function privatePrefix(author: string): string {
  return "@agent:" + createHash("sha256").update(author).digest("hex") + ":";
}

export function storageKey(slug: string, scope: ScriptScope, access?: ScriptAccess): string {
  if (scope === "profile") return slug;
  if (scope !== "agent") throw new Error("Read-only script");
  if (!access?.author) throw new Error("Missing Agent owner");
  return privatePrefix(access.author) + slug;
}

// Omission of access is the trusted, profile-local registry API used during setup.
// All MCP, workflow and automation entry points supply owner-derived access.
export function writeTarget(slug: string, value: unknown, access?: ScriptAccess) {
  const scope = scriptScopeValue(value) ?? (access ? "agent" : "profile");
  if (scope !== "profile" && scope !== "agent") throw new Error("Read-only script");
  if (scope === "profile" && access && !access.canShare) throw new Error("Full Access required for profile scripts");
  return { scope, key: storageKey(slug, scope, access) } as const;
}

export function checkHead(head: ScriptManifest | undefined, expected: unknown) {
  if (expected !== undefined && versionNumber(expected, 0) !== (head?.version ?? 0)) {
    throw new Error("Stale script version");
  }
}
