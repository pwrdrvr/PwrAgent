import {
  evaluateClientAutoMergeReadiness,
  FactoryAutopilotEngine,
  isPrunableOverbroadFactoryRun,
  type FactoryAutopilotGuardState,
  type FactoryAutopilotStore,
  type FactoryAutopilotTransitionResult,
} from "@pwragent/owner-core/factory-autopilot-engine";
import { collectIntakeItems } from "@pwragent/owner-core/factory-autopilot-triage";
import { validateVerificationArtifacts } from "@pwragent/owner-core/factory-autopilot-execution";
import {
  defaultFactoryPolicy,
  parseFactoryPolicy,
  parseFactoryWorkflowMarkdown,
  type ParsedFactoryPolicy,
} from "@pwragent/owner-core/factory-policy";
import { requireSharedProjectIsolation } from "@pwragent/owner-core/factory-fleet";
import { isFactoryProjectKey, isRemoteFactoryProjectKey, parseRemoteFactoryProjectKey } from "@pwragent/shared/factory-federation";
import { environmentDirectory, readVerifyEnvironment } from "./factory-verify-environment";
import { streamDeliveryGit } from "./factory-local-delivery";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import {
  FACTORY_POLICY_PATH,
  isFactoryEnvironmentId,
  FACTORY_WORKFLOWS_DIR,
  factoryRunMatchesRepository,
  type FactoryRepoWorkflowDocument,
} from "@pwragent/shared/factory-autopilot";
import type {
  FactoryAutopilotCommand,
  FactoryProjectAutopilotCommand,
  FactoryLocalProjectPolicy,
  FactoryAutopilotProjectSnapshot,
  FactoryAutopilotSyncPrInput,
  FactoryLinkedThreadInfo,
  FactoryPolicy,
  FactoryPrMergeableState,
  FactoryReviewComment,
  FactoryRun,
  FactoryWalkthroughReviewTiming,
} from "@pwragent/shared/factory-autopilot";
import {
  classifyFactoryPrScope,
  factoryPrImportDecision,
  normalizeFactoryPrImportPolicy,
} from "@pwragent/shared/factory-projection";
import {
  factoryDayBudget, factoryLinkedThread, factoryPolicyDailyLimits, factoryRunCostUsd, type FactoryCostThread,
} from "@pwragent/owner-core/factory-day-cost";
import {
  effectiveFactoryDailyLimit, type FactoryDailyLimit, type FactoryDayBudget, type FactoryDayCost,
} from "@pwragent/shared/factory-budget";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import {
  FACTORY_REVIEW_COMMIT_LEDGER_LIMIT,
  FACTORY_REVIEW_HUNK_CATEGORIES,
  type FactoryReviewHunkCategory,
  type FactoryReviewTriageBatch,
  type FactoryReviewTriageFinding,
  type FactoryReviewTriageSnapshot,
} from "@pwragent/shared/factory-review-triage";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { runGitCommand } from "../app-server/git-executable";
import { isGitLaunchCircuitOpenError } from "../git-info/git-launch-circuit-breaker";
import { isBaseOnlyTransition, type PrStatusTransition } from "../pr-status/pr-transitions";
import { createFactoryAutopilotStorage } from "../storage/factory-admission-storage";
import { readFactoryOrigin } from "./factory-branch-evidence";
import { localDeliveryGit, readFactoryLocalBaseRef } from "./factory-local-delivery";
import type { FactoryLinkedThreadRef } from "./factory-linked-threads";
import { registeredFactoryProject } from "./factory-local-authority";
import { parseFactoryProjectPolicy } from "../settings/factory-project-policy";

const DEFAULT_BRANCH_CANDIDATES = [
  "refs/remotes/origin/HEAD",
  "refs/remotes/origin/main",
  "refs/remotes/origin/master",
  "refs/heads/main",
  "refs/heads/master",
] as const;

const POLICY_PATH = FACTORY_POLICY_PATH;
const MAX_REPO_WORKFLOW_FILES = 32;
const MAX_POLICY_BLOB_BYTES = 128 * 1024;
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);

function gitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return {
    ...env,
    LC_ALL: "C",
    LANGUAGE: "C",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
}

async function git(
  cwd: string,
  args: string[],
  maxBuffer = 65_536,
  trim = true,
  input?: string,
): Promise<string | undefined> {
  try {
    const result = await runGitCommand(cwd, args, {
      env: gitEnv(),
      timeout: 3_000,
      maxBuffer,
      ...(input !== undefined ? { input } : {}),
    });
    return trim ? result.stdout.trim() : result.stdout;
  } catch (error) {
    if (isGitLaunchCircuitOpenError(error)) throw error;
    return undefined;
  }
}

interface TreeBlobEntry {
  path: string;
  oid: string;
  size: number;
}

function parseTreeBlob(record: string): TreeBlobEntry | undefined {
  const tab = record.indexOf("\t");
  if (tab <= 0) return undefined;
  const [mode, type, oid, rawSize] = record.slice(0, tab).trim().split(/\s+/);
  if (!mode || !REGULAR_FILE_MODES.has(mode) || type !== "blob" || !oid || !isGitObjectId(oid)) return undefined;
  const size = Number(rawSize);
  if (!Number.isSafeInteger(size) || size < 0) return undefined;
  return { path: record.slice(tab + 1), oid: oid.toLowerCase(), size };
}

// The picker is advisory. Read only immediate children and stop the stream
// at its display limit. Resolve the actual selection separately by exact path.
async function listVerifyEnvironments(projectDir: string, oid: string): Promise<string[]> {
  const ids: string[] = [];
  let pending = "";
  const prefix = environmentDirectory + "/";
  await streamDeliveryGit(projectDir, ["ls-tree", "-l", "-z", oid, "--", prefix], chunk => {
    pending += chunk;
    let start = 0;
    for (;;) {
      const end = pending.indexOf("\0", start);
      if (end < 0) break;
      const entry = parseTreeBlob(pending.slice(start, end));
      start = end + 1;
      if (!entry || entry.size > MAX_POLICY_BLOB_BYTES || !entry.path.startsWith(prefix) || !entry.path.endsWith(".toml")) continue;
      const id = entry.path.slice(prefix.length, -5);
      if (isFactoryEnvironmentId(id)) ids.push(id);
      if (ids.length === 32) return false;
    }
    pending = pending.slice(start);
    return pending.length < 4096;
  });
  return ids;
}

async function readGitBlobsBatch(
  projectDir: string,
  entries: readonly TreeBlobEntry[],
): Promise<Map<string, string>> {
  const contents = new Map<string, string>();
  if (entries.length === 0) return contents;

  const uniqueOids = [...new Set(entries.map((entry) => entry.oid))];
  const maxBuffer = (uniqueOids.length * MAX_POLICY_BLOB_BYTES) + 65_536;
  const raw = await git(
    projectDir,
    ["cat-file", "--batch"],
    maxBuffer,
    false,
    `${uniqueOids.join("\n")}\n`,
  );

  let framingOk = false;
  if (raw !== undefined) {
    const buf = Buffer.from(raw, "utf8");
    let offset = 0;
    framingOk = true;
    for (const expectedOid of uniqueOids) {
      const nlIdx = buf.indexOf(0x0a, offset);
      if (nlIdx < 0) {
        framingOk = false;
        break;
      }
      const header = buf.subarray(offset, nlIdx).toString("utf8");
      const [oid, type, rawSize] = header.split(" ");
      const size = Number(rawSize);
      if (
        oid?.toLowerCase() !== expectedOid
        || type !== "blob"
        || !Number.isSafeInteger(size)
        || size < 0
      ) {
        framingOk = false;
        break;
      }
      const bodyStart = nlIdx + 1;
      const bodyEnd = bodyStart + size;
      if (bodyEnd >= buf.length || buf[bodyEnd] !== 0x0a) {
        framingOk = false;
        break;
      }
      contents.set(expectedOid, buf.subarray(bodyStart, bodyEnd).toString("utf8"));
      offset = bodyEnd + 1;
    }
  }

  if (!framingOk) {
    for (const oid of uniqueOids) {
      if (contents.has(oid)) continue;
      const single = await git(projectDir, ["cat-file", "blob", oid], MAX_POLICY_BLOB_BYTES + 4_096, false);
      if (single !== undefined) {
        contents.set(oid, single);
      }
    }
  }

  return contents;
}

export function effectiveFactoryPolicy(parsed: ParsedFactoryPolicy, local?: FactoryLocalProjectPolicy): ParsedFactoryPolicy {
  const source = parsed.policy.source;
  if (!local || /^0+$/.test(source.commitOid)) return parsed;
  if (source.found && source.rawMarkdown === undefined) {
    // Preserve the reader's fallback and warnings without mutating its cached policy.
    if (local.autopilotMode !== "off") return parsed;
    return { ...parsed, policy: { ...parsed.policy, autopilot: { ...parsed.policy.autopilot, mode: "off" } } };
  }
  const reparsed = parseFactoryPolicy(source.rawMarkdown, source, local);
  // The derived environment metadata belongs to this exact default-branch tip.
  reparsed.policy.verify = parsed.policy.verify;
  if (parsed.policy.repoWorkflows && parsed.policy.repoWorkflows.length > 0) {
    reparsed.policy.repoWorkflows = parsed.policy.repoWorkflows;
  }
  if (parsed.workflowWarnings && parsed.workflowWarnings.length > 0) {
    reparsed.warnings.push(...parsed.workflowWarnings);
    reparsed.workflowWarnings = [...parsed.workflowWarnings];
  }
  return reparsed;
}

export interface DefaultBranchPolicyReader {
  readDefaultBranchPolicy(projectDir: string, selection?: string | { remote: string }): Promise<ParsedFactoryPolicy>;
}

async function resolveFactoryPolicyRef(projectDir: string, ref: string) {
  if (!ref.startsWith("refs/heads/")) return undefined;
  const oid = await git(projectDir, ["rev-parse", "--verify", `${ref}^{commit}`]);
  return oid && isGitObjectId(oid) ? { ref, oid: oid.toLowerCase() } : undefined;
}

/**
 * Reads `.pwragent/FACTORY.md` (and optional `.pwragent/workflows/*.md`)
 * strictly from the repository's default branch tip commit via
 * `git show <oid>:.pwragent/FACTORY.md`. Never reads the working tree or a
 * pull request branch, so a PR cannot weaken its own policy.
 */
