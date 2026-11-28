import type { NavigationDirectoryGitProof, NavigationDirectoryGitRevisions, NavigationMetadataDependencies } from "./contracts/navigation";

export const NAVIGATION_METADATA_DEPENDENCY_MAX_KEYS = 512;
export const NAVIGATION_METADATA_DEPENDENCY_MAX_BYTES = 64 * 1024;
export const NAVIGATION_WINDOW_PROJECT_PROOF_LIMIT = 32;

declare const TextEncoder: new () => { encode(text: string): { byteLength: number } };
const immutableThreadKeyBytes = new WeakMap<readonly string[], number>();

/** Price and check an immutable project basis once, including JSON escaping. */
export function navigationThreadKeyBytes(keys: readonly string[]): number | undefined {
  if (keys.length > NAVIGATION_METADATA_DEPENDENCY_MAX_KEYS) return undefined;
  const frozen = Object.isFrozen(keys);
  const cached = frozen ? immutableThreadKeyBytes.get(keys) : undefined;
  if (cached !== undefined) return cached;
  if (!keys.every((key) => typeof key === "string")) return undefined;
  const bytes = new TextEncoder().encode(JSON.stringify(keys)).byteLength;
  if (bytes > NAVIGATION_METADATA_DEPENDENCY_MAX_BYTES) return undefined;
  if (frozen) immutableThreadKeyBytes.set(keys, bytes);
  return bytes;
}

/** Only certified immutable keys can bypass serializing the whole proof. */
export function sharedNavigationThreadKeyBytes(keys: readonly string[]): number | undefined {
  return immutableThreadKeyBytes.get(keys);
}

/** The proof is optional: old peers, unknown versions and excess metadata
 * retain ordinary refreshes. Never truncate an authoritative set. */
export function readNavigationMetadataDependencies(value: unknown): NavigationMetadataDependencies | undefined {
  if (!value || typeof value !== "object") return undefined;
  const proof = value as NavigationMetadataDependencies;
  const paths = proof.workingStatePaths;
  if (proof.version !== 1 || !Array.isArray(proof.threadKeys) || !Array.isArray(proof.prKeys)
    || (proof.prKeysComplete !== undefined && proof.prKeysComplete !== true)
    || (paths !== undefined && !Array.isArray(paths))
    || proof.threadKeys.length + proof.prKeys.length + (paths?.length ?? 0) > NAVIGATION_METADATA_DEPENDENCY_MAX_KEYS
    || !proof.prKeys.every((key) => typeof key === "string")
    || (paths && !paths.every((path) => typeof path === "string"))) return undefined;
  if (!Object.isFrozen(proof.threadKeys)) {
    return proof.threadKeys.every((key) => typeof key === "string")
      && new TextEncoder().encode(JSON.stringify(proof)).byteLength <= NAVIGATION_METADATA_DEPENDENCY_MAX_BYTES ? proof : undefined;
  }
  const keysBytes = navigationThreadKeyBytes(proof.threadKeys);
  if (keysBytes === undefined) return undefined;
  const remainderBytes = new TextEncoder().encode(JSON.stringify({ ...proof, threadKeys: [] })).byteLength - 2;
  return keysBytes + remainderBytes <= NAVIGATION_METADATA_DEPENDENCY_MAX_BYTES ? proof : undefined;
}

export const DIRECTORY_GIT_PROOF_MAX_KEYS = 32;
export const DIRECTORY_GIT_PROOF_MAX_KEY_LENGTH = 256;

const isGitRevision = (value: unknown): value is string => typeof value === "string" && value.length === 43 && !/[^A-Za-z0-9_-]/.test(value);

export function readDirectoryGitRevisions(value: unknown): NavigationDirectoryGitRevisions | undefined {
  const revisions = value as Partial<NavigationDirectoryGitRevisions> | undefined;
  if (revisions?.version === 1 && isGitRevision(revisions.repository) && isGitRevision(revisions.descriptor)) {
    return { version: 1, repository: revisions.repository, descriptor: revisions.descriptor };
  }
  return undefined;
}

export function readDirectoryGitProof(value: unknown): NavigationDirectoryGitProof | undefined {
  const proof = value as NavigationDirectoryGitProof | undefined;
  if (proof?.version !== 1 || !Array.isArray(proof.directories) || proof.directories.length > DIRECTORY_GIT_PROOF_MAX_KEYS) return undefined;
  const keys = new Set<string>();
  const directories: Array<readonly [string, string]> = [];
  for (const entry of proof.directories) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !entry[0]
      || entry[0].length > DIRECTORY_GIT_PROOF_MAX_KEY_LENGTH || keys.has(entry[0]) || !isGitRevision(entry[1])) return undefined;
    keys.add(entry[0]);
    directories.push(Object.freeze([entry[0], entry[1]] as const));
  }
  return Object.freeze({ version: 1, directories: Object.freeze(directories) });
}
