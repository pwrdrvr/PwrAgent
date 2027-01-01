import { constants, type BigIntStats } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { IterableMapper } from "@shutterstock/p-map-iterable";
import { buildPullRequestStatusKey, buildThreadIdentityKey, type NavigationThreadSummary, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { parseGhStackCatalog, type GhStack, type GhStackBranch, type GhStackCatalogRead } from "@pwragent/shared/stacks/catalog";
import {
  indexStackLayerBindings, inferPullRequestStacks, STACK_DETAIL_REUSE_MS, stackLayerHealth,
  type StackLayer, type StackLayerPullRequest, type StackSummary, type StackThread, type StackWorktree, type ThreadStackMembership,
} from "@pwragent/shared/stacks/stack-status";
import { resolveCheckState } from "@pwragent/shared/pull-request-rollup";
import { stackAutomationGates } from "@pwragent/shared/stacks/stack-automation";
import type { StackCheckoutSource } from "../diagnostics/git-subprocess-diagnostics";
import { PR_METADATA_PRIORITY, runPrMetadataFileProbe, runPrMetadataGit, SharedPrMetadataRead, type PrMetadataDemand } from "../pr-status/pr-metadata-process";
import { createStoredAttachmentObservation, type PrAttachmentDemand } from "../pr-status/pr-detection";
import type { CheckoutPathClass, SidebarCheckoutObservation, StackCheckoutOperation } from "../git-info/sidebar-checkout-launch-budget";
import { createStackCheckoutHints, STACK_CHECKOUT_SCAN_LIMITS } from "../git-info/stack-checkout-store";
import { githubForgeStackCatalog, githubForgeStackLayerHealth, githubForgeStacksIn, githubForgeStackPlace } from "./github-forge-stacks";

type CatalogRead = GhStackCatalogRead | { status: "missing" | "unavailable" };

function publicationTargetsByRepository(prs: readonly PrSummary[]) {
  const targets = new Map<string, { numbers: Set<number>; branches: Set<string> }>();
  for (const pr of prs) {
    const repository = prRepository(pr);
    let entry = targets.get(repository);
    if (!entry) targets.set(repository, entry = { numbers: new Set(), branches: new Set() });
    entry.numbers.add(pr.number);
    if (pr.headRefName && sameRepositoryHead(pr)) entry.branches.add(pr.headRefName);
  }
  return targets;
}

function catalogTracksPublication(catalog: CatalogRead, targets: ReturnType<typeof publicationTargetsByRepository>): boolean {
  if (catalog.status !== "ok") return false;
  const matching = targets.get(catalog.catalog.repository.toLowerCase());
  return matching !== undefined && catalog.catalog.stacks.some((stack) => stack.branches.some((layer) =>
    layer.pullRequest ? matching.numbers.has(layer.pullRequest.number) : matching.branches.has(layer.branch)));
}

export type StackThreadActivity = {
  held?: boolean;
  repair?: boolean;
  pendingRepairPrKey?: string;
};

const CATALOG_BYTES = 1024 * 1024;
const MAX_BACKGROUND_TTL_REVALIDATIONS_PER_PASS = 16;
const MAX_INVENTORY_CHECKOUTS = 2_048;
// Cover large thread histories without FIFO thrashing while still bounding memory.
const MAX_INVENTORY_CHECKOUTS_CEILING = 32_768;
const CLONE_STATUS_TTL_MS = STACK_DETAIL_REUSE_MS;
const MAX_CLONE_STATUS_ENTRIES = 512;
const MAX_WITNESSED_WORKTREES = 256;
const MAX_WITNESSED_REF_ENTRIES = 1_024;
const MAX_WITNESSED_CONFIG_BYTES = 1024 * 1024;
const MAX_WITNESSED_GLOBAL_INCLUDE_DEPTH = 10;
const MAX_WITNESSED_GLOBAL_CONFIG_FILES = 64;
const MAX_CACHED_ROSTERS = 512;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

type CatalogObservation = { catalog: CatalogRead; version?: string };

function catalogVersion(info: BigIntStats): string {
  return [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

async function statVersion(target: string): Promise<string> {
  try {
    return catalogVersion(await lstat(target, { bigint: true }));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : `err:${code ?? "unknown"}`;
  }
}

async function unavailableCheckoutVersion(
  cwd: string,
  installedGitVersion: string | undefined,
  demand: PrMetadataDemand,
): Promise<string | undefined> {
  return await runPrMetadataFileProbe(async (signal) => {
    const cwdState = await statVersion(cwd);
    signal.throwIfAborted();
    const dotGitState = cwdState === "missing" ? "missing" : await statVersion(path.join(cwd, ".git"));
    return JSON.stringify(["unavailable", cwdState, dotGitState, installedGitVersion ?? "bundled"]);
  }, demand);
}

async function readCatalogFile(catalogPath: string): Promise<CatalogObservation | undefined> {
  try {
    const file = await open(catalogPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.size > CATALOG_BYTES) return { catalog: { status: "catalog_invalid" } };
      const bytes = Buffer.alloc(Number(stat.size) + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      const version = catalogVersion(stat);
      if (bytesRead !== Number(stat.size) || version !== catalogVersion(await file.stat({ bigint: true }))) return undefined;
      const published = await lstat(catalogPath, { bigint: true }).catch(() => undefined);
      if (!published || version !== catalogVersion(published)) return undefined;
      return { catalog: parseGhStackCatalog(bytes.toString("utf8", 0, bytesRead)), version };
    } finally {
      await file.close();
    }
  } catch (error) {
    return { catalog: { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable" } };
  }
}

async function observeCatalog(commonDir: string): Promise<CatalogObservation> {
  const catalogPath = path.join(commonDir, "gh-stack");
  // A concurrent write can replace the published inode while the old handle
  // still reads its bytes. Close it, then reopen the path once.
  return await readCatalogFile(catalogPath) ?? await readCatalogFile(catalogPath) ?? { catalog: { status: "unavailable" } };
}

export async function readGhStackCatalog(commonDir: string): Promise<CatalogRead> {
  return (await observeCatalog(commonDir)).catalog;
}

type CheckoutOrigin = Pick<StackReadObservation, "source" | "sidebarObservation">;
let nextSidebarObservation = 0;

async function git(
  cwd: string, args: string[], demand?: PrMetadataDemand,
  mode: "status" | "local-graph" | { origin: CheckoutOrigin; operation: StackCheckoutOperation; pathClass?: CheckoutPathClass } = "status",
): Promise<string> {
  return (await runPrMetadataGit(cwd, args, {
    timeout: 3_000, signal: demand?.signal, purpose: typeof mode === "object" ? "stack-checkout" : "stack-status",
    ownProcessTree: demand?.signal !== undefined,
    ...(typeof mode === "object" && {
      env: { ...process.env, LC_ALL: "C", LANGUAGE: "C" },
      stackCheckoutSource: mode.origin.source, stackCheckoutOperation: mode.operation,
      checkoutPathClass: mode.pathClass, sidebarObservation: mode.origin.sidebarObservation,
    }),
    ...(mode === "local-graph" && { env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } }),
  }, demand)).stdout;
}

type Checkout = { cwd: string; root: string; commonDir: string };
function soleCommonDir(candidates: readonly string[] | undefined): string | undefined {
  if (!candidates?.length) return undefined;
  const [first] = candidates;
  return candidates.every((candidate) => candidate === first) ? first : undefined;
}

function distinctCheckoutClones(checkouts: readonly (Checkout | undefined)[]): Checkout[] {
  return [...new Map(checkouts.flatMap((checkout) => checkout ? [[checkout.commonDir, checkout] as const] : [])).values()];
}

type CheckoutLookup = Checkout | "unavailable" | undefined;
type InventoryCheckoutResult = { cwd: string; checkout: CheckoutLookup; corroborated: boolean };
type Clone = Checkout & { catalog: CatalogRead };
type CheckoutIdentity = NonNullable<Awaited<ReturnType<ReturnType<typeof createStackCheckoutHints>["checkoutIdentity"]>>>;
type RosterConfigWitness = {
  commonDir: string;
  envVersion: string;
  fullConfigWitness: string;
  discoveryConfigVersion: string;
  rootConfigPaths: readonly string[];
  homeDir: string | undefined;
};
type WorktreeRoster = {
  seed: Checkout;
  roots: ReadonlySet<string>;
  configVersion: string;
  remoteCandidates: string[];
  configWitness?: RosterConfigWitness;
};
type WorktreeInventoryOutcome =
  | { status: "ready"; roster: WorktreeRoster }
  | { status: "declined"; configVersion?: string }
  | { status: "unavailable" };
type CachedRosterDecision =
  | {
      status: "declined";
      envVersion: string;
      commonVersion: string;
      fullConfigWitness: string;
      discoveryConfigVersion: string;
      rootConfigPaths: readonly string[];
      homeDir: string | undefined;
      expiresAt: number;
    }
  | {
      status: "ready";
      envVersion: string;
      commonVersion: string;
      fullConfigWitness: string;
      worktreesWitness: string;
      rootConfigPaths: readonly string[];
      homeDir: string | undefined;
      roster: WorktreeRoster;
      expiresAt: number;
    };
type RosterCacheAccess = {
  get: (commonDir: string) => CachedRosterDecision | undefined;
  set: (commonDir: string, entry: CachedRosterDecision) => void;
  touch: (commonDir: string, entry: CachedRosterDecision) => void;
  delete: (commonDir: string) => void;
  now: () => number;
  hasCorroboratedSeedCache: () => boolean;
  claimTtlRevalidation?: (commonDir: string, cost: number) => boolean;
};
type RosterMember = { roster: WorktreeRoster; gitDir: string };
type RegisteredWorktrees = {
  commonVersion: string;
  pending: Promise<WorktreeInventoryOutcome>;
  ready?: WorktreeRoster;
  declined?: true;
};

type EffectiveConfig = {
  raw: string;
  settings: string[];
  localSettings: string[];
  origins: Set<string>;
  systemOrigins: Set<string>;
  allFileOrigins: boolean;
};

function parseEffectiveConfig(cwd: string, stdout: string): EffectiveConfig | undefined {
  const records = stdout.split("\0");
  if (records.pop() !== "" || records.length % 3 !== 0) return undefined;
  const settings: string[] = [];
  const localSettings: string[] = [];
  const origins = new Set<string>();
  const systemOrigins = new Set<string>();
  let allFileOrigins = true;
  for (let index = 0; index < records.length; index += 3) {
    const scope = records[index]!;
    const origin = records[index + 1]!;
    const setting = records[index + 2]!;
    settings.push(setting);
    if (scope === "local") localSettings.push(setting);
    if (origin.startsWith("file:")) {
      const target = origin.slice("file:".length);
      if (!target || /[\r\n\uFFFD]/.test(target)) {
        allFileOrigins = false;
      } else {
        const resolved = path.resolve(cwd, target);
        origins.add(resolved);
        if (scope === "system") systemOrigins.add(resolved);
      }
    } else {
      allFileOrigins = false;
    }
  }
  return { raw: stdout, settings, localSettings, origins, systemOrigins, allFileOrigins };
}

function normalizeGitdirPrefix(value: string): string {
  return value.split(path.sep).join("/").replace(/\/+/g, "/").toLowerCase();
}

function configCanVaryAcrossWorktrees(
  settings: readonly string[],
  commonDir: string,
  homeDirs?: readonly string[],
): boolean {
  // Standard linked worktrees have canonical Git directories immediately
  // below this path. Compare conservatively across both gitdir case modes.
  const adminPrefix = normalizeGitdirPrefix(path.join(commonDir, "worktrees")).replace(/\/?$/, "/");
  const normalizedHomes = homeDirs
    ?.filter((dir) => path.isAbsolute(dir))
    .map((dir) => normalizeGitdirPrefix(dir).replace(/\/+$/, ""));
  return settings.some((setting) => {
    const key = setting.split("\n", 1)[0];
    // The extension permits a worktree config file. Each registered member,
    // including the seed, has independently proved that file is absent.
    if (key === "core.worktree") return true;
    if (!key.startsWith("includeif.")) return false;
    // Remote URLs are shared if all other includes and config scopes are shared.
    if (key.startsWith("includeif.hasconfig:remote.*.url:") && key.endsWith(".path")) return false;
    const rawPattern = /^includeif\.gitdir(?:\/i)?:([^*?\[\\\r\n]+)\.path$/.exec(key)?.[1]?.toLowerCase();
    if (!rawPattern) return true;
    const expanded: string[] = [];
    if (rawPattern.startsWith("~/")) {
      if (!normalizedHomes?.length) return true;
      const suffix = rawPattern.slice(2);
      for (const home of normalizedHomes) expanded.push(`${home}/${suffix}`.replace(/\/+/g, "/"));
    } else if (/^(?:[a-z]:)?\//.test(rawPattern)) {
      expanded.push(rawPattern.replace(/\/+/g, "/"));
    } else {
      // Relative patterns (e.g. `foo/` or `./foo/`) can match individual worktrees.
      return true;
    }
    return expanded.some((pattern) => {
      if (pattern.split("/").includes("..")) return true;
      // A literal ancestor directory ending in `/` covers the entire
      // `<commonDir>/worktrees/` tree uniformly across every standard linked
      // worktree (including the seed whose `--includes` already expanded it).
      if (pattern.endsWith("/") && adminPrefix.startsWith(pattern)) return false;
      // Any pattern entering `<commonDir>/worktrees/` can target one worktree.
      return pattern.startsWith(adminPrefix);
    });
  });
}

async function readEffectiveConfig(cwd: string, demand: PrMetadataDemand, origin: CheckoutOrigin,
  operation: "roster-config" | "roster-recheck" = "roster-config"): Promise<EffectiveConfig> {
  const stdout = await git(
    cwd,
    ["config", "--includes", "--show-scope", "--show-origin", "--null", "--list"],
    demand,
    { origin, operation, pathClass: "root" },
  );
  const parsed = parseEffectiveConfig(cwd, stdout);
  if (!parsed) throw new Error("Malformed git config output");
  return parsed;
}

function effectiveConfigVersion(config: EffectiveConfig): string {
  return createHash("sha256").update(config.raw).digest("hex");
}

function rosterRemoteCandidates(settings: readonly string[]): string[] {
  const names = new Set<string>();
  for (const setting of settings) {
    const name = /^remote\.(.+)\.[^.]+$/.exec(setting.split("\n", 1)[0])?.[1];
    if (name) names.add(name);
  }
  return [...names];
}

async function stackJournalInFlight(commonDir: string): Promise<boolean> {
  const journals = ["gh-stack-rebase-state", "gh-stack-modify-state", "gh-stack-migration", "pwrgit-stack-op.json", "pwragent-stack-op.json"];
  const observed = await Promise.all(journals.map((name) => lstat(path.join(commonDir, name))
    .then(() => true, (error: unknown) => (error as NodeJS.ErrnoException).code !== "ENOENT")));
  return observed.some(Boolean);
}

// Classify only from an existing checkout witness or Git result. An alias
// outside the known root cannot be classified from its spelling alone.
function checkoutPathClass(cwd: string | undefined, root: string): CheckoutPathClass {
  if (!cwd) return "unclassified";
  const relative = path.relative(root, cwd);
  if (!relative) return "root";
  return path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep) ? "unclassified" : "subdirectory";
}

async function locateCheckout(cwd: string, origin: CheckoutOrigin, demand: PrMetadataDemand,
  operation: StackCheckoutOperation = "discovery", pathClass?: CheckoutPathClass): Promise<CheckoutLookup> {
  try {
    const args = ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"];
    const stdout = await git(cwd, args, demand, { origin, operation, pathClass });
    const fields = (process.platform === "win32" ? stdout.replace(/\r\n/g, "\n") : stdout).replace(/\n$/, "").split("\n");
    if (fields.length !== 2 || !fields[0] || !fields[1]) return "unavailable";
    const [root, commonDir] = await Promise.all([realpath(fields[0]), realpath(fields[1])]);
    demand?.signal?.throwIfAborted();
    return { cwd, root, commonDir };
  } catch (error) {
    demand?.signal?.throwIfAborted();
    // Git uses exit 128 for both confirmed absence and errors such as unsafe
    // ownership or a broken gitdir pointer. Only its negative discovery
    // messages establish absence. Timeouts and malformed output stay unknown.
    const failure = error as { code?: number; killed?: boolean; stderr?: string };
    if (failure?.code === 128 && !failure.killed
      && /^fatal: (?:not a git repository \(or any |this operation must be run in a work tree\r?$|cannot change to .*: (?:No such file or directory|Not a directory)\r?$)/m
        .test(failure.stderr ?? "")) return undefined;
    return "unavailable";
  }
}

async function inventoryStillMatches<T>(entries: Iterable<T>, signal: AbortSignal | undefined, check: (entry: T) => Promise<boolean>) {
  let current = true;
  function* remaining() {
    for (const entry of entries) {
      if (!current || signal?.aborted) return;
      yield entry;
    }
  }
  const checks = new IterableMapper(remaining(), async entry => {
    const matches = await check(entry);
    if (!matches) current = false;
    return matches;
  }, STACK_CHECKOUT_SCAN_LIMITS);
  for await (const _ of checks) {
    // Drain checks already in flight before retrying with a fresh observation.
  }
  signal?.throwIfAborted();
  return current;
}

/** Directory hints and live reads shared within one stack request. */
export class StackReadObservation {
  hints: ReturnType<typeof createStackCheckoutHints>;
  readonly inventoryDemand: PrMetadataDemand;
  readonly source: StackCheckoutSource;
  readonly sidebarObservation?: SidebarCheckoutObservation;
  private readonly checkouts = new Map<string, Promise<CheckoutLookup>>();
  private readonly preflightCheckoutVersions = new Map<string, string | undefined>();
  private readonly catalogs = new Map<string, Promise<CatalogObservation>>();
  private readonly worktreeInventories = new Map<string, RegisteredWorktrees>();
  private readonly configWitnessCache = new Map<string, Promise<string | undefined>>();
  private readonly worktreesWitnessCache = new Map<string, Promise<string | undefined>>();
  private readonly seedValidityCache = new Map<string, Promise<boolean>>();
  // A fresh lookup can replace a checkout at the same path. Its predecessor's
  // roster and identity cannot vouch for that new Git result.
  private readonly rosterByCheckout = new WeakMap<Checkout, RosterMember>();
  private readonly checkoutWitnesses = new WeakMap<Checkout, string>();
  private backgroundTtlRevalidations = 0;
  private readonly reservedTtlRevalidations = new Set<string>();

  constructor(
    readonly demand: PrMetadataDemand = {},
    { purpose = "read", source = "unknown", backend }: {
      purpose?: "read" | "recovery"; source?: StackCheckoutSource; backend?: SidebarCheckoutObservation["backend"];
    } = {},
  ) {
    // A selected request can promote the explicit checkout without putting
    // its speculative inventory work ahead of other selected reads.
    this.inventoryDemand = {
      signal: demand.signal,
      checkGitDemand: demand.checkGitDemand,
      checkoutWaitChanged: demand.checkoutWaitChanged,
      priority: () => Math.min(demand.priority?.() ?? PR_METADATA_PRIORITY.background, PR_METADATA_PRIORITY.page),
    };
    this.source = source;
    if (source === "sidebar") this.sidebarObservation = { id: ++nextSidebarObservation, backend };
    this.hints = createStackCheckoutHints(this.inventoryDemand, purpose);
  }

  reserveBackgroundTtlRevalidation(cwd: string, limit: number): boolean {
    if (this.backgroundTtlRevalidations + this.reservedTtlRevalidations.size >= limit) return false;
    this.reservedTtlRevalidations.add(cwd);
    return true;
  }

  /** Cap synchronous TTL revalidations in one background navigation pass. */
  claimBackgroundTtlRevalidation(cwd: string, limit: number, cost = 1): boolean {
    const effectiveCost = Math.min(Math.max(1, cost), Math.max(1, limit));
    const wasReserved = this.reservedTtlRevalidations.delete(cwd);
    const used = this.backgroundTtlRevalidations + this.reservedTtlRevalidations.size;
    if (used + effectiveCost > limit && !(wasReserved && this.backgroundTtlRevalidations === 0)) {
      return false;
    }
    this.backgroundTtlRevalidations += effectiveCost;
    return true;
  }

  checkoutLookup(cwd: string, demand = this.demand, pathClass?: CheckoutPathClass): Promise<CheckoutLookup> {
    this.demand.signal?.throwIfAborted();
    let read = this.checkouts.get(cwd);
    if (!read) {
      read = locateCheckout(cwd, this, demand, "discovery", pathClass);
      this.checkouts.set(cwd, read);
    }
    return read;
  }

  hasCheckoutLookup(cwd: string): boolean {
    return this.checkouts.has(cwd);
  }

  recordCheckoutWitness(checkout: Checkout, version: string): void {
    this.checkoutWitnesses.set(checkout, version);
  }

  async checkoutsStillMatch(checkouts: Iterable<Checkout>): Promise<boolean> {
    const hints = createStackCheckoutHints(this.inventoryDemand);
    return await inventoryStillMatches(checkouts, this.demand.signal, async (checkout) => {
      const { cwd, root, commonDir } = checkout;
      const before = this.checkoutWitnesses.get(checkout);
      if (before && (await hints.checkoutIdentity(cwd))?.version === before) return true;
      this.checkoutWitnesses.delete(checkout);
      // A live Git lookup could return the same root and common dir even
      // after this member acquired config that invalidates its attachment proof.
      if (this.rosterByCheckout.has(checkout)) return false;
      const current = await locateCheckout(cwd, this, this.inventoryDemand, "verification", checkoutPathClass(cwd, root));
      return Boolean(current && current !== "unavailable" && current.root === root && current.commonDir === commonDir);
    });
  }

  projectionCheckout(checkout: Checkout): Checkout {
    // A corroborated physical root keeps subsequent bundled Git commands on
    // this clone even if the provider's original alias moves again.
    return !this.hints.requiresGitDiscovery && this.checkoutWitnesses.has(checkout)
      ? { ...checkout, cwd: checkout.root } : checkout;
  }

  readyWorktreeInventory(commonDir: string): WorktreeRoster | undefined {
    return this.worktreeInventories.get(commonDir)?.ready;
  }

  declinedWorktreeInventory(commonDir: string): boolean {
    return this.worktreeInventories.get(commonDir)?.declined === true;
  }

  rosterMember(checkout: Checkout): RosterMember | undefined {
    return this.rosterByCheckout.get(checkout);
  }

  async rostersStillMatch(checkouts: Iterable<Checkout>): Promise<boolean> {
    const rosters = new Set<WorktreeRoster>();
    for (const checkout of checkouts) {
      const member = this.rosterMember(checkout);
      if (member) rosters.add(member.roster);
    }
    return await inventoryStillMatches(rosters, this.demand.signal, async ({ seed, configVersion, configWitness }) => {
      if (configWitness) {
        const currentEnv = this.hints.gitEnvironmentVersion();
        if (currentEnv === configWitness.envVersion) {
          // Always sample disk fresh here (not memoized) so config edits or
          // seed deletion/replacement while this observation was in flight
          // invalidate immediately.
          const [current, seedValid] = await Promise.all([
            observeConfigFilesWitness(
              configWitness.commonDir,
              configWitness.envVersion,
              configWitness.rootConfigPaths,
              configWitness.homeDir,
              this.inventoryDemand,
            ),
            this.isSeedStillValid(seed.root, configWitness.commonDir, false),
          ]);
          if (current !== undefined) return seedValid && current === configWitness.fullConfigWitness;
        }
      }
      const config = await readEffectiveConfig(seed.root, this.inventoryDemand, this, "roster-recheck").catch(() => undefined);
      return config !== undefined && effectiveConfigVersion(config) === configVersion;
    });
  }

  private async isSeedStillValid(seedRoot: string, commonDir: string, useMemo: boolean): Promise<boolean> {
    const check = async () => {
      const identity = await this.hints.checkoutIdentity(seedRoot);
      return identity?.registeredWorktree === true
        && identity.root === seedRoot
        && identity.commonDir === commonDir;
    };
    if (!useMemo) return await check();
    const key = JSON.stringify([seedRoot, commonDir]);
    let pending = this.seedValidityCache.get(key);
    if (!pending) {
      pending = check();
      this.seedValidityCache.set(key, pending);
    }
    return await pending;
  }

  observeCachedConfigWitness(
    commonDir: string,
    envVersion: string,
    rootConfigPaths: readonly string[],
    homeDir: string | undefined,
  ): Promise<string | undefined> {
    const key = JSON.stringify([commonDir, envVersion, rootConfigPaths, homeDir]);
    let pending = this.configWitnessCache.get(key);
    if (!pending) {
      pending = observeConfigFilesWitness(commonDir, envVersion, rootConfigPaths, homeDir, this.inventoryDemand);
      this.configWitnessCache.set(key, pending);
    }
    return pending;
  }

  private observeCachedWorktreesWitness(commonDir: string): Promise<string | undefined> {
    let pending = this.worktreesWitnessCache.get(commonDir);
    if (!pending) {
      pending = observeWorktreesDirectoryWitness(commonDir, this.inventoryDemand);
      this.worktreesWitnessCache.set(commonDir, pending);
    }
    return pending;
  }

  async registeredCheckout(
    cwd: string,
    before: CheckoutIdentity,
    ready?: WorktreeRoster,
    rosterCache?: RosterCacheAccess,
    wasDeclined = false,
  ): Promise<{ checkout?: Checkout; declinedConfigVersion?: string }> {
    if (!before.registeredWorktree || !before.commonVersion || this.hints.requiresGitDiscovery) return {};
    let inventory = this.worktreeInventories.get(before.commonDir);
    if (!inventory) {
      const pending = this.resolveRegisteredWorktrees(cwd, before, rosterCache);
      const entry: RegisteredWorktrees = { commonVersion: before.commonVersion, pending };
      this.worktreeInventories.set(before.commonDir, entry);
      inventory = entry;
      const outcome = await pending;
      if (outcome.status === "ready") ready = entry.ready = outcome.roster;
      else if (outcome.status === "declined") entry.declined = true;
    }
    if (inventory.commonVersion !== before.commonVersion) return {};
    const outcome = await inventory.pending;
    if (outcome.status === "declined") {
      // A witness taken before the declined roster settled can have changed
      // while Git ran. A later witness already sees changes to that checkout.
      if (!wasDeclined && !await this.hasCurrentRegistration(cwd, before)) return {};
      return { declinedConfigVersion: outcome.configVersion };
    }
    if (outcome.status !== "ready") return {};
    const { roster } = outcome;
    if (!roster.roots.has(before.root)) return {};
    // A witness taken before Git finished the inventory can have changed
    // while Git ran. A later witness already sees changes to that checkout.
    if (roster !== ready && !await this.hasCurrentRegistration(cwd, before)) return {};
    const checkout = { cwd, root: before.root, commonDir: before.commonDir };
    this.rosterByCheckout.set(checkout, { roster, gitDir: before.gitDir });
    return { checkout };
  }

  private async resolveRegisteredWorktrees(
    cwd: string,
    before: CheckoutIdentity,
    rosterCache?: RosterCacheAccess,
  ): Promise<WorktreeInventoryOutcome> {
    const envVersion = this.hints.gitEnvironmentVersion();
    const cached = rosterCache && envVersion ? rosterCache.get(before.commonDir) : undefined;
    if (cached && envVersion && cached.envVersion === envVersion && cached.commonVersion === before.commonVersion) {
      const currentFullConfig = await this.observeCachedConfigWitness(
        before.commonDir,
        envVersion,
        cached.rootConfigPaths,
        cached.homeDir,
      );
      if (currentFullConfig === cached.fullConfigWitness) {
        const worktreesMatch = cached.status === "declined"
          || (
            await this.observeCachedWorktreesWitness(before.commonDir) === cached.worktreesWitness
            && await this.isSeedStillValid(cached.roster.seed.root, before.commonDir, true)
          );
        if (worktreesMatch) {
          const fresh = cached.expiresAt > rosterCache!.now();
          const revalidationCost = cached.status === "ready" ? 3 : 1;
          if (fresh || (rosterCache?.claimTtlRevalidation && !rosterCache.claimTtlRevalidation(before.commonDir, revalidationCost))) {
            rosterCache!.touch(before.commonDir, cached);
            return cached.status === "declined"
              ? { status: "declined", configVersion: cached.discoveryConfigVersion }
              : { status: "ready", roster: cached.roster };
          }
        } else {
          rosterCache!.delete(before.commonDir);
        }
      } else {
        rosterCache!.delete(before.commonDir);
      }
    }
    return await this.readRegisteredWorktrees(cwd, before, rosterCache);
  }

  private async hasCurrentRegistration(cwd: string, before: CheckoutIdentity): Promise<boolean> {
    const current = await this.hints.checkoutIdentity(cwd);
    return current?.registeredWorktree === true && current.version === before.version;
  }

  private async readRegisteredWorktrees(
    cwd: string,
    before: CheckoutIdentity,
    rosterCache?: RosterCacheAccess,
  ): Promise<WorktreeInventoryOutcome> {
    const demand = this.inventoryDemand;
    const skipEagerSeed = Boolean(rosterCache?.hasCorroboratedSeedCache());
    let seed: Promise<CheckoutLookup> | undefined;
    let checkout: CheckoutLookup | undefined;
    const ensureSeed = async (): Promise<Checkout | undefined> => {
      if (!seed) {
        seed = this.checkoutLookup(cwd, demand, checkoutPathClass(before.physicalDirectory, before.root));
      }
      checkout = await seed;
      if (!checkout || checkout === "unavailable" || checkout.root !== before.root || checkout.commonDir !== before.commonDir) {
        return undefined;
      }
      return checkout;
    };
    if (!skipEagerSeed && !await ensureSeed()) {
      rosterCache?.delete(before.commonDir);
      return { status: "unavailable" };
    }
    let outcome: WorktreeInventoryOutcome = { status: "unavailable" };
    let cachedEntry: CachedRosterDecision | undefined;
    try {
      // Follow unconditional includes in all config scopes. Git reports
      // conditional directives even when their target is disabled at the seed.
      const config = await readEffectiveConfig(before.root, demand, this);
      const configVersion = effectiveConfigVersion(config);
      const envVersion = this.hints.gitEnvironmentVersion();
      const homeDir = process.env.HOME || process.env.USERPROFILE;
      let homeDirs: string[] | undefined;
      if (homeDir && path.isAbsolute(homeDir)) {
        const canonicalHome = await runPrMetadataFileProbe(() => realpath(homeDir), demand);
        if (canonicalHome) {
          homeDirs = canonicalHome === homeDir ? [homeDir] : [homeDir, canonicalHome];
        }
      }
      const configWitness = await witnessEffectiveConfig(before.commonDir, envVersion, config, demand);
      if (configCanVaryAcrossWorktrees(config.settings, before.commonDir, homeDirs)) {
        if (configWitness && envVersion && rosterCache) {
          cachedEntry = {
            status: "declined",
            envVersion,
            commonVersion: before.commonVersion,
            fullConfigWitness: configWitness.fullConfigWitness,
            discoveryConfigVersion: configWitness.discoveryConfigVersion,
            rootConfigPaths: configWitness.rootConfigPaths,
            homeDir: configWitness.homeDir,
            expiresAt: rosterCache.now() + 30_000,
          };
        }
        outcome = { status: "declined", configVersion: configWitness?.discoveryConfigVersion };
      } else {
        const verifiedSeed = await ensureSeed();
        if (verifiedSeed) {
          const output = await git(verifiedSeed.root, ["worktree", "list", "--porcelain", "-z"], demand, { origin: this, operation: "roster-list", pathClass: "root" });
          const roots = new Set(worktreeRecords(output).filter(({ entries, branch }) =>
            (branch || entries.includes("detached")) && !entries.some((entry) => /^prunable(?: |$)/.test(entry)))
            .map(({ path }) => path));
          if (roots.has(verifiedSeed.root)) {
            const roster: WorktreeRoster = {
              seed: verifiedSeed,
              roots,
              configVersion,
              remoteCandidates: rosterRemoteCandidates(config.settings),
              ...(configWitness ? { configWitness } : {}),
            };
            if (configWitness && envVersion && rosterCache) {
              const worktreesWitness = await observeWorktreesDirectoryWitness(before.commonDir, demand);
              if (worktreesWitness) {
                cachedEntry = {
                  status: "ready",
                  envVersion,
                  commonVersion: before.commonVersion,
                  fullConfigWitness: configWitness.fullConfigWitness,
                  worktreesWitness,
                  rootConfigPaths: configWitness.rootConfigPaths,
                  homeDir: configWitness.homeDir,
                  roster,
                  expiresAt: rosterCache.now() + 30_000,
                };
              }
            }
            outcome = { status: "ready", roster };
          }
        }
      }
    } catch {
      demand.signal?.throwIfAborted();
    }
    if (await this.hasCurrentRegistration(cwd, before)) {
      if (cachedEntry) rosterCache?.set(before.commonDir, cachedEntry);
      else if (outcome.status === "unavailable") rosterCache?.delete(before.commonDir);
      return outcome;
    }
    rosterCache?.delete(before.commonDir);
    // The exact lookup predates a changed registration. Discard it so the
    // fallback observes the seed's current checkout even if the roster failed.
    if (seed && this.checkouts.get(cwd) === seed) this.checkouts.delete(cwd);
    return { status: "unavailable" };
  }

  async checkout(cwd: string, demand = this.demand): Promise<Checkout | undefined> {
    const result = await this.checkoutLookup(cwd, demand);
    return result === "unavailable" ? undefined : result;
  }

  async catalog(commonDir: string): Promise<CatalogRead> {
    this.demand.signal?.throwIfAborted();
    let read = this.catalogs.get(commonDir);
    if (!read) {
      read = observeCatalog(commonDir);
      this.catalogs.set(commonDir, read);
    }
    return (await read).catalog;
  }

  async revalidateCatalog(commonDir: string): Promise<boolean> {
    const read = this.catalogs.get(commonDir);
    if (!read) return false;
    const previous = await read;
    const current = await runPrMetadataFileProbe(async () => {
      try {
        return catalogVersion(await lstat(path.join(commonDir, "gh-stack"), { bigint: true }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
        throw error;
      }
    }, this.inventoryDemand);
    if (current === "missing" ? previous.catalog.status === "missing"
      : current !== undefined && current === previous.version) return false;
    const refreshed = observeCatalog(commonDir);
    this.catalogs.set(commonDir, refreshed);
    const next = await refreshed;
    return previous.version !== next.version || previous.catalog.status !== next.catalog.status;
  }

  private async recordCheckout(cwd: string, lookup?: (cwd: string) => Promise<CheckoutLookup>): Promise<CheckoutLookup> {
    const before = await this.hints.checkoutIdentity(cwd);
    const checkout = await (lookup ? lookup(cwd) : this.checkoutLookup(cwd));
    this.checkouts.set(cwd, Promise.resolve(checkout));
    if (checkout && checkout !== "unavailable") {
      const unchanged = before && checkout.root === before.root && checkout.commonDir === before.commonDir
        && (await this.hints.checkoutIdentity(cwd))?.version === before.version;
      this.preflightCheckoutVersions.set(cwd, unchanged ? before.version : undefined);
    }
    return checkout;
  }

  async checkoutsByClone(directories: readonly string[], lookup = (cwd: string) => this.checkout(cwd)): Promise<Checkout[]> {
    const checkouts = await Promise.all([...new Set(directories)].map(lookup));
    this.demand.signal?.throwIfAborted();
    return distinctCheckoutClones(checkouts);
  }

  async recoveryCheckouts(directories: readonly string[], journal: string): Promise<Checkout[]> {
    const version = this.hints.recoveryGroupingVersion();
    const candidates = await this.hints.markerCandidates(directories, journal);
    if (!version || candidates.length < 2) return await this.checkoutsByClone(candidates);
    const groups = new Map<string, string[]>();
    for (const cwd of candidates) {
      const commonDir = soleCommonDir(await this.hints.possibleCommonDirs(cwd));
      // Uncertain and enclosing repositories can still contain a different
      // journal. They need their own result from the selected executable.
      if (commonDir === undefined) continue;
      const group = groups.get(commonDir);
      if (group) group.push(cwd);
      else groups.set(commonDir, [cwd]);
    }
    const direct = new Set(candidates);
    const siblings = new Map<string, { commonDir: string; paths: string[] }>();
    for (const [commonDir, paths] of groups) {
      if (paths.length < 2) continue;
      // The ordinary scan gives recovery the last successful checkout.
      siblings.set(paths.pop()!, { commonDir, paths });
      for (const cwd of paths) direct.delete(cwd);
    }
    if (!siblings.size) return await this.checkoutsByClone(candidates);
    const observed = new Map<string, Checkout | undefined>();
    const witnesses = new IterableMapper(direct, async (cwd) => ({ cwd, checkout: await this.checkout(cwd) }), {
      ...STACK_CHECKOUT_SCAN_LIMITS,
      // Buffer at most one result per direct path. Sibling recheck backpressure
      // must not exhaust the slots for independent Git lookups.
      maxUnread: direct.size + STACK_CHECKOUT_SCAN_LIMITS.concurrency,
    });
    async function* readySiblings() {
      // Only wait for this group's witness. A failed witness makes its
      // siblings ready even while other Git commands are still running.
      for await (const { cwd, checkout } of witnesses) {
        observed.set(cwd, checkout);
        const group = siblings.get(cwd);
        if (!group) continue;
        for (const sibling of group.paths) yield { cwd: sibling, commonDir: group.commonDir, witness: checkout };
      }
    }
    // Check the skipped paths against live geometry after Git witnesses the
    // representative. Neither filesystem hints nor a prior boot admit it.
    const recheck = createStackCheckoutHints(this.inventoryDemand, "recovery");
    const checkouts = new IterableMapper(readySiblings(), async ({ cwd, commonDir, witness }) => {
      // An alias or nested cwd can retarget before recovery uses it. Only
      // share a witness whose requested path was itself the physical root.
      if (witness?.commonDir === commonDir && witness.cwd === witness.root) {
        if (soleCommonDir(await recheck.possibleCommonDirs(cwd)) === commonDir) return { cwd };
      }
      return { cwd, checkout: await this.checkout(cwd) };
    }, STACK_CHECKOUT_SCAN_LIMITS);
    for await (const { cwd, checkout } of checkouts) observed.set(cwd, checkout);
    this.demand.signal?.throwIfAborted();
    if (version === this.hints.recoveryGroupingVersion()) return distinctCheckoutClones(candidates.map((cwd) => observed.get(cwd)));
    // The executable or its discovery environment changed while Git ran.
    // Re-discover from the full inventory under the current selection.
    return await new StackReadObservation(this.demand, { purpose: "recovery", source: this.source, backend: this.sidebarObservation?.backend }).checkoutsByClone(directories);
  }

  async clones(directories: readonly string[], lookup?: (cwd: string) => Promise<Checkout | undefined>): Promise<Clone[]> {
    const clones = await this.checkoutsByClone(directories, lookup);
    const catalogs = await Promise.all(clones.map(async (clone) => ({
      ...clone, catalog: await this.catalog(clone.commonDir),
    })));
    this.demand.signal?.throwIfAborted();
    return catalogs;
  }

  async checkoutCatalogs(directories: readonly string[], lookup = (cwd: string) => this.checkoutLookup(cwd)): Promise<CatalogRead[]> {
    let unavailable = false;
    const clones = await this.clones(directories, async (cwd) => {
      const checkout = await lookup(cwd);
      if (checkout !== "unavailable") return checkout;
      unavailable = true;
    });
    const catalogs = clones.map(({ catalog }) => catalog);
    if (unavailable) catalogs.push({ status: "unavailable" });
    return catalogs;
  }

  async preflightCatalogs(directories: readonly string[], lookup?: (cwd: string) => Promise<CheckoutLookup>): Promise<CatalogRead[]> {
    const candidates = await this.hints.markerCandidates(directories);
    return await this.checkoutCatalogs(candidates, (cwd) => this.recordCheckout(cwd, lookup));
  }

  async revalidateAfterListing(): Promise<void> {
    // A provider listing can block. Reuse the preflight only when both its
    // checkout relationship and the exact catalog file still match.
    this.hints = createStackCheckoutHints(this.inventoryDemand);
    const checkouts = [...this.checkouts.keys()].map(async (cwd) => {
      const version = this.preflightCheckoutVersions.get(cwd);
      if (version && (await this.hints.checkoutIdentity(cwd))?.version === version) return;
      this.checkouts.delete(cwd);
      if (this.preflightCheckoutVersions.has(cwd) && !await this.checkout(cwd)) {
        // We previously confirmed a checkout for this gate. A failed lookup
        // cannot establish that its stack settled while listing threads.
        throw new Error("Stack checkout evidence is unavailable.");
      }
    });
    const catalogs = [...this.catalogs.keys()].map((commonDir) => this.revalidateCatalog(commonDir));
    await Promise.all([...checkouts, ...catalogs]);
    this.demand.signal?.throwIfAborted();
  }
}

export async function readStackClones(directories: readonly string[], demand?: PrMetadataDemand, source?: StackCheckoutSource): Promise<Clone[]> {
  return await new StackReadObservation({ priority: () => PR_METADATA_PRIORITY.selected, ...demand }, { source }).clones(directories);
}

export async function readLiveStackCatalogs(directories: readonly string[], demand?: PrMetadataDemand, source?: StackCheckoutSource): Promise<CatalogRead[]> {
  return await new StackReadObservation({ priority: () => PR_METADATA_PRIORITY.selected, ...demand }, { source }).checkoutCatalogs(directories);
}

function worktreeRecords(output: string) {
  return output.split("\0\0").flatMap((record) => {
    const entries = record.split("\0");
    const worktree = entries.find((entry) => entry.startsWith("worktree "))?.slice(9);
    const branch = entries.find((entry) => entry.startsWith("branch refs/heads/"))?.slice(18);
    return worktree ? [{ path: path.normalize(worktree), branch, entries }] : [];
  });
}

function checkedOutWorktrees(output: string): StackWorktree[] {
  return worktreeRecords(output).flatMap(({ path, branch }) => branch ? [{ path, branch }] : []);
}

type Refs = Map<string, { head?: string; upstream?: string }>;

function parseRefs(output: string): Refs {
  return new Map(output.trimEnd().split("\n").flatMap((line) => {
    const [ref, head, upstream] = line.split("\0");
    return ref && head ? [[ref, { head, upstream }]] : [];
  }));
}

const COMMIT_GRAPH_ANSWERS = 4_096;
type CommitGraphScope = { key: string; complete: boolean };

/**
 * Whether one commit reaches another, and whether every patch of a range is
 * already upstream, are fixed for a pair of commit ids. Only metadata that
 * rewrites the graph can change them: a shallow boundary, grafts, or loose
 * replace refs. Their state scopes a clone's answers, so a projection whose
 * refs are unchanged spends no Git on its layers. Replace refs kept in
 * packed-refs or a reftable are not observed: their scope would change on
 * every ref update and defeat the memo, and stacks do not use replace refs.
 * A reader created after such a change starts with no answers.
 */
class CommitGraphMemo {
  private readonly answers = new Map<string, boolean>();

  async scope(commonDir: string): Promise<CommitGraphScope | undefined> {
    const names = ["shallow", path.join("info", "grafts"), path.join("refs", "replace")];
    try {
      const stats = await Promise.all(names.map((name) => lstat(path.join(commonDir, name), { bigint: true })
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
          throw error;
        })));
      return {
        key: JSON.stringify([commonDir, ...stats.map((stat) => stat && catalogVersion(stat))]),
        complete: stats[0] === null,
      };
    } catch {
      // Unknown graph metadata leaves this projection unmemoized.
      return undefined;
    }
  }

  async answer(scope: string | undefined, question: readonly string[], ask: () => Promise<boolean | undefined>): Promise<boolean | undefined> {
    const key = scope && JSON.stringify([scope, ...question]);
    const known = key ? this.answers.get(key) : undefined;
    if (known !== undefined) {
      this.answers.delete(key!);
      this.answers.set(key!, known);
      return known;
    }
    // Failures, timeouts and cancellation are not facts about the graph.
    const answer = await ask();
    if (key && answer !== undefined) {
      this.answers.set(key, answer);
      if (this.answers.size > COMMIT_GRAPH_ANSWERS) this.answers.delete(this.answers.keys().next().value!);
    }
    return answer;
  }
}

/** One clone's commit-graph questions within a projection. */
type CommitGraph = {
  isAncestor(ancestor: string | undefined, head: string | undefined, localProof?: boolean): Promise<boolean | undefined>;
  patchesUpstream(upstream: string, head: string): Promise<boolean | undefined>;
};

function commitGraph(cwd: string, memo: CommitGraphMemo, scope: CommitGraphScope | undefined, demand?: PrMetadataDemand): CommitGraph {
  return {
    async isAncestor(ancestor, head, localProof = false) {
      if (!ancestor || !head || !SHA.test(ancestor) || !SHA.test(head)) return undefined;
      if (ancestor === head) return true;
      return await memo.answer(scope?.key, [localProof ? "local-is-ancestor" : "is-ancestor", ancestor, head], async () => {
        try {
          await git(cwd, ["merge-base", "--is-ancestor", ancestor, head], demand, localProof ? "local-graph" : "status");
          return true;
        } catch (error) {
          // A shallow boundary can hide a parent even when both objects exist.
          return (error as { code?: number }).code === 1 && (!localProof || scope?.complete) ? false : undefined;
        }
      });
    },
    async patchesUpstream(upstream, head) {
      if (!SHA.test(upstream) || !SHA.test(head)) return undefined;
      return await memo.answer(scope?.key, ["cherry", upstream, head], async () =>
        await git(cwd, ["cherry", upstream, head], demand).then((output) => !output.trim(), () => undefined));
    },
  };
}

function prRepository(pr: PrSummary): string {
  return `${pr.provider}:${pr.org}/${pr.repo}`.toLowerCase();
}

function sameRepositoryHead(pr: PrSummary): boolean {
  const source = pr.sourceRepository;
  return !source || `${source.provider}:${source.org}/${source.repo}`.toLowerCase() === prRepository(pr);
}

type StackThreadRow = Pick<NavigationThreadSummary, "id" | "source" | "title" | "linkedDirectories" | "prs" | "federation">;
type StackReadResult = {
  stacks: StackSummary[];
  catalogs: CatalogRead[];
  /** Only the checkouts validated by the successful projection attempt. */
  verifiedAttachments?: ReadonlyMap<string, readonly PrSummary[]>;
};

type ValidateStackAttachments = (row: StackThreadRow & { prs: PrSummary[] }, demand: PrAttachmentDemand) => Promise<PrSummary[]>;

function threadDirectories(thread: StackThreadRow): string[] {
  return (thread.linkedDirectories ?? []).map((directory) => directory.worktreePath ?? directory.path);
}

// A path shared with a PR attachment or a multi-directory row can affect
// clone attribution even when another row lists it as its sole directory.
function attachmentAndMultiDirectoryPaths(rows: readonly StackThreadRow[]): Set<string> {
  const paths = new Set<string>();
  for (const row of rows) {
    if (row.linkedDirectories?.length === 1 && !row.prs?.length) continue;
    for (const cwd of threadDirectories(row)) paths.add(cwd);
    for (const pr of row.prs ?? []) {
      for (const cwd of pr.linkedDirectoryPaths ?? []) paths.add(cwd);
    }
  }
  return paths;
}

async function checkoutPathIsMissing(cwd: string, demand: PrMetadataDemand): Promise<boolean> {
  return await runPrMetadataFileProbe(() => lstat(cwd).then(() => false,
    (error: NodeJS.ErrnoException) => error.code === "ENOENT"), demand) === true;
}

function rosteredCheckoutRoots(checkouts: ReadonlyMap<string, Checkout>, observation: StackReadObservation) {
  const roots = new Map<string, RosterMember & { checkout: Checkout }>();
  for (const checkout of checkouts.values()) {
    const member = observation.rosterMember(checkout);
    if (member) roots.set(checkout.root, { checkout, ...member });
  }
  return roots;
}

function observeStackAttachments(checkouts: ReadonlyMap<string, Checkout>, observation: StackReadObservation, retried: boolean) {
  const { demand, inventoryDemand } = observation;
  // The shared ref proof uses the files backend and no-follow reads.
  const roots = process.platform === "win32" ? undefined : rosteredCheckoutRoots(checkouts, observation);
  const aliasReads = new Map<string, Promise<string | undefined>>();
  const resolveAlias = (cwd: string) => runPrMetadataFileProbe(() => realpath(cwd), inventoryDemand);
  const representative = (member: RosterMember | undefined) => member && {
    root: member.roster.seed.root, gitDir: member.gitDir, remoteCandidates: member.roster.remoteCandidates,
  };
  const storedAttachmentObservation = createStoredAttachmentObservation(async (cwd) => {
    if (!roots?.size) return undefined;
    const exact = checkouts.get(cwd);
    if (exact) return representative(observation.rosterMember(exact));
    if (!path.isAbsolute(cwd)) return undefined;
    let physical = aliasReads.get(cwd);
    if (!physical) {
      physical = resolveAlias(cwd);
      aliasReads.set(cwd, physical);
    }
    const root = await physical;
    return root ? representative(roots.get(root)) : undefined;
  }, retried);
  return {
    demand: { ...demand, storedAttachmentObservation },
    async unchanged() {
      // An alias can move into the roster after exact-path validation has
      // rejected its attachment. Recheck even those that did not share Git.
      const aliases = new IterableMapper(aliasReads, async ([cwd, read]) =>
        await resolveAlias(cwd) === await read, STACK_CHECKOUT_SCAN_LIMITS);
      let aliasesUnchanged = true;
      for await (const unchanged of aliases) aliasesUnchanged &&= unchanged;
      const refsUnchanged = await storedAttachmentObservation.unchanged();
      demand.signal?.throwIfAborted();
      return aliasesUnchanged && refsUnchanged;
    },
  };
}

async function resolveAttachmentCheckouts(
  rows: readonly StackThreadRow[], checkouts: ReadonlyMap<string, Checkout>, clones: ReadonlyMap<string, Checkout>,
  observation: StackReadObservation,
  lookupFallback?: (cwd: string) => Promise<CheckoutLookup>,
): Promise<Map<string, CheckoutLookup>> {
  const { hints, inventoryDemand } = observation;
  const resolved = new Map<string, CheckoutLookup>();
  if (!clones.size) return resolved;
  const aliases = new Set<string>();
  for (const row of rows) {
    if (!row.prs?.length || !threadDirectories(row).some((cwd) => {
      const checkout = checkouts.get(cwd);
      return checkout && clones.has(checkout.commonDir);
    })) continue;
    for (const pr of row.prs) {
      for (const cwd of pr.linkedDirectoryPaths ?? []) {
        if (!checkouts.has(cwd) && path.isAbsolute(cwd)) aliases.add(cwd);
      }
    }
  }
  const rosteredRoots = rosteredCheckoutRoots(checkouts, observation);
  const scan = new IterableMapper(aliases, async (cwd) => {
    if (!hints.requiresGitDiscovery) {
      const physical = await runPrMetadataFileProbe(() => realpath(cwd).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw error;
      }), inventoryDemand);
      if (physical === null) return [cwd, undefined] as const;
      // Reuse Git's result for the very directory it inspected. A worktree
      // root alone can also be reported by a different clone's core.worktree.
      const known = physical && checkouts.get(physical);
      if (known && known.root === physical) return [cwd, known] as const;
      const registered = physical && rosteredRoots.get(physical);
      if (registered) return [cwd, registered.checkout] as const;
    }
    if (lookupFallback) return [cwd, await lookupFallback(cwd)] as const;
    // The selected executable can depend on config outside the checkout.
    // Ask Git for current provenance when the filesystem cannot prove it.
    return [cwd, await locateCheckout(cwd, observation, inventoryDemand)] as const;
  }, STACK_CHECKOUT_SCAN_LIMITS);
  for await (const [cwd, checkout] of scan) resolved.set(cwd, checkout);
  return resolved;
}

type CloneThread = { row: StackThreadRow; paths: string[] };

function stackPullRequest(pr: PrSummary): StackLayerPullRequest {
  return {
    number: pr.number, lifecycleState: pr.lifecycleState, url: pr.url, title: pr.title?.slice(0, 1024),
    headRefName: pr.headRefName, createdAt: pr.createdAt,
    state: pr.state, checkState: resolveCheckState(pr), reviewState: pr.reviewState, mergeState: pr.mergeState,
    checksStillRunning: pr.checksStillRunning, mergeQueue: pr.mergeQueue, mergedAt: pr.mergedAt,
  };
}

async function projectCatalogLayers(input: {
  stack: GhStack;
  refs: Refs;
  prs: readonly PrSummary[];
  bind: ReturnType<typeof indexStackLayerBindings>;
  graph: CommitGraph;
  forgeOnly: boolean;
}): Promise<StackLayer[]> {
  const { stack, refs, prs, bind, graph, forgeOnly } = input;
  const local = (branch: GhStackBranch) => refs.get(`refs/heads/${branch.branch}`);
  const trunk = local(stack.trunk);
  const observedTrunkTip = (trunk?.upstream ? refs.get(trunk.upstream)?.head : undefined) ?? trunk?.head;
  const byBranch = new Map<string, PrSummary[]>();
  for (const pr of prs) {
    if (!pr.headRefName || !sameRepositoryHead(pr)) continue;
    const matches = byBranch.get(pr.headRefName) ?? [];
    matches.push(pr);
    byBranch.set(pr.headRefName, matches);
  }
  const byNumber = new Map(prs.map((pr) => [pr.number, pr]));
  const pullRequest = (branch: GhStackBranch, below: GhStackBranch, lowerMerged: boolean) => {
    if (branch.pullRequest) return byNumber.get(branch.pullRequest.number);
    const candidates = byBranch.get(branch.branch) ?? [];
    const open = candidates.filter((pr) => pr.lifecycleState === "open");
    if (open.length) return open.length === 1 ? open[0] : undefined;
    // A recycled branch name is insufficient to associate a historical merge.
    const merged = candidates.filter((pr) => pr.lifecycleState === "merged"
      && (pr.baseRefName === below.branch || (lowerMerged && pr.baseRefName === stack.trunk.branch))
      && pr.headSha && (pr.headSha === local(branch)?.head || pr.headSha === branch.head));
    return merged.length === 1 ? merged[0] : undefined;
  };
  const allBelowMerged = [true];
  const associated = stack.branches.map((branch, index) => {
    const belowMerged = allBelowMerged[index]!;
    const pr = pullRequest(branch, stack.branches[index - 1] ?? stack.trunk, belowMerged);
    allBelowMerged.push(belowMerged && (pr ? pr.lifecycleState === "merged" : branch.pullRequest?.merged === true));
    return pr;
  });
  return await Promise.all(stack.branches.map(async (branch, index) => {
    const parent = stack.branches[index - 1] ?? stack.trunk;
    const pr = associated[index];
    const parentPr = associated[index - 1];
    const retargeted = index > 0 && pr?.baseRefName === stack.trunk.branch && allBelowMerged[index];
    const number = branch.pullRequest?.number ?? pr?.number;
    const binding = bind(branch.branch, number);
    const current = local(branch);
    const localHead = current?.head;
    const activeParent = retargeted ? stack.trunk : parent;
    const parentTip = retargeted ? stack.trunk.head : local(activeParent)?.head;
    const remoteHead = current?.upstream ? refs.get(current.upstream)?.head : undefined;
    const basedOnTrunk = activeParent === stack.trunk;
    const expectedForgeBase = retargeted ? observedTrunkTip : basedOnTrunk ? pr?.baseSha : parentPr?.headSha ?? parent.head;
    // Both polls must agree on a stacked parent. After retargeting, require
    // the recorded base and the observed trunk tip to agree before checking replay.
    const forgeBase = forgeOnly && pr?.lifecycleState === "open" && binding.role !== "ambiguous"
      && sameRepositoryHead(pr) && pr.headRefName === branch.branch && pr.baseRefName === activeParent.branch
      && localHead && localHead === pr.headSha && pr.baseSha === expectedForgeBase
      ? pr.baseSha : undefined;
    const compareBase = forgeOnly ? forgeBase : branch.base === parentTip ? parentTip : undefined;
    // The head from a GitHub member list is not a local catalog checkpoint.
    const catalogHead = forgeOnly ? undefined : branch.head;
    const compareRemote = remoteHead !== catalogHead && remoteHead !== pr?.headSha ? remoteHead : undefined;
    const trunkTip = trunk?.head;
    const parentIntegrated = !retargeted && !parentPr && !parent.pullRequest && index > 0 && trunkTip && parentTip
      ? await graph.patchesUpstream(trunkTip, parentTip)
      : undefined;
    const [baseIsAncestor, remoteIsAncestor] = await Promise.all([
      graph.isAncestor(compareBase, localHead, forgeOnly),
      graph.isAncestor(compareRemote, localHead, forgeOnly),
    ]);
    const health = !forgeOnly && retargeted && branch.base !== parentTip && !branch.pullRequest?.merged
      ? "parent_merged" : stackLayerHealth({
        branch: forgeOnly ? { ...branch, head: undefined } : branch,
        parent: activeParent, pr, parentPr: retargeted ? undefined : parentPr, localHead, parentTip, remoteHead,
        baseIsAncestor, remoteIsAncestor, parentIntegrated, ambiguous: binding.role === "ambiguous",
      });
    return {
      branch: branch.branch, parent: parent.branch, role: binding.role,
      ...(localHead ? { localHead } : {}),
      ...(retargeted ? { activeBase: activeParent.branch } : {}),
      health: forgeOnly ? githubForgeStackLayerHealth(
        health, compareRemote && remoteIsAncestor === undefined ? undefined : baseIsAncestor, basedOnTrunk, retargeted,
      ) : health,
      ...(pr ? { pullRequest: stackPullRequest(pr) } : number !== undefined ? { pullRequest: {
        number, lifecycleState: branch.pullRequest?.merged ? "merged" : undefined,
      } } : {}),
      ...("thread" in binding ? { thread: { key: binding.thread.key, title: binding.thread.title } } : {}),
    };
  }));
}

function clonePrs(threads: readonly CloneThread[], knownPrs: readonly PrSummary[], repository: string): PrSummary[] {
  const prs = [...threads.flatMap(({ row }) => row.prs ?? []), ...knownPrs];
  return [...new Map(prs.filter((pr) => prRepository(pr) === repository).map((pr) => [pr.number, pr])).values()];
}

type CloneGitStatus = { worktrees: StackWorktree[]; refs: Refs };
type CachedCloneGitStatus = CloneGitStatus & {
  witness: string;
  expiresAt: number;
  wallObservedAt: number;
};

async function regularFileOrMissingVersion(target: string, signal: AbortSignal): Promise<string | undefined> {
  signal.throwIfAborted();
  try {
    const info = await lstat(target, { bigint: true });
    return info.isFile() ? catalogVersion(info) : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : undefined;
  }
}

async function configHasIncludes(configPath: string, expectedVersion: string, signal: AbortSignal): Promise<boolean | undefined> {
  signal.throwIfAborted();
  try {
    const info = await lstat(configPath, { bigint: true });
    if (!info.isFile() || info.size > MAX_WITNESSED_CONFIG_BYTES || catalogVersion(info) !== expectedVersion) return undefined;
    const text = await readFile(configPath, "utf8");
    const after = await lstat(configPath, { bigint: true });
    if (!after.isFile() || catalogVersion(after) !== expectedVersion) return undefined;
    return text.split(/\r?\n/).some((line) => /^\[\s*include(?:if)?\b/i.test(line.trim()));
  } catch {
    return undefined;
  }
}

function findSectionHeaderClose(line: string): number {
  let inQuotes = false;
  for (let index = 1; index < line.length; index++) {
    const ch = line[index]!;
    if (inQuotes) {
      if (ch === "\\") {
        index++;
        if (index >= line.length) return -1;
      } else if (ch === "\"") {
        inQuotes = false;
      }
      continue;
    }
    if (ch === "\"") inQuotes = true;
    else if (ch === "]") return index;
  }
  return -1;
}

function lineContinues(rawLine: string, startsInQuotes: boolean): { continues: boolean; inQuotes: boolean } {
  let inQuotes = startsInQuotes;
  let index = 0;
  while (index < rawLine.length) {
    const ch = rawLine[index]!;
    if (ch === "\\") {
      if (index === rawLine.length - 1) return { continues: true, inQuotes };
      index += 2;
      continue;
    }
    if (ch === "\"") {
      inQuotes = !inQuotes;
    } else if (!inQuotes && (ch === "#" || ch === ";")) {
      return { continues: false, inQuotes: false };
    }
    index++;
  }
  return { continues: false, inQuotes };
}

function parseGitConfigPathValue(rawValue: string): string | undefined {
  let value = "";
  let inQuotes = false;
  let trailingSpaceStart = -1;
  for (let index = 0; index < rawValue.length; index++) {
    const ch = rawValue[index]!;
    if (inQuotes) {
      if (ch === "\\") {
        index++;
        if (index >= rawValue.length) return undefined;
        const escaped = rawValue[index]!;
        if (escaped === "\\" || escaped === "\"") {
          value += escaped;
          trailingSpaceStart = -1;
        } else {
          // Reject control or unknown escapes conservatively so Git decides.
          return undefined;
        }
      } else if (ch === "\"") {
        inQuotes = false;
      } else {
        value += ch;
        trailingSpaceStart = -1;
      }
      continue;
    }
    if (ch === "\"") {
      inQuotes = true;
      trailingSpaceStart = -1;
    } else if (ch === "#" || ch === ";") {
      break;
    } else if (ch === "\\") {
      index++;
      if (index >= rawValue.length) return undefined;
      const escaped = rawValue[index]!;
      if (escaped === "\\" || escaped === "\"") {
        value += escaped;
        trailingSpaceStart = -1;
      } else {
        return undefined;
      }
    } else if (ch === " " || ch === "\t") {
      if (trailingSpaceStart < 0) trailingSpaceStart = value.length;
      value += ch;
    } else {
      trailingSpaceStart = -1;
      value += ch;
    }
  }
  if (inQuotes) return undefined;
  if (trailingSpaceStart >= 0) value = value.slice(0, trailingSpaceStart);
  return value || undefined;
}

/**
 * Parse literal `path = ...` entries inside `[include]` / `[includeIf]` sections
 * of a Git config. Returns `undefined` when an include directive uses line
 * continuations or syntax that cannot be resolved safely, so the caller falls
 * back to live Git.
 */
function parseGlobalConfigIncludeTargets(
  text: string,
  configPath: string,
  homeDir: string | undefined,
): string[] | undefined {
  const targets: string[] = [];
  let inInclude = false;
  let inContinuation = false;
  let continuationInQuotes = false;
  const parseIncludeDirective = (entry: string): boolean => {
    if (entry.endsWith("\\")) return false;
    const match = /^path\s*=\s*(.+)$/i.exec(entry);
    if (!match) return true;
    const value = parseGitConfigPathValue(match[1]!.trim());
    if (!value) return false;
    if (value.startsWith("~/") || value.startsWith("~\\")) {
      if (!homeDir) return false;
      targets.push(path.resolve(homeDir, value.slice(2)));
    } else if (value.startsWith("~")) {
      return false;
    } else {
      targets.push(path.isAbsolute(value) ? value : path.resolve(path.dirname(configPath), value));
    }
    return true;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    if (inContinuation) {
      if (inInclude) return undefined;
      const next = lineContinues(rawLine, continuationInQuotes);
      inContinuation = next.continues;
      continuationInQuotes = next.continues ? next.inQuotes : false;
      continue;
    }
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      const closeIndex = findSectionHeaderClose(line);
      if (closeIndex < 0) return undefined;
      const header = line.slice(0, closeIndex + 1);
      inInclude = /^\[\s*include(?:if)?(?:\s|"|\])/i.test(header);
      const trailing = line.slice(closeIndex + 1).trim();
      if (!trailing || trailing.startsWith("#") || trailing.startsWith(";")) continue;
      if (inInclude) {
        if (!parseIncludeDirective(trailing)) return undefined;
      } else {
        const next = lineContinues(trailing, false);
        inContinuation = next.continues;
        continuationInQuotes = next.continues ? next.inQuotes : false;
      }
      continue;
    }
    if (!inInclude) {
      const next = lineContinues(rawLine, false);
      inContinuation = next.continues;
      continuationInQuotes = next.continues ? next.inQuotes : false;
      continue;
    }
    if (!parseIncludeDirective(line)) return undefined;
  }
  return targets;
}

async function collectWitnessedConfigFiles(
  initialPaths: readonly string[],
  homeDir: string | undefined,
  signal: AbortSignal,
  heartbeat?: () => void,
): Promise<Map<string, string> | undefined> {
  const witnessed = new Map<string, string>();
  const queue: { configPath: string; depth: number }[] = [...new Set(initialPaths.map((target) => path.resolve(target)))]
    .sort()
    .map((configPath) => ({ configPath, depth: 0 }));
  while (queue.length) {
    signal.throwIfAborted();
    const { configPath, depth } = queue.shift()!;
    if (witnessed.has(configPath)) continue;
    if (witnessed.size >= MAX_WITNESSED_GLOBAL_CONFIG_FILES) return undefined;
    let info: BigIntStats;
    try {
      info = await stat(configPath, { bigint: true });
      heartbeat?.();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        heartbeat?.();
        witnessed.set(configPath, "missing");
        continue;
      }
      return undefined;
    }
    if (!info.isFile() || info.size > MAX_WITNESSED_CONFIG_BYTES) return undefined;
    const version = catalogVersion(info);
    let text: string;
    try {
      text = await readFile(configPath, "utf8");
      heartbeat?.();
      const after = await stat(configPath, { bigint: true });
      heartbeat?.();
      if (!after.isFile() || catalogVersion(after) !== version) return undefined;
    } catch {
      return undefined;
    }
    const contentHash = createHash("sha256").update(text).digest("hex");
    witnessed.set(configPath, `${version}:${contentHash}`);
    const includes = parseGlobalConfigIncludeTargets(text, configPath, homeDir);
    if (!includes) return undefined;
    if (includes.length && depth >= MAX_WITNESSED_GLOBAL_INCLUDE_DEPTH) return undefined;
    for (const target of [...new Set(includes.map((entry) => path.resolve(entry)))].sort()) {
      if (!witnessed.has(target)) queue.push({ configPath: target, depth: depth + 1 });
    }
  }
  return witnessed;
}

async function witnessGlobalConfigFiles(
  initialPaths: readonly string[],
  homeDir: string | undefined,
  hash: ReturnType<typeof createHash>,
  signal: AbortSignal,
  heartbeat?: () => void,
): Promise<boolean> {
  const witnessed = await collectWitnessedConfigFiles(initialPaths, homeDir, signal, heartbeat);
  if (!witnessed) return false;
  for (const [configPath, version] of [...witnessed.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
    hash.update(`gcfg:${configPath}=${version}\0`);
  }
  return true;
}

function normalizeOriginKey(target: string): string {
  return process.platform === "win32" ? target.toLowerCase() : target;
}

const DISCOVERY_LOCAL_SETTING_KEY = /^(?:core|extensions|include|includeif|remote|safe|worktree)\./;

function discoveryLocalSettingsDigest(localSettings: readonly string[]): string {
  const hash = createHash("sha256");
  for (const setting of localSettings) {
    const key = setting.split("\n", 1)[0] ?? "";
    if (DISCOVERY_LOCAL_SETTING_KEY.test(key)) {
      hash.update(setting);
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

function hashWitnessedConfigEntries(
  commonDir: string,
  envVersion: string,
  witnessed: ReadonlyMap<string, string>,
  excludePath?: string,
  extraSuffix?: string,
): string {
  const excludeKey = excludePath ? normalizeOriginKey(path.resolve(excludePath)) : undefined;
  const hash = createHash("sha256");
  hash.update(JSON.stringify([envVersion, commonDir]));
  hash.update("\0");
  for (const [configPath, version] of [...witnessed.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
    if (excludeKey && normalizeOriginKey(configPath) === excludeKey) continue;
    hash.update(`dcfg:${configPath}=${version}\0`);
  }
  if (extraSuffix !== undefined) hash.update(`local:${extraSuffix}\0`);
  return hash.digest("hex");
}

/**
 * Pure disk re-check of a previously witnessed config graph (no Git spawn).
 * Returns the exact `fullConfigWitness` produced by `witnessEffectiveConfig`.
 */
async function observeConfigFilesWitness(
  commonDir: string,
  envVersion: string,
  rootConfigPaths: readonly string[],
  homeDir: string | undefined,
  demand: PrMetadataDemand,
): Promise<string | undefined> {
  return await runPrMetadataFileProbe(async (signal, heartbeat) => {
    const witnessed = await collectWitnessedConfigFiles(rootConfigPaths, homeDir, signal, heartbeat);
    if (!witnessed) return undefined;
    return hashWitnessedConfigEntries(commonDir, envVersion, witnessed);
  }, demand);
}

/**
 * Pure disk witness of `<commonDir>/worktrees` for caching accepted rosters
 * across observations. Changes to worktree membership, `gitdir` backlinks,
 * `config.worktree`, or `locked` markers invalidate immediately.
 */
async function observeWorktreesDirectoryWitness(
  commonDir: string,
  demand: PrMetadataDemand,
): Promise<string | undefined> {
  return await runPrMetadataFileProbe(async (signal, heartbeat) => {
    const hash = createHash("sha256");
    const worktreesDir = path.join(commonDir, "worktrees");
    let entries;
    try {
      entries = await readdir(worktreesDir, { withFileTypes: true });
      heartbeat();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return "missing";
      return undefined;
    }
    if (entries.length > MAX_WITNESSED_WORKTREES) return undefined;
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    hash.update(`wtdir:${entries.length}\0`);
    for (const entry of entries) {
      signal.throwIfAborted();
      if (!entry.isDirectory()) return undefined;
      const entryDir = path.join(worktreesDir, entry.name);
      const [wtGitdir, wtConfig, wtLocked] = await Promise.all([
        regularFileOrMissingVersion(path.join(entryDir, "gitdir"), signal),
        regularFileOrMissingVersion(path.join(entryDir, "config.worktree"), signal),
        regularFileOrMissingVersion(path.join(entryDir, "locked"), signal),
      ]);
      heartbeat();
      if (!wtGitdir || !wtConfig || !wtLocked) return undefined;
      hash.update(`wt:${entry.name}:${wtGitdir}:${wtConfig}:${wtLocked}\0`);
    }
    return hash.digest("hex");
  }, demand);
}

/**
 * Compute a seed-independent config witness over every root config file and
 * every declared `[include]` / `[includeIf]` target file regardless of whether
 * conditional includes matched at the seed worktree. Fails closed if any
 * Git-observed origin is outside the witnessed graph.
 */
async function witnessEffectiveConfig(
  commonDir: string,
  envVersion: string | undefined,
  config: EffectiveConfig,
  demand: PrMetadataDemand,
): Promise<RosterConfigWitness | undefined> {
  if (!envVersion || !config.allFileOrigins) return undefined;
  return await runPrMetadataFileProbe(async (signal, heartbeat) => {
    const env = process.env;
    const repoConfigPath = path.resolve(path.join(commonDir, "config"));
    const rootPaths = new Set<string>([repoConfigPath]);
    for (const systemOrigin of config.systemOrigins) rootPaths.add(systemOrigin);
    if (env.HOME) {
      rootPaths.add(path.join(env.HOME, ".gitconfig"));
      rootPaths.add(path.join(env.HOME, ".config", "git", "config"));
    }
    if (env.USERPROFILE) {
      rootPaths.add(path.join(env.USERPROFILE, ".gitconfig"));
      rootPaths.add(path.join(env.USERPROFILE, ".config", "git", "config"));
    }
    if (env.XDG_CONFIG_HOME) rootPaths.add(path.join(env.XDG_CONFIG_HOME, "git", "config"));
    const homeDir = env.HOME || env.USERPROFILE;
    const rootConfigPaths = [...rootPaths].sort();
    const witnessed = await collectWitnessedConfigFiles(rootConfigPaths, homeDir, signal, heartbeat);
    if (!witnessed) return undefined;

    const covered = new Set<string>();
    for (const [configPath, version] of witnessed) {
      signal.throwIfAborted();
      covered.add(normalizeOriginKey(configPath));
      if (version !== "missing") {
        const canonical = await realpath(configPath).catch(() => undefined);
        heartbeat();
        if (canonical) covered.add(normalizeOriginKey(canonical));
      }
    }
    for (const origin of config.origins) {
      signal.throwIfAborted();
      if (covered.has(normalizeOriginKey(origin))) continue;
      const canonical = await realpath(origin).catch(() => undefined);
      heartbeat();
      if (!canonical || !covered.has(normalizeOriginKey(canonical))) return undefined;
    }

    const fullConfigWitness = hashWitnessedConfigEntries(commonDir, envVersion, witnessed);
    const localDigest = discoveryLocalSettingsDigest(config.localSettings);
    const discoveryConfigVersion = hashWitnessedConfigEntries(
      commonDir,
      envVersion,
      witnessed,
      repoConfigPath,
      localDigest,
    );
    return {
      commonDir,
      envVersion,
      fullConfigWitness,
      discoveryConfigVersion,
      rootConfigPaths,
      homeDir,
    };
  }, demand);
}

async function witnessLooseRefsTree(
  root: string,
  prefix: string,
  hash: ReturnType<typeof createHash>,
  counter: { entries: number },
  signal: AbortSignal,
  heartbeat?: () => void,
): Promise<boolean> {
  signal.throwIfAborted();
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
    heartbeat?.();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      heartbeat?.();
      hash.update(`${prefix}:missing\0`);
      return true;
    }
    return false;
  }
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  hash.update(`${prefix}:dir:${entries.length}\0`);
  for (const entry of entries) {
    signal.throwIfAborted();
    if (++counter.entries > MAX_WITNESSED_REF_ENTRIES) return false;
    if (entry.isSymbolicLink()) return false;
    const fullPath = path.join(root, entry.name);
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!await witnessLooseRefsTree(fullPath, rel, hash, counter, signal, heartbeat)) return false;
    } else if (entry.isFile()) {
      const version = await regularFileOrMissingVersion(fullPath, signal);
      heartbeat?.();
      if (!version) return false;
      hash.update(`${rel}=${version}\0`);
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Prove that every on-disk input to `git worktree list --porcelain -z` and
 * `git for-each-ref refs/heads/ refs/remotes/` is unchanged. Returns undefined
 * whenever discovery overrides, external config includes, symlinks, or
 * unbounded loose refs prevent a complete proof so the caller falls back to Git.
 */
async function observeCloneStatusWitness(
  clone: Checkout,
  envVersion: string | undefined,
  demand: PrMetadataDemand,
): Promise<string | undefined> {
  if (!envVersion) return undefined;
  return await runPrMetadataFileProbe(async (signal, heartbeat) => {
    const hash = createHash("sha256");
    hash.update(JSON.stringify([envVersion, clone.commonDir, clone.root, clone.cwd]));
    hash.update("\0");

    const env = process.env;
    const globalConfigPaths = new Set<string>();
    if (env.HOME) {
      globalConfigPaths.add(path.join(env.HOME, ".gitconfig"));
      globalConfigPaths.add(path.join(env.HOME, ".config", "git", "config"));
    }
    if (env.USERPROFILE) {
      globalConfigPaths.add(path.join(env.USERPROFILE, ".gitconfig"));
      globalConfigPaths.add(path.join(env.USERPROFILE, ".config", "git", "config"));
    }
    if (env.XDG_CONFIG_HOME) globalConfigPaths.add(path.join(env.XDG_CONFIG_HOME, "git", "config"));
    const homeDir = env.HOME || env.USERPROFILE;
    if (!await witnessGlobalConfigFiles([...globalConfigPaths], homeDir, hash, signal, heartbeat)) return undefined;

    const commonInfo = await lstat(clone.commonDir, { bigint: true });
    heartbeat();
    if (!commonInfo.isDirectory()) return undefined;
    hash.update(`common:${commonInfo.dev}:${commonInfo.ino}:${commonInfo.mode}:${commonInfo.uid}:${commonInfo.gid}:${commonInfo.birthtimeNs}\0`);

    const headVersion = await regularFileOrMissingVersion(path.join(clone.commonDir, "HEAD"), signal);
    const configPath = path.join(clone.commonDir, "config");
    const configVersion = await regularFileOrMissingVersion(configPath, signal);
    const worktreeConfigPath = path.join(clone.commonDir, "config.worktree");
    const worktreeConfigVersion = await regularFileOrMissingVersion(worktreeConfigPath, signal);
    const packedRefsVersion = await regularFileOrMissingVersion(path.join(clone.commonDir, "packed-refs"), signal);
    const reftableVersion = await regularFileOrMissingVersion(path.join(clone.commonDir, "reftable", "tables.list"), signal);
    heartbeat();
    if (!headVersion || !configVersion || !worktreeConfigVersion || !packedRefsVersion || !reftableVersion) return undefined;
    if (configVersion !== "missing") {
      const includes = await configHasIncludes(configPath, configVersion, signal);
      heartbeat();
      if (includes !== false) return undefined;
    }
    if (worktreeConfigVersion !== "missing") {
      const includes = await configHasIncludes(worktreeConfigPath, worktreeConfigVersion, signal);
      heartbeat();
      if (includes !== false) return undefined;
    }
    hash.update(`head:${headVersion}\0cfg:${configVersion}\0wtcfg:${worktreeConfigVersion}\0packed:${packedRefsVersion}\0reftable:${reftableVersion}\0`);

    const worktreesDir = path.join(clone.commonDir, "worktrees");
    let worktreeEntries;
    try {
      worktreeEntries = await readdir(worktreesDir, { withFileTypes: true });
      heartbeat();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
      heartbeat();
      worktreeEntries = undefined;
    }
    if (!worktreeEntries) {
      hash.update("worktrees:missing\0");
    } else {
      if (worktreeEntries.length > MAX_WITNESSED_WORKTREES) return undefined;
      worktreeEntries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
      hash.update(`worktrees:${worktreeEntries.length}\0`);
      for (const entry of worktreeEntries) {
        signal.throwIfAborted();
        if (!entry.isDirectory()) return undefined;
        const entryDir = path.join(worktreesDir, entry.name);
        const wtConfigPath = path.join(entryDir, "config.worktree");
        const [wtHead, wtGitdir, wtConfig, wtReftable, wtLocked] = await Promise.all([
          regularFileOrMissingVersion(path.join(entryDir, "HEAD"), signal),
          regularFileOrMissingVersion(path.join(entryDir, "gitdir"), signal),
          regularFileOrMissingVersion(wtConfigPath, signal),
          regularFileOrMissingVersion(path.join(entryDir, "reftable", "tables.list"), signal),
          regularFileOrMissingVersion(path.join(entryDir, "locked"), signal),
        ]);
        heartbeat();
        if (!wtHead || !wtGitdir || !wtConfig || !wtReftable || !wtLocked) return undefined;
        if (wtConfig !== "missing") {
          const includes = await configHasIncludes(wtConfigPath, wtConfig, signal);
          heartbeat();
          if (includes !== false) return undefined;
        }
        hash.update(`wt:${entry.name}:${wtHead}:${wtGitdir}:${wtConfig}:${wtReftable}:${wtLocked}\0`);
      }
    }

    if (reftableVersion === "missing") {
      const counter = { entries: 0 };
      if (!await witnessLooseRefsTree(path.join(clone.commonDir, "refs", "heads"), "refs/heads", hash, counter, signal, heartbeat)) {
        return undefined;
      }
      if (!await witnessLooseRefsTree(path.join(clone.commonDir, "refs", "remotes"), "refs/remotes", hash, counter, signal, heartbeat)) {
        return undefined;
      }
    }

    return hash.digest("hex");
  }, demand);
}

async function projectClone(
  clone: Clone, threads: readonly CloneThread[], knownPrs: readonly PrSummary[], memo: CommitGraphMemo,
  readStatus: (clone: Checkout, demand?: PrMetadataDemand) => Promise<CloneGitStatus>,
  demand?: PrMetadataDemand,
  localCatalogOnly = false,
): Promise<{ stacks: StackSummary[]; worktrees: StackWorktree[]; observed: Map<string, PrSummary> }> {
  const catalog = clone.catalog.status === "ok" ? clone.catalog.catalog : undefined;
  const repositories = new Set(localCatalogOnly ? [] : threads.flatMap(({ row }) => (row.prs ?? []).map(prRepository)));
  if (catalog?.stacks.length) repositories.add(catalog.repository.toLowerCase());
  const stacks: StackSummary[] = [];
  const observed = new Map<string, PrSummary>();
  if (!repositories.size) return { stacks, worktrees: [], observed };
  const plans = [...repositories].sort().flatMap((repository) => {
    const localStacks = catalog?.repository.toLowerCase() === repository ? catalog.stacks : [];
    const prs = clonePrs(threads, knownPrs, repository);
    const bindings: StackThread[] = threads.map(({ row, paths }) => ({
      key: buildThreadIdentityKey(row.source, row.id),
      title: row.title,
      paths,
      attached: (row.prs ?? []).filter((pr) => prRepository(pr) === repository).map((pr) => pr.number),
    }));
    const attached = new Set(bindings.flatMap((thread) => thread.attached));
    // A stack that exists on GitHub and holds one of this clone's PRs, unless
    // a local catalog already records it.
    const localBranches = new Set(localStacks.flatMap((stack) => stack.branches.map((branch) => branch.branch)));
    const forgeStacks = localCatalogOnly ? [] : githubForgeStacksIn(repository).filter((stack) => stack.layers.some((layer) => attached.has(layer.number))
      && !localStacks.some((local) => local.number === stack.number)
      && !stack.layers.some((layer) => localBranches.has(layer.branch)));
    const forgeNumbers = new Map(forgeStacks.map((stack) => [stack.number, stack] as const));
    const catalogStacks = [...localStacks, ...forgeStacks.map(githubForgeStackCatalog)];
    const catalogBranches = new Set(catalogStacks.flatMap((stack) => stack.branches.map((branch) => branch.branch)));
    // Infer from this clone's attachments. The registry is repository-wide and
    // can include PRs observed through a different clone.
    const inferred = localCatalogOnly ? [] : inferPullRequestStacks(prs.filter((pr) => attached.has(pr.number) && sameRepositoryHead(pr)), catalogBranches);
    return catalogStacks.length || inferred.length ? [{ repository, catalogStacks, forgeNumbers, prs, bindings, inferred }] : [];
  });
  if (!plans.length) return { stacks, worktrees: [], observed };
  const [{ worktrees, refs }, graphScope] = await Promise.all([
    readStatus(clone, demand),
    memo.scope(clone.commonDir),
  ]);
  const graph = commitGraph(clone.cwd, memo, graphScope, demand);
  const cloneKey = createHash("sha256").update(clone.commonDir).digest("hex").slice(0, 24);
  const busy = Boolean(catalog?.stacks.length) && await stackJournalInFlight(clone.commonDir);
  for (const { repository, catalogStacks, forgeNumbers, prs, bindings, inferred } of plans) {
    for (const pr of prs) observed.set(prIdentity(pr), pr);
    const bind = indexStackLayerBindings(worktrees, bindings);
    const prefix = `${cloneKey}:${repository}`;
    for (const stack of catalogStacks) {
      if (!stack.branches.length) continue;
      const name = stack.branches[0]!.branch;
      const forgeStack = stack.number !== undefined ? forgeNumbers.get(stack.number) : undefined;
      const forge = forgeStack !== undefined;
      const projected = await projectCatalogLayers({ stack, refs, prs, bind, graph, forgeOnly: forge });
      // A layer no thread polls takes its lifecycle from GitHub's member list.
      const layers = forgeStack
        ? projected.map((layer, index) => {
          const member = forgeStack.layers[index];
          const lifecycleState = layer.pullRequest?.lifecycleState
            ?? (member ? member.open ? "open" as const : member.merged ? "merged" as const : "closed" as const : undefined);
          return {
            ...layer,
            ...(layer.pullRequest && lifecycleState ? { pullRequest: { ...layer.pullRequest, lifecycleState } } : {}),
          };
        })
        : projected;
      const identity = stack.id ?? name;
      const key = `${prefix}:catalog:${identity}`;
      stacks.push({
        key: key.length <= 512 ? key : createHash("sha256").update(key).digest("hex"),
        name, repository, inferred: false, trunk: stack.trunk.branch,
        ...(stack.number !== undefined ? { githubStack: stack.number } : {}),
        ...(busy && !forge && { journalHeld: true }),
        layers: busy && !forge ? layers.map((layer) => ({ ...layer, health: "held" })) : layers,
      });
    }
    for (const chain of inferred) {
      const name = chain[0]!.headRefName!;
      const layers = await Promise.all(chain.map(async (pr, index): Promise<StackLayer> => {
        const branch = pr.headRefName!;
        const binding = bind(branch, pr.number);
        return {
          branch, parent: pr.baseRefName!, role: binding.role,
          health: binding.role === "ambiguous" ? "ambiguous"
            : pr.headSha && pr.baseSha && refs.get(`refs/heads/${branch}`)?.head === pr.headSha
              && (chain[index - 1]?.headSha ?? pr.baseSha) === pr.baseSha
              && await graph.isAncestor(pr.baseSha, pr.headSha) ? "in_sync" : "unknown",
          pullRequest: stackPullRequest(pr),
          ...("thread" in binding ? { thread: { key: binding.thread.key, title: binding.thread.title } } : {}),
        };
      }));
      stacks.push({ key: `${prefix}:inferred:${chain[0]!.number}`, name, repository, inferred: true, trunk: chain[0]!.baseRefName!, layers });
    }
  }
  return { stacks, worktrees, observed };
}

function prIdentity(pr: PrSummary): string {
  return `${prRepository(pr)}#${pr.number}`;
}

/** A chain needs two distinct, attached PRs whose raw head/base refs meet. */
function possibleInferredLayers(threads: readonly StackThreadRow[], knownPrs: readonly PrSummary[]): Set<string> {
  const attached = threads.flatMap((row) => row.prs ?? []);
  const attachedIds = new Set(attached.map(prIdentity));
  // Any clone's attachments or the registry may supply the effective refs.
  // Keep all variants here, leaving the actual chain decision to projectClone.
  const refs = [...attached, ...knownPrs].filter((pr) => pr.lifecycleState === "open"
    && pr.headRefName && pr.baseRefName && sameRepositoryHead(pr) && attachedIds.has(prIdentity(pr)));
  const byHead = new Map<string, Set<string>>();
  const byBase = new Map<string, Set<string>>();
  for (const pr of refs) {
    for (const [index, ref] of [[byHead, pr.headRefName], [byBase, pr.baseRefName]] as const) {
      const key = `${prRepository(pr)}:${ref}`;
      const ids = index.get(key) ?? new Set<string>();
      ids.add(prIdentity(pr));
      index.set(key, ids);
    }
  }
  const eligible = new Set<string>();
  // A PR in a GitHub stack whose members are known projects that stack.
  for (const pr of [...attached, ...knownPrs]) {
    if (attachedIds.has(prIdentity(pr)) && githubForgeStackPlace(prRepository(pr), pr.number)) {
      eligible.add(prIdentity(pr));
    }
  }
  for (const [key, parents] of byHead) {
    const children = byBase.get(key);
    if (!children || (parents.size === 1 && children.size === 1 && children.has(parents.values().next().value!))) continue;
    for (const id of parents) eligible.add(id);
    for (const id of children) eligible.add(id);
  }
  return eligible;
}

type CachedInventoryCheckout = {
  version: string;
  localVersion?: string;
  declinedConfigVersion?: string;
  checkout: CheckoutLookup;
  expiresAt: number;
};

export class StackReader {
  private readonly pendingInventoryCheckouts = new Map<string, SharedPrMetadataRead<InventoryCheckoutResult>>();
  private readonly inventoryCheckouts = new Map<string, CachedInventoryCheckout>();
  private readonly cachedRosters = new Map<string, CachedRosterDecision>();
  private readonly pendingCloneStatuses = new Map<string, SharedPrMetadataRead<CloneGitStatus>>();
  private readonly cloneStatuses = new Map<string, CachedCloneGitStatus>();
  private inventoryCheckoutCapacity = MAX_INVENTORY_CHECKOUTS;
  private readonly deferredTtlRevalidations = new Set<string>();

  /** Lives as long as this reader, so every projection it makes shares the answers. */
  private readonly commitGraph = new CommitGraphMemo();

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly backgroundTtlRevalidationBudget = MAX_BACKGROUND_TTL_REVALIDATIONS_PER_PASS,
  ) {}

  async preflightCatalogs(directories: readonly string[], observation: StackReadObservation): Promise<CatalogRead[]> {
    if ((observation.demand.priority?.() ?? PR_METADATA_PRIORITY.background) !== PR_METADATA_PRIORITY.background
      || !observation.hints.installedGitVersion) {
      return await observation.preflightCatalogs(directories);
    }
    return await observation.preflightCatalogs(directories, async (cwd) => {
      const candidates = await observation.hints.possibleCommonDirs(cwd);
      return candidates ? await this.readInventoryCheckout(cwd, observation, candidates) : await observation.checkoutLookup(cwd);
    });
  }

  private async sharedInventoryCheckout(
    cwd: string, version: string, observation: StackReadObservation, load: (demand: PrMetadataDemand) => Promise<InventoryCheckoutResult>,
  ): Promise<InventoryCheckoutResult> {
    const demand = observation.inventoryDemand;
    demand.signal?.throwIfAborted();
    let key = JSON.stringify([cwd, version]);
    const detailKey = "selected:" + key;
    const detail = this.pendingInventoryCheckouts.get(detailKey);
    if (detail && !detail.signal.aborted) return await detail.read(demand);
    let pending = this.pendingInventoryCheckouts.get(key);
    if (pending && !pending.signal.aborted && observation.source === "selected-detail") {
      // Join an admitted lookup normally. If it queues for sidebar capacity
      // (including after we join), leave that read to its remaining owners.
      const bypass = new AbortController();
      try {
        return await pending.read({
          ...demand,
          signal: demand.signal ? AbortSignal.any([demand.signal, bypass.signal]) : bypass.signal,
          checkoutWaitChanged: waiting => { if (waiting) bypass.abort(); },
        });
      } catch (error) {
        if (error !== bypass.signal.reason || !bypass.signal.aborted) throw error;
        demand.signal?.throwIfAborted();
      }
      key = detailKey;
      pending = this.pendingInventoryCheckouts.get(key);
    }
    if (!pending || pending.signal.aborted) {
      const read = new SharedPrMetadataRead(async (sharedDemand) => {
        try {
          return await load(sharedDemand);
        } finally {
          if (this.pendingInventoryCheckouts.get(key) === read) this.pendingInventoryCheckouts.delete(key);
        }
      });
      this.pendingInventoryCheckouts.set(key, read);
      pending = read;
    }
    return await pending.read(demand);
  }

  private claimBackgroundTtlRevalidation(
    cwd: string,
    observation: StackReadObservation,
    cost = 1,
  ): boolean {
    if (observation.claimBackgroundTtlRevalidation(cwd, this.backgroundTtlRevalidationBudget, cost)) {
      this.deferredTtlRevalidations.delete(cwd);
      return true;
    }
    this.deferredTtlRevalidations.add(cwd);
    while (this.deferredTtlRevalidations.size > this.inventoryCheckoutCapacity) {
      this.deferredTtlRevalidations.delete(this.deferredTtlRevalidations.values().next().value!);
    }
    return false;
  }

  private touchCachedRoster(commonDir: string, entry: CachedRosterDecision): void {
    this.cachedRosters.delete(commonDir);
    this.cachedRosters.set(commonDir, entry);
    while (this.cachedRosters.size > MAX_CACHED_ROSTERS) {
      this.cachedRosters.delete(this.cachedRosters.keys().next().value!);
    }
  }

  private setCachedRoster(commonDir: string, entry: CachedRosterDecision): void {
    this.deferredTtlRevalidations.delete(`roster:${commonDir}`);
    this.touchCachedRoster(commonDir, entry);
  }

  private deleteCachedRoster(commonDir: string): void {
    this.cachedRosters.delete(commonDir);
    this.deferredTtlRevalidations.delete(`roster:${commonDir}`);
  }

  private async readInventoryCheckout(
    cwd: string,
    observation: StackReadObservation,
    candidates: readonly string[],
    useWorktreeInventory = false,
    options: {
      allowUnavailableCache?: boolean;
      budgetTtlRevalidation?: boolean;
      hasHints?: boolean;
      requireExternalConfigWitness?: boolean;
    } = {},
  ): Promise<CheckoutLookup> {
    const { hints, inventoryDemand } = observation;
    const hasHints = options.hasHints !== false;
    const allowUnavailableCache = options.allowUnavailableCache === true;
    const budgetTtlRevalidation = options.budgetTtlRevalidation === true;
    const requireExternalConfigWitness = options.requireExternalConfigWitness === true;
    const nearest = candidates[0];
    const ready = nearest && hasHints && useWorktreeInventory ? observation.readyWorktreeInventory(nearest) : undefined;
    const wasDeclined = Boolean(nearest && hasHints && useWorktreeInventory && observation.declinedWorktreeInventory(nearest));
    const identity = hasHints && candidates.length ? await hints.checkoutIdentity(cwd) : undefined;
    const before = identity && candidates.includes(identity.commonDir) ? identity : undefined;
    const checkRegistration = hasHints && useWorktreeInventory && before?.commonDir === nearest && before?.registeredWorktree;
    // If hints find a repository but cannot verify its checkout, the .git
    // marker alone cannot witness changes such as edits to config.worktree.
    const version = before?.version
      ?? (candidates.length ? undefined
        : hasHints ? hints.installedGitVersion
        : allowUnavailableCache
          ? await unavailableCheckoutVersion(cwd, hints.installedGitVersion, inventoryDemand)
          : undefined);
    const key = (!hints.requiresGitDiscovery ? before?.physicalDirectory : undefined) ?? cwd;
    const recordWitness = (checkout: CheckoutLookup, corroborated: boolean) => {
      if (before && checkout && checkout !== "unavailable" && corroborated) {
        observation.recordCheckoutWitness(checkout, before.version);
      }
      return checkout;
    };
    let cacheVersion: string | undefined = checkRegistration || requireExternalConfigWitness ? undefined : version;
    let declinedConfigVersion: string | undefined;
    let requireTtl = requireExternalConfigWitness;
    if (checkRegistration) {
      const rosterCache: RosterCacheAccess = {
        get: (commonDir) => this.cachedRosters.get(commonDir),
        set: (commonDir, entry) => this.setCachedRoster(commonDir, entry),
        touch: (commonDir, entry) => this.touchCachedRoster(commonDir, entry),
        delete: (commonDir) => this.deleteCachedRoster(commonDir),
        now: () => this.now(),
        hasCorroboratedSeedCache: () => {
          const existing = this.inventoryCheckouts.get(key);
          return Boolean(
            existing
            && existing.checkout
            && existing.checkout !== "unavailable"
            && existing.checkout.root === before.root
            && existing.checkout.commonDir === before.commonDir
            && existing.localVersion === before.localVersion,
          );
        },
        ...(budgetTtlRevalidation
          ? {
              claimTtlRevalidation: (commonDir: string, cost: number) =>
                this.claimBackgroundTtlRevalidation(`roster:${commonDir}`, observation, cost),
            }
          : {}),
      };
      const registration = await observation.registeredCheckout(cwd, before, ready, rosterCache, wasDeclined);
      if (registration.checkout) {
        inventoryDemand.signal?.throwIfAborted();
        return recordWitness(registration.checkout, true);
      }
      // When effective config varies across worktrees (e.g. user includeIf),
      // roster admission declines. Key the fallback cache by both checkout
      // identity and the observed effective config version with a bounded TTL
      // so repeated sidebar scans do not re-spawn rev-parse per worktree while
      // edits to external Git config invalidate immediately.
      if (registration.declinedConfigVersion && version && before.localVersion) {
        declinedConfigVersion = registration.declinedConfigVersion;
        cacheVersion = JSON.stringify([before.localVersion, "roster-declined", declinedConfigVersion]);
        requireTtl = true;
      }
    } else if (
      (before?.registeredWorktree || requireExternalConfigWitness)
      && before?.localVersion
      && !hints.requiresGitDiscovery
    ) {
      // Reuse the repo's fresh, disk-witnessed roster config on narrower passes
      // (single-backend, selected-detail, or PR attachment subdirectories) so
      // they share the same external-config-witnessed cache key without
      // thrashing or extending expired roster witnesses.
      const cachedRoster = this.cachedRosters.get(before.commonDir);
      const envVersion = hints.gitEnvironmentVersion();
      const rosterUsable = cachedRoster?.status === "declined"
        || (requireExternalConfigWitness && cachedRoster?.status === "ready");
      if (
        rosterUsable
        && cachedRoster
        && envVersion
        && cachedRoster.envVersion === envVersion
        && cachedRoster.commonVersion === before.commonVersion
        && cachedRoster.expiresAt > this.now()
      ) {
        const currentFullConfig = await observation.observeCachedConfigWitness(
          before.commonDir,
          envVersion,
          cachedRoster.rootConfigPaths,
          cachedRoster.homeDir,
        );
        if (currentFullConfig === cachedRoster.fullConfigWitness) {
          declinedConfigVersion = cachedRoster.status === "declined"
            ? cachedRoster.discoveryConfigVersion
            : cachedRoster.roster.configWitness?.discoveryConfigVersion ?? cachedRoster.fullConfigWitness;
          cacheVersion = JSON.stringify([before.localVersion, "roster-declined", declinedConfigVersion]);
          requireTtl = true;
        } else {
          this.deleteCachedRoster(before.commonDir);
          if (this.inventoryCheckouts.get(key)?.declinedConfigVersion) this.inventoryCheckouts.delete(key);
        }
      }
    }

    const cached = this.inventoryCheckouts.get(key);
    const cacheMatches = Boolean(
      cached
      && cacheVersion
      && (cached.checkout !== "unavailable" || allowUnavailableCache)
      && (declinedConfigVersion
        ? cached.localVersion === before?.localVersion && cached.declinedConfigVersion === declinedConfigVersion
        : !cached.declinedConfigVersion && cached.version === version),
    );
    if (cacheMatches && cached) {
      const fresh = cached.expiresAt > this.now();
      if (fresh || (budgetTtlRevalidation && !this.claimBackgroundTtlRevalidation(cwd, observation))) {
        // Refresh recency on hits so active directories survive eviction.
        this.inventoryCheckouts.delete(key);
        this.inventoryCheckouts.set(key, cached);
        return cached.checkout === "unavailable"
          ? "unavailable"
          : recordWitness(cached.checkout && { ...cached.checkout, cwd }, true);
      }
    }
    if (
      !cached
      || (cacheVersion && !cacheMatches)
      || (!cacheVersion && (!checkRegistration || Boolean(cached.declinedConfigVersion)))
    ) {
      this.inventoryCheckouts.delete(key);
    }

    const remember = (checkout: CheckoutLookup) => {
      if (!cacheVersion) return;
      if (checkout === "unavailable" && !allowUnavailableCache) return;
      const expiresAt = requireTtl || checkout === "unavailable" || hints.installedGitVersion ? this.now() + 30_000 : Infinity;
      this.deferredTtlRevalidations.delete(cwd);
      this.inventoryCheckouts.delete(key);
      this.inventoryCheckouts.set(key, {
        version: version ?? cacheVersion,
        ...(before?.localVersion ? { localVersion: before.localVersion } : {}),
        ...(declinedConfigVersion ? { declinedConfigVersion } : {}),
        checkout,
        expiresAt,
      });
      while (this.inventoryCheckouts.size > this.inventoryCheckoutCapacity) {
        this.inventoryCheckouts.delete(this.inventoryCheckouts.keys().next().value!);
      }
    };

    const read = async (demand: PrMetadataDemand, locate: () => Promise<CheckoutLookup>, currentHints = hints) => {
      const checkout = await locate();
      if (checkout === "unavailable") {
        if (allowUnavailableCache && version) {
          const stillSame = before
            ? (await currentHints.checkoutIdentity(cwd))?.version === version
            : hasHints
              ? currentHints.installedGitVersion === version
                && (await currentHints.possibleCommonDirs(cwd))?.length === 0
              : (await unavailableCheckoutVersion(cwd, currentHints.installedGitVersion, demand)) === version;
          demand.signal?.throwIfAborted();
          if (stillSame) remember("unavailable");
        }
        return { cwd, checkout, corroborated: false };
      }
      const corroborated = before ? checkout?.root === before.root && checkout.commonDir === before.commonDir
        && (await currentHints.checkoutIdentity(cwd))?.version === version : hasHints && !checkout;
      demand.signal?.throwIfAborted();
      if (corroborated) remember(checkout);
      return { cwd, checkout, corroborated };
    };
    const pathClass = before ? checkoutPathClass(before.physicalDirectory, before.root) : "unclassified";
    if (!cacheVersion || observation.hasCheckoutLookup(cwd)) {
      const result = await read(inventoryDemand, () => observation.checkoutLookup(cwd, inventoryDemand, pathClass));
      return recordWitness(result.checkout, result.corroborated);
    }
    const result = await this.sharedInventoryCheckout(key, cacheVersion, observation,
      (demand) => read(demand, () => locateCheckout(cwd, observation, demand, "discovery", pathClass), createStackCheckoutHints(demand)));
    const { checkout } = result;
    if (result.cwd === cwd) return recordWitness(checkout, result.corroborated);
    // Another spelling can use only positive evidence for its verified
    // physical checkout. A moved or unreadable alias speaks for itself.
    if (before && result.corroborated && checkout && checkout !== "unavailable"
      && checkout.root === before.root && checkout.commonDir === before.commonDir
      && (await hints.checkoutIdentity(cwd))?.version === version) return recordWitness({ ...checkout, cwd }, true);
    return await observation.checkoutLookup(cwd, inventoryDemand);
  }

  private async sampleLiveCloneGitStatus(clone: Checkout, demand?: PrMetadataDemand): Promise<CloneGitStatus & { ok: boolean }> {
    let worktreesOk = true;
    let refsOk = true;
    const [worktreeOutput, refOutput] = await Promise.all([
      git(clone.cwd, ["worktree", "list", "--porcelain", "-z"], demand).catch(() => {
        worktreesOk = false;
        return "";
      }),
      git(clone.cwd, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(upstream)", "refs/heads/", "refs/remotes/"], demand).catch(() => {
        refsOk = false;
        return "";
      }),
    ]);
    return { worktrees: checkedOutWorktrees(worktreeOutput), refs: parseRefs(refOutput), ok: worktreesOk && refsOk };
  }

  private async readCloneGitStatus(
    clone: Checkout,
    observation: StackReadObservation,
    allowCache: boolean,
    demand?: PrMetadataDemand,
  ): Promise<CloneGitStatus> {
    if (!allowCache) {
      const { worktrees, refs } = await this.sampleLiveCloneGitStatus(clone, demand);
      return { worktrees, refs };
    }
    const envVersion = observation.hints.gitEnvironmentVersion();
    const beforeWitness = await observeCloneStatusWitness(clone, envVersion, observation.inventoryDemand);
    demand?.signal?.throwIfAborted();
    if (!beforeWitness) {
      this.cloneStatuses.delete(clone.commonDir);
      const { worktrees, refs } = await this.sampleLiveCloneGitStatus(clone, demand);
      return { worktrees, refs };
    }
    const cached = this.cloneStatuses.get(clone.commonDir);
    if (cached && cached.witness === beforeWitness) {
      const wallAge = Date.now() - cached.wallObservedAt;
      if (cached.expiresAt > this.now() && wallAge >= 0 && wallAge < CLONE_STATUS_TTL_MS) {
        this.cloneStatuses.delete(clone.commonDir);
        this.cloneStatuses.set(clone.commonDir, cached);
        return { worktrees: cached.worktrees, refs: cached.refs };
      }
    } else if (cached) {
      this.cloneStatuses.delete(clone.commonDir);
    }

    const pendingKey = JSON.stringify([clone.commonDir, beforeWitness]);
    let pending = this.pendingCloneStatuses.get(pendingKey);
    if (!pending || pending.signal.aborted) {
      const read = new SharedPrMetadataRead<CloneGitStatus>(async (sharedDemand) => {
        try {
          const { worktrees, refs, ok } = await this.sampleLiveCloneGitStatus(clone, sharedDemand);
          sharedDemand.signal?.throwIfAborted();
          if (ok) {
            const afterEnvVersion = observation.hints.gitEnvironmentVersion();
            const afterWitness = await observeCloneStatusWitness(clone, afterEnvVersion, sharedDemand);
            sharedDemand.signal?.throwIfAborted();
            if (afterWitness === beforeWitness) {
              this.cloneStatuses.delete(clone.commonDir);
              this.cloneStatuses.set(clone.commonDir, {
                witness: beforeWitness,
                worktrees,
                refs,
                expiresAt: this.now() + CLONE_STATUS_TTL_MS,
                wallObservedAt: Date.now(),
              });
              while (this.cloneStatuses.size > MAX_CLONE_STATUS_ENTRIES) {
                this.cloneStatuses.delete(this.cloneStatuses.keys().next().value!);
              }
            }
          }
          return { worktrees, refs };
        } finally {
          if (this.pendingCloneStatuses.get(pendingKey) === read) this.pendingCloneStatuses.delete(pendingKey);
        }
      });
      this.pendingCloneStatuses.set(pendingKey, read);
      pending = read;
    }
    return await pending.read(demand);
  }

  async read(threads: readonly StackThreadRow[], knownPrs: readonly PrSummary[], directories?: readonly string[],
    activity?: (threadKey: string) => Promise<StackThreadActivity>,
    observation = new StackReadObservation(), validateAttachments?: ValidateStackAttachments,
    publishingPrs?: readonly PrSummary[],
  ) {
    return await this.readProjection(threads, knownPrs, directories, activity, observation, false, validateAttachments, publishingPrs);
  }

  private async readProjection(threads: readonly StackThreadRow[], knownPrs: readonly PrSummary[],
    directories: readonly string[] | undefined, activity: ((threadKey: string) => Promise<StackThreadActivity>) | undefined,
    observation: StackReadObservation, retried: boolean, validateAttachments?: ValidateStackAttachments,
    publishingPrs?: readonly PrSummary[],
  ): Promise<StackReadResult> {
    const { demand, hints, inventoryDemand } = observation;
    demand.signal?.throwIfAborted();
    const local = threads.filter((row) => !row.federation);
    const anchorLookups = await Promise.all([...new Set(directories)].map((cwd) => observation.checkoutLookup(cwd)));
    const anchors = anchorLookups.filter((entry) => entry !== undefined && entry !== "unavailable");
    const unavailable: CatalogRead[] = anchorLookups.includes("unavailable") ? [{ status: "unavailable" }] : [];
    const anchorPaths = new Set(directories);
    const scopedClones = new Map(anchors.map((entry) => [entry.commonDir, entry] as const));
    if (directories && !scopedClones.size) return { stacks: [], catalogs: unavailable };
    const scopedCommonDirs = [...scopedClones.keys()];
    const scopedCatalogsChanged = async () => (await Promise.all(
      scopedCommonDirs.map((commonDir) => observation.revalidateCatalog(commonDir)),
    )).some(Boolean);
    const retryProjection = async (): Promise<StackReadResult> => {
      if (retried) return { stacks: [], catalogs: [{ status: "unavailable" }] };
      return await this.readProjection(
        threads, knownPrs, directories, activity, new StackReadObservation(demand, { source: observation.source, backend: observation.sidebarObservation?.backend }), true, validateAttachments, publishingPrs,
      );
    };

    const wanted = new Set<string>();
    const publicationTargets = publishingPrs && publicationTargetsByRepository(publishingPrs);
    // Read explicitly requested catalogs even when there is nothing to bind.
    const scopedCatalogs = await Promise.all(scopedCommonDirs.map(async (commonDir) => {
      const catalog = await observation.catalog(commonDir);
      if (publicationTargets ? catalogTracksPublication(catalog, publicationTargets)
        : catalog.status === "ok" && catalog.catalog.stacks.length) wanted.add(commonDir);
      return catalog;
    }));
    // Only a matching local catalog can make the publisher act on a layer.
    // Recheck the scoped evidence in case a catalog appeared during admission.
    if (directories && publicationTargets && !wanted.size) {
      const changed = await scopedCatalogsChanged();
      demand.signal?.throwIfAborted();
      if (changed) return await retryProjection();
      return { stacks: [], catalogs: [...scopedCatalogs, ...unavailable] };
    }
    const eligible = publicationTargets ? new Set<string>() : possibleInferredLayers(local, knownPrs);
    const inferredRows = local.filter((row) => row.prs?.some((pr) => eligible.has(prIdentity(pr))));
    const inferredPaths = new Set(inferredRows.flatMap(threadDirectories));
    const paths = !directories || wanted.size || eligible.size
      ? [...new Set(local.flatMap(threadDirectories))].sort() : [];
    // All passes share this cache. A narrow read must preserve the capacity
    // already established by broader inventory scans.
    this.inventoryCheckoutCapacity = Math.min(
      MAX_INVENTORY_CHECKOUTS_CEILING,
      Math.max(this.inventoryCheckoutCapacity, paths.length),
    );
    const hinted = new Set<string>();
    const located = new Map<string, Checkout>();
    const unavailablePaths = new Set<string>();
    const backgroundNavigation = !directories
      && (demand.priority?.() ?? PR_METADATA_PRIORITY.background) === PR_METADATA_PRIORITY.background;
    const sidebarHints = backgroundNavigation && observation.source === "sidebar";
    const readHintVersion = sidebarHints ? hints.sidebarDiscoveryHintVersion : hints.packagedDiscoveryHintVersion;
    const hintVersion = !retried ? readHintVersion() : undefined;
    if (backgroundNavigation && this.deferredTtlRevalidations.size) {
      const currentPaths = new Set(paths);
      // Reserve slots before the concurrent probes so faster checkouts cannot
      // take them again after another TTL window elapses.
      for (const cwd of this.deferredTtlRevalidations) {
        if (!currentPaths.has(cwd)) continue;
        if (!observation.reserveBackgroundTtlRevalidation(cwd, this.backgroundTtlRevalidationBudget)) break;
        this.deferredTtlRevalidations.delete(cwd);
      }
    }
    const checkMissingPaths = directories && observation.source === "auto-fix" && hintVersion;
    const missingPaths = new Set<string>();
    let requiredPaths: Set<string> | undefined;
    const scan = new IterableMapper(paths, async (cwd) => {
      const hint = anchorPaths.has(cwd) ? undefined : await hints.checkoutPathHint(cwd);
      const found = hint?.commonDirs;
      // A trailing slash or component such as ".." can make lstat follow
      // a symlink. Use only an unambiguous absolute spelling for this proof.
      if (checkMissingPaths && hint?.missing && path.resolve(cwd) === cwd) {
        requiredPaths ??= attachmentAndMultiDirectoryPaths(local);
        if (!requiredPaths.has(cwd)) {
          missingPaths.add(cwd);
          return [cwd, hint.commonDirs] as const;
        }
      }
      // The background sidebar can rule out absent or unrelated checkouts
      // from disk even with configured Git. Inference still needs the clone
      // identified by Git before admitting possible stack participants.
      if (found && (!hints.requiresGitDiscovery || (hintVersion && (sidebarHints || found.length) && !inferredPaths.has(cwd)))) {
        if (found.length) hinted.add(cwd);
        return [cwd, found] as const;
      }
      const checkout = (found && hints.installedGitVersion) || (backgroundNavigation && !anchorPaths.has(cwd))
        ? await this.readInventoryCheckout(cwd, observation, found ?? [], false, {
            allowUnavailableCache: backgroundNavigation,
            budgetTtlRevalidation: backgroundNavigation,
            hasHints: found !== undefined,
          })
        : await observation.checkoutLookup(cwd, inventoryDemand);
      if (checkout === "unavailable") {
        unavailablePaths.add(cwd);
        return [cwd, found ?? []] as const;
      }
      if (!checkout) return [cwd, []] as const;
      located.set(cwd, checkout);
      return [cwd, [checkout.commonDir]] as const;
    }, STACK_CHECKOUT_SCAN_LIMITS);
    const possible = new Map<string, readonly string[]>();
    for await (const [cwd, commonDirs] of scan) possible.set(cwd, commonDirs);
    if (!directories) {
      const candidateDirs = new Set([...possible.values()].flat());
      const catalogs = new IterableMapper(candidateDirs, async (commonDir) => ({
        commonDir, present: await hints.hasMarker(commonDir),
      }), STACK_CHECKOUT_SCAN_LIMITS);
      for await (const { commonDir, present } of catalogs) if (present) wanted.add(commonDir);
    }
    for (const cwd of inferredPaths) {
      // The candidate list survives a failed lookup for catalog discovery.
      // Only the Git-backed result can seed inference in this fast path.
      if (hintVersion && !located.has(cwd)) continue;
      for (const commonDir of possible.get(cwd) ?? []) {
        if (!directories || scopedClones.has(commonDir)) wanted.add(commonDir);
      }
    }
    const participates = (cwd: string) => possible.get(cwd)?.some((commonDir) => wanted.has(commonDir));
    const admitted = new Set(paths.filter(participates));
    // An attachment without path provenance is attributed only when the row
    // belongs to exactly one clone. Include its other paths for that decision.
    const unprovenAttachments = local.filter((row) => row.prs?.some((pr) => !pr.linkedDirectoryPaths?.length));
    for (const row of unprovenAttachments) {
      const paths = threadDirectories(row);
      if (!paths.some(participates)) continue;
      for (const cwd of paths) if (possible.get(cwd)?.length) admitted.add(cwd);
    }
    const checkoutCounts = new Map<string, number>();
    if (!directories && !hints.requiresGitDiscovery
      && (demand.priority?.() ?? PR_METADATA_PRIORITY.background) === PR_METADATA_PRIORITY.background) {
      for (const cwd of admitted) {
        const candidates = possible.get(cwd);
        // Enclosing repositories remain possible if Git rejects the nearer
        // marker, but only a matching registered checkout can use a roster.
        const nearest = candidates?.[0];
        if (nearest) checkoutCounts.set(nearest, (checkoutCounts.get(nearest) ?? 0) + 1);
      }
      if (this.deferredTtlRevalidations.size) {
        for (const key of this.deferredTtlRevalidations) {
          if (!key.startsWith("roster:")) continue;
          const commonDir = key.slice("roster:".length);
          if ((checkoutCounts.get(commonDir) ?? 0) < 5) continue;
          if (!observation.reserveBackgroundTtlRevalidation(key, this.backgroundTtlRevalidationBudget)) break;
          this.deferredTtlRevalidations.delete(key);
        }
      }
    }
    let retargetedHints: typeof hints | undefined;
    const rediscoveredClones = new Set<string>();
    const verify = new IterableMapper(admitted, async (cwd) => {
      // Explicit anchors already have a live result in this observation.
      const candidates = possible.get(cwd)!;
      // A seed, config read and roster must save work even when the clone
      // has a primary checkout alongside its linked worktrees.
      const useWorktreeInventory = (checkoutCounts.get(candidates[0]!) ?? 0) >= 5;
      const checkout = hinted.has(cwd)
        ? await this.readInventoryCheckout(cwd, observation, candidates, useWorktreeInventory, {
            allowUnavailableCache: backgroundNavigation,
            budgetTtlRevalidation: backgroundNavigation,
          })
        : located.get(cwd);
      if (checkout === "unavailable") {
        unavailablePaths.add(cwd);
        return { checkout: undefined };
      }
      if (checkout && !directories && !candidates.includes(checkout.commonDir)
        && (inferredPaths.has(cwd)
          || await (retargetedHints ??= createStackCheckoutHints(inventoryDemand)).hasMarker(checkout.commonDir))) {
        wanted.add(checkout.commonDir);
        rediscoveredClones.add(checkout.commonDir);
      }
      return { checkout };
    }, STACK_CHECKOUT_SCAN_LIMITS);
    const verified = new Map<string, Checkout>();
    for await (const { checkout } of verify) if (checkout) verified.set(checkout.cwd, checkout);
    if (rediscoveredClones.size) {
      // A shared alias can move more than the path that exposed the retarget.
      // Refresh hints once for other rows before binding the new clone.
      const refreshed = retargetedHints ??= createStackCheckoutHints(inventoryDemand);
      const siblings = paths.filter((cwd) => !rediscoveredClones.has(verified.get(cwd)?.commonDir ?? ""));
      const recheck = new IterableMapper(siblings, async (cwd) => {
        const candidates = await refreshed.possibleCommonDirs(cwd);
        if (!candidates?.some((commonDir) => rediscoveredClones.has(commonDir))) return { cwd };
        return { cwd, checkout: await locateCheckout(cwd, observation, inventoryDemand) };
      }, STACK_CHECKOUT_SCAN_LIMITS);
      for await (const result of recheck) {
        if (!("checkout" in result)) continue;
        const { cwd, checkout } = result;
        if (checkout === "unavailable") unavailablePaths.add(cwd);
        else unavailablePaths.delete(cwd);
        if (checkout && checkout !== "unavailable") verified.set(cwd, checkout);
        else verified.delete(cwd);
      }
      // A row newly admitted through the destination may have other linked
      // clones. Verify those before assigning any attachment without paths.
      const otherPaths = new Set<string>();
      for (const row of unprovenAttachments) {
        const paths = threadDirectories(row);
        if (!paths.some((cwd) => rediscoveredClones.has(verified.get(cwd)?.commonDir ?? ""))) continue;
        for (const cwd of paths) if (!verified.has(cwd)) otherPaths.add(cwd);
      }
      const verifyOtherPaths = new IterableMapper(otherPaths, async (cwd) => {
        const candidates = await refreshed.possibleCommonDirs(cwd);
        const checkout = candidates?.length === 0 && !refreshed.requiresGitDiscovery
          ? undefined : await locateCheckout(cwd, observation, inventoryDemand);
        return { cwd, checkout };
      }, STACK_CHECKOUT_SCAN_LIMITS);
      for await (const { cwd, checkout } of verifyOtherPaths) {
        if (checkout === "unavailable") unavailablePaths.add(cwd);
        else {
          unavailablePaths.delete(cwd);
          if (checkout) verified.set(cwd, checkout);
        }
      }
    }
    const checkouts = new Map(anchors.map((entry) => [entry.cwd, entry] as const));
    // Keep the existing path order regardless of which probes finish first.
    for (const cwd of paths) {
      const checkout = verified.get(cwd);
      if (checkout) checkouts.set(cwd, checkout);
    }
    const cloneCheckouts = directories && !publicationTargets ? scopedClones : new Map([...(directories ? scopedClones : checkouts).values()]
      .filter((checkout) => wanted.has(checkout.commonDir)).map((checkout) => [checkout.commonDir, checkout]));
    const attachments = validateAttachments && observeStackAttachments(checkouts, observation, retried);
    const attachmentWitnesses = new Set<Checkout>();
    const attachmentBindingClones = new Set<string>();
    const verifiedAttachments = new Map<string, readonly PrSummary[]>();
    const rows = validateAttachments && attachments ? await Promise.all(local.map(async (row) => {
      if (!row.prs?.length) return row;
      const paths = threadDirectories(row);
      if (!paths.some((cwd) => {
        const checkout = checkouts.get(cwd);
        return checkout && cloneCheckouts.has(checkout.commonDir);
      })) return row;
      const prs = await validateAttachments({ ...row, prs: row.prs }, attachments.demand);
      verifiedAttachments.set(buildThreadIdentityKey(row.source, row.id), prs);
      if (backgroundNavigation) {
        // A row without a PR can still supply the binding for a layer in a
        // clone whose attachments were validated.
        for (const cwd of paths) {
          const checkout = checkouts.get(cwd);
          if (checkout && cloneCheckouts.has(checkout.commonDir)) attachmentBindingClones.add(checkout.commonDir);
        }
        // Retain alternate paths for clone ambiguity and exact provenance.
        const provenance = [...row.prs, ...prs].flatMap((pr) => pr.linkedDirectoryPaths ?? []);
        for (const cwd of [...paths, ...provenance]) {
          const checkout = checkouts.get(cwd);
          if (!checkout) continue;
          attachmentWitnesses.add(checkout);
          const clone = cloneCheckouts.get(checkout.commonDir);
          if (clone) attachmentWitnesses.add(clone);
        }
      }
      return { ...row, prs };
    })) : local;
    const validatedAny = verifiedAttachments.size > 0;
    demand.signal?.throwIfAborted();
    const attachmentCheckouts = await resolveAttachmentCheckouts(
      rows,
      checkouts,
      cloneCheckouts,
      observation,
      backgroundNavigation && !hints.requiresGitDiscovery
        ? async (cwd) => {
            const candidates = await hints.possibleCommonDirs(cwd);
            if (!candidates) return await locateCheckout(cwd, observation, inventoryDemand);
            return await this.readInventoryCheckout(cwd, observation, candidates, false, {
              allowUnavailableCache: backgroundNavigation,
              budgetTtlRevalidation: backgroundNavigation,
              requireExternalConfigWitness: true,
            });
          }
        : undefined,
    );
    // Scoped admission used the initial catalog. A change during discovery
    // requires fresh admission before projection can assert settlement.
    if (scopedClones.size && await scopedCatalogsChanged()) return await retryProjection();
    const cloneThreads = new Map<string, CloneThread[]>();
    for (const row of rows) {
      const pathsByClone = new Map<string, string[]>();
      const rowPaths = threadDirectories(row);
      for (const cwd of rowPaths) {
        const checkout = checkouts.get(cwd);
        if (!checkout) continue;
        pathsByClone.set(checkout.commonDir, [...pathsByClone.get(checkout.commonDir) ?? [], checkout.root]);
      }
      for (const [commonDir, paths] of pathsByClone) {
        const entries = cloneThreads.get(commonDir) ?? [];
        const prs = row.prs?.filter((pr) => {
          if (!pr.linkedDirectoryPaths?.length) {
            return pathsByClone.size === 1 && !rowPaths.some((cwd) => unavailablePaths.has(cwd));
          }
          const provenance = pr.linkedDirectoryPaths.map((cwd) => checkouts.get(cwd) ?? attachmentCheckouts.get(cwd));
          if (provenance.some((checkout) => checkout && checkout !== "unavailable"
            && checkout.commonDir === commonDir && paths.includes(checkout.root))) return true;
          // An unresolved attachment can hide a layer the scoped gate needs.
          if (!unavailable.length && scopedClones.has(commonDir) && provenance.includes("unavailable")) {
            unavailable.push({ status: "unavailable" });
          }
          return false;
        });
        entries.push({ row: { ...row, prs }, paths });
        cloneThreads.set(commonDir, entries);
      }
    }
    const results = await Promise.all([...cloneCheckouts.values()].map(async (checkout) => {
      const catalog = await observation.catalog(checkout.commonDir);
      return {
        catalog,
        ...await projectClone(
          { ...(validatedAny ? observation.projectionCheckout(checkout) : checkout), catalog },
          cloneThreads.get(checkout.commonDir) ?? [],
          knownPrs,
          this.commitGraph,
          (clone, cloneDemand) => this.readCloneGitStatus(clone, observation, backgroundNavigation, cloneDemand),
          demand,
          publicationTargets !== undefined,
        ),
      };
    }));
    if (directories && unavailablePaths.size && !unavailable.length) {
      const inScope = (cwd: string) => possible.get(cwd)?.some((commonDir) => scopedClones.has(commonDir));
      const scopedRepositories = new Set(inferredRows.filter((row) => threadDirectories(row).some(inScope))
        .flatMap((row) => (row.prs ?? []).filter((pr) => eligible.has(prIdentity(pr))).map(prRepository)));
      const missingSibling = inferredRows.some((row) => {
        const sharesRepository = row.prs?.some((pr) =>
          eligible.has(prIdentity(pr)) && scopedRepositories.has(prRepository(pr)));
        return sharesRepository && threadDirectories(row).some((cwd) =>
          unavailablePaths.has(cwd) && !possible.get(cwd)?.length);
      });
      if ([...unavailablePaths].some(inScope) || missingSibling) {
        unavailable.push({ status: "unavailable" });
      } else {
        // Git's own inventory can identify a catalog-bound thread even when
        // filesystem discovery hints were disabled or inconclusive.
        const trackedWorktrees = results.flatMap(({ stacks, worktrees }) => {
          const branches = new Set(stacks.filter((stack) => !stack.inferred).flatMap((stack) => stack.layers.map(({ branch }) => branch)));
          return worktrees.filter(({ branch }) => branches.has(branch)).map(({ path }) => path);
        });
        const inTrackedWorktree = (cwd: string) => trackedWorktrees.some((root) => {
          const relative = path.relative(root, cwd);
          return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
        });
        if (trackedWorktrees.length) {
          const unknown = [...unavailablePaths].filter((cwd) => !possible.get(cwd)?.length);
          const matches = new IterableMapper(unknown, async (cwd) => {
            if (inTrackedWorktree(cwd)) return true;
            const resolved = await runPrMetadataFileProbe(() => realpath(cwd), inventoryDemand);
            return Boolean(resolved && inTrackedWorktree(resolved));
          }, STACK_CHECKOUT_SCAN_LIMITS);
          for await (const match of matches) {
            if (match) {
              unavailable.push({ status: "unavailable" });
              break;
            }
          }
        }
      }
    }
    demand.signal?.throwIfAborted();
    const stacks = results.flatMap(({ stacks, observed }) => stacks.map((stack) => ({ stack, observed })));
    const threadKeys = new Set(stacks.flatMap(({ stack }) => stack.layers.flatMap((layer) => layer.thread ? [layer.thread.key] : [])));
    const activityByThread = new Map(await Promise.all([...threadKeys].map(async (key) => [key, await activity?.(key)] as const)));
    demand.signal?.throwIfAborted();
    const witnessedCheckouts = validatedAny && !backgroundNavigation ? checkouts.values()
      : [...checkouts.values()].filter((checkout) => attachmentBindingClones.has(checkout.commonDir)
        || attachmentWitnesses.has(checkout) || observation.rosterMember(checkout));
    if (!await observation.checkoutsStillMatch(witnessedCheckouts) || !await observation.rostersStillMatch(checkouts.values())
      || (validatedAny && !await attachments!.unchanged())
      || (missingPaths.size && !await inventoryStillMatches(missingPaths, demand.signal,
        cwd => checkoutPathIsMissing(cwd, inventoryDemand)))
      || (hintVersion && hintVersion !== readHintVersion())) {
      return await retryProjection();
    }
    return { ...(validatedAny ? { verifiedAttachments } : {}), stacks: stacks.map(({ stack, observed }) => {
      const layers = stack.layers.map((layer) => {
        const state = layer.thread && activityByThread.get(layer.thread.key);
        return state && state.held ? { ...layer, health: "held" as const } : layer;
      });
      const gates = stackAutomationGates(layers.map((layer) => {
        const pr = layer.pullRequest && observed.get(`${stack.repository}#${layer.pullRequest.number}`);
        const state = layer.thread && activityByThread.get(layer.thread.key);
        const prKey = pr && buildPullRequestStatusKey(pr);
        return {
          branch: layer.branch, health: layer.health, number: layer.pullRequest?.number,
          merged: layer.pullRequest?.lifecycleState === "merged",
          closed: layer.pullRequest?.lifecycleState === "closed",
          merging: pr?.mergeQueue?.state === "merging" || pr?.mergeQueue?.state === "queued",
          conflict: pr?.mergeState === "mergeable" ? false : pr?.mergeState === "conflicting" ? true : undefined,
          repair: state?.repair || (prKey !== undefined && state?.pendingRepairPrKey === prKey),
          checks: pr?.headSha ? resolveCheckState(pr) : undefined,
          checksRunning: pr?.checksStillRunning,
        };
      }));
      return { ...stack, layers: layers.map((layer, index) => ({ ...layer, ...gates[index] })) };
    }), catalogs: [...(directories && publicationTargets ? scopedCatalogs : results.map(({ catalog }) => catalog)), ...unavailable] };
  }
}

let desktopStackReader: StackReader | undefined;

/** Share inventory checkout and commit-graph caches across navigation and PR services. */
export function getDesktopStackReader(): StackReader {
  return desktopStackReader ??= new StackReader();
}

/**
 * Layer ownership requires an unambiguous checkout. Display membership also
 * follows an attached PR, including when several threads share it. Never
 * choose between competing clone projections on behalf of an unbound row.
 */
export function stackMemberships(
  stacks: readonly StackSummary[],
  attachments: ReadonlyMap<string, readonly PrSummary[]> = new Map(),
): Map<string, ThreadStackMembership[]> {
  const memberships = new Map<string, ThreadStackMembership[]>();
  const byPr = new Map<string, ThreadStackMembership | null>();
  const add = (key: string, member: ThreadStackMembership) => {
    const current = memberships.get(key) ?? [];
    current.push(member);
    memberships.set(key, current);
  };
  for (const stack of stacks) {
    for (const [index, layer] of stack.layers.entries()) {
      const member = { stack, position: index + 1 };
      if (layer.thread) add(layer.thread.key, member);
      if (!layer.pullRequest) continue;
      const id = `${stack.repository}#${layer.pullRequest.number}`;
      byPr.set(id, byPr.has(id) ? null : member);
    }
  }
  for (const [key, prs] of attachments) {
    const seen = new Set(memberships.get(key));
    for (const pr of prs) {
      const member = byPr.get(prIdentity(pr));
      if (!member || seen.has(member)) continue;
      add(key, member);
      seen.add(member);
    }
  }
  return memberships;
}