export function createGitDefaultBranchPolicyReader(): DefaultBranchPolicyReader {
  const cache = new Map<string, { oid: string; ref: string; result: ParsedFactoryPolicy }>();
  const inFlight = new Map<string, Promise<ParsedFactoryPolicy>>();

  async function readUncoalesced(projectDir: string, selection?: string | { remote: string }): Promise<ParsedFactoryPolicy> {
    const resolved = typeof selection === "string" ? await resolveFactoryPolicyRef(projectDir, selection)
      : await resolveDefaultBranchTip(projectDir, selection?.remote);
    if (!resolved) {
      return {
        policy: defaultFactoryPolicy({
          ref: selection && typeof selection !== "string" ? `refs/remotes/${selection.remote}/HEAD` : "refs/remotes/origin/main",
          commitOid: "0000000000000000000000000000000000000000",
          found: false,
        }),
        warnings: [],
      };
    }
    const cached = cache.get(projectDir);
    if (cached && cached.oid === resolved.oid && cached.ref === resolved.ref) {
      return cached.result;
    }
    const listed = await git(
      projectDir,
      [
        "ls-tree",
        "-l",
        "-z",
        resolved.oid,
        "--",
        POLICY_PATH,
        FACTORY_WORKFLOWS_DIR + "/",
        environmentDirectory,
      ],
      65_536,
      false,
    );
    if (listed === undefined) {
      throw new Error("Cannot verify the default branch Factory policy.");
    }
    const records = listed.split("\0");
    const directories = records.filter(row => row.startsWith("040000 tree ")).map(row => row.slice(row.indexOf("\t") + 1));
    let blobs = records.map(parseTreeBlob).filter(entry => entry !== undefined);
    const policyEntry = blobs.find(entry => entry.path === POLICY_PATH);
    // Keep recursive workflow discovery for repositories with subdirectories,
    // without recursing into environment assets in the policy listing.
    if (directories.some(dir => dir.startsWith(FACTORY_WORKFLOWS_DIR + "/"))) {
      const workflows = await git(projectDir, ["ls-tree", "-r", "-l", "-z", resolved.oid, "--", FACTORY_WORKFLOWS_DIR], 65_536, false);
      if (workflows === undefined) throw new Error("Cannot verify the default branch Factory workflows.");
      blobs = workflows.split("\0").map(parseTreeBlob).filter(entry => entry !== undefined);
    }
    const workflowEntries = blobs
      .filter((entry) => entry.path.startsWith(`${FACTORY_WORKFLOWS_DIR}/`) && entry.path.toLowerCase().endsWith(".md"))
      .sort((a, b) => a.path.localeCompare(b.path))
      .slice(0, MAX_REPO_WORKFLOW_FILES);

    const readableEntries: TreeBlobEntry[] = [];
    if (policyEntry && policyEntry.size <= MAX_POLICY_BLOB_BYTES) {
      readableEntries.push(policyEntry);
    }
    for (const entry of workflowEntries) {
      if (entry.size <= MAX_POLICY_BLOB_BYTES) {
        readableEntries.push(entry);
      }
    }
    const blobsByOid = await readGitBlobsBatch(projectDir, readableEntries);

    let result: ParsedFactoryPolicy;
    if (!policyEntry) {
      result = {
        policy: defaultFactoryPolicy({
          ref: resolved.ref,
          commitOid: resolved.oid,
          found: false,
        }),
        warnings: [],
      };
    } else if (policyEntry.size > MAX_POLICY_BLOB_BYTES) {
      result = {
        policy: defaultFactoryPolicy({
          ref: resolved.ref,
          commitOid: resolved.oid,
          found: true,
        }),
        warnings: [`${POLICY_PATH} exceeds 128 KiB; falling back to observe defaults.`],
      };
    } else {
      const rawMarkdown = blobsByOid.get(policyEntry.oid);
      if (rawMarkdown === undefined) {
        throw new Error("Cannot verify the default branch Factory policy.");
      }
      result = parseFactoryPolicy(rawMarkdown, {
        ref: resolved.ref,
        commitOid: resolved.oid,
        found: true,
      });
    }

    if (workflowEntries.length > 0) {
      const repoWorkflows: FactoryRepoWorkflowDocument[] = [];
      const workflowWarnings: string[] = [];
      for (const workflowEntry of workflowEntries) {
        if (workflowEntry.size > MAX_POLICY_BLOB_BYTES) {
          workflowWarnings.push(`${workflowEntry.path} exceeds 128 KiB; skipping workflow document.`);
          continue;
        }
        const rawWorkflow = blobsByOid.get(workflowEntry.oid);
        if (rawWorkflow === undefined) {
          workflowWarnings.push(`Could not read ${workflowEntry.path} from default branch.`);
          continue;
        }
        const parsedWorkflow = parseFactoryWorkflowMarkdown(workflowEntry.path, rawWorkflow);
        workflowWarnings.push(...parsedWorkflow.warnings);
        if (parsedWorkflow.workflow) {
          repoWorkflows.push(parsedWorkflow.workflow);
        }
      }
      if (repoWorkflows.length > 0) {
        result.policy.repoWorkflows = repoWorkflows;
      }
      if (workflowWarnings.length > 0) {
        result.workflowWarnings = workflowWarnings;
        result.warnings.push(...workflowWarnings);
      }
    }

    const verify = result.policy.verify;
    if (verify.environment) {
      const definition = await readVerifyEnvironment(projectDir, resolved.oid, verify.environment);
      if ("error" in definition) verify.environmentError = definition.error;
      else verify.environmentName = definition.name;
    }
    // A failed picker must neither discard policy nor mask an explicit
    // selection error. Skip the cache so a later refresh can recover.
    try {
      verify.availableEnvironments = directories.includes(environmentDirectory)
        ? await listVerifyEnvironments(projectDir, resolved.oid) : [];
    } catch {
      verify.environmentListingFailed = true;
      return result;
    }
    cache.set(projectDir, { oid: resolved.oid, ref: resolved.ref, result });
    return result;
  }

  return {
    readDefaultBranchPolicy(projectDir: string, selection?: string | { remote: string }): Promise<ParsedFactoryPolicy> {
      const key = selection ? `${projectDir}\0${typeof selection === "string" ? selection : `remote:${selection.remote}`}` : projectDir;
      const pending = inFlight.get(key);
      if (pending) return pending;
      const promise = readUncoalesced(projectDir, selection).finally(() => {
        if (inFlight.get(key) === promise) inFlight.delete(key);
      });
      inFlight.set(key, promise);
      return promise;
    },
  };
}

async function resolveDefaultBranchTip(projectDir: string, remote?: string): Promise<{ ref: string; oid: string } | undefined> {
  const remotePrefix = `refs/remotes/${remote ?? "origin"}/`;
  const remoteHead = `${remotePrefix}HEAD`;
  // A remote added with `git remote add` before Git 2.48 has no HEAD ref, so
  // fall back to its main or master tracking branch as for origin.
  const candidates = remote ? [remoteHead, `${remotePrefix}main`, `${remotePrefix}master`] : DEFAULT_BRANCH_CANDIDATES;
  // Resolve all candidate refs (including `refs/remotes/origin/HEAD` symref target & commit OID)
  // in a single Git subprocess instead of up to 6 sequential spawns.
  const output = await git(projectDir, [
    "for-each-ref",
    "--format=%(refname)\t%(symref)\t%(objecttype)\t%(objectname)\t%(*objecttype)\t%(*objectname)",
    ...candidates,
  ]);
  if (!output) return undefined;

  const byRef = new Map<string, { symref: string; commitOid?: string }>();
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const [refname = "", symref = "", objectType = "", objectName = "", peeledType = "", peeledName = ""] = line.split("\t");
    if (!refname) continue;
    const rawOid = objectType === "commit" ? objectName : peeledType === "commit" ? peeledName : "";
    const commitOid = rawOid && isGitObjectId(rawOid) ? rawOid.toLowerCase() : undefined;
    byRef.set(refname, { symref, commitOid });
  }

  for (const candidate of candidates) {
    const entry = byRef.get(candidate);
    if (!entry) continue;
    if (candidate === remoteHead) {
      if (!entry.symref.startsWith(remotePrefix)) continue;
      if (entry.commitOid) return { ref: entry.symref, oid: entry.commitOid };
      const targetOid = await git(projectDir, ["rev-parse", "--verify", "--quiet", `${entry.symref}^{commit}`]);
      if (targetOid && isGitObjectId(targetOid)) {
        return { ref: entry.symref, oid: targetOid.toLowerCase() };
      }
      continue;
    }
    if (entry.commitOid) {
      return { ref: candidate, oid: entry.commitOid };
    }
  }
  if (remote) return undefined;
  const localRef = await readFactoryLocalBaseRef(localDeliveryGit, projectDir).catch(() => undefined);
  const oid = localRef && await git(projectDir, ["rev-parse", "--verify", `${localRef}^{commit}`]);
  if (localRef && oid && isGitObjectId(oid)) return { ref: localRef, oid: oid.toLowerCase() };
  return undefined;
}

export interface FactoryAutopilotGuardLookup {
  projectKey: string;
  repository?: string;
  prUrl?: string;
  threadId?: string;
}

export interface FactoryAutopilotRuntimeOptions {
  store?: FactoryAutopilotStore;
  leaseHeld(): boolean;
  profileOwner?: Pick<import("@pwragent/owner-core/factory-profile-owner").FactoryProfileOwner, "status" | "require" | "takeOver">;
  resolveProjectDir?: (projectKey: string) => Promise<string | undefined>;
  resolveProjectRepository?: (projectKey: string) => Promise<string | undefined>;
  /**
   * Where the project delivers: the local branch Local delivery lands into, a
   * GitHub remote other than origin, or undefined for origin's default branch.
   */
  resolvePolicySelection?: (projectKey: string) => Promise<string | { remote: string } | undefined>;
  policyReader?: DefaultBranchPolicyReader;
  requireExactHeadReview?: () => boolean;
  /** Whether several machines share the project, which isolates external work. */
  isSharedProject?: (projectKey: string) => Promise<boolean>;
  readLocalPolicy?: (projectKey: string) => FactoryLocalProjectPolicy | undefined;
  updateLocalPolicy?: (projectKey: string, patch: FactoryLocalProjectPolicy) => Promise<void>;
  setProjectTracking?: (projectKey: string, tracked: boolean) => Promise<void>;
  readGuards?: (
    lookup: FactoryAutopilotGuardLookup,
  ) => Promise<Partial<Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">>>
    | Partial<Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">>;
  readGuardsBatch?: (
    lookups: readonly FactoryAutopilotGuardLookup[],
  ) => Promise<Array<Partial<Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">>>>
    | Array<Partial<Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">>>;
  resolveLinkedThreads?: (
    repository: string | undefined,
    prUrls: readonly (string | undefined)[],
  ) => Promise<Record<string, FactoryLinkedThreadInfo>> | Record<string, FactoryLinkedThreadInfo>;
  resolveLinkedThreadRefs?: (prUrls: readonly (string | undefined)[]) => ReadonlyMap<string, FactoryLinkedThreadRef>;
  /** The owner's one cost reading, which the launch ledger's caps share. */
  readCost?: (projectKey: string, now: number, days?: number) => FactoryDayCost;
  /** A thread's lifetime list price. For display only. */
  readThreadEstimateUsd?: (thread: FactoryCostThread) => number;
  /** The amount in Project setup and this machine's fleet share, from the settings as they are now. */
  readSpendingAuthority?: (projectKey: string, repositoryKey?: string) => { setupUsd?: number; fleetUsd?: number };
  /** The repository a fleet share is keyed by. Undefined when the project is not in a fleet. */
  resolveFleetRepositoryKey?: (projectKey: string) => Promise<string | undefined>;
  snoozeThread?: (params: { threadRef: string; snoozedUntil: number | null }) => Promise<void>;
  closePrAndSettle?: (params: {
    projectKey: string;
    repository: string;
    prNumber: number;
    prUrl: string;
    settleThread: boolean;
    linkedThread?: FactoryLinkedThreadRef;
  }) => Promise<{ closed: boolean; settled: boolean; settleRefusal?: string }>;
  dispatchThreadMessage?: (params: {
    threadRef: string;
    message?: string;
    reviewTiming: FactoryWalkthroughReviewTiming;
  }) => Promise<{ messageStatus?: string; reviewStatus?: string }>;
  squashMergePr?: (params: {
    run?: FactoryRun;
    projectKey: string;
    repository: string;
    prNumber: number;
    prUrl: string;
    headOid?: string;
  }) => Promise<{ merged: boolean; summary: string }>;
  onClientMergeCandidate?: (
    run: FactoryRun,
    prState: {
      lifecycle?: "open" | "closed" | "merged";
      draft?: boolean;
      headOid?: string;
      checksState?: "passed" | "failed" | "pending" | "absent" | "conflict";
      mergeableState?: FactoryPrMergeableState;
    },
  ) => Promise<void>;
  refreshPrDetails?: (params: {
    projectKey: string;
    run?: FactoryRun;
    repository: string;
    prNumber: number;
    prUrl: string;
  }) => Promise<void>;
  onTransition?: (result: FactoryAutopilotTransitionResult) => void | Promise<void>;
  onRunsPruned?: (projectKey: string, prunedRuns: readonly FactoryRun[]) => void | Promise<void>;
  onProjectUntracked?: (projectKey: string, prunedRuns: readonly FactoryRun[]) => void | Promise<void>;
  onError?: (message: string, details?: Record<string, unknown>) => void;
  now?: () => number;
}

