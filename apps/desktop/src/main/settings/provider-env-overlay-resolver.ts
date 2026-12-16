import { createHash } from "node:crypto";
import type { ApiKeyRecord } from "@pwragent/shared/api-keys";
import {
  mergeProviderEnv,
  providerEnvBaseUrl,
  providerEnvKeyEligibilityAt,
  providerEnvSecretNameProblem,
  redactProviderEnvSecrets,
  type ProviderEnvOverlay,
} from "@pwragent/shared/provider-env-overlays";

/** What the resolver needs from Settings: the saved overlay and the vault. */
export type ProviderEnvOverlaySource = {
  readOverlay(backend: string): ProviderEnvOverlay | undefined;
  readApiKeyRecords(): readonly ApiKeyRecord[];
  readSecret(apiKeyId: string): Promise<string | undefined>;
  now?: () => number;
};

const INSPECT = Symbol.for("nodejs.util.inspect.custom");

/**
 * An overlay with its vault keys read. The values are reachable only through
 * `applyTo`; logging, JSON or `util.inspect` of this object shows variable
 * names and the revision, never a value.
 */
export class ResolvedProviderEnvOverlay {
  readonly #values: ReadonlyMap<string, string>;
  readonly #secrets: readonly string[];
  readonly names: readonly string[];
  readonly secretNames: readonly string[];
  readonly revision: string;

  constructor(params: {
    values: ReadonlyMap<string, string>;
    secretNames: readonly string[];
    revision: string;
  }) {
    this.#values = new Map(params.values);
    this.names = [...params.values.keys()];
    this.secretNames = [...params.secretNames];
    this.#secrets = params.secretNames
      .map((name) => params.values.get(name) ?? "")
      .filter((value) => value.length > 0);
    this.revision = params.revision;
  }

  get hasSecrets(): boolean {
    return this.#secrets.length > 0;
  }

  /** A new environment with this overlay's variables replacing the base's. */
  applyTo<T extends Record<string, string | undefined>>(base: T, platform: string = process.platform): T {
    return mergeProviderEnv(base, Object.fromEntries(this.#values), platform);
  }

  /** Text from the agent with every resolved vault value masked. */
  redact(text: string): string {
    return redactProviderEnvSecrets(text, this.#secrets);
  }

  toJSON(): { names: readonly string[]; secretNames: readonly string[]; revision: string } {
    return { names: this.names, secretNames: this.secretNames, revision: this.revision };
  }

  [INSPECT](): string {
    return `ResolvedProviderEnvOverlay ${JSON.stringify(this.toJSON())}`;
  }

  toString(): string {
    return this[INSPECT]();
  }
}

export type ProviderEnvOverlayResolution = {
  overlay?: ResolvedProviderEnvOverlay;
  /** Rows left out, worded for the operator. They name variables and keys, never values. */
  problems: string[];
};

/**
 * The overlay a launch that is not a turn applies: every row, or none when a
 * vault key cannot be used. Never apply part of the rows: a base URL without
 * its token would send the agent's own sign-in to that host.
 */
export function wholeProviderEnvOverlay(
  resolution: ProviderEnvOverlayResolution,
  onSkipped: (problems: readonly string[]) => void,
): ResolvedProviderEnvOverlay | undefined {
  if (resolution.problems.length) {
    onSkipped(resolution.problems);
    return undefined;
  }
  return resolution.overlay?.names.length ? resolution.overlay : undefined;
}

/**
 * A fingerprint of everything that changes the launch environment: the saved
 * rows, and each referenced key's rotation stamp. It holds no secret, so a
 * live session can compare it to decide whether to relaunch.
 */
export function providerEnvOverlayRevision(
  overlay: ProviderEnvOverlay | undefined,
  records: readonly ApiKeyRecord[],
): string | undefined {
  if (!overlay?.env.length) return undefined;
  const byId = new Map(records.map((record) => [record.id, record]));
  const material = overlay.env.map((entry) => {
    if (entry.value.kind === "literal") return [entry.name, "literal", entry.value.value];
    const record = byId.get(entry.value.apiKeyId);
    return [
      entry.name,
      "secretRef",
      entry.value.apiKeyId,
      record ? `${record.updatedAt}:${record.valueSha256Prefix}:${record.allowedFeatures.join(",")}:${record.baseUrl ?? ""}` : "missing",
    ];
  });
  return createHash("sha256").update(JSON.stringify(material)).digest("hex").slice(0, 16);
}

function keyProblem(name: string, record: ApiKeyRecord | undefined, baseUrl: string | undefined, now: number): string | undefined {
  if (!record) return `${name}: its vault key was deleted. Choose another in Settings.`;
  const eligibility = providerEnvKeyEligibilityAt(record, baseUrl);
  if (!eligibility.compatible || !eligibility.enabled) {
    return `${name}: the vault key "${record.name}" is not enabled for Agent environment.`;
  }
  if (eligibility.originMismatch) {
    return `${name}: the vault key "${record.name}" is pinned to another address than this agent's base URL.`;
  }
  if (record.expiresAt && !(Date.parse(record.expiresAt) > now)) {
    return `${name}: the vault key "${record.name}" has expired.`;
  }
  return undefined;
}

/**
 * Read a backend's overlay and its vault keys. A row whose key cannot be used
 * is left out and reported in `problems`; a turn launch refuses to start with
 * any problem, while helper launches use the rest.
 */
export async function resolveProviderEnvOverlay(
  backend: string,
  source: ProviderEnvOverlaySource,
): Promise<ProviderEnvOverlayResolution> {
  const overlay = source.readOverlay(backend);
  if (!overlay?.env.length) return { problems: [] };
  const records = source.readApiKeyRecords();
  const byId = new Map(records.map((record) => [record.id, record]));
  const now = source.now?.() ?? Date.now();
  // Read once: every vault row checks its key against the same base URL.
  const baseUrl = providerEnvBaseUrl(overlay.env);
  const values = new Map<string, string>();
  const secretNames: string[] = [];
  const problems: string[] = [];
  for (const entry of overlay.env) {
    if (entry.value.kind === "literal") {
      values.set(entry.name, entry.value.value);
      continue;
    }
    const record = byId.get(entry.value.apiKeyId);
    // A row saved before this rule, or written by hand, is refused here so
    // the value never reaches a launch.
    const exposed = providerEnvSecretNameProblem(backend, entry.name);
    const problem = exposed ? `${entry.name}: ${exposed}` : keyProblem(entry.name, record, baseUrl, now);
    if (problem) {
      problems.push(problem);
      continue;
    }
    const secret = await source.readSecret(entry.value.apiKeyId).catch(() => undefined);
    if (!secret) {
      problems.push(`${entry.name}: the vault key "${record!.name}" has no stored value. Replace it in API keys.`);
      continue;
    }
    values.set(entry.name, secret);
    secretNames.push(entry.name);
  }
  return {
    overlay: new ResolvedProviderEnvOverlay({
      values,
      secretNames,
      revision: providerEnvOverlayRevision(overlay, records) ?? "",
    }),
    problems,
  };
}
