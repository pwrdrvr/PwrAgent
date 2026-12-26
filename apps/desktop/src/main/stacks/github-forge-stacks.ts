import type { PrGithubStack, PrSummary } from "@pwragent/shared/contracts/navigation";
import type { GhStack } from "@pwragent/shared/stacks/catalog";
import type { StackLayerHealth } from "@pwragent/shared/stacks/stack-status";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";
import { getMainLogger } from "../log";

/**
 * Stacks that exist on GitHub: made on github.com or with `gh stack`. PwrAgent
 * otherwise knows a stack only from a `gh stack` catalog in a clone or from
 * open PRs chained by base branch. A stack made on github.com has no catalog,
 * and its chain disappears when GitHub retargets a layer to trunk after the
 * layers below it merge, though GitHub still holds that layer in the stack.
 *
 * The status poll carries each PR's place in its stack for free
 * (`PrSummary.githubStack`), but not the other members. Their list costs one
 * `GET /stacks/{number}`, made only when it can have changed: a stack seen for
 * the first time, a new size, a member that merged, closed or was retargeted
 * since the last read, or a merge that read the stack anyway. A stack with
 * open layers is also read again every ten minutes, since a layer no thread
 * polls can change without any of these. In memory only:
 * the next poll after a restart learns it again.
 */

const log = getMainLogger("pwragent:github-forge-stacks");

export type GithubForgeStackLayer = {
  number: number;
  branch: string;
  head?: string;
  base?: string;
  open: boolean;
  merged: boolean;
};

export type GithubForgeStack = {
  /** `host:owner/repo`, lowercase, as the stack reader keys repositories. */
  repository: string;
  number: number;
  trunk: string;
  /** Bottom first. */
  layers: GithubForgeStackLayer[];
};

/** The same repository key the stack reader and merge guard use. */
export function githubForgeStackRepository(repository: Pick<ForgeRepository, "host" | "owner" | "repo">): string {
  return `${repository.host}:${repository.owner}/${repository.repo}`.toLowerCase();
}

const MAX_STACKS = 256;
/** Least time between two reads of one stack's members that the poll asks for. */
const MIN_READ_INTERVAL_MS = 60_000;
/**
 * Longest a stack with open layers goes unread. A layer no thread polls can
 * merge or close without any polled PR changing (GitHub keeps the size, and
 * retargets only the layer just above it), so the list is read again this
 * often: at most 144 reads a day per open stack.
 */
const REFRESH_OPEN_STACK_MS = 10 * 60_000;

const stacks = new Map<string, GithubForgeStack>();
let observationOrder = 0;
const observations = new WeakMap<GithubForgeStack, { at: number; hasOpen: boolean; order: number }>();

// Membership belongs to the whole REST answer. A PR poll can omit stackEntry,
// and the first status for a member may arrive after this answer.
const places = new Map<string, PrGithubStack>();
type StackListener = (stack: GithubForgeStack, previous?: GithubForgeStack) => void;
const listeners = new Set<StackListener>();

