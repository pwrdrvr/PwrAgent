import { createHash } from "node:crypto";
import type { ScriptCapabilities, ScriptData, ScriptDefinition, ScriptManifest, ScriptRunRecord } from "@pwragent/shared/scripts";

export type ScriptStorePort = {
  current(slug: string): ScriptManifest | undefined;
  list(): ScriptManifest[];
  publish(slug: string, build: (version: number) => ScriptManifest): ScriptManifest;
  remove(slug: string, unlink: () => void): void;
  read(scope: string, key: string): string | undefined;
  finish(scope: string, record: ScriptRunRecord, changes: ReadonlyMap<string, string | null>): void;
  runs(scope: string): ScriptRunRecord[];
};

export type ScriptFiles = {
  read(slug: string): string;
  write(slug: string, source: string, replace: boolean): void;
  remove(slug: string): void;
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
      && flag.every((name) => typeof name === "string" && /^[a-z][a-z0-9_]{0,95}$/.test(name)
        && !/^(script_|decisions_|call_pwragent_tool$|call_tool$)/.test(name))) {
      result.tools = [...new Set<string>(flag)];
    } else if ((key === "kv" || key === "decisions" || key === "agentPrompt") && typeof flag === "boolean") {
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
    || typeof source !== "string" || Buffer.byteLength(source) > 128 * 1024 || !source.trim()) {
    throw new Error("Invalid script metadata, source or timeout");
  }
  const inputSchema = scriptObject(args.inputSchema ?? {});
  if (JSON.stringify(inputSchema).length > 8192) throw new Error("Script schema too large");
  return { source, manifest: {
    slug, name, description, timeoutMs, version, sourceHash: hash(source),
    capabilities: capabilities(args.capabilities ?? {}), inputSchema,
  } };
}

export class ScriptRegistry {
  constructor(
    readonly store: ScriptStorePort,
    private readonly files: ScriptFiles,
    private readonly builtins: ScriptDefinition[],
    private readonly validate: (script: ScriptDefinition) => void,
  ) {}

  private readOnly(root?: string, slug?: string): ScriptDefinition[] {
    const scripts = this.builtins.filter((entry) => !slug || entry.manifest.slug === slug);
    if (root) {
      for (const file of this.files.repository(root, slug)) {
        // No module evaluation during discovery. A malformed file cannot hide the catalog.
        try {
          const header = /^\/\/ @pwragent (.+)$/m.exec(file.source)?.[1];
          const metadata = header ? scriptObject(JSON.parse(header)) : {};
          scripts.push(defineScript({ ...metadata, slug: file.slug }, file.source));
        } catch {
          continue;
        }
      }
    }
    return scripts;
  }

  list(root?: string): ScriptManifest[] {
    const entries = new Map<string, ScriptManifest>();
    for (const manifest of this.store.list()) entries.set(manifest.slug, manifest);
    for (const { manifest } of this.readOnly(root)) {
      if (!entries.has(manifest.slug)) entries.set(manifest.slug, manifest);
    }
    return [...entries.values()];
  }

  get(value: unknown, root?: string): ScriptDefinition {
    const slug = scriptSlug(value);
    const manifest = this.store.current(slug);
    if (manifest) {
      const source = this.files.read(slug);
      if (hash(source) !== manifest.sourceHash) throw new Error("Script source changed outside the registry");
      return { manifest, source };
    }
    const script = this.readOnly(root, slug)[0];
    if (!script) throw new Error("Unknown script: " + slug);
    return script;
  }

  upsert(args: ScriptData, root?: string): ScriptManifest {
    const slug = scriptSlug(args.slug);
    if (this.readOnly(root, slug).length) throw new Error("Read-only script");
    if (typeof args.source !== "string") throw new Error("Expected script source");
    const script = defineScript(args, args.source);
    this.validate(script);
    // Keep the verified preimage until SQLite commits. A failed exclusive
    // install must never cause us to remove another profile's file.
    let undo: (() => void) | undefined;
    try {
      return this.store.publish(slug, (version) => {
        const previous = this.store.current(slug) && this.get(slug);
        this.files.write(slug, script.source, Boolean(previous));
        undo = () => {
          if (this.files.read(slug) !== script.source) return;
          if (previous) this.files.write(slug, previous.source, true);
          else this.files.remove(slug);
        };
        return { ...script.manifest, version };
      });
    } catch (error) {
      undo?.();
      throw error;
    }
  }

  delete(value: unknown): void {
    const slug = scriptSlug(value);
    let removed: ScriptDefinition | undefined;
    try {
      this.store.remove(slug, () => {
        const previous = this.get(slug);
        this.files.remove(slug);
        removed = previous;
      });
    } catch (error) {
      if (removed) this.files.write(slug, removed.source, false);
      throw error;
    }
  }
}
