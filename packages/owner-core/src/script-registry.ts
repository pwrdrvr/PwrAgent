import { SCRIPT_SCHEMA_REVISION_PATTERN, scriptConnectorGrant, scriptToolGrant } from "@pwragent/shared/script-tools";
import { scriptServices } from "./script-actions";
import { createHash } from "node:crypto";
import type { ScriptCapabilities, ScriptData, ScriptDefinition, ScriptManifest, ScriptPin, ScriptRunRecord, ScriptScope } from "@pwragent/shared/scripts";
import {
  checkHead, privatePrefix, scriptPin, scriptScopeValue, storageKey, versionNumber, writeTarget, type ScriptAccess,
} from "./script-selection";

/** Owner-only merge of a staged cursor write with its latest committed value. */
export type ScriptCursorMerge = (key: string, value: string, prior: string | undefined) => string;

/** Internal accounting applies to the logical action, while each worker keeps a receipt. */
export type ScriptReceipt = ScriptRunRecord & { suppressTurnCredit?: boolean };

export type ScriptStorePort = {
  services?: import("./script-services").ScriptObjectsPort;
  current(slug: string): ScriptManifest | undefined;
  latest(slug: string): ScriptManifest | undefined;
  hasLegacyProfile(slug: string): boolean;
  hasState(scope: string): boolean;
  exact(slug: string, pin: ScriptPin): ScriptManifest | undefined;
  history(slug: string, before: number): { manifest: ScriptManifest; active: boolean }[];
  list(prefix?: string, after?: string): ScriptManifest[];
  publish(slug: string, build: (version: number, head?: ScriptManifest) => ScriptManifest): ScriptManifest;
  remove(slug: string, beforeRemove: (head: ScriptManifest) => void): void;
  read(scope: string, key: string): string | undefined;
  finish(scope: string, record: ScriptReceipt, changes: ReadonlyMap<string, string | null>, merge?: ScriptCursorMerge): void;
  runs(scope: string): ScriptRunRecord[];
  scriptSavings?(runIds: string[]): import("./automation-savings-ledger").SavingsEvent[];
};

export type ScriptFiles = {
  read(hash: string, legacySlug?: string): string;
  write(hash: string, source: string): void;
  legacyExists?(slug: string): boolean;
  reserved?(root: string, slug: string): boolean;
  repository(root: string, slug?: string): { slug: string; source: string }[];
};

export function scriptSlug(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(value)
    || /^(con|nul|prn|aux|com[1-9]|lpt[1-9])$/.test(value)) throw new Error("Invalid script slug");
  return value;
}

export function scriptObject(value: unknown): ScriptData {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object");
  return value as ScriptData;
}

function capabilities(value: unknown): ScriptCapabilities {
  const raw = scriptObject(value);
  const result: ScriptCapabilities = {};
  for (const [key, flag] of Object.entries(raw)) {
    if (key === "tools" && Array.isArray(flag) && flag.length <= 64
      && flag.every(scriptToolGrant)) {
      result.tools = [...new Set<string>(flag)];
    } else if (key === "connectorGrants" && Array.isArray(flag) && flag.length <= 64) {
      const declared = new Set(Array.isArray(raw.tools) ? raw.tools : []);
      const seen = new Set<string>();
      result.connectorGrants = flag.map(entry => {
        const grant = scriptObject(entry);
        const { connectionId, toolName, schemaRevision } = grant;
        const name = scriptConnectorGrant(connectionId, toolName);
        if (Object.keys(grant).length !== 3 || typeof connectionId !== "string" || typeof toolName !== "string"
          || typeof schemaRevision !== "string" || !SCRIPT_SCHEMA_REVISION_PATTERN.test(schemaRevision)
          || !name || seen.has(name) || !declared.has("call_mcp_tool") || !declared.has(name)) {
          throw new Error("Expected one schema revision per declared connector tool");
        }
        seen.add(name);
        return { connectionId, toolName, schemaRevision };
      });
      if ([...declared].some(name => typeof name === "string" && name.startsWith("mcp__") && !seen.has(name))) {
        throw new Error("Missing schema revision for a declared connector tool");
      }
    } else if ((key === "scripts" || key === "kv" || key === "decisions" || key === "agentPrompt") && typeof flag === "boolean") {
      result[key] = flag;
    } else {
      throw new Error("Invalid script capability: " + key);
    }
  }
  return result;
}