export function onGithubForgeStackRecorded(listener: StackListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const stackKey = (repository: string, number: number) => `${repository}#${number}`;

type RawLayer = {
  number?: unknown;
  state?: unknown;
  merged_at?: unknown;
  head?: { ref?: unknown; sha?: unknown } | null;
  base?: { ref?: unknown; sha?: unknown } | null;
};

/** Read a `GET /stacks/{number}` answer. Undefined unless every member is whole. */
export function parseGithubForgeStack(
  repository: Pick<ForgeRepository, "host" | "owner" | "repo">,
  number: number,
  value: unknown,
): GithubForgeStack | undefined {
  const body = value && typeof value === "object" ? value as { base?: { ref?: unknown } | null; pull_requests?: unknown } : undefined;
  const trunk = typeof body?.base?.ref === "string" && body.base.ref ? body.base.ref : undefined;
  if (!trunk || !Array.isArray(body?.pull_requests) || !body.pull_requests.length) return undefined;
  const seen = new Set<number>();
  const layers: GithubForgeStackLayer[] = [];
  for (const raw of body.pull_requests as RawLayer[]) {
    const layerNumber = raw?.number;
    const branch = raw?.head?.ref;
    if (typeof layerNumber !== "number" || !Number.isSafeInteger(layerNumber) || layerNumber < 1
      || typeof branch !== "string" || !branch || seen.has(layerNumber)) return undefined;
    seen.add(layerNumber);
    const merged = typeof raw.merged_at === "string" && raw.merged_at.length > 0;
    layers.push({
      number: layerNumber, branch,
      ...(typeof raw.head?.sha === "string" && raw.head.sha ? { head: raw.head.sha } : {}),
      ...(typeof raw.base?.ref === "string" && raw.base.ref ? { base: raw.base.ref } : {}),
      open: !merged && raw.state === "open",
      merged,
    });
  }
  return { repository: githubForgeStackRepository(repository), number, trunk, layers };
}

function removeStack(stack: GithubForgeStack): void {
  stacks.delete(stackKey(stack.repository, stack.number));
  for (const layer of stack.layers) {
    const key = stackKey(stack.repository, layer.number);
    if (places.get(key)?.number === stack.number) places.delete(key);
  }
}

/**
 * Take the order before dispatch, including for tool requests whose stack
 * number is only known from the response. Merge checks use their own live
 * answer even when a newer observation already owns the display cache.
 */
export function beginGithubForgeStackRead() {
  const order = ++observationOrder;
  return (stack: GithubForgeStack, at = Date.now()) => storeGithubForgeStack(stack, at, order);
}

export function recordGithubForgeStack(stack: GithubForgeStack, at = Date.now()): void {
  storeGithubForgeStack(stack, at, ++observationOrder);
}

function storeGithubForgeStack(stack: GithubForgeStack, at: number, order: number): boolean {
  const key = stackKey(stack.repository, stack.number);
  const previous = stacks.get(key);
  if (previous && observations.get(previous)!.order >= order) return false;
  if (previous) removeStack(previous);
  stacks.set(key, stack);
  observations.set(stack, { at, order, hasOpen: stack.layers.some((layer) => layer.open) });
  stack.layers.forEach((layer, index) => {
    places.set(stackKey(stack.repository, layer.number), { number: stack.number, position: index + 1, size: stack.layers.length });
  });
  if (stacks.size > MAX_STACKS) removeStack(stacks.values().next().value!);
  for (const listener of listeners) listener(stack, previous);
  return true;
}

export function githubForgeStackPlace(repository: string, number: number): PrGithubStack | undefined {
  return places.get(stackKey(repository.toLowerCase(), number));
}

/** A complete list supersedes partial status fields, including after a removal. */
export function withGithubForgeStack(pr: PrSummary): PrSummary {
  const repository = githubForgeStackRepository({ host: pr.provider, owner: pr.org, repo: pr.repo });
  const place = githubForgeStackPlace(repository, pr.number);
  if (place) return pr.githubStack === place ? pr : { ...pr, githubStack: place };
  if (!pr.githubStack || !readGithubForgeStack(repository, pr.githubStack.number)) return pr;
  const { githubStack: _removed, ...rest } = pr;
  return rest;
}

export function readGithubForgeStack(repository: string, number: number): GithubForgeStack | undefined {
  return stacks.get(stackKey(repository.toLowerCase(), number));
}

export function githubForgeStacksIn(repository: string): GithubForgeStack[] {
  const prefix = `${repository.toLowerCase()}#`;
  return [...stacks.entries()].filter(([key]) => key.startsWith(prefix)).map(([, stack]) => stack);
}

/** For tests: start from a process that has read no stack. */
export function forgetGithubForgeStacks(): void {
  stacks.clear();
  places.clear();
}

/**
 * The stack as a `gh stack` catalog entry, which the stack reader already
 * projects, merged and retargeted layers included. GitHub's member list
 * supplies no local replay boundary.
 */
export function githubForgeStackCatalog(stack: GithubForgeStack): GhStack {
  return {
    id: `github-stack-${stack.number}`,
    number: stack.number,
    trunk: { branch: stack.trunk },
    branches: stack.layers.map((layer) => ({
      branch: layer.branch,
      ...(layer.head ? { head: layer.head } : {}),
      pullRequest: { number: layer.number, merged: layer.merged },
    })),
  };
}

/** Interpret ancestry of a forge-reported base against the matching local PR head. */
export function githubForgeStackLayerHealth(
  health: StackLayerHealth, baseIsAncestor: boolean | undefined, basedOnTrunk: boolean, retargeted = false,
): StackLayerHealth {
  // GitHub owns retargeting after a merge, and the clone has no replay boundary.
  if (health !== "unknown" && health !== "parent_merged") return health;
  if (health === "parent_merged") return "base_unverified";
  if (baseIsAncestor === true) return "in_sync";
  // Missing a current parent layer proves the stack diverged. A PR into
  // trunk can be mergeable even when its base has advanced.
  if (!basedOnTrunk && baseIsAncestor === false) return "needs_restack";
  return !basedOnTrunk || retargeted ? "base_unverified" : "unknown";
}

/** Why a poll's view of `pr` says its stack's member list may have changed, or undefined. */
export function githubForgeStackReadReason(pr: PrSummary, known: GithubForgeStack | undefined): string | undefined {
  const place = pr.githubStack;
  if (!place) return undefined;
  if (!known) return "first seen";
  if (known.layers.length !== place.size) return "size changed";
  const layer = known.layers[place.position - 1];
  if (layer?.number !== pr.number) return "member missing";
  if (layer.open !== (pr.lifecycleState === "open")) return "member state changed";
  if (pr.baseRefName && layer.base && pr.baseRefName !== layer.base) return "member retargeted";
  return undefined;
}

/**
 * Reads a stack's members when the poll shows they may have changed. One
 * read per stack at a time, at most one a minute per stack.
 */
export class GithubForgeStackDiscovery {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly lastRead = new Map<string, number>();

  constructor(private readonly options: {
    read: (repository: ForgeRepository, path: string) => Promise<unknown>;
    learned?: (stack: GithubForgeStack) => void;
    now?: () => number;
  }) {}

  /** Transcript and poll reads share a request. Merge preflight must always read live. */
  readMembers(repository: ForgeRepository, number: number): Promise<unknown> {
    const key = stackKey(githubForgeStackRepository(repository), number);
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const record = beginGithubForgeStackRead();
    this.lastRead.delete(key);
    this.lastRead.set(key, (this.options.now ?? Date.now)());
    if (this.lastRead.size > MAX_STACKS) this.lastRead.delete(this.lastRead.keys().next().value!);
    const path = `repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/stacks/${number}`;
    const work = this.options.read(repository, path).then((value) => {
      const stack = parseGithubForgeStack(repository, number, value);
      if (stack) {
        if (!record(stack, (this.options.now ?? Date.now)())) return undefined;
        this.options.learned?.(stack);
      }
      return value;
    }).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, work);
    return work;
  }

  observe(prs: readonly PrSummary[]): void {
    const now = (this.options.now ?? Date.now)();
    for (const observed of prs) {
      const pr = observed.githubStack ? observed : withGithubForgeStack(observed);
      const place = pr.githubStack;
      if (!place || !pr.org || !pr.repo) continue;
      const repository: ForgeRepository = { provider: "github", host: pr.provider, owner: pr.org, repo: pr.repo };
      const key = stackKey(githubForgeStackRepository(repository), place.number);
      if (this.inFlight.has(key)) continue;
      const since = now - (this.lastRead.get(key) ?? -Infinity);
      if (since >= 0 && since < MIN_READ_INTERVAL_MS) continue;
      const known = stacks.get(key);
      const observation = known && observations.get(known);
      const age = observation ? now - observation.at : 0;
      const reason = githubForgeStackReadReason(pr, known)
        ?? (observation?.hasOpen && (age < 0 || age >= REFRESH_OPEN_STACK_MS) ? "open layers unread" : undefined);
      if (!reason) continue;
      void this.readMembers(repository, place.number)
        .catch((error: unknown) => log.debug("GitHub stack read failed", {
          stack: key, reason, error: error instanceof Error ? error.message : String(error),
        }));
    }
  }
}
