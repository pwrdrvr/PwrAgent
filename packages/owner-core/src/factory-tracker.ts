import type { FactoryPolicy } from "@pwragent/shared/factory-autopilot";
import {
  FACTORY_TRACKER_KINDS,
  type FactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopIssueSource,
  type FactoryDeliveryLoopPreflightStatus,
  type FactoryDeliveryLoopRedMainMetadata,
  type FactoryDeliveryLoopState,
  type FactoryDeliveryLoopTrackerAvailability,
  type FactoryGitHubAuthorAssociation,
  type FactoryTrackerKind,
} from "@pwragent/shared/factory-delivery-loop";

export interface FactoryTrackerRelationRef {
  id: string;
  key: string;
  state: FactoryDeliveryLoopState;
  title?: string;
  url?: string;
}

export interface FactoryTrackerWorkflowStatus {
  id?: string;
  name: string;
  type?: string;
}

export interface FactoryTrackerWorkItem {
  id: string;
  key: string;
  title: string;
  description?: string;
  source: FactoryDeliveryLoopIssueSource;
  kind?: "issue" | "todo" | "brief" | "red_main";
  sourceTodoId?: string;
  sourceThreadUrl?: string;
  state: FactoryDeliveryLoopState;
  /** The tracker's own status name behind `state` (Jira), when the read returned one. */
  statusName?: string;
  /** When true, overrides persisted delivery-loop state (e.g. closed externally or todo dismissed). */
  forceStateOverride?: boolean;
  labels: string[];
  branchName?: string;
  url?: string;
  /** Normalized priority: 0 urgent, 1 high, 2 medium, 3 low, 4 none. */
  priority?: number;
  updatedAt: number;
  authorLogin?: string;
  authorAssociation?: FactoryGitHubAuthorAssociation;
  blockedBy: FactoryTrackerRelationRef[];
  blocks?: FactoryTrackerRelationRef[];
  parent?: FactoryTrackerRelationRef;
  subIssues?: FactoryTrackerRelationRef[];
  /** False when relation hydration failed or was deferred on this sync (fail closed). */
  relationsHydrated?: boolean;
  preflightStatus?: FactoryDeliveryLoopPreflightStatus;
  redMain?: FactoryDeliveryLoopRedMainMetadata;
}

export interface FactoryTrackerTransitionResult {
  /** The tracker status the issue now has (Jira), when the tracker reports one. */
  statusName?: string;
}

export interface FactoryTrackerFetchCandidatesInput {
  projectKey: string;
  config: FactoryDeliveryLoopConfig;
  persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
  policy?: FactoryPolicy;
  signal: AbortSignal;
}

export interface FactoryTrackerFetchByIdsInput {
  projectKey: string;
  ids: readonly string[];
  config?: FactoryDeliveryLoopConfig;
  persistedIssues?: readonly FactoryDeliveryLoopIssueInput[];
  signal: AbortSignal;
}

export interface FactoryTrackerFetchResult {
  items: FactoryTrackerWorkItem[];
  /** True only when candidate listing and relation hydration were complete (not truncated/degraded). */
  complete: boolean;
  warnings: string[];
  workflowStatuses?: FactoryTrackerWorkflowStatus[];
  linearIssueCounts?: import("@pwragent/shared/factory-delivery-loop").FactoryLinearIssueCounts;
  /** Jira issue counts for the fetched scope, grouped like `linearIssueCounts`. */
  atlassianIssueCounts?: import("@pwragent/shared/factory-delivery-loop").FactoryAtlassianIssueCounts;
}

export interface FactoryTrackerTransitionStateInput {
  projectKey: string;
  issueId: string;
  issueKey: string;
  source?: FactoryDeliveryLoopIssueSource;
  sourceTodoId?: string;
  teamKey?: string;
  previousState?: FactoryDeliveryLoopState;
  nextState: FactoryDeliveryLoopState;
  reason: string;
  signal: AbortSignal;
}

export interface FactoryTrackerPostCommentInput {
  projectKey: string;
  issueId: string;
  issueKey: string;
  source?: FactoryDeliveryLoopIssueSource;
  sourceTodoId?: string;
  body: string;
  isEscalation?: boolean;
  escalationReason?: string;
  signal: AbortSignal;
}

export interface FactoryTrackerApplyLabelInput {
  projectKey: string;
  issueId: string;
  issueKey: string;
  source?: FactoryDeliveryLoopIssueSource;
  sourceTodoId?: string;
  label?: string;
  duplicateOf?: string;
  signal: AbortSignal;
}