export interface FactoryAutopilotRuntime {
  command(rawRequest: unknown): Promise<unknown>;
  syncInventory(input: Extract<FactoryAutopilotCommand, { action: "sync_inventory" }>, active?: () => boolean, applied?: () => void): Promise<void>;
  observePrStatusTransition(event: PrStatusTransition): void;
  readPolicy(projectKey: string): Promise<ParsedFactoryPolicy>;
  /** Today's cost against the limit in force, as the title bar and every cap read it. It changes nothing. */
  readBudget(projectKey: string): Promise<FactoryDayBudget>;
  /** The same budget from the newest policy already read, or undefined before the first read. It never waits for Git. */
  currentBudget(projectKey: string): FactoryDayBudget | undefined;
  engine: FactoryAutopilotEngine;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Factory Autopilot request.");
  }
  return value as Record<string, unknown>;
}

function requireText(value: unknown, field: string, maxLen = 512): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLen) {
    throw new Error(`Invalid Factory Autopilot ${field}.`);
  }
  return value.trim();
}

function optionalText(value: unknown, maxLen = 512): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : undefined;
}

function optionalOid(value: unknown): string | undefined {
  const raw = optionalText(value, 64)?.toLowerCase();
  return raw && isGitObjectId(raw) ? raw : undefined;
}

function parseSyncPrInput(raw: unknown): FactoryAutopilotSyncPrInput {
  const item = asRecord(raw);
  const prNumber = item.prNumber;
  if (typeof prNumber !== "number" || !Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error("Invalid pull request number.");
  }
  const title = optionalText(item.title, 512) ?? `Pull request #${prNumber}`;
  const url = requireText(item.url, "url", 1024);
  const lifecycle = item.lifecycle === "open" || item.lifecycle === "closed" || item.lifecycle === "merged"
    ? item.lifecycle : undefined;
  const mergeableState = item.mergeableState === "mergeable" || item.mergeableState === "conflicting"
    || item.mergeableState === "dirty" || item.mergeableState === "blocked"
    || item.mergeableState === "clean" || item.mergeableState === "unknown"
    ? item.mergeableState : undefined;
  const checksState = item.checksState === "passed" || item.checksState === "failed"
    || item.checksState === "pending" || item.checksState === "absent" || item.checksState === "conflict"
    ? item.checksState : undefined;
  const reviewDecision = item.reviewDecision === "approved" || item.reviewDecision === "changes_requested"
    || item.reviewDecision === "review_required"
    ? item.reviewDecision : undefined;
  const changedFiles = Array.isArray(item.changedFiles)
    ? item.changedFiles.filter((file): file is string => typeof file === "string" && file.length <= 512).slice(0, 500)
    : undefined;
  const author = optionalText(item.author, 100);
  return {
    prNumber,
    title,
    url,
    headOid: optionalOid(item.headOid),
    baseOid: optionalOid(item.baseOid),
    mergeCommitOid: optionalOid(item.mergeCommitOid),
    filesIncomplete: item.filesIncomplete === true || (Array.isArray(item.changedFiles) && changedFiles?.length !== item.changedFiles.length),
    draft: typeof item.draft === "boolean" ? item.draft : undefined,
    firstParty: typeof item.firstParty === "boolean" ? item.firstParty : undefined,
    lifecycle,
    mergeableState,
    changedFiles,
    checksState,
    reviewDecision,
    ...(author ? { author } : {}),
    ...(typeof item.isBot === "boolean" ? { isBot: item.isBot } : {}),
    ...(typeof item.hasLinkedThread === "boolean" ? { hasLinkedThread: item.hasLinkedThread } : {}),
  };
}