function hash(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

export function scriptRevision(manifest: ScriptManifest): string {
  return hash(JSON.stringify(manifest));
}

export function defineScript(args: ScriptData, source: string, version = 1): ScriptDefinition {
  const slug = scriptSlug(args.slug);
  const { name = slug, description = "", timeoutMs = 30_000 } = args;
  if (typeof name !== "string" || !name.trim() || name.length > 128
    || typeof description !== "string" || description.length > 2048
    || typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000
    || typeof source !== "string" || Buffer.byteLength(source) > 128 * 1024 || !source.trim() || Buffer.from(source).toString() !== source) {
    throw new Error("Invalid script metadata, source or timeout");
  }
  const inputSchema = scriptObject(args.inputSchema ?? {});
  if (JSON.stringify(inputSchema).length > 8192) throw new Error("Script schema too large");
  const services = args.services === undefined ? undefined : scriptServices(args.services);
  const grants = capabilities(args.capabilities ?? {});
  if (services && (Object.keys(inputSchema).length || grants.kv || grants.scripts)) {
    throw new Error("Use action schemas and object state for service scripts. KV and nested scripts are unavailable");
  }
  return { source, manifest: {
    slug, name, description, timeoutMs, version, sourceHash: hash(source),
    capabilities: grants, inputSchema, ...(services ? { services } : {}),
  } };
}

export type SelectedScript = ScriptDefinition & { scope: ScriptScope; revision: string };

function summary(manifest: ScriptManifest, scope: ScriptScope) {
  return { ...manifest, scope, revision: scriptRevision(manifest) };
}

function verify(script: ScriptDefinition, scope: ScriptScope, pin: ScriptPin): SelectedScript {
  const { manifest, source } = script;
  if (hash(source) !== manifest.sourceHash) throw new Error("Script source changed outside the registry");
  const revision = scriptRevision(manifest);
  if ((pin.version !== undefined && pin.version !== manifest.version)
    || (pin.sourceHash !== undefined && pin.sourceHash !== manifest.sourceHash)
    || (pin.revision !== undefined && pin.revision !== revision)) throw new Error("Script pin mismatch");
  return { ...script, scope, revision };
}

export class ScriptRegistry {
  constructor(
    readonly store: ScriptStorePort,
    private readonly files: ScriptFiles,
    private readonly builtins: ScriptDefinition[],
    private readonly validate: (script: ScriptDefinition) => void,
  ) {}

  hasBuiltin(slug: string) {
    return this.builtins.some((entry) => entry.manifest.slug === slug);
  }

  private readOnly(root?: string, slug?: string, scope?: ScriptScope) {
    const scripts: (ScriptDefinition & { scope: ScriptScope })[] = [];
    if (!scope || scope === "builtin") {
      for (const script of this.builtins) {
        if (!slug || script.manifest.slug === slug) scripts.push({ ...script, scope: "builtin" });
      }
    }
    if (root && (!scope || scope === "repository")) {
      for (const file of this.files.repository(root, slug)) {
        // Discovery parses data only. A malformed header cannot mask another definition.
        try {
          const header = /^\/\/ @pwragent (.+)$/m.exec(file.source)?.[1];
          const metadata = header ? scriptObject(JSON.parse(header)) : {};
          scripts.push({ ...defineScript({ ...metadata, slug: file.slug }, file.source), scope: "repository" });
        } catch {
          continue;
        }
      }
    }
    return scripts;
  }

  list(root?: string, args: ScriptData = {}, access?: ScriptAccess) {
    const scope = scriptScopeValue(args.scope);
    const after = args.after === undefined ? "" : scriptSlug(args.after);
    const entries = this.readOnly(root, undefined, scope)
      .filter(({ manifest }) => manifest.slug > after)
      .map((entry) => summary(entry.manifest, entry.scope));
    if (!scope || scope === "profile") {
      for (const m of this.store.list("", after)) entries.push(summary(m, "profile"));
    }
    if (access && (!scope || scope === "agent")) {
      for (const m of this.store.list(privatePrefix(access.author), after)) entries.push(summary(m, "agent"));
    }
    entries.sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
    // Never split a collision across pages.
    const last = entries[99]?.slug;
    return last ? entries.filter((entry) => entry.slug <= last) : entries;
  }

  private source(manifest: ScriptManifest, active: boolean) {
    const legacy = active && !manifest.publication ? manifest.slug : undefined;
    return this.files.read(manifest.sourceHash, legacy);
  }

  // Resolve identity before applying a version filter. An absent version in
  // one namespace must never redirect the caller into a different namespace.
  private resolve(
    slug: string, root: string | undefined, scope: ScriptScope | undefined,
    access: ScriptAccess | undefined, includeRetired: boolean,
  ) {
    const candidates: Array<{ scope: ScriptScope; manifest: ScriptManifest; source?: string }> =
      this.readOnly(root, slug, scope);
    for (const kind of ["profile", "agent"] as const) {
      if ((kind === "agent" && !access) || (scope && scope !== kind)) continue;
      const key = storageKey(slug, kind, access);
      const manifest = includeRetired ? this.store.latest(key) : this.store.current(key);
      if (manifest) candidates.push({ manifest, scope: kind });
    }
    if (candidates.length > 1) throw new Error("Ambiguous script slug. Specify scope");
    const selected = candidates[0];
    if (!selected) throw new Error("Unknown script: " + slug);
    return selected;
  }

  runIdentity(args: ScriptData, root?: string, access?: ScriptAccess) {
    const slug = scriptSlug(args.slug);
    return this.resolve(slug, root, scriptScopeValue(args.scope), access, true);
  }

  get(value: unknown, root?: string, selection: ScriptData = {}, access?: ScriptAccess, requireActive = false): SelectedScript {
    const slug = scriptSlug(value);
    const pin = scriptPin(selection);
    const exact = pin.version !== undefined || pin.revision !== undefined;
    // A hash alone is a condition on the active head, never a history selector.
    const selected = this.resolve(slug, root, pin.scope, access, exact);
    const { scope, source } = selected;
    if (source !== undefined) return verify({ manifest: selected.manifest, source }, scope, pin);
    const key = storageKey(slug, scope, access);
    let manifest = selected.manifest;
    if (exact && requireActive && !this.store.current(key)) throw new Error("Script is retired");
    if ((pin.version !== undefined && pin.version !== manifest.version)
      || (pin.revision !== undefined && pin.revision !== scriptRevision(manifest))) {
      const historical = this.store.exact(key, pin);
      if (!historical) throw new Error("Unknown script revision");
      manifest = historical;
    }
    const legacy = !manifest.publication && this.store.current(key)?.version === manifest.version;
    return verify({ manifest, source: this.source(manifest, legacy) }, scope, pin);
  }

  history(args: ScriptData, access?: ScriptAccess) {
    const slug = scriptSlug(args.slug);
    const { scope } = this.resolve(slug, undefined, scriptScopeValue(args.scope), access, true);
    const key = storageKey(slug, scope, access);
    const before = args.beforeVersion === undefined ? Number.MAX_SAFE_INTEGER : versionNumber(args.beforeVersion);
    return this.store.history(key, before).map(({ manifest, active }) => ({ ...summary(manifest, scope), active }));
  }

  private preserve(head: ScriptManifest) {
    const source = this.source(head, true);
    if (hash(source) !== head.sourceHash) throw new Error("Script source changed outside the registry");
    if (!head.publication) this.files.write(head.sourceHash, source);
  }

  upsert(args: ScriptData, root?: string, access?: ScriptAccess) {
    if (typeof args.source !== "string") throw new Error("Expected script source");
    return this.publish(defineScript(args, args.source), args, root, access);
  }

  private publish(
    script: ScriptDefinition, args: ScriptData, root?: string, access?: ScriptAccess,
    origin?: { operation: "copy" | "restore"; revision: string },
  ) {
    const { slug } = script.manifest;
    const { scope, key } = writeTarget(slug, args.scope, access);
    this.validate(script);
    return this.store.publish(key, (version, head) => {
      checkHead(head, args.expectedVersion);
      if ((root && this.files.reserved?.(root, slug)) || this.readOnly(root, slug).length) {
        throw new Error("Read-only script");
      }
      if ((!head || args.scope === undefined) && scope === "agent" && this.store.current(slug)) throw new Error("Profile script already exists");
      if (!head && scope === "profile" && access && this.store.current(privatePrefix(access.author) + slug)) {
        throw new Error("Private script already exists");
      }
      if (scope === "profile" && !head && version === 1 && this.files.legacyExists?.(slug)) {
        throw new Error("Unmanaged script file");
      }
      if (origin?.operation === "copy" && version !== 1) throw new Error("Copy requires a new slug");
      // An explicit restore can recover from a damaged managed head. Never
      // overwrite it. The verified historical blob supplies the new version.
      if (head && (!head.publication || origin?.operation !== "restore")) this.preserve(head);
      this.files.write(script.manifest.sourceHash, script.source);
      const publication = { scope, author: access?.author ?? "profile", createdAt: Date.now(), fromRevision: origin?.revision };
      return { ...script.manifest, version, publication };
    });
  }

  copy(args: ScriptData, root?: string, access?: ScriptAccess) {
    const original = this.get(args.slug, root, args, access, true);
    const target = defineScript({ ...original.manifest, slug: args.targetSlug }, original.source);
    return this.publish(target, { scope: args.targetScope, expectedVersion: 0 }, root, access, {
      operation: "copy", revision: original.revision,
    });
  }

  restore(args: ScriptData, root?: string, access?: ScriptAccess) {
    const { scope } = writeTarget(scriptSlug(args.slug), args.scope, access);
    versionNumber(args.version);
    const original = this.get(args.slug, root, { ...args, scope }, access);
    return this.publish(defineScript(original.manifest, original.source), args, root, access, {
      operation: "restore", revision: original.revision,
    });
  }

  delete(value: unknown, args: ScriptData = {}, access?: ScriptAccess, root?: string): void {
    const slug = scriptSlug(value);
    const { key } = writeTarget(slug, args.scope, access);
    this.store.remove(key, (head) => {
      if (args.scope === undefined) this.resolve(slug, root, undefined, access, false);
      checkHead(head, args.expectedVersion);
      this.preserve(head);
    });
  }
}