/**
 * Unified tracker port (Symphony adapter pattern) in `owner-core`.
 * Every intake source — local/federated PwrAgent to-dos & work items,
 * GitHub Issues (+ red-main runs), Linear, and Jira (Atlassian Rovo MCP) —
 * implements this single contract.
 */
export interface FactoryTracker {
  readonly kind: FactoryTrackerKind;
  isAvailable?(input: {
    projectKey: string;
    config?: FactoryDeliveryLoopConfig;
    signal?: AbortSignal;
  }): Promise<boolean>;
  fetchCandidates(input: FactoryTrackerFetchCandidatesInput): Promise<FactoryTrackerFetchResult>;
  fetchByIds(input: FactoryTrackerFetchByIdsInput): Promise<FactoryTrackerFetchResult>;
  transitionState(input: FactoryTrackerTransitionStateInput): Promise<FactoryTrackerTransitionResult | void>;
  postComment(input: FactoryTrackerPostCommentInput): Promise<void>;
  applyLabel(input: FactoryTrackerApplyLabelInput): Promise<void>;
}

export function trackerKindForIssueSource(
  source?: FactoryDeliveryLoopIssueSource,
): FactoryTrackerKind {
  if (source === "local_todo" || source === "local_brief") return "local";
  if (source === "github") return "github";
  if (source === "atlassian") return "atlassian";
  return "linear";
}

export function normalizeEnabledTrackers(
  trackers: readonly string[] | undefined,
): FactoryTrackerKind[] | undefined {
  if (!trackers) return undefined;
  const set = new Set<FactoryTrackerKind>();
  for (const entry of trackers) {
    const lower = entry.trim().toLowerCase();
    if ((FACTORY_TRACKER_KINDS as readonly string[]).includes(lower)) {
      set.add(lower as FactoryTrackerKind);
    }
  }
  return FACTORY_TRACKER_KINDS.filter((kind) => set.has(kind));
}

/**
 * Resolves the active trackers for a project in canonical deterministic order
 * (`local`, `github`, `linear`, `atlassian`). Profile-local `config.enabledTrackers` takes
 * precedence over repo `.pwragent/FACTORY.md` `intake.trackers`; when neither
 * restricts sources, all registered/available trackers are enabled.
 */
export function resolveEnabledTrackers(input: {
  config?: Pick<FactoryDeliveryLoopConfig, "enabledTrackers" | "linearTeamKey">;
  policy?: Pick<FactoryPolicy, "intake">;
  available?: Partial<FactoryDeliveryLoopTrackerAvailability>;
}): FactoryTrackerKind[] {
  const localSelection = normalizeEnabledTrackers(input.config?.enabledTrackers);
  const repoSelection = normalizeEnabledTrackers(input.policy?.intake.trackers);
  const preferred: readonly FactoryTrackerKind[] = localSelection !== undefined
    ? localSelection
    : repoSelection !== undefined
      ? repoSelection
      : FACTORY_TRACKER_KINDS;

  return preferred.filter((kind) => {
    if (input.available && input.available[kind] === false) return false;
    return true;
  });
}

export function normalizeTrackerPriority(raw?: number): number {
  if (raw === undefined || !Number.isInteger(raw)) return 2;
  if (raw < 0) return 0;
  if (raw > 4) return 4;
  return raw;
}

export function mapLinearPriorityToNormalized(priority?: number): number {
  switch (priority) {
    case 1:
      return 0; // Urgent
    case 2:
      return 1; // High
    case 3:
      return 2; // Medium
    case 4:
      return 3; // Low
    default:
      return 4; // None / unset
  }
}

export interface CompositeFactoryTrackerFetchResult {
  itemsByKind: Record<FactoryTrackerKind, FactoryTrackerWorkItem[]>;
  items: FactoryTrackerWorkItem[];
  completeByKind: Record<FactoryTrackerKind, boolean>;
  succeededByKind: Record<FactoryTrackerKind, boolean>;
  warnings: string[];
  linearWorkflowStatuses?: FactoryTrackerWorkflowStatus[];
  linearIssueCounts?: FactoryTrackerFetchResult["linearIssueCounts"];
  atlassianIssueCounts?: FactoryTrackerFetchResult["atlassianIssueCounts"];
}