function parseCommand(rawRequest: unknown): FactoryProjectAutopilotCommand {
  const input = asRecord(rawRequest);
  const action = requireText(input.action, "action", 64);
  const projectKey = requireText(input.projectKey, "projectKey", 4096);
  if (!isFactoryProjectKey(projectKey)) {
    throw new Error("Select a registered Factory project.");
  }
  switch (action) {
    case "update_local_policy":
      return { action, projectKey, patch: parseFactoryProjectPolicy(input.patch) };
    case "set_project_tracking":
      if (typeof input.tracked !== "boolean") throw new Error("Expected a tracking preference.");
      return { action, projectKey, tracked: input.tracked };
    case "snapshot":
      return { action: "snapshot", projectKey, repository: optionalText(input.repository, 256) };
    case "sync_inventory": {
      const repository = requireText(input.repository, "repository", 256);
      const repositoryId = requireText(input.repositoryId, "repositoryId", 256);
      if (!Array.isArray(input.pullRequests) || input.pullRequests.length > 200) {
        throw new Error("Invalid pull request inventory.");
      }
      const viewerLogin = optionalText(input.viewerLogin, 100);
      const outOfScopePrNumbers = Array.isArray(input.outOfScopePrNumbers)
        ? [...new Set(input.outOfScopePrNumbers.filter((n): n is number =>
          typeof n === "number" && Number.isSafeInteger(n) && n > 0))].slice(0, 200)
        : undefined;
      return {
        action: "sync_inventory",
        projectKey,
        repository,
        repositoryId,
        pullRequests: input.pullRequests.map(parseSyncPrInput),
        ...(viewerLogin ? { viewerLogin } : {}),
        ...(outOfScopePrNumbers && outOfScopePrNumbers.length > 0 ? { outOfScopePrNumbers } : {}),
      };
    }
    case "attach_pr": {
      const repository = requireText(input.repository, "repository", 256);
      const repositoryId = requireText(input.repositoryId, "repositoryId", 256);
      const pr = parseSyncPrInput(input);
      if (input.imported !== undefined && typeof input.imported !== "boolean") throw new Error("Invalid import flag.");
      // An explicit import names a PR in this repository; the URL is never trusted on its own.
      if (input.imported === true
        && pr.url.toLowerCase() !== `https://github.com/${repository}/pull/${pr.prNumber}`.toLowerCase()) {
        throw new Error("That pull request is not in this project's repository.");
      }
      return {
        action: "attach_pr", projectKey, repository, repositoryId, ...pr,
        ...(input.imported === true ? { imported: true } : {}),
      };
    }
    case "pause":
      return {
        action: "pause",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
        reason: optionalText(input.reason, 512),
      };
    case "resume":
      return { action: "resume", projectKey, runId: requireText(input.runId, "runId", 128) };
    case "take_over":
      return {
        action: "take_over",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
        actor: optionalText(input.actor, 128),
      };
    case "record_human_approval": {
      const commitOid = optionalOid(input.commitOid);
      if (!commitOid) throw new Error("Approval requires a valid commit SHA.");
      return {
        action: "record_human_approval",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
        actor: requireText(input.actor, "actor", 128),
        commitOid,
        directedRun: typeof input.directedRun === "boolean" ? input.directedRun : undefined,
      };
    }
    case "record_observe_outcome": {
      if (typeof input.agreed !== "boolean") {
        throw new Error("Observe outcome requires an agreed boolean.");
      }
      return {
        action: "record_observe_outcome",
        projectKey,
        entryId: requireText(input.entryId, "entryId", 128),
        personAction: requireText(input.personAction, "personAction", 256),
        agreed: input.agreed,
        reverted: typeof input.reverted === "boolean" ? input.reverted : undefined,
      };
    }
    case "review_completed": {
      const headOid = optionalOid(input.headOid);
      if (!headOid) throw new Error("Review completion requires a valid head SHA.");
      if (!Array.isArray(input.findings) || input.findings.length > 200) {
        throw new Error("Invalid review findings list.");
      }
      const findings = input.findings.map((rawFinding) => {
        const finding = asRecord(rawFinding);
        const severity: "blocker" | "important" | "nit" = finding.severity === "blocker"
          || finding.severity === "important"
          || finding.severity === "nit"
          ? finding.severity
          : "important";
        return {
          key: optionalText(finding.key, 256),
          path: optionalText(finding.path, 512),
          line: typeof finding.line === "number" && Number.isInteger(finding.line) && finding.line >= 0 ? finding.line : undefined,
          severity,
          summary: requireText(finding.summary, "finding summary", 512),
        };
      });
      return {
        action: "review_completed",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
        headOid,
        reviewId: requireText(input.reviewId, "reviewId", 128),
        findings,
        threadRef: optionalText(input.threadRef, 1024),
        spendUsd: typeof input.spendUsd === "number" && Number.isFinite(input.spendUsd) && input.spendUsd >= 0 ? input.spendUsd : undefined,
      };
    }
    case "steward_pushed": {
      const headOid = optionalOid(input.headOid);
      if (!headOid) throw new Error("Steward push requires a valid head SHA.");
      return {
        action: "steward_pushed",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
        previousHeadOid: optionalOid(input.previousHeadOid),
        headOid,
        summary: requireText(input.summary, "summary", 512),
        undoNote: optionalText(input.undoNote, 512),
        threadRef: optionalText(input.threadRef, 1024),
        spendUsd: typeof input.spendUsd === "number" && Number.isFinite(input.spendUsd) && input.spendUsd >= 0 ? input.spendUsd : undefined,
      };
    }
    case "observe_review_comments": {
      const headOid = optionalOid(input.headOid);
      if (!headOid) throw new Error("Review comments require a valid head SHA.");
      if (!Array.isArray(input.comments) || input.comments.length > 100) {
        throw new Error("Invalid review comments list.");
      }
      const comments: FactoryReviewComment[] = input.comments.map((rawComment) => {
        const comment = asRecord(rawComment);
        return {
          id: requireText(comment.id, "comment id", 128),
          author: requireText(comment.author, "comment author", 128),
          authorKind: comment.authorKind === "bot" ? "bot" : "human",
          body: requireText(comment.body, "comment body", 2048),
          path: optionalText(comment.path, 512),
          line: typeof comment.line === "number" && Number.isInteger(comment.line) && comment.line >= 0 ? comment.line : undefined,
          commitOid: optionalOid(comment.commitOid),
          url: optionalText(comment.url, 1024),
          createdAt: typeof comment.createdAt === "number" && Number.isFinite(comment.createdAt) ? comment.createdAt : Date.now(),
        };
      });
      return {
        action: "observe_review_comments",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
        headOid,
        comments,
      };
    }
    case "assess_risk": {
      const commitOid = optionalOid(input.commitOid);
      if (!commitOid) throw new Error("Risk assessment requires a valid commit SHA.");
      const band = input.band === "low" || input.band === "medium" || input.band === "high"
        ? input.band
        : undefined;
      const changedFiles = input.changedFiles;
      if (changedFiles !== undefined && (!Array.isArray(changedFiles) || changedFiles.length > 500
        || !changedFiles.every((file) => typeof file === "string" && file.length > 0 && file.length <= 512))) {
        throw new Error("Risk assessment requires complete changed files within the supported limits.");
      }
      const sensitiveMatches = Array.isArray(input.sensitiveMatches)
        ? input.sensitiveMatches.flatMap((raw) => {
          const item = asRecord(raw);
          const path = optionalText(item.path, 512);
          const kind = optionalText(item.kind, 64);
          return path && kind ? [{ path, kind }] : [];
        }).slice(0, 100)
        : undefined;
      return {
        action: "assess_risk",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
        commitOid,
        changedFiles,
        filesIncomplete: input.filesIncomplete === true,
        band,
        score: typeof input.score === "number" && Number.isFinite(input.score) ? input.score : undefined,
        jevMissing: typeof input.jevMissing === "boolean" ? input.jevMissing : undefined,
        sensitiveMatches,
      };
    }
    case "ingest_intake": {
      const repository = requireText(input.repository, "repository", 256);
      const parseStringArray = (val: unknown) =>
        Array.isArray(val) ? val.filter((v): v is string => typeof v === "string" && v.length <= 128).slice(0, 50) : [];
      const linearIssues = Array.isArray(input.linearIssues)
        ? input.linearIssues.slice(0, 100).map((raw) => {
          const item = asRecord(raw);
          return {
            id: requireText(item.id, "linear issue id", 128),
            referenceLabel: requireText(item.referenceLabel, "referenceLabel", 64),
            title: requireText(item.title, "title", 512),
            body: typeof item.body === "string" ? item.body.slice(0, 8192) : "",
            labels: parseStringArray(item.labels),
            teamKey: optionalText(item.teamKey, 64),
            url: optionalText(item.url, 1024),
          };
        })
        : undefined;
      const githubIssues = Array.isArray(input.githubIssues)
        ? input.githubIssues.slice(0, 100).map((raw) => {
          const item = asRecord(raw);
          const number = item.number;
          if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) {
            throw new Error("Invalid GitHub issue number.");
          }
          return {
            id: requireText(item.id, "github issue id", 128),
            referenceLabel: requireText(item.referenceLabel, "referenceLabel", 64),
            title: requireText(item.title, "title", 512),
            body: typeof item.body === "string" ? item.body.slice(0, 8192) : "",
            labels: parseStringArray(item.labels),
            repositoryId: requireText(item.repositoryId, "repositoryId", 256),
            number,
            url: optionalText(item.url, 1024),
          };
        })
        : undefined;
      const redMainRuns = Array.isArray(input.redMainRuns)
        ? input.redMainRuns.slice(0, 50).map((raw) => {
          const item = asRecord(raw);
          return {
            repository: optionalText(item.repository, 256) ?? repository,
            workflowName: requireText(item.workflowName, "workflowName", 256),
            runId: requireText(item.runId, "runId", 128),
            title: optionalText(item.title, 512),
            url: optionalText(item.url, 1024),
          };
        })
        : undefined;
      return { action: "ingest_intake", projectKey, repository, linearIssues, githubIssues, redMainRuns };
    }
    case "triage_completed": {
      const rawRes = asRecord(input.result);
      const route = rawRes.route === "agent-ready" || rawRes.route === "needs-human" || rawRes.route === "unclear" || rawRes.route === "duplicate"
        ? rawRes.route : "unclear";
      const rawRoute = rawRes.rawRoute === "agent-ready" || rawRes.rawRoute === "needs-human" || rawRes.rawRoute === "unclear" || rawRes.rawRoute === "duplicate"
        ? rawRes.rawRoute : route;
      const kind = rawRes.kind === "question" || rawRes.kind === "bug" || rawRes.kind === "feature" || rawRes.kind === "chore"
        ? rawRes.kind : "bug";
      const sensitive = rawRes.sensitive === "auth" || rawRes.sensitive === "permissions" || rawRes.sensitive === "payments"
        || rawRes.sensitive === "pii" || rawRes.sensitive === "migration" || rawRes.sensitive === "infra" || rawRes.sensitive === "secrets"
        ? rawRes.sensitive : "none";
      return {
        action: "triage_completed",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
        result: {
          route,
          rawRoute,
          kind,
          sensitive,
          specNeeded: typeof rawRes.specNeeded === "number" && Number.isFinite(rawRes.specNeeded) ? rawRes.specNeeded : 0.5,
          duplicateOf: optionalText(rawRes.duplicateOf, 128) ?? "none",
          answerOnly: typeof rawRes.answerOnly === "number" && Number.isFinite(rawRes.answerOnly) ? rawRes.answerOnly : undefined,
          overriddenBySensitive: Boolean(rawRes.overriddenBySensitive),
          probabilities: rawRes.probabilities && typeof rawRes.probabilities === "object" && !Array.isArray(rawRes.probabilities)
            ? rawRes.probabilities as Record<string, Record<string, number>>
            : {},
          candidates: Array.isArray(rawRes.candidates)
            ? rawRes.candidates.filter((c): c is string => typeof c === "string").slice(0, 20)
            : [],
          triagedAt: typeof rawRes.triagedAt === "number" ? rawRes.triagedAt : Date.now(),
          labelWritten: optionalText(rawRes.labelWritten, 64),
        },
      };
    }
    case "spec_drafted":
      return {
        action: "spec_drafted",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
        specPrUrl: optionalText(input.specPrUrl, 1024),
        openQuestions: typeof input.openQuestions === "number" && Number.isInteger(input.openQuestions) && input.openQuestions >= 0
          ? input.openQuestions
          : undefined,
        threadRef: optionalText(input.threadRef, 1024),
      };
    case "spec_approved":
      return {
        action: "spec_approved",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
        actor: requireText(input.actor, "actor", 128),
      };
    case "verifier_completed": {
      const headOid = optionalOid(input.headOid);
      if (!headOid) throw new Error("Verifier completion requires a valid head SHA.");
      if (typeof input.passed !== "boolean") throw new Error("Verifier completion requires a passed boolean.");
      const artifacts = Array.isArray(input.artifacts)
        ? input.artifacts.slice(0, 50).map((raw) => {
          const item = asRecord(raw);
          const kind: "command" | "screenshot" | "video" | "log" = item.kind === "screenshot"
            || item.kind === "video" || item.kind === "log"
            ? item.kind
            : "command";
          return {
            kind,
            label: requireText(item.label, "artifact label", 256),
            reference: optionalText(item.reference, 1024),
          };
        })
        : [];
      return {
        action: "verifier_completed",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
        headOid,
        passed: input.passed,
        artifacts,
        detail: requireText(input.detail, "detail", 1024),
        threadRef: optionalText(input.threadRef, 1024),
        spendUsd: typeof input.spendUsd === "number" && Number.isFinite(input.spendUsd) && input.spendUsd >= 0 ? input.spendUsd : undefined,
      };
    }
    case "post_merge_completed":
      return {
        action: "post_merge_completed",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
        mergeCommitOid: optionalOid(input.mergeCommitOid),
        requesterNotified: typeof input.requesterNotified === "boolean" ? input.requesterNotified : undefined,
        requesterNotice: optionalText(input.requesterNotice, 1024),
        changelogAppended: typeof input.changelogAppended === "boolean" ? input.changelogAppended : undefined,
        changelogEntry: optionalText(input.changelogEntry, 512),
      };
    case "main_revert_detected": {
      const revertCommitOid = optionalOid(input.revertCommitOid);
      if (!revertCommitOid) throw new Error("Revert detection requires a valid commit SHA.");
      return {
        action: "main_revert_detected",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
        revertCommitOid,
        revertSubject: requireText(input.revertSubject, "revertSubject", 512),
        revertBody: optionalText(input.revertBody, 4096),
        evalCaseId: optionalText(input.evalCaseId, 128),
        evalCohortPath: optionalText(input.evalCohortPath, 1024),
      };
    }
    case "snooze_run": {
      const snoozedUntil = input.snoozedUntil === null
        ? null
        : (typeof input.snoozedUntil === "number" && Number.isFinite(input.snoozedUntil) && input.snoozedUntil > 0
          ? input.snoozedUntil
          : (() => { throw new Error("snoozedUntil must be a positive timestamp or null."); })());
      return {
        action: "snooze_run",
        projectKey,
        runId: optionalText(input.runId, 128),
        prNumber: typeof input.prNumber === "number" && Number.isInteger(input.prNumber) && input.prNumber > 0
          ? input.prNumber
          : undefined,
        prUrl: optionalText(input.prUrl, 1024),
        threadRef: optionalText(input.threadRef, 1024),
        snoozedUntil,
      };
    }
    case "close_pr_and_settle": {
      if (typeof input.prNumber !== "number" || !Number.isInteger(input.prNumber) || input.prNumber <= 0) {
        throw new Error("prNumber must be a positive integer.");
      }
      return {
        action: "close_pr_and_settle",
        projectKey,
        runId: optionalText(input.runId, 128),
        prNumber: input.prNumber,
        prUrl: requireText(input.prUrl, "prUrl", 1024),
        settleThread: input.settleThread === true,
      };
    }
    case "dispatch_thread_message": {
      const timing = input.reviewTiming === "before_message" || input.reviewTiming === "after_message"
        ? input.reviewTiming
        : "none";
      return {
        action: "dispatch_thread_message",
        projectKey,
        runId: optionalText(input.runId, 128),
        prNumber: typeof input.prNumber === "number" && Number.isInteger(input.prNumber) && input.prNumber > 0
          ? input.prNumber
          : undefined,
        threadRef: requireText(input.threadRef, "threadRef", 1024),
        message: optionalText(input.message, 8192),
        reviewTiming: timing,
      };
    }
    case "squash_merge_pr": {
      if (typeof input.prNumber !== "number" || !Number.isInteger(input.prNumber) || input.prNumber <= 0) {
        throw new Error("prNumber must be a positive integer.");
      }
      return {
        action: "squash_merge_pr",
        projectKey,
        runId: optionalText(input.runId, 128),
        prNumber: input.prNumber,
        prUrl: requireText(input.prUrl, "prUrl", 1024),
        headOid: optionalOid(input.headOid),
      };
    }
    case "queue_client_auto_merge": {
      if (typeof input.prNumber !== "number" || !Number.isInteger(input.prNumber) || input.prNumber <= 0) {
        throw new Error("prNumber must be a positive integer.");
      }
      const headOid = optionalOid(input.headOid);
      if (!headOid) throw new Error("Client auto-merge requires a valid head commit SHA.");
      return {
        action: "queue_client_auto_merge",
        projectKey,
        runId: optionalText(input.runId, 128),
        prNumber: input.prNumber,
        prUrl: requireText(input.prUrl, "prUrl", 1024),
        headOid,
      };
    }
    case "cancel_client_auto_merge":
      return {
        action: "cancel_client_auto_merge",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
      };
    case "review_triage_completed": {
      const headOid = optionalOid(input.headOid);
      if (!headOid) throw new Error("Review triage requires a valid head SHA.");
      const rawTriage = asRecord(input.triage);
      const triageHeadOid = optionalOid(rawTriage.headOid) ?? headOid;
      const scope = rawTriage.scope === "delta" || rawTriage.scope === "full_fallback" || rawTriage.scope === "first_review"
        ? rawTriage.scope
        : "first_review";
      const rawClaims = asRecord(rawTriage.claims);
      const rawTier1 = asRecord(rawTriage.tier1);
      const rawTier2 = asRecord(rawTriage.tier2);
      const rawBatches = Array.isArray(rawTriage.batches) ? rawTriage.batches.slice(0, 32) : [];
      const batches: FactoryReviewTriageBatch[] = rawBatches.map((rawBatch) => {
        const b = asRecord(rawBatch);
        const category: FactoryReviewHunkCategory =
          typeof b.category === "string" && (FACTORY_REVIEW_HUNK_CATEGORIES as readonly string[]).includes(b.category)
            ? b.category as FactoryReviewHunkCategory
            : "logic";
        const route = b.route === "agent" || b.route === "clear" || b.route === "human" || b.route === "skip"
          ? b.route
          : "clear";
        const clampOptUnit = (value: unknown): number | undefined =>
          typeof value === "number" && Number.isFinite(value)
            ? Math.max(0, Math.min(1, value))
            : undefined;
        const concernScore = clampOptUnit(b.concernScore);
        const driftScore = clampOptUnit(b.driftScore);
        const riskScore = clampOptUnit(b.riskScore);
        return {
          category,
          hunks: typeof b.hunks === "number" && Number.isFinite(b.hunks) ? Math.max(0, Math.floor(b.hunks)) : 0,
          files: Array.isArray(b.files) ? b.files.filter((f): f is string => typeof f === "string").slice(0, 100) : [],
          score: typeof b.score === "number" && Number.isFinite(b.score) ? Math.max(0, Math.min(1, b.score)) : null,
          ...(concernScore !== undefined ? { concernScore } : {}),
          ...(driftScore !== undefined ? { driftScore } : {}),
          ...(riskScore !== undefined ? { riskScore } : {}),
          note: optionalText(b.note, 512) ?? "",
          route,
          alwaysHumanMatches: Array.isArray(b.alwaysHumanMatches)
            ? b.alwaysHumanMatches.filter((f): f is string => typeof f === "string").slice(0, 100)
            : [],
        };
      });
      const rawFindings = Array.isArray(rawTriage.findings) ? rawTriage.findings.slice(0, 32) : [];
      const findings: FactoryReviewTriageFinding[] = rawFindings.map((rawFinding, index) => {
        const f = asRecord(rawFinding);
        const batchCategory: FactoryReviewHunkCategory =
          typeof f.batchCategory === "string" && (FACTORY_REVIEW_HUNK_CATEGORIES as readonly string[]).includes(f.batchCategory)
            ? f.batchCategory as FactoryReviewHunkCategory
            : "logic";
        const suggestedPatch = optionalText(f.suggestedPatch, 4_096);
        return {
          id: optionalText(f.id, 128) ?? `finding-${index + 1}`,
          batchCategory,
          severity: f.severity === "block" ? "block" : "comment",
          title: requireText(f.title, "finding title", 256),
          location: optionalText(f.location, 256) ?? "",
          body: optionalText(f.body, 2048) ?? "",
          ...(suggestedPatch ? { suggestedPatch } : {}),
          status: f.status === "running" ? "running" : "final",
          ...(optionalText(f.hostLabel, 128) ? { hostLabel: optionalText(f.hostLabel, 128) } : {}),
          ...(typeof f.remote === "boolean" ? { remote: f.remote } : {}),
        };
      });
      const rawCommits = Array.isArray(rawTriage.commitsTable)
        ? rawTriage.commitsTable.slice(-FACTORY_REVIEW_COMMIT_LEDGER_LIMIT)
        : [];
      const commitsTable = rawCommits.map((rawCommit) => {
        const c = asRecord(rawCommit);
        return {
          oid: optionalOid(c.oid) ?? triageHeadOid,
          message: optionalText(c.message, 200) ?? "",
          scope: c.scope === "delta" ? "delta" as const : "full" as const,
          tier1Usd: typeof c.tier1Usd === "number" && Number.isFinite(c.tier1Usd) ? Math.max(0, c.tier1Usd) : 0,
          tier2Usd: typeof c.tier2Usd === "number" && Number.isFinite(c.tier2Usd) ? Math.max(0, c.tier2Usd) : 0,
          verdict: optionalText(c.verdict, 64) ?? "cleared",
          isHead: Boolean(c.isHead),
          superseded: Boolean(c.superseded),
          reviewedAt: typeof c.reviewedAt === "number" && Number.isFinite(c.reviewedAt) ? c.reviewedAt : Date.now(),
        };
      });
      const triage: FactoryReviewTriageSnapshot = {
        headOid: triageHeadOid,
        ...(optionalOid(rawTriage.baseOid) ? { baseOid: optionalOid(rawTriage.baseOid) } : {}),
        ...(optionalOid(rawTriage.lastReviewedHeadOid) ? { lastReviewedHeadOid: optionalOid(rawTriage.lastReviewedHeadOid) } : {}),
        scope,
        commitCount: typeof rawTriage.commitCount === "number" && Number.isFinite(rawTriage.commitCount)
          ? Math.max(1, Math.floor(rawTriage.commitCount))
          : 1,
        unitMode: rawTriage.unitMode === "files" ? "files" : "hunks",
        totalUnits: typeof rawTriage.totalUnits === "number" && Number.isFinite(rawTriage.totalUnits)
          ? Math.max(0, Math.floor(rawTriage.totalUnits))
          : 0,
        threshold: typeof rawTriage.threshold === "number" && Number.isFinite(rawTriage.threshold)
          ? Math.max(0, Math.min(1, rawTriage.threshold))
          : 0.5,
        protectedPaths: Array.isArray(rawTriage.protectedPaths)
          ? rawTriage.protectedPaths.filter((p): p is string => typeof p === "string").slice(0, 100)
          : [],
        tier2SkippedClean: Boolean(rawTriage.tier2SkippedClean),
        claims: {
          intent: optionalText(rawClaims.intent, 512) ?? "",
          statedRisk: optionalText(rawClaims.statedRisk, 512) ?? "",
          touchedAreas: Array.isArray(rawClaims.touchedAreas)
            ? rawClaims.touchedAreas.filter((a): a is string => typeof a === "string").slice(0, 20)
            : [],
          ...(optionalText(rawClaims.breakingChanges, 512)
            ? { breakingChanges: optionalText(rawClaims.breakingChanges, 512) }
            : {}),
        },
        tier1: {
          provider: rawTier1.provider === "local_clef" || rawTier1.provider === "typesafe_jev" || rawTier1.provider === "openai_decisions"
            ? rawTier1.provider
            : "heuristic",
          modelLabel: optionalText(rawTier1.modelLabel, 64) ?? "Jev",
          calls: typeof rawTier1.calls === "number" && Number.isFinite(rawTier1.calls) ? Math.max(0, Math.floor(rawTier1.calls)) : 0,
          estimatedUsd: typeof rawTier1.estimatedUsd === "number" && Number.isFinite(rawTier1.estimatedUsd) ? Math.max(0, rawTier1.estimatedUsd) : 0,
          durationMs: typeof rawTier1.durationMs === "number" && Number.isFinite(rawTier1.durationMs) ? Math.max(0, Math.floor(rawTier1.durationMs)) : 0,
        },
        tier2: (() => {
          const rawPeer = rawTier2.runningOnPeer && typeof rawTier2.runningOnPeer === "object"
            ? asRecord(rawTier2.runningOnPeer)
            : undefined;
          const peerHostLabel = rawPeer ? optionalText(rawPeer.hostLabel, 128) : undefined;
          return {
            batchesDispatched: typeof rawTier2.batchesDispatched === "number" && Number.isFinite(rawTier2.batchesDispatched)
              ? Math.max(0, Math.floor(rawTier2.batchesDispatched))
              : 0,
            maxAgentBatches: typeof rawTier2.maxAgentBatches === "number" && Number.isFinite(rawTier2.maxAgentBatches)
              ? Math.max(1, Math.min(8, Math.floor(rawTier2.maxAgentBatches)))
              : 2,
            estimatedUsd: typeof rawTier2.estimatedUsd === "number" && Number.isFinite(rawTier2.estimatedUsd) ? Math.max(0, rawTier2.estimatedUsd) : 0,
            statusLabel: optionalText(rawTier2.statusLabel, 64) ?? "skipped",
            ...(peerHostLabel ? { runningOnPeer: { hostLabel: peerHostLabel, remote: Boolean(rawPeer?.remote) } } : {}),
          };
        })(),
        batches,
        findings,
        verdict:
          rawTriage.verdict === "clean"
          || rawTriage.verdict === "flags_cleared_by_agent"
          || rawTriage.verdict === "comment"
          || rawTriage.verdict === "request_changes"
          || rawTriage.verdict === "running"
          || rawTriage.verdict === "waiting_ci"
          || rawTriage.verdict === "offline"
          || rawTriage.verdict === "human_required"
          || rawTriage.verdict === "superseded"
            ? rawTriage.verdict
            : "comment",
        commitsTable,
        triagedAt: typeof rawTriage.triagedAt === "number" && Number.isFinite(rawTriage.triagedAt)
          ? rawTriage.triagedAt
          : Date.now(),
      };
      return {
        action: "review_triage_completed",
        projectKey,
        runId: requireText(input.runId, "runId", 128),
        headOid,
        triage,
      };
    }
    case "refresh_pr_details": {
      if (typeof input.prNumber !== "number" || !Number.isInteger(input.prNumber) || input.prNumber <= 0) {
        throw new Error("prNumber must be a positive integer.");
      }
      return {
        action: "refresh_pr_details",
        projectKey,
        runId: optionalText(input.runId, 128),
        prNumber: input.prNumber,
        prUrl: requireText(input.prUrl, "prUrl", 1024),
      };
    }
    default:
      throw new Error(`Unsupported Factory Autopilot action: ${action}`);
  }
}