export interface CompositeFactoryTracker {
  readonly adapters: Readonly<Partial<Record<FactoryTrackerKind, FactoryTracker>>>;
  checkAvailability(input: {
    projectKey: string;
    config?: FactoryDeliveryLoopConfig;
    signal?: AbortSignal;
  }): Promise<FactoryDeliveryLoopTrackerAvailability>;
  fetchCandidates(input: FactoryTrackerFetchCandidatesInput): Promise<CompositeFactoryTrackerFetchResult>;
  fetchByIds(input: FactoryTrackerFetchByIdsInput & {
    kind?: FactoryTrackerKind;
  }): Promise<FactoryTrackerFetchResult>;
  transitionState(input: FactoryTrackerTransitionStateInput): Promise<FactoryTrackerTransitionResult | void>;
  postComment(input: FactoryTrackerPostCommentInput): Promise<void>;
  applyLabel(input: FactoryTrackerApplyLabelInput): Promise<void>;
}

function makeAbortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function inferTrackerKindFromId(id: string): FactoryTrackerKind | undefined {
  if (id.startsWith("local-todo:") || id.startsWith("local-brief:") || id.startsWith("local:")) {
    return "local";
  }
  if (id.startsWith("github:") || /^#\d+$/.test(id)) {
    return "github";
  }
  if (id.startsWith("atlassian:")) {
    return "atlassian";
  }
  if (/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(id)) {
    return "linear";
  }
  return undefined;
}

/**
 * Orchestrates multiple `FactoryTracker` adapters behind one normalized intake
 * and mutation boundary. Routes every state transition, comment, and label
 * strictly to the adapter owning `input.source`.
 */
export function createCompositeFactoryTracker(
  adapters: Partial<Record<FactoryTrackerKind, FactoryTracker>>,
): CompositeFactoryTracker {
  const adapterMap: Partial<Record<FactoryTrackerKind, FactoryTracker>> = {
    ...(adapters.local ? { local: adapters.local } : {}),
    ...(adapters.github ? { github: adapters.github } : {}),
    ...(adapters.linear ? { linear: adapters.linear } : {}),
    ...(adapters.atlassian ? { atlassian: adapters.atlassian } : {}),
  };

  function resolveAdapter(source?: FactoryDeliveryLoopIssueSource): FactoryTracker | undefined {
    return adapterMap[trackerKindForIssueSource(source)];
  }

  return {
    adapters: adapterMap,

    async checkAvailability(input): Promise<FactoryDeliveryLoopTrackerAvailability> {
      const checkKind = async (kind: FactoryTrackerKind): Promise<boolean> => {
        const adapter = adapterMap[kind];
        if (!adapter) return false;
        if (!adapter.isAvailable) return true;
        try {
          return await adapter.isAvailable(input);
        } catch {
          return false;
        }
      };
      const [local, github, linear, atlassian] = await Promise.all([
        checkKind("local"),
        checkKind("github"),
        checkKind("linear"),
        checkKind("atlassian"),
      ]);
      return { local, github, linear, atlassian };
    },

    async fetchCandidates(input): Promise<CompositeFactoryTrackerFetchResult> {
      if (input.signal.aborted) {
        throw makeAbortError("Factory tracker sync aborted.");
      }
      const enabledKinds = resolveEnabledTrackers({
        config: input.config,
        policy: input.policy,
      });

      const itemsByKind: Record<FactoryTrackerKind, FactoryTrackerWorkItem[]> = {
        local: [],
        github: [],
        linear: [],
        atlassian: [],
      };
      const completeByKind: Record<FactoryTrackerKind, boolean> = {
        local: false,
        github: false,
        linear: false,
        atlassian: false,
      };
      const succeededByKind: Record<FactoryTrackerKind, boolean> = {
        local: false,
        github: false,
        linear: false,
        atlassian: false,
      };
      const warnings: string[] = [];
      let linearWorkflowStatuses: FactoryTrackerWorkflowStatus[] | undefined;
      let linearIssueCounts: FactoryTrackerFetchResult["linearIssueCounts"];
      let atlassianIssueCounts: FactoryTrackerFetchResult["atlassianIssueCounts"];

      for (const kind of enabledKinds) {
        if (input.signal.aborted) {
          throw makeAbortError("Factory tracker sync aborted.");
        }
        const adapter = adapterMap[kind];
        if (!adapter) continue;
        try {
          const result = await adapter.fetchCandidates(input);
          if (input.signal.aborted) {
            throw makeAbortError("Factory tracker sync aborted.");
          }
          itemsByKind[kind] = result.items;
          completeByKind[kind] = result.complete;
          succeededByKind[kind] = true;
          if (result.warnings.length > 0) {
            warnings.push(...result.warnings);
          }
          if (kind === "linear" && result.workflowStatuses) {
            linearWorkflowStatuses = result.workflowStatuses;
          }
          if (kind === "linear") linearIssueCounts = result.linearIssueCounts;
          if (kind === "atlassian") atlassianIssueCounts = result.atlassianIssueCounts;
        } catch (error) {
          if (input.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
            throw error;
          }
          const detail = error instanceof Error ? error.message : String(error);
          const prefix = kind === "local"
            ? "Local work item sync failed"
            : kind === "github"
              ? "GitHub issue sync failed"
              : kind === "atlassian"
                ? "Jira sync failed"
                : "Linear sync failed";
          warnings.push(`${prefix}: ${detail}`);
        }
      }

      const items: FactoryTrackerWorkItem[] = [];
      const seenIds = new Set<string>();
      for (const kind of FACTORY_TRACKER_KINDS) {
        for (const item of itemsByKind[kind]) {
          if (seenIds.has(item.id)) continue;
          seenIds.add(item.id);
          items.push(item);
        }
      }

      return {
        itemsByKind,
        items,
        completeByKind,
        succeededByKind,
        warnings,
        ...(linearWorkflowStatuses ? { linearWorkflowStatuses } : {}),
        ...(linearIssueCounts ? { linearIssueCounts } : {}),
        ...(atlassianIssueCounts ? { atlassianIssueCounts } : {}),
      };
    },

    async fetchByIds(input): Promise<FactoryTrackerFetchResult> {
      if (input.signal.aborted) {
        throw makeAbortError("Factory tracker fetchByIds aborted.");
      }
      const uniqueIds = [...new Set(input.ids.map((id) => id.trim()).filter(Boolean))];
      if (uniqueIds.length === 0) {
        return { items: [], complete: true, warnings: [] };
      }

      const idsByKind: Record<FactoryTrackerKind, string[]> = {
        local: [],
        github: [],
        linear: [],
        atlassian: [],
      };
      if (input.kind) {
        idsByKind[input.kind].push(...uniqueIds);
      } else {
        const persistedKindById = new Map<string, FactoryTrackerKind>();
        for (const persisted of input.persistedIssues ?? []) {
          persistedKindById.set(persisted.id, trackerKindForIssueSource(persisted.source));
          persistedKindById.set(persisted.key, trackerKindForIssueSource(persisted.source));
        }
        for (const id of uniqueIds) {
          const inferred = persistedKindById.get(id) ?? inferTrackerKindFromId(id);
          if (inferred) {
            idsByKind[inferred].push(id);
          } else {
            // Unknown ID format (e.g. UUID): query registered adapters that can resolve it.
            for (const kind of FACTORY_TRACKER_KINDS) {
              if (adapterMap[kind]) idsByKind[kind].push(id);
            }
          }
        }
      }

      const items: FactoryTrackerWorkItem[] = [];
      const seenIds = new Set<string>();
      const warnings: string[] = [];
      let allComplete = true;

      for (const kind of FACTORY_TRACKER_KINDS) {
        const requested = idsByKind[kind];
        if (requested.length === 0) continue;
        const adapter = adapterMap[kind];
        if (!adapter) {
          allComplete = false;
          continue;
        }
        if (input.signal.aborted) {
          throw makeAbortError("Factory tracker fetchByIds aborted.");
        }
        try {
          const result = await adapter.fetchByIds({
            ...input,
            ids: requested,
          });
          if (!result.complete) allComplete = false;
          if (result.warnings.length > 0) warnings.push(...result.warnings);
          for (const item of result.items) {
            if (seenIds.has(item.id)) continue;
            seenIds.add(item.id);
            items.push(item);
          }
        } catch (error) {
          if (input.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
            throw error;
          }
          allComplete = false;
          warnings.push(`${kind} fetchByIds failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      return { items, complete: allComplete && warnings.length === 0, warnings };
    },

    async transitionState(input): Promise<FactoryTrackerTransitionResult | void> {
      const adapter = resolveAdapter(input.source);
      if (!adapter) return;
      return await adapter.transitionState(input);
    },

    async postComment(input): Promise<void> {
      const adapter = resolveAdapter(input.source);
      if (!adapter) return;
      await adapter.postComment(input);
    },

    async applyLabel(input): Promise<void> {
      const adapter = resolveAdapter(input.source);
      if (!adapter) return;
      await adapter.applyLabel(input);
    },
  };
}