function mapCheckState(state: string | undefined): "passed" | "failed" | "pending" | "absent" | "conflict" | undefined {
  switch (state) {
    case "passing":
    case "passed":
      return "passed";
    case "failing":
    case "failed":
      return "failed";
    case "pending":
    case "running":
      return "pending";
    default:
      return undefined;
  }
}

function mapReviewDecision(decision: string | undefined): "approved" | "changes_requested" | "review_required" | undefined {
  switch (decision) {
    case "approved":
      return "approved";
    case "changes_requested":
      return "changes_requested";
    case "review_required":
      return "review_required";
    default:
      return undefined;
  }
}

function mapMergeState(state: string | undefined): FactoryPrMergeableState | undefined {
  switch (state) {
    case "clean":
      return "clean";
    case "mergeable":
      return "mergeable";
    case "conflicting":
      return "conflicting";
    case "dirty":
      return "dirty";
    case "blocked":
      return "blocked";
    case "unknown":
      return "unknown";
    default:
      return undefined;
  }
}

export function createOwnerFactoryAutopilot(options: FactoryAutopilotRuntimeOptions): FactoryAutopilotRuntime {
  const store = options.store ?? createFactoryAutopilotStorage();
  const now = options.now ?? Date.now;
  // The newest policy read. The limits in settings are read again at each use, so a change applies at once.
  const policyReads = new Map<string, { read: number; policy: FactoryPolicy; repositoryKey?: string }>();
  const coldPolicyReads = new Map<string, Promise<ParsedFactoryPolicy>>();
  let policyReadCount = 0;
  function dailyLimits(projectKey: string, savedUsd = Infinity): FactoryDailyLimit[] {
    const known = policyReads.get(projectKey);
    const { setupUsd, fleetUsd } = options.readSpendingAuthority?.(projectKey, known?.repositoryKey) ?? {};
    const machineUsd = options.readLocalPolicy?.(projectKey)?.dailySpendUsd;
    return [
      // $0 in setup authorizes no launch turns. It was never a limit on Autopilot.
      ...setupUsd ? [{ source: "setup" as const, usd: setupUsd }] : [],
      ...known ? factoryPolicyDailyLimits(known.policy, machineUsd, fleetUsd) : [
        // No policy was read since the app started, so the limit saved with the run stands in for it.
        { source: "repository" as const, usd: savedUsd },
        ...machineUsd !== undefined ? [{ source: "machine" as const, usd: machineUsd }] : [],
        ...fleetUsd !== undefined ? [{ source: "fleet" as const, usd: fleetUsd }] : [],
      ],
    ];
  }
  const engine = new FactoryAutopilotEngine(store, {
    now, operatorLandingOnly: true, readCost: options.readCost,
    dailySpendCapUsd: (projectKey, savedUsd) => effectiveFactoryDailyLimit(dailyLimits(projectKey, savedUsd))?.usd ?? savedUsd,
  });
  const resolveProjectDir = options.resolveProjectDir ?? registeredFactoryProject;
  const resolveProjectRepository = options.resolveProjectRepository ?? (async (projectKey: string) => {
    const remoteRepo = parseRemoteFactoryProjectKey(projectKey);
    if (remoteRepo) return `${remoteRepo.owner}/${remoteRepo.name}`;
    const dir = await resolveProjectDir(projectKey);
    if (!dir) return undefined;
    const origin = await readFactoryOrigin(dir).catch(() => undefined);
    return origin?.host === "github.com" && !origin.owner.includes("/")
      ? `${origin.owner}/${origin.repo}`
      : undefined;
  });
  const policyReader = options.policyReader ?? createGitDefaultBranchPolicyReader();
  const knownProjects = new Map<string, { repository?: string; inventoryRepository?: string }>();

  function rememberProject(projectKey: string, repository?: string, inventoryRepository?: string) {
    const previous = knownProjects.get(projectKey);
    const project = {
      repository: repository ?? previous?.repository,
      inventoryRepository: inventoryRepository ?? previous?.inventoryRepository,
    };
    knownProjects.set(projectKey, project);
    return project;
  }

  async function readPolicy(projectKey: string): Promise<ParsedFactoryPolicy> {
    return (await readPolicyRevision(projectKey)).result;
  }

  async function readPolicyRevision(projectKey: string) {
    const read = ++policyReadCount;
    const [{ result, local }, shared, repositoryKey] = await Promise.all([
      readProjectPolicy(projectKey),
      // An unreadable project must not lose its isolation.
      options.isSharedProject?.(projectKey).catch(() => true),
      options.resolveFleetRepositoryKey?.(projectKey),
    ]);
    // Reads can finish out of order. An older one must not bring back an older limit.
    if (read > (policyReads.get(projectKey)?.read ?? 0)) policyReads.set(projectKey, { read, policy: result.policy, repositoryKey });
    return { local, result: shared ? { ...result, policy: requireSharedProjectIsolation(result.policy) } : result };
  }

  function currentBudget(projectKey: string): FactoryDayBudget | undefined {
    return policyReads.has(projectKey) ? factoryDayBudget(engine.readDayCost(projectKey), dailyLimits(projectKey)) : undefined;
  }

  async function readBudget(projectKey: string): Promise<FactoryDayBudget> {
    // The limits are named from the newest policy read. Without one, the repository's limit is unknown.
    if (!policyReads.has(projectKey)) {
      let pending = coldPolicyReads.get(projectKey);
      if (!pending) {
        pending = readPolicy(projectKey).finally(() => { coldPolicyReads.delete(projectKey); });
        coldPolicyReads.set(projectKey, pending);
      }
      await pending;
    }
    return factoryDayBudget(engine.readDayCost(projectKey), dailyLimits(projectKey));
  }

  async function readProjectPolicy(projectKey: string) {
    if (isRemoteFactoryProjectKey(projectKey)) {
      const local = options.readLocalPolicy?.(projectKey);
      const result = parseFactoryPolicy(
        undefined,
        {
          ref: "refs/remotes/origin/main",
          commitOid: "0000000000000000000000000000000000000000",
          found: false,
        },
        local,
      );
      return { result: applyReviewRequirement(result), local };
    }
    const projectDir = await resolveProjectDir(projectKey);
    if (!projectDir) {
      throw new Error("Select a registered first-party Factory project.");
    }
    // Read FACTORY.md from the branch the project delivers into, as the
    // effective project policies do: Local delivery's local base branch, or
    // the default branch of the GitHub remote Factory delivers through.
    const selection = await options.resolvePolicySelection?.(projectKey).catch(() => undefined);
    const parsed = selection
      ? await policyReader.readDefaultBranchPolicy(projectDir, selection)
      : await policyReader.readDefaultBranchPolicy(projectDir);
    const local = options.readLocalPolicy?.(projectKey);
    return { result: applyReviewRequirement(effectiveFactoryPolicy(parsed, local)), local };
  }

  function applyReviewRequirement(result: ParsedFactoryPolicy): ParsedFactoryPolicy {
    if (!options.requireExactHeadReview?.()) return result;
    return { ...result, policy: { ...result.policy, review: { ...result.policy.review, coverage: "exact_head" } } };
  }

  function requireLease(): void {
    if (options.profileOwner) return options.profileOwner.require();
    if (!options.leaseHeld()) {
      throw new Error("Factory Autopilot requires the active owner lease.");
    }
  }

  async function buildSnapshot(
    projectKey: string,
    repository?: string,
    inventorySource?: "snapshot" | "sync_inventory",
  ): Promise<FactoryAutopilotProjectSnapshot> {
    const { result: { policy, warnings }, local } = await readPolicyRevision(projectKey);
    // syncInventory already recorded its scope. A late response must leave
    // a repository selected by a newer request in place.
    const project = inventorySource === "sync_inventory"
      ? knownProjects.get(projectKey)
      : rememberProject(projectKey, repository, inventorySource === "snapshot" ? repository : undefined);
    const { cost, ...read } = engine.readProjectSnapshot({
      projectKey,
      repository: repository ?? project?.repository,
      policy,
      policyWarnings: warnings,
    });
    const snapshot: FactoryAutopilotProjectSnapshot = {
      ...read, budget: factoryDayBudget(cost, dailyLimits(projectKey)),
    };
    // An action may target a run from a previous origin. Keep inventory-only
    // links for the repository the board last requested or synchronized.
    const inventoryRepository = inventorySource ? repository : undefined;
    const linkedThreadsByPrUrl = await options.resolveLinkedThreads?.(
      inventoryRepository ?? project?.inventoryRepository ?? project?.repository,
      snapshot.runs.map((run) => run.prUrl),
    );
    if (linkedThreadsByPrUrl) {
      snapshot.linkedThreadsByPrUrl = linkedThreadsByPrUrl;
      snapshot.runs = snapshot.runs.map((run) => {
        const key = normalizeFactoryPrUrl(run.prUrl);
        const linkedThread = key ? linkedThreadsByPrUrl[key] : undefined;
        return linkedThread ? { ...run, linkedThread } : run;
      });
    }
    const { readThreadEstimateUsd } = options;
    snapshot.runs = snapshot.runs.map((run) => {
      // The operator's own thread is an estimate beside the run, never a Factory cost.
      const linked = readThreadEstimateUsd && factoryLinkedThread(run);
      return {
        ...run,
        spendUsd: factoryRunCostUsd(run, readThreadEstimateUsd),
        ...(linked ? { linkedThreadEstimateUsd: readThreadEstimateUsd(linked) } : {}),
      };
    });
    snapshot.localMode = local?.autopilotMode ?? null;
    snapshot.prImport = normalizeFactoryPrImportPolicy(local?.prImport);
    return snapshot;
  }

  function inferRepositoryFromPrUrl(prUrl: string | undefined, projectKey: string): string {
    if (prUrl) {
      try {
        const parts = new URL(prUrl).pathname.split("/").filter(Boolean);
        if (parts.length >= 2) return `${parts[0]}/${parts[1]}`;
      } catch {
        // Fall through to known project repository.
      }
    }
    return knownProjects.get(projectKey)?.repository ?? "";
  }

  function findOrResolveRun(projectKey: string, runId?: string, prNumber?: number, prUrl?: string): FactoryRun | undefined {
    if (runId) {
      const byId = engine.readRun(projectKey, runId);
      if (byId) return byId;
    }
    if (prNumber !== undefined) {
      const normalized = normalizeFactoryPrUrl(prUrl);
      const runs = store.listRuns(projectKey, 200);
      return runs.find((run) =>
        run.prNumber === prNumber
        && (!normalized || !run.prUrl || normalizeFactoryPrUrl(run.prUrl) === normalized));
    }
    return undefined;
  }

  async function readGuardsForContext(lookup: FactoryAutopilotGuardLookup) {
    if (!options.readGuards) return undefined;
    return await options.readGuards(lookup);
  }

  function extractRunThreadId(run: FactoryRun | undefined): string | undefined {
    const ref = run?.threads.builder ?? run?.threads.steward;
    if (!ref) return undefined;
    return parseThreadUrl(ref)?.threadId;
  }

  async function syncInventory(parsed: Extract<FactoryAutopilotCommand, { action: "sync_inventory" }>, active?: () => boolean, applied?: () => void) {
    requireLease();
    rememberProject(parsed.projectKey, parsed.repository, parsed.repository);
    const prunePrNumbers = new Set<number>(parsed.outOfScopePrNumbers ?? []);
    const prImport = normalizeFactoryPrImportPolicy(options.readLocalPolicy?.(parsed.projectKey)?.prImport);
    const existingRuns = engine.listRuns(parsed.projectKey, 200);
    const importedPrNumbers = new Set<number>();
    for (const run of existingRuns) {
      if (run.source.kind === "manual_pr" && run.source.importedAt !== undefined
        && run.status !== "completed" && run.status !== "cancelled"
        && factoryRunMatchesRepository(run, parsed.repository, parsed.repositoryId)) {
        importedPrNumbers.add(run.source.prNumber);
      }
    }
    const eligiblePrs: FactoryAutopilotSyncPrInput[] = [];
    for (const pr of parsed.pullRequests) {
      if (pr.firstParty === false) continue;
      // Terminal updates (`merged` / `closed`) for already-tracked runs always pass through
      // so headless outcome sync can close them cleanly.
      const isTerminal = pr.lifecycle === "merged" || pr.lifecycle === "closed";
      if (!isTerminal) {
        // Defense in depth: the same import rule as the projection, so a stale
        // or overbroad inventory never materializes runs for remote PRs.
        const category = classifyFactoryPrScope({
          author: pr.author,
          isBot: pr.isBot,
          viewerLogin: parsed.viewerLogin,
          hasLinkedThread: pr.hasLinkedThread,
        });
        const decision = factoryPrImportDecision({
          category,
          policy: prImport,
          explicitlyImported: importedPrNumbers.has(pr.prNumber),
        });
        if (!decision.imported) {
          prunePrNumbers.add(pr.prNumber);
          continue;
        }
      }
      eligiblePrs.push(pr);
    }
    const hasGuardReader = Boolean(options.readGuardsBatch || options.readGuards);
    const existingRunsByPr = new Map<number, FactoryRun>();
    if (hasGuardReader && eligiblePrs.length > 0) {
      for (const run of existingRuns) {
        if (!factoryRunMatchesRepository(run, parsed.repository, parsed.repositoryId)) continue;
        if (run.prNumber !== undefined && !existingRunsByPr.has(run.prNumber)) {
          existingRunsByPr.set(run.prNumber, run);
        }
      }
    }
    const guardLookups = hasGuardReader
      ? eligiblePrs.map((pr) => ({
        projectKey: parsed.projectKey,
        repository: parsed.repository,
        prUrl: pr.url,
        threadId: extractRunThreadId(existingRunsByPr.get(pr.prNumber)),
      }))
      : undefined;
    const batchGuards = guardLookups
      ? (options.readGuardsBatch
        ? await options.readGuardsBatch(guardLookups)
        : await Promise.all(guardLookups.map((lookup) => readGuardsForContext(lookup))))
      : undefined;
    const batchItems = eligiblePrs.map((pr, index) => ({
      ...pr,
      guards: batchGuards?.[index],
    }));
    const { policy } = await readPolicy(parsed.projectKey);
    if (active && (!active() || (policy.autopilot.mode !== "observe" && policy.autopilot.mode !== "semi_auto"))) return;
    requireLease();
    const hasPrunableRuns = prunePrNumbers.size > 0
      && existingRuns.some((run) =>
        run.prNumber !== undefined
        && prunePrNumbers.has(run.prNumber)
        && factoryRunMatchesRepository(run, parsed.repository, parsed.repositoryId)
        && isPrunableOverbroadFactoryRun(run),
      );
    if (hasPrunableRuns) {
      const pruned = engine.pruneUnownedManualPrRuns({
        projectKey: parsed.projectKey,
        repository: parsed.repository,
        repositoryId: parsed.repositoryId,
        prNumbers: prunePrNumbers,
      });
      if (pruned.length > 0) {
        await options.onRunsPruned?.(parsed.projectKey, pruned);
      }
    }
    const transitions = engine.syncManualPrBatch({
      projectKey: parsed.projectKey,
      repository: parsed.repository,
      repositoryId: parsed.repositoryId,
      policy,
      items: batchItems,
    });
    for (const [index, transition] of transitions.entries()) {
      if (!options.leaseHeld() || (active && !active())) return;
      if (transition.changed) await options.onTransition?.(transition);
      const run = transition.run;
      if (run.clientMergeQueue?.status !== "waiting" || !options.onClientMergeCandidate) continue;
      const pr = batchItems[index]!;
      if (policy.autopilot.mode !== "semi_auto" && policy.autopilot.mode !== "enforce") continue;
      if (!evaluateClientAutoMergeReadiness(run, pr, pr.guards ?? {}).ready) continue;
      await options.onClientMergeCandidate(run, pr);
    }
    applied?.();
  }

  async function command(rawRequest: unknown): Promise<unknown> {
    const input = asRecord(rawRequest);
    if (input.action === "owner_status" || input.action === "take_over_owner") {
      if (!options.profileOwner) throw new Error("Factory requires an active owner profile.");
      return input.action === "owner_status"
        ? options.profileOwner.status()
        : options.profileOwner.takeOver(requireText(input.expectedOwnerInstanceId, "owner", 128));
    }
    const parsed = parseCommand(rawRequest);
    const existingRun = "runId" in parsed && parsed.runId
      ? engine.readRun(parsed.projectKey, parsed.runId)
      : undefined;
    const guards = await readGuardsForContext({
      projectKey: parsed.projectKey,
      repository: existingRun?.repository ?? ("repository" in parsed ? parsed.repository : undefined),
      prUrl: existingRun?.prUrl ?? ("url" in parsed ? parsed.url : undefined),
      threadId: extractRunThreadId(existingRun),
    });

    switch (parsed.action) {
      case "set_project_tracking": {
        requireLease();
        if (!options.setProjectTracking) throw new Error("Project tracking unavailable.");
        await options.setProjectTracking(parsed.projectKey, parsed.tracked);
        if (!parsed.tracked) {
          const pruned = engine.pruneUnownedManualPrRuns({ projectKey: parsed.projectKey });
          await options.onProjectUntracked?.(parsed.projectKey, pruned);
        }
        return { tracked: parsed.tracked };
      }
      case "update_local_policy":
        requireLease();
        if (parsed.patch.autopilotMode !== undefined && isRemoteFactoryProjectKey(parsed.projectKey)) {
          throw new Error("A local checkout is required to change this profile’s Autopilot mode.");
        }
        if (
          !options.updateLocalPolicy
          || (!isRemoteFactoryProjectKey(parsed.projectKey) && !await resolveProjectDir(parsed.projectKey))
        ) {
          throw new Error("Registered project required.");
        }
        requireLease();
        await options.updateLocalPolicy(parsed.projectKey, parsed.patch);
        return await buildSnapshot(parsed.projectKey);
      case "snapshot":
        return await buildSnapshot(parsed.projectKey, parsed.repository, parsed.action);

      case "sync_inventory": {
        await syncInventory(parsed);
        return await buildSnapshot(parsed.projectKey, parsed.repository, parsed.action);
      }

      case "attach_pr": {
        requireLease();
        if (parsed.imported) {
          const projectRepository = await resolveProjectRepository(parsed.projectKey);
          if (!projectRepository || projectRepository.toLowerCase() !== parsed.repository.toLowerCase()) {
            throw new Error("That pull request is not in this project's repository.");
          }
        }
        const { policy } = await readPolicy(parsed.projectKey);
        rememberProject(parsed.projectKey, parsed.repository);
        const transition = engine.attachOrUpdateManualPr({
          projectKey: parsed.projectKey,
          repository: parsed.repository,
          repositoryId: parsed.repositoryId,
          policy,
          prNumber: parsed.prNumber,
          title: parsed.title,
          url: parsed.url,
          headOid: parsed.headOid,
          baseOid: parsed.baseOid,
          draft: parsed.draft,
          firstParty: parsed.firstParty,
          lifecycle: parsed.lifecycle,
          mergeableState: parsed.mergeableState,
          changedFiles: parsed.changedFiles,
          checksState: parsed.checksState,
          reviewDecision: parsed.reviewDecision,
          ...(parsed.imported ? { imported: true } : {}),
          guards,
        });
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "pause": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "pause",
          reason: parsed.reason,
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "resume": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "resume",
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "take_over": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "take_over",
          actor: parsed.actor,
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "record_human_approval": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "approval_recorded",
          approval: {
            actor: parsed.actor,
            actorKind: "human",
            commitOid: parsed.commitOid,
            directedRun: parsed.directedRun,
            approvedAt: now(),
            source: "operator",
          },
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "record_observe_outcome": {
        requireLease();
        const entry = engine.resolveObserveOutcome(parsed.projectKey, parsed.entryId, {
          personAction: parsed.personAction,
          agreed: parsed.agreed,
          reverted: parsed.reverted,
        });
        if (!entry) throw new Error("Observe ledger entry was not found.");
        return entry;
      }

      case "review_completed": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "review_completed",
          headOid: parsed.headOid,
          reviewId: parsed.reviewId,
          findings: parsed.findings,
          threadRef: parsed.threadRef,
          spendUsd: parsed.spendUsd,
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "steward_pushed": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "steward_pushed",
          previousHeadOid: parsed.previousHeadOid,
          headOid: parsed.headOid,
          summary: parsed.summary,
          undoNote: parsed.undoNote,
          threadRef: parsed.threadRef,
          spendUsd: parsed.spendUsd,
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "observe_review_comments": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "review_comments_observed",
          headOid: parsed.headOid,
          comments: parsed.comments,
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "assess_risk": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "risk_assessed",
          commitOid: parsed.commitOid,
          changedFiles: parsed.changedFiles,
          filesIncomplete: parsed.filesIncomplete,
          band: parsed.band,
          score: parsed.score,
          jevMissing: parsed.jevMissing,
          sensitiveMatches: parsed.sensitiveMatches,
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "ingest_intake": {
        requireLease();
        const { policy, warnings } = await readPolicy(parsed.projectKey);
        rememberProject(parsed.projectKey, parsed.repository);
        const items = collectIntakeItems({
          policy,
          repository: parsed.repository,
          linearIssues: parsed.linearIssues?.map((issue) => ({ ...issue, provider: "linear" as const })),
          githubIssues: parsed.githubIssues?.map((issue) => ({ ...issue, provider: "github" as const })),
          redMainRuns: parsed.redMainRuns,
        });
        for (const item of items) {
          engine.startIssueRun({
            projectKey: parsed.projectKey,
            repository: parsed.repository,
            source: item.source,
            title: item.title,
            policy,
          });
        }
        return engine.readProjectSnapshot({
          projectKey: parsed.projectKey,
          repository: parsed.repository,
          policy,
          policyWarnings: warnings,
        });
      }

      case "triage_completed": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "triage_completed",
          result: parsed.result,
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "spec_drafted": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "spec_drafted",
          specPrUrl: parsed.specPrUrl,
          openQuestions: parsed.openQuestions,
          threadRef: parsed.threadRef,
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "spec_approved": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "spec_approved",
          actor: parsed.actor,
          actorKind: "human",
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "verifier_completed": {
        requireLease();
        const existing = engine.readRun(parsed.projectKey, parsed.runId);
        if (!existing) throw new Error(`Factory run ${parsed.runId} was not found.`);
        const validated = validateVerificationArtifacts({
          changedFiles: existing.changedFiles,
          policy: existing.policy,
          artifacts: parsed.artifacts,
          passed: parsed.passed,
          detail: parsed.detail,
        });
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "verifier_completed",
          headOid: parsed.headOid,
          passed: validated.passed,
          artifacts: parsed.artifacts,
          detail: validated.detail,
          threadRef: parsed.threadRef,
          spendUsd: parsed.spendUsd,
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "post_merge_completed": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "post_merge_completed",
          mergeCommitOid: parsed.mergeCommitOid,
          requesterNotified: parsed.requesterNotified,
          requesterNotice: parsed.requesterNotice,
          changelogAppended: parsed.changelogAppended,
          changelogEntry: parsed.changelogEntry,
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "main_revert_detected": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "main_revert_detected",
          revertCommitOid: parsed.revertCommitOid,
          revertSubject: parsed.revertSubject,
          revertBody: parsed.revertBody,
          evalCaseId: parsed.evalCaseId,
          evalCohortPath: parsed.evalCohortPath,
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "snooze_run": {
        requireLease();
        const run = findOrResolveRun(parsed.projectKey, parsed.runId, parsed.prNumber, parsed.prUrl);
        const prUrl = parsed.prUrl ?? run?.prUrl;
        const normalizedUrl = normalizeFactoryPrUrl(prUrl);
        const projectRuns = options.resolveLinkedThreadRefs && (parsed.threadRef || normalizedUrl)
          ? store.listRuns(parsed.projectKey, 200)
          : [];
        const linkedMap = options.resolveLinkedThreadRefs?.([prUrl, ...projectRuns.map((candidate) => candidate.prUrl)]);
        const threadRef = parsed.threadRef ?? (normalizedUrl ? linkedMap?.get(normalizedUrl)?.threadRef : undefined);
        // Snoozing can unsettle the thread and change which thread wins a PR
        // link. Select the target and siblings from the same pre-write links.
        const targetRuns = new Map<string, FactoryRun>();
        if (run) targetRuns.set(run.id, run);
        if (threadRef && linkedMap) {
          for (const candidate of projectRuns) {
            const cKey = normalizeFactoryPrUrl(candidate.prUrl);
            if (cKey && linkedMap.get(cKey)?.threadRef === threadRef) {
              targetRuns.set(candidate.id, candidate);
            }
          }
        }
        if (threadRef && options.snoozeThread) {
          await options.snoozeThread({ threadRef, snoozedUntil: parsed.snoozedUntil });
        }
        if (targetRuns.size === 0 && parsed.prNumber && prUrl) {
          const { policy } = await readPolicy(parsed.projectKey);
          const repo = inferRepositoryFromPrUrl(prUrl, parsed.projectKey);
          const created = engine.attachOrUpdateManualPr({
            projectKey: parsed.projectKey,
            repository: repo,
            repositoryId: repo || parsed.projectKey,
            prNumber: parsed.prNumber,
            title: `Pull request #${parsed.prNumber}`,
            url: prUrl,
            policy,
            guards,
          });
          targetRuns.set(created.run.id, created.run);
        }
        for (const target of targetRuns.values()) {
          const transition = engine.applyEvent(parsed.projectKey, target.id, {
            kind: "snooze_updated",
            snoozedUntil: parsed.snoozedUntil,
            reason: threadRef
              ? (parsed.snoozedUntil ? "Snoozed thread and attached pull requests" : "Unsnoozed thread and attached pull requests")
              : undefined,
            at: now(),
          }, guards);
          if (transition.changed) await options.onTransition?.(transition);
        }
        return await buildSnapshot(parsed.projectKey);
      }

      case "close_pr_and_settle": {
        requireLease();
        if (!options.closePrAndSettle) {
          throw new Error("Closing pull requests is unavailable in this host.");
        }
        const run = findOrResolveRun(parsed.projectKey, parsed.runId, parsed.prNumber, parsed.prUrl);
        const repository = run?.repository || inferRepositoryFromPrUrl(parsed.prUrl, parsed.projectKey);
        const normalizedUrl = normalizeFactoryPrUrl(parsed.prUrl);
        const linkedThread = parsed.settleThread && normalizedUrl
          ? options.resolveLinkedThreadRefs?.([normalizedUrl]).get(normalizedUrl)
          : undefined;
        const result = await options.closePrAndSettle({
          projectKey: parsed.projectKey,
          repository,
          prNumber: parsed.prNumber,
          prUrl: parsed.prUrl,
          settleThread: parsed.settleThread,
          linkedThread,
        });
        if (result.closed) {
          if (run) {
            const transition = engine.applyEvent(parsed.projectKey, run.id, {
              kind: "pr_observed",
              prNumber: parsed.prNumber,
              prUrl: parsed.prUrl,
              lifecycle: "closed",
              at: now(),
            }, guards);
            if (transition.changed) await options.onTransition?.(transition);
          } else {
            const { policy } = await readPolicy(parsed.projectKey);
            const created = engine.attachOrUpdateManualPr({
              projectKey: parsed.projectKey,
              repository,
              repositoryId: repository || parsed.projectKey,
              prNumber: parsed.prNumber,
              title: `Pull request #${parsed.prNumber}`,
              url: parsed.prUrl,
              lifecycle: "closed",
              policy,
              guards,
            });
            if (created.changed) await options.onTransition?.(created);
          }
        }
        const snapshot = await buildSnapshot(parsed.projectKey, repository || undefined);
        return { ...snapshot, actionResult: result };
      }

      case "dispatch_thread_message": {
        requireLease();
        if (!options.dispatchThreadMessage) {
          throw new Error("Dispatching messages to threads is unavailable in this host.");
        }
        const result = await options.dispatchThreadMessage({
          threadRef: parsed.threadRef,
          message: parsed.message,
          reviewTiming: parsed.reviewTiming,
        });
        const snapshot = await buildSnapshot(parsed.projectKey);
        return { ...snapshot, actionResult: result };
      }

      case "squash_merge_pr": {
        requireLease();
        if (!options.squashMergePr) {
          throw new Error("Squash merge is unavailable in this host.");
        }
        const run = findOrResolveRun(parsed.projectKey, parsed.runId, parsed.prNumber, parsed.prUrl);
        const repository = run?.repository || inferRepositoryFromPrUrl(parsed.prUrl, parsed.projectKey);
        const result = await options.squashMergePr({
          run,
          projectKey: parsed.projectKey,
          repository,
          prNumber: parsed.prNumber,
          prUrl: parsed.prUrl,
          headOid: parsed.headOid ?? run?.headOid,
        });
        if (result.merged) {
          if (run) {
            const transition = engine.applyEvent(parsed.projectKey, run.id, {
              kind: "pr_observed",
              prNumber: parsed.prNumber,
              prUrl: parsed.prUrl,
              lifecycle: "merged",
              at: now(),
            }, guards);
            if (transition.changed) await options.onTransition?.(transition);
          } else {
            const { policy } = await readPolicy(parsed.projectKey);
            const created = engine.attachOrUpdateManualPr({
              projectKey: parsed.projectKey,
              repository,
              repositoryId: repository || parsed.projectKey,
              prNumber: parsed.prNumber,
              title: `Pull request #${parsed.prNumber}`,
              url: parsed.prUrl,
              headOid: parsed.headOid,
              lifecycle: "merged",
              policy,
              guards,
            });
            if (created.changed) await options.onTransition?.(created);
          }
        }
        const snapshot = await buildSnapshot(parsed.projectKey, repository || undefined);
        return { ...snapshot, actionResult: result };
      }

      case "queue_client_auto_merge": {
        requireLease();
        const { policy } = await readPolicy(parsed.projectKey);
        if (policy.autopilot.mode !== "semi_auto" && policy.autopilot.mode !== "enforce") {
          throw new Error("Client auto-merge requires Semi-auto or Enforce mode.");
        }
        requireLease();
        let run = findOrResolveRun(parsed.projectKey, parsed.runId, parsed.prNumber, parsed.prUrl);
        const repository = run?.repository || inferRepositoryFromPrUrl(parsed.prUrl, parsed.projectKey);
        if (!run) {
          const created = engine.attachOrUpdateManualPr({
            projectKey: parsed.projectKey,
            repository,
            repositoryId: repository || parsed.projectKey,
            prNumber: parsed.prNumber,
            title: `Pull request #${parsed.prNumber}`,
            url: parsed.prUrl,
            headOid: parsed.headOid,
            policy,
            guards,
          });
          run = created.run;
        }
        const transition = engine.applyEvent(parsed.projectKey, run.id, {
          kind: "client_merge_queued",
          prNumber: parsed.prNumber,
          prUrl: parsed.prUrl,
          headOid: parsed.headOid,
          armedBy: "operator",
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        if (options.onClientMergeCandidate) {
          await options.onClientMergeCandidate(transition.run, {
            lifecycle: transition.run.prLifecycle,
            draft: transition.run.prDraft,
            headOid: transition.run.headOid,
            checksState: transition.run.verification?.headOid === transition.run.headOid
              ? transition.run.verification?.checksState
              : undefined,
            mergeableState: transition.run.mergeableState,
          });
        }
        return await buildSnapshot(parsed.projectKey, repository || undefined);
      }

      case "cancel_client_auto_merge": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "client_merge_cancelled",
          reason: "Cancelled by operator",
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return await buildSnapshot(parsed.projectKey);
      }

      case "review_triage_completed": {
        requireLease();
        const transition = engine.applyEvent(parsed.projectKey, parsed.runId, {
          kind: "review_triage_completed",
          headOid: parsed.headOid,
          triage: parsed.triage,
          at: now(),
        }, guards);
        if (transition.changed) await options.onTransition?.(transition);
        return transition.run;
      }

      case "refresh_pr_details": {
        requireLease();
        const run = findOrResolveRun(parsed.projectKey, parsed.runId, parsed.prNumber, parsed.prUrl);
        const repository = run?.repository || inferRepositoryFromPrUrl(parsed.prUrl, parsed.projectKey);
        if (options.refreshPrDetails) {
          await options.refreshPrDetails({
            projectKey: parsed.projectKey,
            run,
            repository,
            prNumber: parsed.prNumber,
            prUrl: parsed.prUrl,
          });
        }
        return await buildSnapshot(parsed.projectKey, repository || undefined);
      }
    }
  }

  // Registry delivery order owns the latest snapshot, regardless of guard or policy latency.
  // One token covers every run for a PR, including those still queued behind another project.
  const pendingPrObservations = new Map<string, { baseOid?: string }>();

  function observePrStatusTransition(event: PrStatusTransition): void {
    if (!options.leaseHeld()) return;
    const pr = event.pr;
    const prNumber = pr.number;
    if (!prNumber) return;
    const lifecycle = pr.lifecycleState === "merged" ? "merged" : pr.lifecycleState === "closed" ? "closed" : "open";
    const checksState = mapCheckState(pr.checkState);
    const reviewDecision = mapReviewDecision(pr.reviewState);
    const mergeableState = mapMergeState(pr.mergeState);
    const queuedInMergeQueue = event.changed.mergeQueueState?.to === "queued" || pr.mergeQueue?.state === "queued";

    // Discover matching runs directly from SQLite so live PR events work immediately
    // after desktop or Outpost restart even before any project command has run.
    if (pr.provider && pr.provider !== "github.com") return;
    const repository = pr.org && pr.repo ? `${pr.org}/${pr.repo}` : undefined;
    const candidateRuns: FactoryRun[] = store.listRunsByPrNumber
      ? store.listRunsByPrNumber(prNumber, 50, repository)
      : [...knownProjects.keys()].flatMap((projectKey) =>
        store.listRuns(projectKey, 100).filter((run) => run.prNumber === prNumber));

    const matches = candidateRuns.filter(run => run.prNumber === prNumber
      && (!repository || run.repository.toLowerCase() === repository.toLowerCase())
      && (!run.prUrl || !event.url || run.prUrl.toLowerCase() === event.url.toLowerCase()));
    if (matches.length === 0) return;
    const key = event.prKey || event.url.toLowerCase();
    const headOid = event.headSha || pr.headSha;
    // Apply irreversible edges for every project before the first asynchronous guard.
    // Only the remaining snapshot work can be coalesced.
    for (const run of matches) {
      engine.revokePrAuthority(run, { headOid, baseOid: pr.baseSha, lifecycle });
    }
    if (isBaseOnlyTransition(event)) {
      if (!pr.baseSha || lifecycle !== "open") return;
      // A guard/policy lookup may still own a preceding head or check transition.
      // Keep that transition and refresh its base without starting a second lookup.
      const pending = pendingPrObservations.get(key);
      if (pending) pending.baseOid = pr.baseSha;
      return;
    }
    const token = { baseOid: pr.baseSha };
    pendingPrObservations.set(key, token);
    // A confirmed merge is irreversible. Preserve that edge even across a later stale open poll.
    const superseded = () => lifecycle !== "merged" && pendingPrObservations.get(key) !== token;

    void (async () => {
      for (const run of matches) {
        if (superseded()) return;
        rememberProject(run.projectKey, run.repository);
        try {
          const runGuards = await readGuardsForContext({
            projectKey: run.projectKey,
            repository: run.repository,
            prUrl: event.url || run.prUrl,
            threadId: extractRunThreadId(run),
          });
          if (superseded()) return;
          const effectiveMode = (await readPolicy(run.projectKey)).policy.autopilot.mode;
          if (!options.leaseHeld() || superseded()) return;
          const observedHead = headOid || run.headOid;
          const transition = engine.applyEvent(run.projectKey, run.id, {
            kind: "pr_observed",
            effectiveMode,
            prNumber,
            prUrl: event.url || run.prUrl || "",
            title: event.title || pr.title || run.title,
            headOid: observedHead,
            baseOid: token.baseOid || run.baseOid,
            draft: pr.reviewState === "draft" ? true : pr.reviewState ? false : run.prDraft,
            lifecycle,
            mergeableState,
            checksState,
            reviewDecision,
            queuedInMergeQueue,
            at: now(),
          }, runGuards);
          if (transition.changed) {
            await options.onTransition?.(transition);
          }
          if (superseded() || !options.leaseHeld()) return;
          if (effectiveMode !== "off" && effectiveMode !== "observe" && options.onClientMergeCandidate && transition.run.clientMergeQueue?.status === "waiting") {
            await options.onClientMergeCandidate(transition.run, {
              lifecycle,
              draft: transition.run.prDraft,
              headOid: observedHead,
              checksState,
              mergeableState,
            });
          }
        } catch (error) {
          options.onError?.("Factory Autopilot failed to observe PR status transition", {
            projectKey: run.projectKey,
            runId: run.id,
            prNumber,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    })().catch((error) => {
      options.onError?.("Factory Autopilot PR status observer failed", {
        prNumber,
        error: error instanceof Error ? error.message : String(error),
      });
    }).finally(() => {
      if (pendingPrObservations.get(key) === token) pendingPrObservations.delete(key);
    });
  }

  return { command, syncInventory, observePrStatusTransition, readPolicy, readBudget, currentBudget, engine };
}

export type { FactoryPolicy };
