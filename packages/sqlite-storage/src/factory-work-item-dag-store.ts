import {
  computeIncrementalDagFixpoint,
  detectExternalTrackerCycles,
  getEffectiveForwardNeighbors,
  isEdgeWithinCyclicScc,
  validateDagEdgeShape,
  validateDagStatus,
  validateFailurePolicy,
  validateWorkItemDagPlan,
  wouldEdgeCreateCycle,
  type DagEdgeCore,
  type DagGraphAccessor,
  type DagNodeCore,
  type FactoryWorkItemDagStore,
} from "@pwragent/owner-core/factory-work-item-dag";
import {
  FactoryWorkItemDagError,
  isBlockingDagEdgeKind,
  isDagTerminalStatus,
  type FactoryWorkItemDagCascadedNode,
  type FactoryWorkItemDagClaimNextInput,
  type FactoryWorkItemDagEdge,
  type FactoryWorkItemDagEdgeInput,
  type FactoryWorkItemDagEdgeKind,
  type FactoryWorkItemDagEdgeSource,
  type FactoryWorkItemDagEvent,
  type FactoryWorkItemDagFailurePolicy,
  type FactoryWorkItemDagMutationResult,
  type FactoryWorkItemDagNode,
  type FactoryWorkItemDagNodeInput,
  type FactoryWorkItemDagPlanInput,
  type FactoryWorkItemDagPlanResult,
  type FactoryWorkItemDagSnapshot,
  type FactoryWorkItemDagStatus,
  type FactoryWorkItemDagSyncResult,
  type FactoryWorkItemDagWaitGate,
} from "@pwragent/shared/factory-work-item-dag";
import type { FactoryDeliveryLoopIssueSource } from "@pwragent/shared/factory-delivery-loop";
import type { StateDb } from "./state-db";

export const FACTORY_WORK_ITEM_DAG_SCHEMA = `
CREATE TABLE IF NOT EXISTS factory_work_item_dag_nodes (
  project_key TEXT NOT NULL,
  id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'linear',
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('backlog', 'open', 'in_progress', 'done', 'failed', 'canceled', 'requires_human')),
  priority INTEGER NOT NULL DEFAULT 2,
  failure_policy TEXT NOT NULL DEFAULT 'hold'
    CHECK (failure_policy IN ('hold', 'cascade')),
  is_blocked INTEGER NOT NULL DEFAULT 0 CHECK (is_blocked IN (0, 1)),
  blocked_reason TEXT,
  blocker_ids_json TEXT NOT NULL DEFAULT '[]',
  claimed_by TEXT,
  claimed_at INTEGER,
  claim_lease_until INTEGER,
  external_url TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_key, id)
);
CREATE INDEX IF NOT EXISTS idx_factory_dag_nodes_ready
  ON factory_work_item_dag_nodes(project_key, priority, created_at, id)
  WHERE is_blocked = 0 AND status IN ('open', 'in_progress');
CREATE INDEX IF NOT EXISTS idx_factory_dag_nodes_key
  ON factory_work_item_dag_nodes(project_key, item_key);

CREATE TABLE IF NOT EXISTS factory_work_item_dag_edges (
  project_key TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  kind TEXT NOT NULL
    CHECK (kind IN ('blocks', 'conditional-blocks', 'parent-child', 'waits-for', 'discovered-from')),
  wait_gate TEXT
    CHECK (wait_gate IS NULL OR wait_gate IN ('all-children', 'any-children')),
  failure_policy TEXT
    CHECK (failure_policy IS NULL OR failure_policy IN ('hold', 'cascade')),
  source TEXT NOT NULL DEFAULT 'local',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_key, from_id, to_id, kind),
  FOREIGN KEY (project_key, from_id) REFERENCES factory_work_item_dag_nodes(project_key, id) ON DELETE CASCADE,
  FOREIGN KEY (project_key, to_id) REFERENCES factory_work_item_dag_nodes(project_key, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_factory_dag_edges_from
  ON factory_work_item_dag_edges(project_key, from_id, kind);
CREATE INDEX IF NOT EXISTS idx_factory_dag_edges_to
  ON factory_work_item_dag_edges(project_key, to_id, kind);
CREATE INDEX IF NOT EXISTS idx_factory_dag_edges_source
  ON factory_work_item_dag_edges(project_key, source);
`;

interface DagNodeRow {
  project_key: string;
  id: string;
  item_key: string;
  title: string;
  source: string;
  status: string;
  priority: number;
  failure_policy: string;
  is_blocked: number;
  blocked_reason: string | null;
  blocker_ids_json: string;
  claimed_by: string | null;
  claimed_at: number | null;
  claim_lease_until: number | null;
  external_url: string | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
}

interface DagEdgeRow {
  project_key: string;
  from_id: string;
  to_id: string;
  kind: string;
  wait_gate: string | null;
  failure_policy: string | null;
  source: string;
  created_at: number;
}

function parseBlockerIds(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

const EXTERNAL_CYCLE_METADATA_KEY = "__dagExternalCycleBySource";

function parseMetadata(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function extractExternalCycleBySource(raw: string | null): Record<string, string[]> {
  const parsed = parseMetadata(raw);
  const rawMap = parsed?.[EXTERNAL_CYCLE_METADATA_KEY];
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) {
    return {};
  }
  const result: Record<string, string[]> = {};
  for (const [source, value] of Object.entries(rawMap as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    const peers = [...new Set(value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0))].sort();
    if (peers.length > 0) {
      result[source] = peers;
    }
  }
  return result;
}

function extractAllExternalCycleBlockerIds(raw: string | null): string[] {
  const bySource = extractExternalCycleBySource(raw);
  const all = new Set<string>();
  for (const peers of Object.values(bySource)) {
    for (const peer of peers) {
      all.add(peer);
    }
  }
  return [...all].sort();
}

function stripInternalMetadata(metadata?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!metadata) return undefined;
  let hasUserKey = false;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (key === EXTERNAL_CYCLE_METADATA_KEY) continue;
    cleaned[key] = value;
    hasUserKey = true;
  }
  return hasUserKey ? cleaned : undefined;
}

function composeMetadataJson(
  userMetadata: Record<string, unknown> | undefined,
  externalCycleBySource: Record<string, string[]>,
): string | null {
  const cleanedUser = stripInternalMetadata(userMetadata);
  const cycleSources = Object.keys(externalCycleBySource).sort();
  if (!cleanedUser && cycleSources.length === 0) {
    return null;
  }
  const combined: Record<string, unknown> = cleanedUser ? { ...cleanedUser } : {};
  if (cycleSources.length > 0) {
    const normalizedCycles: Record<string, string[]> = {};
    for (const src of cycleSources) {
      const peers = [...new Set(externalCycleBySource[src] ?? [])].sort();
      if (peers.length > 0) {
        normalizedCycles[src] = peers;
      }
    }
    if (Object.keys(normalizedCycles).length > 0) {
      combined[EXTERNAL_CYCLE_METADATA_KEY] = normalizedCycles;
    }
  }
  return serializeMetadata(combined);
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function mapNodeRow(row: DagNodeRow): FactoryWorkItemDagNode {
  const metadata = stripInternalMetadata(parseMetadata(row.metadata_json));
  return {
    projectKey: row.project_key,
    id: row.id,
    key: row.item_key,
    title: row.title,
    source: row.source as FactoryDeliveryLoopIssueSource,
    status: row.status as FactoryWorkItemDagStatus,
    priority: row.priority,
    failurePolicy: row.failure_policy as FactoryWorkItemDagFailurePolicy,
    isBlocked: row.is_blocked === 1,
    ...(row.blocked_reason !== null ? { blockedReason: row.blocked_reason } : {}),
    blockerIds: parseBlockerIds(row.blocker_ids_json),
    ...(row.claimed_by !== null ? { claimedBy: row.claimed_by } : {}),
    ...(row.claimed_at !== null ? { claimedAt: row.claimed_at } : {}),
    ...(row.claim_lease_until !== null ? { claimLeaseUntil: row.claim_lease_until } : {}),
    ...(row.external_url !== null ? { externalUrl: row.external_url } : {}),
    ...(metadata ? { metadata } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapNodeRowToCore(row: DagNodeRow): DagNodeCore {
  const mapped = mapNodeRow(row);
  const externalCycleBlockerIds = extractAllExternalCycleBlockerIds(row.metadata_json);
  return externalCycleBlockerIds.length > 0
    ? { ...mapped, externalCycleBlockerIds }
    : mapped;
}

function mapEdgeRow(row: DagEdgeRow): FactoryWorkItemDagEdge {
  return {
    projectKey: row.project_key,
    fromId: row.from_id,
    toId: row.to_id,
    kind: row.kind as FactoryWorkItemDagEdgeKind,
    ...(row.wait_gate !== null ? { waitGate: row.wait_gate as FactoryWorkItemDagWaitGate } : {}),
    ...(row.failure_policy !== null ? { failurePolicy: row.failure_policy as FactoryWorkItemDagFailurePolicy } : {}),
    source: row.source as FactoryWorkItemDagEdgeSource,
    createdAt: row.created_at,
  };
}

function serializeMetadata(metadata?: Record<string, unknown>): string | null {
  if (!metadata) return null;
  const keys = Object.keys(metadata).sort();
  if (keys.length === 0) return null;
  const sorted: Record<string, unknown> = {};
  for (const key of keys) {
    sorted[key] = metadata[key];
  }
  return JSON.stringify(sorted);
}

function emptyMutationResult(): FactoryWorkItemDagMutationResult {
  return {
    changedCount: 0,
    unblockedNodeIds: [],
    newlyBlockedNodeIds: [],
    cascadedNodes: [],
  };
}

function edgeCompositeKey(fromId: string, toId: string, kind: FactoryWorkItemDagEdgeKind): string {
  return `${fromId}\0${toId}\0${kind}`;
}

export class SqliteFactoryWorkItemDagStore implements FactoryWorkItemDagStore {
  private readonly listeners = new Set<(event: FactoryWorkItemDagEvent) => void>();

  constructor(
    private readonly state: StateDb,
    private readonly clock: () => number = Date.now,
  ) {}

  subscribe(listener: (event: FactoryWorkItemDagEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitEvent(event: FactoryWorkItemDagEvent): void {
    if (this.listeners.size === 0) return;
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private emitMutationEvents(
    projectKey: string,
    result: FactoryWorkItemDagMutationResult,
    at: number,
    fallbackKind?: FactoryWorkItemDagEvent["kind"],
  ): void {
    if (
      result.unblockedNodeIds.length === 0
      && result.newlyBlockedNodeIds.length === 0
      && result.cascadedNodes.length === 0
      && !fallbackKind
    ) {
      return;
    }
    const kind: FactoryWorkItemDagEvent["kind"] = fallbackKind
      ?? (result.unblockedNodeIds.length > 0
        ? "unblocked"
        : result.cascadedNodes.length > 0
          ? "cascaded"
          : "blocked");
    this.emitEvent({
      projectKey,
      kind,
      at,
      unblockedNodeIds: result.unblockedNodeIds,
      newlyBlockedNodeIds: result.newlyBlockedNodeIds,
      cascadedNodes: result.cascadedNodes,
    });
  }

  getNode(projectKey: string, id: string): FactoryWorkItemDagNode | undefined {
    const row = this.state.raw.prepare(`
      SELECT * FROM factory_work_item_dag_nodes
      WHERE project_key = ? AND id = ?
    `).get(projectKey, id) as DagNodeRow | undefined;
    return row ? mapNodeRow(row) : undefined;
  }

  listNodes(
    projectKey: string,
    filter?: {
      status?: FactoryWorkItemDagStatus;
      isBlocked?: boolean;
      source?: FactoryDeliveryLoopIssueSource;
    },
  ): FactoryWorkItemDagNode[] {
    if (!filter || (filter.status === undefined && filter.isBlocked === undefined && filter.source === undefined)) {
      const rows = this.state.raw.prepare(`
        SELECT * FROM factory_work_item_dag_nodes
        WHERE project_key = ?
        ORDER BY priority ASC, created_at ASC, id ASC
      `).all(projectKey) as DagNodeRow[];
      return rows.map(mapNodeRow);
    }

    const statusParam = filter.status ?? null;
    const blockedParam = filter.isBlocked === undefined ? null : (filter.isBlocked ? 1 : 0);
    const sourceParam = filter.source ?? null;
    const rows = this.state.raw.prepare(`
      SELECT * FROM factory_work_item_dag_nodes
      WHERE project_key = ?
        AND (? IS NULL OR status = ?)
        AND (? IS NULL OR is_blocked = ?)
        AND (? IS NULL OR source = ?)
      ORDER BY priority ASC, created_at ASC, id ASC
    `).all(
      projectKey,
      statusParam,
      statusParam,
      blockedParam,
      blockedParam,
      sourceParam,
      sourceParam,
    ) as DagNodeRow[];
    return rows.map(mapNodeRow);
  }

  listEdges(projectKey: string): FactoryWorkItemDagEdge[] {
    const rows = this.state.raw.prepare(`
      SELECT * FROM factory_work_item_dag_edges
      WHERE project_key = ?
      ORDER BY from_id ASC, to_id ASC, kind ASC
    `).all(projectKey) as DagEdgeRow[];
    return rows.map(mapEdgeRow);
  }

  listReadyFront(
    projectKey: string,
    options?: {
      limit?: number;
      now?: number;
      sources?: readonly FactoryDeliveryLoopIssueSource[];
    },
  ): FactoryWorkItemDagNode[] {
    const now = options?.now ?? this.clock();
    const limit = options?.limit !== undefined && Number.isInteger(options.limit) && options.limit > 0
      ? options.limit
      : 500;
    const sources = options?.sources;
    if (sources && sources.length > 0) {
      const sourcesJson = JSON.stringify(sources);
      const rows = this.state.raw.prepare(`
        SELECT * FROM factory_work_item_dag_nodes
        WHERE project_key = ?
          AND is_blocked = 0
          AND status IN ('open', 'in_progress')
          AND (
            (status = 'open' AND claimed_by IS NULL)
            OR (claimed_by IS NOT NULL AND claim_lease_until IS NOT NULL AND claim_lease_until <= ?)
          )
          AND source IN (SELECT value FROM json_each(?))
        ORDER BY priority ASC, created_at ASC, id ASC
        LIMIT ?
      `).all(projectKey, now, sourcesJson, limit) as DagNodeRow[];
      return rows.map(mapNodeRow);
    }

    const rows = this.state.raw.prepare(`
      SELECT * FROM factory_work_item_dag_nodes
      WHERE project_key = ?
        AND is_blocked = 0
        AND status IN ('open', 'in_progress')
        AND (
          (status = 'open' AND claimed_by IS NULL)
          OR (claimed_by IS NOT NULL AND claim_lease_until IS NOT NULL AND claim_lease_until <= ?)
        )
      ORDER BY priority ASC, created_at ASC, id ASC
      LIMIT ?
    `).all(projectKey, now, limit) as DagNodeRow[];
    return rows.map(mapNodeRow);
  }

  getSnapshot(projectKey: string): FactoryWorkItemDagSnapshot {
    const nodes = this.listNodes(projectKey);
    const edges = this.listEdges(projectKey);
    const now = this.clock();
    const readyFrontIds = nodes
      .filter((node) => (
        !node.isBlocked
        && (
          (node.status === "open" && !node.claimedBy)
          || (
            (node.status === "open" || node.status === "in_progress")
            && Boolean(node.claimedBy)
            && node.claimLeaseUntil !== undefined
            && node.claimLeaseUntil <= now
          )
        )
      ))
      .map((node) => node.id);
    return {
      projectKey,
      nodes,
      edges,
      readyFrontIds,
    };
  }

  private createTxGraphAccessor(projectKey: string): DagGraphAccessor {
    const db = this.state.raw;
    const nodeStmt = db.prepare(`
      SELECT * FROM factory_work_item_dag_nodes
      WHERE project_key = ? AND id = ?
    `);
    const outStmt = db.prepare(`
      SELECT from_id, to_id, kind, wait_gate, failure_policy
      FROM factory_work_item_dag_edges
      WHERE project_key = ? AND from_id = ?
    `);
    const inStmt = db.prepare(`
      SELECT from_id, to_id, kind, wait_gate, failure_policy
      FROM factory_work_item_dag_edges
      WHERE project_key = ? AND to_id = ?
    `);

    const nodeCache = new Map<string, DagNodeCore | null>();
    const outCache = new Map<string, DagEdgeCore[]>();
    const inCache = new Map<string, DagEdgeCore[]>();

    const toEdgeCore = (row: {
      from_id: string;
      to_id: string;
      kind: string;
      wait_gate: string | null;
      failure_policy: string | null;
    }): DagEdgeCore => ({
      fromId: row.from_id,
      toId: row.to_id,
      kind: row.kind as FactoryWorkItemDagEdgeKind,
      ...(row.wait_gate !== null ? { waitGate: row.wait_gate as FactoryWorkItemDagWaitGate } : {}),
      ...(row.failure_policy !== null
        ? { failurePolicy: row.failure_policy as FactoryWorkItemDagFailurePolicy }
        : {}),
    });

    return {
      getNode: (id: string) => {
        if (nodeCache.has(id)) {
          return nodeCache.get(id) ?? undefined;
        }
        const row = nodeStmt.get(projectKey, id) as DagNodeRow | undefined;
        const mapped = row ? mapNodeRowToCore(row) : null;
        nodeCache.set(id, mapped);
        return mapped ?? undefined;
      },
      getOutgoingEdges: (fromId: string) => {
        const cached = outCache.get(fromId);
        if (cached) return cached;
        const rows = outStmt.all(projectKey, fromId) as Array<{
          from_id: string;
          to_id: string;
          kind: string;
          wait_gate: string | null;
          failure_policy: string | null;
        }>;
        const edges = rows.map(toEdgeCore);
        outCache.set(fromId, edges);
        return edges;
      },
      getIncomingEdges: (toId: string) => {
        const cached = inCache.get(toId);
        if (cached) return cached;
        const rows = inStmt.all(projectKey, toId) as Array<{
          from_id: string;
          to_id: string;
          kind: string;
          wait_gate: string | null;
          failure_policy: string | null;
        }>;
        const edges = rows.map(toEdgeCore);
        inCache.set(toId, edges);
        return edges;
      },
    };
  }

  /**
   * Runs incremental fixpoint propagation strictly inside an open transaction
   * and issues UPDATE statements ONLY for nodes whose persisted state changed.
   */
  private applyIncrementalFixpointInTx(
    projectKey: string,
    seedNodeIds: readonly string[],
    now: number,
  ): FactoryWorkItemDagMutationResult {
    if (seedNodeIds.length === 0) return emptyMutationResult();

    const accessor = this.createTxGraphAccessor(projectKey);
    const updates = computeIncrementalDagFixpoint(seedNodeIds, accessor);
    const changedUpdates = updates.filter((update) => update.changed);

    const db = this.state.raw;
    const updateNormalStmt = db.prepare(`
      UPDATE factory_work_item_dag_nodes
      SET status = ?, is_blocked = ?, blocked_reason = ?, blocker_ids_json = ?, updated_at = ?
      WHERE project_key = ? AND id = ?
    `);
    const updateCascadedStmt = db.prepare(`
      UPDATE factory_work_item_dag_nodes
      SET status = ?, is_blocked = ?, blocked_reason = ?, blocker_ids_json = ?,
          claimed_by = NULL, claimed_at = NULL, claim_lease_until = NULL, updated_at = ?
      WHERE project_key = ? AND id = ?
    `);

    const unblockedNodeIds: string[] = [];
    const newlyBlockedNodeIds: string[] = [];
    const cascadedNodes: FactoryWorkItemDagCascadedNode[] = [];

    for (const update of changedUpdates) {
      const blockerIdsJson = JSON.stringify(update.nextBlockerIds);
      const blockedReason = update.nextBlockedReason ?? null;
      if (update.cascaded) {
        updateCascadedStmt.run(
          update.nextStatus,
          update.nextIsBlocked ? 1 : 0,
          blockedReason,
          blockerIdsJson,
          now,
          projectKey,
          update.id,
        );
        cascadedNodes.push(update.cascaded);
      } else {
        updateNormalStmt.run(
          update.nextStatus,
          update.nextIsBlocked ? 1 : 0,
          blockedReason,
          blockerIdsJson,
          now,
          projectKey,
          update.id,
        );
      }

      if (update.previousIsBlocked && !update.nextIsBlocked && !isDagTerminalStatus(update.nextStatus)) {
        unblockedNodeIds.push(update.id);
      } else if (!update.previousIsBlocked && update.nextIsBlocked) {
        newlyBlockedNodeIds.push(update.id);
      }
    }

    return {
      changedCount: changedUpdates.length,
      unblockedNodeIds,
      newlyBlockedNodeIds,
      cascadedNodes,
    };
  }

  upsertNode(input: FactoryWorkItemDagNodeInput): FactoryWorkItemDagMutationResult {
    const { projectKey, ...rest } = input;
    return this.upsertNodesBatch(projectKey, [rest], input.now);
  }

  upsertNodesBatch(
    projectKey: string,
    nodes: readonly Omit<FactoryWorkItemDagNodeInput, "projectKey">[],
    nowInput?: number,
  ): FactoryWorkItemDagMutationResult {
    if (nodes.length === 0) return emptyMutationResult();
    const now = nowInput ?? this.clock();

    const normalized = nodes.map((node) => {
      const id = node.id.trim();
      const key = node.key.trim();
      const title = node.title.trim();
      if (!id || !key || !title) {
        throw new FactoryWorkItemDagError(
          "invalid_plan",
          "DAG node must specify non-empty id, key, and title.",
        );
      }
      const status = node.status !== undefined ? validateDagStatus(node.status) : "open";
      const failurePolicy = node.failurePolicy !== undefined
        ? validateFailurePolicy(node.failurePolicy)
        : "hold";
      const priority = typeof node.priority === "number" && Number.isInteger(node.priority)
        ? node.priority
        : 2;
      return {
        id,
        key,
        title,
        source: node.source ?? "linear" as FactoryDeliveryLoopIssueSource,
        status,
        priority,
        failurePolicy,
        externalUrl: node.externalUrl?.trim() || null,
        metadata: node.metadata,
      };
    });

    const idsJson = JSON.stringify(normalized.map((entry) => entry.id));
    const existingRows = this.state.raw.prepare(`
      SELECT * FROM factory_work_item_dag_nodes
      WHERE project_key = ? AND id IN (SELECT value FROM json_each(?))
    `).all(projectKey, idsJson) as DagNodeRow[];
    const existingById = new Map<string, DagNodeRow>();
    for (const row of existingRows) {
      existingById.set(row.id, row);
    }

    const toWrite: Array<{
      entry: (typeof normalized)[number] & { metadataJson: string | null };
      existing?: DagNodeRow;
      statusOrPolicyChanged: boolean;
    }> = [];
    for (const entry of normalized) {
      const existing = existingById.get(entry.id);
      const preservedCycles = existing ? extractExternalCycleBySource(existing.metadata_json) : {};
      const metadataJson = composeMetadataJson(entry.metadata, preservedCycles);
      const shouldClearClaim = entry.status === "open"
        || entry.status === "backlog"
        || isDagTerminalStatus(entry.status);
      const hasStrandedClaim = Boolean(existing && shouldClearClaim && existing.claimed_by !== null);
      if (
        existing
        && !hasStrandedClaim
        && existing.item_key === entry.key
        && existing.title === entry.title
        && existing.source === entry.source
        && existing.status === entry.status
        && existing.priority === entry.priority
        && existing.failure_policy === entry.failurePolicy
        && existing.external_url === entry.externalUrl
        && existing.metadata_json === metadataJson
      ) {
        continue;
      }
      const statusOrPolicyChanged = !existing
        || existing.status !== entry.status
        || existing.failure_policy !== entry.failurePolicy
        || existing.item_key !== entry.key;
      toWrite.push({ entry: { ...entry, metadataJson }, existing, statusOrPolicyChanged });
    }

    if (toWrite.length === 0) {
      return emptyMutationResult();
    }

    const db = this.state.raw;
    let fixpointResult = emptyMutationResult();
    const write = db.transaction(() => {
      const insertStmt = db.prepare(`
        INSERT INTO factory_work_item_dag_nodes (
          project_key, id, item_key, title, source, status, priority,
          failure_policy, is_blocked, blocked_reason, blocker_ids_json,
          claimed_by, claimed_at, claim_lease_until, external_url, metadata_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, '[]', NULL, NULL, NULL, ?, ?, ?, ?)
        ON CONFLICT (project_key, id) DO UPDATE SET
          item_key = excluded.item_key,
          title = excluded.title,
          source = excluded.source,
          status = excluded.status,
          priority = excluded.priority,
          failure_policy = excluded.failure_policy,
          external_url = excluded.external_url,
          metadata_json = excluded.metadata_json,
          claimed_by = CASE
            WHEN excluded.status IN ('open', 'backlog', 'done', 'failed', 'canceled') THEN NULL
            ELSE factory_work_item_dag_nodes.claimed_by
          END,
          claimed_at = CASE
            WHEN excluded.status IN ('open', 'backlog', 'done', 'failed', 'canceled') THEN NULL
            ELSE factory_work_item_dag_nodes.claimed_at
          END,
          claim_lease_until = CASE
            WHEN excluded.status IN ('open', 'backlog', 'done', 'failed', 'canceled') THEN NULL
            ELSE factory_work_item_dag_nodes.claim_lease_until
          END,
          updated_at = excluded.updated_at
      `);

      const fixpointSeeds: string[] = [];
      for (const item of toWrite) {
        insertStmt.run(
          projectKey,
          item.entry.id,
          item.entry.key,
          item.entry.title,
          item.entry.source,
          item.entry.status,
          item.entry.priority,
          item.entry.failurePolicy,
          item.entry.externalUrl,
          item.entry.metadataJson,
          now,
          now,
        );
        if (item.statusOrPolicyChanged) {
          fixpointSeeds.push(item.entry.id);
        }
      }

      if (fixpointSeeds.length > 0) {
        fixpointResult = this.applyIncrementalFixpointInTx(projectKey, fixpointSeeds, now);
      }
    });
    write.immediate();

    const combined: FactoryWorkItemDagMutationResult = {
      changedCount: toWrite.length + fixpointResult.changedCount,
      unblockedNodeIds: fixpointResult.unblockedNodeIds,
      newlyBlockedNodeIds: fixpointResult.newlyBlockedNodeIds,
      cascadedNodes: fixpointResult.cascadedNodes,
    };
    this.emitMutationEvents(projectKey, combined, now);
    return combined;
  }

  addEdge(input: FactoryWorkItemDagEdgeInput): FactoryWorkItemDagMutationResult {
    validateDagEdgeShape(input);
    const projectKey = input.projectKey.trim();
    const fromId = input.fromId.trim();
    const toId = input.toId.trim();
    const source: FactoryWorkItemDagEdgeSource = input.source ?? "local";
    const now = input.now ?? this.clock();

    // Fast read-only no-op check before acquiring writer lock.
    const existingEdge = this.state.raw.prepare(`
      SELECT wait_gate, failure_policy, source FROM factory_work_item_dag_edges
      WHERE project_key = ? AND from_id = ? AND to_id = ? AND kind = ?
    `).get(projectKey, fromId, toId, input.kind) as {
      wait_gate: string | null;
      failure_policy: string | null;
      source: string;
    } | undefined;
    const nextWaitGate = input.waitGate ?? null;
    const nextPolicy = input.failurePolicy ?? null;
    if (
      existingEdge
      && existingEdge.wait_gate === nextWaitGate
      && existingEdge.failure_policy === nextPolicy
      && existingEdge.source === source
    ) {
      return emptyMutationResult();
    }

    const db = this.state.raw;
    let fixpointResult = emptyMutationResult();
    const write = db.transaction(() => {
      const fromRow = db.prepare(`
        SELECT id FROM factory_work_item_dag_nodes WHERE project_key = ? AND id = ?
      `).get(projectKey, fromId) as { id: string } | undefined;
      if (!fromRow) {
        throw new FactoryWorkItemDagError(
          "node_not_found",
          `Source node '${fromId}' was not found in project '${projectKey}'.`,
          { nodeId: fromId },
        );
      }
      const toRow = db.prepare(`
        SELECT id FROM factory_work_item_dag_nodes WHERE project_key = ? AND id = ?
      `).get(projectKey, toId) as { id: string } | undefined;
      if (!toRow) {
        throw new FactoryWorkItemDagError(
          "node_not_found",
          `Target node '${toId}' was not found in project '${projectKey}'.`,
          { nodeId: toId },
        );
      }

      const currentEdge = db.prepare(`
        SELECT wait_gate, failure_policy, source FROM factory_work_item_dag_edges
        WHERE project_key = ? AND from_id = ? AND to_id = ? AND kind = ?
      `).get(projectKey, fromId, toId, input.kind) as {
        wait_gate: string | null;
        failure_policy: string | null;
        source: string;
      } | undefined;

      if (!currentEdge) {
        // Strict write-time cycle check inside the same IMMEDIATE transaction!
        const accessor = this.createTxGraphAccessor(projectKey);
        const cycle = wouldEdgeCreateCycle(
          {
            fromId,
            toId,
            kind: input.kind,
            ...(input.waitGate !== undefined ? { waitGate: input.waitGate } : {}),
            ...(input.failurePolicy !== undefined ? { failurePolicy: input.failurePolicy } : {}),
          },
          accessor,
        );
        if (cycle.hasCycle) {
          throw new FactoryWorkItemDagError(
            "cycle_detected",
            `Adding edge ${fromId} -(${input.kind})-> ${toId} creates a cycle: ${(cycle.cyclePath ?? []).join(" -> ")}.`,
            { cyclePath: cycle.cyclePath, fromId, toId, kind: input.kind },
          );
        }
      }

      db.prepare(`
        INSERT INTO factory_work_item_dag_edges (
          project_key, from_id, to_id, kind, wait_gate, failure_policy, source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (project_key, from_id, to_id, kind) DO UPDATE SET
          wait_gate = excluded.wait_gate,
          failure_policy = excluded.failure_policy,
          source = excluded.source
      `).run(projectKey, fromId, toId, input.kind, nextWaitGate, nextPolicy, source, now);

      if (isBlockingDagEdgeKind(input.kind)) {
        fixpointResult = this.applyIncrementalFixpointInTx(projectKey, [toId], now);
      }
    });
    write.immediate();

    const combined: FactoryWorkItemDagMutationResult = {
      changedCount: 1 + fixpointResult.changedCount,
      unblockedNodeIds: fixpointResult.unblockedNodeIds,
      newlyBlockedNodeIds: fixpointResult.newlyBlockedNodeIds,
      cascadedNodes: fixpointResult.cascadedNodes,
    };
    this.emitMutationEvents(projectKey, combined, now);
    return combined;
  }

  removeEdge(input: {
    projectKey: string;
    fromId: string;
    toId: string;
    kind: FactoryWorkItemDagEdgeKind;
    now?: number;
  }): FactoryWorkItemDagMutationResult {
    const projectKey = input.projectKey.trim();
    const fromId = input.fromId.trim();
    const toId = input.toId.trim();
    const now = input.now ?? this.clock();

    const existing = this.state.raw.prepare(`
      SELECT 1 FROM factory_work_item_dag_edges
      WHERE project_key = ? AND from_id = ? AND to_id = ? AND kind = ?
    `).get(projectKey, fromId, toId, input.kind);
    if (!existing) {
      return emptyMutationResult();
    }

    const db = this.state.raw;
    let fixpointResult = emptyMutationResult();
    const write = db.transaction(() => {
      // If removing a parent-child edge, collect waiters of `fromId` BEFORE deletion
      // so waits-for join gates watching `fromId`'s children are re-evaluated.
      const seeds = new Set<string>([toId]);
      if (input.kind === "parent-child") {
        const waiterRows = db.prepare(`
          SELECT to_id FROM factory_work_item_dag_edges
          WHERE project_key = ? AND from_id = ? AND kind = 'waits-for'
        `).all(projectKey, fromId) as Array<{ to_id: string }>;
        for (const row of waiterRows) {
          seeds.add(row.to_id);
        }
      }

      const info = db.prepare(`
        DELETE FROM factory_work_item_dag_edges
        WHERE project_key = ? AND from_id = ? AND to_id = ? AND kind = ?
      `).run(projectKey, fromId, toId, input.kind);

      if (info.changes > 0 && isBlockingDagEdgeKind(input.kind)) {
        fixpointResult = this.applyIncrementalFixpointInTx(projectKey, [...seeds], now);
      }
    });
    write.immediate();

    const combined: FactoryWorkItemDagMutationResult = {
      changedCount: 1 + fixpointResult.changedCount,
      unblockedNodeIds: fixpointResult.unblockedNodeIds,
      newlyBlockedNodeIds: fixpointResult.newlyBlockedNodeIds,
      cascadedNodes: fixpointResult.cascadedNodes,
    };
    this.emitMutationEvents(projectKey, combined, now);
    return combined;
  }

  deleteNode(input: {
    projectKey: string;
    id: string;
    now?: number;
  }): FactoryWorkItemDagMutationResult {
    const projectKey = input.projectKey.trim();
    const id = input.id.trim();
    const now = input.now ?? this.clock();

    const existing = this.state.raw.prepare(`
      SELECT 1 FROM factory_work_item_dag_nodes
      WHERE project_key = ? AND id = ?
    `).get(projectKey, id);
    if (!existing) {
      return emptyMutationResult();
    }

    const db = this.state.raw;
    let fixpointResult = emptyMutationResult();
    const write = db.transaction(() => {
      const accessor = this.createTxGraphAccessor(projectKey);
      const downstreamSeeds = getEffectiveForwardNeighbors(id, accessor).filter((neighbor) => neighbor !== id);

      db.prepare(`
        DELETE FROM factory_work_item_dag_edges
        WHERE project_key = ? AND (from_id = ? OR to_id = ?)
      `).run(projectKey, id, id);
      db.prepare(`
        DELETE FROM factory_work_item_dag_nodes
        WHERE project_key = ? AND id = ?
      `).run(projectKey, id);

      if (downstreamSeeds.length > 0) {
        fixpointResult = this.applyIncrementalFixpointInTx(projectKey, downstreamSeeds, now);
      }
    });
    write.immediate();

    const combined: FactoryWorkItemDagMutationResult = {
      changedCount: 1 + fixpointResult.changedCount,
      unblockedNodeIds: fixpointResult.unblockedNodeIds,
      newlyBlockedNodeIds: fixpointResult.newlyBlockedNodeIds,
      cascadedNodes: fixpointResult.cascadedNodes,
    };
    this.emitMutationEvents(projectKey, combined, now);
    return combined;
  }

  transitionNodeStatus(input: {
    projectKey: string;
    id: string;
    nextStatus: FactoryWorkItemDagStatus;
    clearClaim?: boolean;
    now?: number;
  }): FactoryWorkItemDagMutationResult {
    const projectKey = input.projectKey.trim();
    const id = input.id.trim();
    const nextStatus = validateDagStatus(input.nextStatus);
    const now = input.now ?? this.clock();

    const existing = this.state.raw.prepare(`
      SELECT status, claimed_by FROM factory_work_item_dag_nodes
      WHERE project_key = ? AND id = ?
    `).get(projectKey, id) as { status: string; claimed_by: string | null } | undefined;
    if (!existing) {
      throw new FactoryWorkItemDagError(
        "node_not_found",
        `Work-item DAG node '${id}' was not found in project '${projectKey}'.`,
        { nodeId: id },
      );
    }

    const shouldClearClaim = input.clearClaim === true
      || isDagTerminalStatus(nextStatus)
      || nextStatus === "open"
      || nextStatus === "backlog";
    if (existing.status === nextStatus && (!shouldClearClaim || existing.claimed_by === null)) {
      return emptyMutationResult();
    }

    const db = this.state.raw;
    let fixpointResult = emptyMutationResult();
    const write = db.transaction(() => {
      if (shouldClearClaim) {
        db.prepare(`
          UPDATE factory_work_item_dag_nodes
          SET status = ?, claimed_by = NULL, claimed_at = NULL, claim_lease_until = NULL,
              blocked_reason = CASE WHEN ? = 'done' THEN NULL ELSE blocked_reason END,
              updated_at = ?
          WHERE project_key = ? AND id = ?
        `).run(nextStatus, nextStatus, now, projectKey, id);
      } else {
        db.prepare(`
          UPDATE factory_work_item_dag_nodes
          SET status = ?, updated_at = ?
          WHERE project_key = ? AND id = ?
        `).run(nextStatus, now, projectKey, id);
      }
      fixpointResult = this.applyIncrementalFixpointInTx(projectKey, [id], now);
    });
    write.immediate();

    const combined: FactoryWorkItemDagMutationResult = {
      changedCount: 1 + fixpointResult.changedCount,
      unblockedNodeIds: fixpointResult.unblockedNodeIds,
      newlyBlockedNodeIds: fixpointResult.newlyBlockedNodeIds,
      cascadedNodes: fixpointResult.cascadedNodes,
    };
    this.emitMutationEvents(projectKey, combined, now);
    return combined;
  }

  createPlan(plan: FactoryWorkItemDagPlanInput): FactoryWorkItemDagPlanResult {
    const projectKey = plan.projectKey.trim();
    const now = plan.now ?? this.clock();
    const db = this.state.raw;

    let idBySymbolicKey: Record<string, string> = {};
    let createdNodeIds: string[] = [];
    let createdEdges: FactoryWorkItemDagEdge[] = [];
    let fixpointResult = emptyMutationResult();

    const write = db.transaction(() => {
      const existingNodeRows = db.prepare(`
        SELECT id FROM factory_work_item_dag_nodes WHERE project_key = ?
      `).all(projectKey) as Array<{ id: string }>;
      const existingNodeIds = new Set(existingNodeRows.map((row) => row.id));

      const existingEdgeRows = db.prepare(`
        SELECT from_id, to_id, kind, wait_gate, failure_policy
        FROM factory_work_item_dag_edges
        WHERE project_key = ?
      `).all(projectKey) as Array<{
        from_id: string;
        to_id: string;
        kind: string;
        wait_gate: string | null;
        failure_policy: string | null;
      }>;
      const existingEdges: DagEdgeCore[] = existingEdgeRows.map((row) => ({
        fromId: row.from_id,
        toId: row.to_id,
        kind: row.kind as FactoryWorkItemDagEdgeKind,
        ...(row.wait_gate !== null ? { waitGate: row.wait_gate as FactoryWorkItemDagWaitGate } : {}),
        ...(row.failure_policy !== null
          ? { failurePolicy: row.failure_policy as FactoryWorkItemDagFailurePolicy }
          : {}),
      }));

      const validated = validateWorkItemDagPlan({
        plan,
        existingNodeIds,
        existingEdges,
      });
      idBySymbolicKey = validated.idBySymbolicKey;
      createdNodeIds = validated.resolvedNodes.map((node) => node.id);

      const insertNodeStmt = db.prepare(`
        INSERT INTO factory_work_item_dag_nodes (
          project_key, id, item_key, title, source, status, priority,
          failure_policy, is_blocked, blocked_reason, blocker_ids_json,
          claimed_by, claimed_at, claim_lease_until, external_url, metadata_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, '[]', NULL, NULL, NULL, ?, ?, ?, ?)
      `);
      for (const node of validated.resolvedNodes) {
        insertNodeStmt.run(
          projectKey,
          node.id,
          node.key,
          node.title,
          node.source,
          node.status,
          node.priority,
          node.failurePolicy,
          node.externalUrl ?? null,
          serializeMetadata(node.metadata),
          now,
          now,
        );
      }

      const insertEdgeStmt = db.prepare(`
        INSERT INTO factory_work_item_dag_edges (
          project_key, from_id, to_id, kind, wait_gate, failure_policy, source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      createdEdges = [];
      for (const edge of validated.resolvedEdges) {
        insertEdgeStmt.run(
          projectKey,
          edge.fromId,
          edge.toId,
          edge.kind,
          edge.waitGate ?? null,
          edge.failurePolicy ?? null,
          edge.source,
          now,
        );
        createdEdges.push({
          projectKey,
          fromId: edge.fromId,
          toId: edge.toId,
          kind: edge.kind,
          ...(edge.waitGate !== undefined ? { waitGate: edge.waitGate } : {}),
          ...(edge.failurePolicy !== undefined ? { failurePolicy: edge.failurePolicy } : {}),
          source: edge.source,
          createdAt: now,
        });
      }

      const fixpointSeeds = new Set<string>(createdNodeIds);
      for (const edge of validated.resolvedEdges) {
        if (isBlockingDagEdgeKind(edge.kind)) {
          fixpointSeeds.add(edge.toId);
        }
      }
      fixpointResult = this.applyIncrementalFixpointInTx(projectKey, [...fixpointSeeds], now);
    });
    write.immediate();

    const idsJson = JSON.stringify(createdNodeIds);
    const nodeRows = db.prepare(`
      SELECT * FROM factory_work_item_dag_nodes
      WHERE project_key = ? AND id IN (SELECT value FROM json_each(?))
      ORDER BY priority ASC, created_at ASC, id ASC
    `).all(projectKey, idsJson) as DagNodeRow[];
    const nodes = nodeRows.map(mapNodeRow);

    const result: FactoryWorkItemDagPlanResult = {
      nodes,
      edges: createdEdges,
      idBySymbolicKey,
      changedCount: createdNodeIds.length + createdEdges.length + fixpointResult.changedCount,
      unblockedNodeIds: fixpointResult.unblockedNodeIds,
      newlyBlockedNodeIds: fixpointResult.newlyBlockedNodeIds,
      cascadedNodes: fixpointResult.cascadedNodes,
    };
    this.emitMutationEvents(projectKey, result, now, "plan_created");
    return result;
  }

  claimNext(input: FactoryWorkItemDagClaimNextInput): FactoryWorkItemDagNode | undefined {
    const projectKey = input.projectKey.trim();
    const claimantId = input.claimantId.trim();
    if (!projectKey || !claimantId) {
      throw new FactoryWorkItemDagError(
        "invalid_claim",
        "claimNext requires non-empty projectKey and claimantId.",
      );
    }
    const now = input.now ?? this.clock();
    const claimLeaseUntil = input.leaseMs !== undefined && Number.isFinite(input.leaseMs) && input.leaseMs > 0
      ? now + Math.floor(input.leaseMs)
      : null;

    const db = this.state.raw;
    let claimed: FactoryWorkItemDagNode | undefined;

    const tx = db.transaction(() => {
      let candidate: DagNodeRow | undefined;
      const hasSources = Boolean(input.sources && input.sources.length > 0);
      const hasIncludeIds = input.includeIds !== undefined;
      if (hasIncludeIds && input.includeIds!.length === 0) {
        return;
      }

      if (!hasSources && !hasIncludeIds) {
        candidate = db.prepare(`
          SELECT * FROM factory_work_item_dag_nodes
          WHERE project_key = ?
            AND is_blocked = 0
            AND status IN ('open', 'in_progress')
            AND (
              (status = 'open' AND claimed_by IS NULL)
              OR (claimed_by IS NOT NULL AND claim_lease_until IS NOT NULL AND claim_lease_until <= ?)
            )
          ORDER BY priority ASC, created_at ASC, id ASC
          LIMIT 1
        `).get(projectKey, now) as DagNodeRow | undefined;
      } else {
        const sourcesJson = hasSources ? JSON.stringify(input.sources) : null;
        const includeIdsJson = hasIncludeIds ? JSON.stringify(input.includeIds) : null;
        candidate = db.prepare(`
          SELECT * FROM factory_work_item_dag_nodes
          WHERE project_key = ?
            AND is_blocked = 0
            AND status IN ('open', 'in_progress')
            AND (
              (status = 'open' AND claimed_by IS NULL)
              OR (claimed_by IS NOT NULL AND claim_lease_until IS NOT NULL AND claim_lease_until <= ?)
            )
            AND (? IS NULL OR source IN (SELECT value FROM json_each(?)))
            AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))
          ORDER BY priority ASC, created_at ASC, id ASC
          LIMIT 1
        `).get(
          projectKey,
          now,
          sourcesJson,
          sourcesJson,
          includeIdsJson,
          includeIdsJson,
        ) as DagNodeRow | undefined;
      }

      if (!candidate) {
        return;
      }

      const updateInfo = db.prepare(`
        UPDATE factory_work_item_dag_nodes
        SET status = 'in_progress',
            claimed_by = ?,
            claimed_at = ?,
            claim_lease_until = ?,
            updated_at = ?
        WHERE project_key = ?
          AND id = ?
          AND is_blocked = 0
          AND status IN ('open', 'in_progress')
          AND (
            (status = 'open' AND claimed_by IS NULL)
            OR (claimed_by IS NOT NULL AND claim_lease_until IS NOT NULL AND claim_lease_until <= ?)
          )
      `).run(claimantId, now, claimLeaseUntil, now, projectKey, candidate.id, now);

      if (updateInfo.changes === 1) {
        claimed = mapNodeRow({
          ...candidate,
          status: "in_progress",
          claimed_by: claimantId,
          claimed_at: now,
          claim_lease_until: claimLeaseUntil,
          updated_at: now,
        });
      }
    });
    tx.immediate();

    if (claimed) {
      this.emitEvent({
        projectKey,
        kind: "claimed",
        at: now,
        unblockedNodeIds: [],
        newlyBlockedNodeIds: [],
        cascadedNodes: [],
        claimedNodeId: claimed.id,
      });
    }
    return claimed;
  }

  releaseClaim(input: {
    projectKey: string;
    id: string;
    claimantId?: string;
    nextStatus?: FactoryWorkItemDagStatus;
    now?: number;
  }): FactoryWorkItemDagNode | undefined {
    const projectKey = input.projectKey.trim();
    const id = input.id.trim();
    const nextStatus = input.nextStatus !== undefined ? validateDagStatus(input.nextStatus) : "open";
    const now = input.now ?? this.clock();

    const existing = this.state.raw.prepare(`
      SELECT * FROM factory_work_item_dag_nodes
      WHERE project_key = ? AND id = ?
    `).get(projectKey, id) as DagNodeRow | undefined;
    if (!existing) return undefined;
    if (input.claimantId !== undefined && existing.claimed_by !== input.claimantId) {
      return undefined;
    }
    if (existing.claimed_by === null && existing.status === nextStatus) {
      return mapNodeRow(existing);
    }

    const db = this.state.raw;
    let fixpointResult = emptyMutationResult();
    let releasedNode: FactoryWorkItemDagNode | undefined;
    const write = db.transaction(() => {
      const current = db.prepare(`
        SELECT * FROM factory_work_item_dag_nodes
        WHERE project_key = ? AND id = ?
      `).get(projectKey, id) as DagNodeRow | undefined;
      if (!current) {
        releasedNode = undefined;
        return;
      }
      if (input.claimantId !== undefined && current.claimed_by !== input.claimantId) {
        releasedNode = undefined;
        return;
      }
      if (current.claimed_by === null && current.status === nextStatus) {
        releasedNode = mapNodeRow(current);
        return;
      }

      const info = input.claimantId !== undefined
        ? db.prepare(`
          UPDATE factory_work_item_dag_nodes
          SET status = ?, claimed_by = NULL, claimed_at = NULL, claim_lease_until = NULL,
              blocked_reason = CASE WHEN ? = 'done' THEN NULL ELSE blocked_reason END,
              updated_at = ?
          WHERE project_key = ? AND id = ? AND claimed_by = ?
        `).run(nextStatus, nextStatus, now, projectKey, id, input.claimantId)
        : db.prepare(`
          UPDATE factory_work_item_dag_nodes
          SET status = ?, claimed_by = NULL, claimed_at = NULL, claim_lease_until = NULL,
              blocked_reason = CASE WHEN ? = 'done' THEN NULL ELSE blocked_reason END,
              updated_at = ?
          WHERE project_key = ? AND id = ?
        `).run(nextStatus, nextStatus, now, projectKey, id);

      if (info.changes !== 1) {
        releasedNode = undefined;
        return;
      }

      if (current.status !== nextStatus) {
        fixpointResult = this.applyIncrementalFixpointInTx(projectKey, [id], now);
      }

      const updatedRow = db.prepare(`
        SELECT * FROM factory_work_item_dag_nodes
        WHERE project_key = ? AND id = ?
      `).get(projectKey, id) as DagNodeRow | undefined;
      releasedNode = updatedRow ? mapNodeRow(updatedRow) : undefined;
    });
    write.immediate();

    this.emitMutationEvents(projectKey, fixpointResult, now);
    return releasedNode;
  }

  syncTrackerGraph(input: {
    projectKey: string;
    edgeSource: FactoryWorkItemDagEdgeSource;
    nodes: readonly Omit<FactoryWorkItemDagNodeInput, "projectKey">[];
    edges: readonly Omit<FactoryWorkItemDagEdgeInput, "projectKey" | "source">[];
    pruneMissingEdgesForSource?: boolean;
    pruneMissingEdgesForTargetIds?: readonly string[];
    now?: number;
  }): FactoryWorkItemDagSyncResult {
    const projectKey = input.projectKey.trim();
    const edgeSource = input.edgeSource;
    const now = input.now ?? this.clock();

    const normalizedNodes = input.nodes.map((node) => {
      const id = node.id.trim();
      const key = node.key.trim();
      const title = node.title.trim();
      if (!id || !key || !title) {
        throw new FactoryWorkItemDagError(
          "invalid_plan",
          "Synced DAG node must specify non-empty id, key, and title.",
        );
      }
      return {
        id,
        key,
        title,
        source: node.source ?? (edgeSource === "github" ? "github" : edgeSource === "linear" ? "linear" : "local_brief"),
        status: node.status !== undefined ? validateDagStatus(node.status) : "open",
        priority: typeof node.priority === "number" && Number.isInteger(node.priority) ? node.priority : 2,
        failurePolicy: node.failurePolicy !== undefined ? validateFailurePolicy(node.failurePolicy) : "hold",
        externalUrl: node.externalUrl?.trim() || null,
        metadata: node.metadata,
      };
    });

    // Deduplicate incoming edges and isolate external tracker cycles before persistence.
    const validIncomingEdges: Array<{
      fromId: string;
      toId: string;
      kind: FactoryWorkItemDagEdgeKind;
      waitGate?: FactoryWorkItemDagWaitGate;
      failurePolicy?: FactoryWorkItemDagFailurePolicy;
    }> = [];
    const seenIncomingEdgeKeys = new Set<string>();
    const rejectedCyclicEdges: Array<{ fromId: string; toId: string; kind: FactoryWorkItemDagEdgeKind }> = [];
    const externalCycleGroups: string[][] = [];
    const cyclePeersByNodeId = new Map<string, Set<string>>();
    const recordCyclePeer = (nodeId: string, peerId: string) => {
      let peers = cyclePeersByNodeId.get(nodeId);
      if (!peers) {
        peers = new Set<string>();
        cyclePeersByNodeId.set(nodeId, peers);
      }
      peers.add(peerId);
    };

    for (const rawEdge of input.edges) {
      const fromId = rawEdge.fromId.trim();
      const toId = rawEdge.toId.trim();
      if (!fromId || !toId) continue;
      if (fromId === toId) {
        rejectedCyclicEdges.push({ fromId, toId, kind: rawEdge.kind });
        externalCycleGroups.push([fromId, fromId]);
        recordCyclePeer(fromId, fromId);
        continue;
      }
      validateDagEdgeShape(rawEdge);
      const dedupeKey = edgeCompositeKey(fromId, toId, rawEdge.kind);
      if (seenIncomingEdgeKeys.has(dedupeKey)) continue;
      seenIncomingEdgeKeys.add(dedupeKey);
      validIncomingEdges.push({
        fromId,
        toId,
        kind: rawEdge.kind,
        ...(rawEdge.waitGate !== undefined ? { waitGate: rawEdge.waitGate } : {}),
        ...(rawEdge.failurePolicy !== undefined ? { failurePolicy: rawEdge.failurePolicy } : {}),
      });
    }

    const { cycleGroups, cyclicComponentByNodeId } = detectExternalTrackerCycles(validIncomingEdges);
    if (cycleGroups.length > 0) {
      externalCycleGroups.push(...cycleGroups);
    }

    const candidateEdges: typeof validIncomingEdges = [];
    for (const edge of validIncomingEdges) {
      if (isEdgeWithinCyclicScc(edge, cyclicComponentByNodeId)) {
        rejectedCyclicEdges.push({ fromId: edge.fromId, toId: edge.toId, kind: edge.kind });
        recordCyclePeer(edge.fromId, edge.toId);
        recordCyclePeer(edge.toId, edge.fromId);
        continue;
      }
      candidateEdges.push(edge);
    }

    // Read-only diff check before opening any SQLite write transaction (0 commits on unchanged sync!).
    const db = this.state.raw;
    const nodeIdsToCheck = new Set<string>(normalizedNodes.map((node) => node.id));
    for (const edge of candidateEdges) {
      nodeIdsToCheck.add(edge.fromId);
      nodeIdsToCheck.add(edge.toId);
    }
    const existingNodeRows = nodeIdsToCheck.size > 0
      ? db.prepare(`
        SELECT * FROM factory_work_item_dag_nodes
        WHERE project_key = ? AND id IN (SELECT value FROM json_each(?))
      `).all(projectKey, JSON.stringify([...nodeIdsToCheck])) as DagNodeRow[]
      : [];
    const existingNodeById = new Map<string, DagNodeRow>();
    for (const row of existingNodeRows) {
      existingNodeById.set(row.id, row);
    }

    const existingSourceEdgeRows = db.prepare(`
      SELECT * FROM factory_work_item_dag_edges
      WHERE project_key = ? AND source = ?
    `).all(projectKey, edgeSource) as DagEdgeRow[];
    const existingSourceEdgeByKey = new Map<string, DagEdgeRow>();
    for (const row of existingSourceEdgeRows) {
      existingSourceEdgeByKey.set(
        edgeCompositeKey(row.from_id, row.to_id, row.kind as FactoryWorkItemDagEdgeKind),
        row,
      );
    }

    const availableNodeIds = new Set<string>([
      ...existingNodeById.keys(),
      ...normalizedNodes.map((node) => node.id),
    ]);
    const edgesEligible = candidateEdges.filter(
      (edge) => availableNodeIds.has(edge.fromId) && availableNodeIds.has(edge.toId),
    );

    const candidateFromIds = [...new Set(edgesEligible.map((edge) => edge.fromId))];
    const existingAnyEdgeRows = candidateFromIds.length > 0
      ? db.prepare(`
        SELECT * FROM factory_work_item_dag_edges
        WHERE project_key = ? AND from_id IN (SELECT value FROM json_each(?))
      `).all(projectKey, JSON.stringify(candidateFromIds)) as DagEdgeRow[]
      : [];
    const existingAnyEdgeByKey = new Map<string, DagEdgeRow>();
    for (const row of existingAnyEdgeRows) {
      existingAnyEdgeByKey.set(
        edgeCompositeKey(row.from_id, row.to_id, row.kind as FactoryWorkItemDagEdgeKind),
        row,
      );
    }

    const incomingEdgeKeys = new Set<string>();
    const precheckedEdgesToWrite: typeof edgesEligible = [];
    for (const edge of edgesEligible) {
      const composite = edgeCompositeKey(edge.fromId, edge.toId, edge.kind);
      incomingEdgeKeys.add(composite);
      const existingAny = existingAnyEdgeByKey.get(composite);
      if (existingAny) {
        // Never steal ownership or overwrite metadata of an edge owned by another source.
        if (existingAny.source !== edgeSource) {
          continue;
        }
        if (
          existingAny.wait_gate === (edge.waitGate ?? null)
          && existingAny.failure_policy === (edge.failurePolicy ?? null)
        ) {
          continue;
        }
      }
      precheckedEdgesToWrite.push(edge);
    }

    const edgesToRemove: DagEdgeRow[] = [];
    if (input.pruneMissingEdgesForSource === true) {
      for (const [composite, row] of existingSourceEdgeByKey) {
        if (!incomingEdgeKeys.has(composite)) {
          edgesToRemove.push(row);
        }
      }
    } else if (input.pruneMissingEdgesForTargetIds && input.pruneMissingEdgesForTargetIds.length > 0) {
      const pruneTargetSet = new Set(input.pruneMissingEdgesForTargetIds);
      for (const [composite, row] of existingSourceEdgeByKey) {
        if (pruneTargetSet.has(row.to_id) && !incomingEdgeKeys.has(composite)) {
          edgesToRemove.push(row);
        }
      }
    }

    // Read-only cross-source cycle pre-check so persistent cross-source cycles
    // record cycle blockers cleanly AND stay 0-commit on subsequent idle syncs.
    const removedCompositeKeys = new Set(
      edgesToRemove.map((row) => edgeCompositeKey(row.from_id, row.to_id, row.kind as FactoryWorkItemDagEdgeKind)),
    );
    const edgesToWrite: typeof edgesEligible = [];
    if (precheckedEdgesToWrite.length > 0) {
      const baseAccessor = this.createTxGraphAccessor(projectKey);
      const readOnlyAccessor: DagGraphAccessor = removedCompositeKeys.size === 0
        ? baseAccessor
        : {
          getNode: (id) => baseAccessor.getNode(id),
          getOutgoingEdges: (fromId) => baseAccessor.getOutgoingEdges(fromId).filter(
            (e) => !removedCompositeKeys.has(edgeCompositeKey(e.fromId, e.toId, e.kind)),
          ),
          getIncomingEdges: (toId) => baseAccessor.getIncomingEdges(toId).filter(
            (e) => !removedCompositeKeys.has(edgeCompositeKey(e.fromId, e.toId, e.kind)),
          ),
        };
      for (const edge of precheckedEdgesToWrite) {
        const composite = edgeCompositeKey(edge.fromId, edge.toId, edge.kind);
        if (!existingAnyEdgeByKey.has(composite)) {
          const cycle = wouldEdgeCreateCycle(edge, readOnlyAccessor);
          if (cycle.hasCycle) {
            rejectedCyclicEdges.push({ fromId: edge.fromId, toId: edge.toId, kind: edge.kind });
            if (cycle.cyclePath) {
              externalCycleGroups.push(cycle.cyclePath);
            }
            recordCyclePeer(edge.fromId, edge.toId);
            recordCyclePeer(edge.toId, edge.fromId);
            continue;
          }
        }
        edgesToWrite.push(edge);
      }
    }

    const nodesToWrite: Array<{
      entry: (typeof normalizedNodes)[number] & { metadataJson: string | null };
      statusOrPolicyChanged: boolean;
    }> = [];
    for (const entry of normalizedNodes) {
      const existing = existingNodeById.get(entry.id);
      const prevCycleMap = existing ? extractExternalCycleBySource(existing.metadata_json) : {};
      const nextCycleMap: Record<string, string[]> = {};
      for (const [src, peers] of Object.entries(prevCycleMap)) {
        if (src !== edgeSource) {
          nextCycleMap[src] = peers;
        }
      }
      const nextSourcePeers = cyclePeersByNodeId.get(entry.id);
      if (nextSourcePeers && nextSourcePeers.size > 0) {
        nextCycleMap[edgeSource] = [...nextSourcePeers].sort();
      }
      const metadataJson = composeMetadataJson(entry.metadata, nextCycleMap);

      const prevAllCyclePeers = existing ? extractAllExternalCycleBlockerIds(existing.metadata_json) : [];
      const nextAllCyclePeers = extractAllExternalCycleBlockerIds(metadataJson);
      const cycleBlockersChanged = !sameStringArray(prevAllCyclePeers, nextAllCyclePeers);
      const shouldClearClaim = entry.status === "open"
        || entry.status === "backlog"
        || isDagTerminalStatus(entry.status);
      const hasStrandedClaim = Boolean(existing && shouldClearClaim && existing.claimed_by !== null);

      if (
        existing
        && !hasStrandedClaim
        && existing.item_key === entry.key
        && existing.title === entry.title
        && existing.source === entry.source
        && existing.status === entry.status
        && existing.priority === entry.priority
        && existing.failure_policy === entry.failurePolicy
        && existing.external_url === entry.externalUrl
        && existing.metadata_json === metadataJson
      ) {
        continue;
      }
      const statusOrPolicyChanged = !existing
        || existing.status !== entry.status
        || existing.failure_policy !== entry.failurePolicy
        || existing.item_key !== entry.key
        || cycleBlockersChanged;
      nodesToWrite.push({ entry: { ...entry, metadataJson }, statusOrPolicyChanged });
    }

    if (nodesToWrite.length === 0 && edgesToWrite.length === 0 && edgesToRemove.length === 0) {
      return {
        ...emptyMutationResult(),
        syncedNodeCount: 0,
        syncedEdgeCount: 0,
        removedEdgeCount: 0,
        externalCycleGroups,
        rejectedCyclicEdges,
      };
    }

    let syncedEdgeCount = 0;
    let removedEdgeCount = 0;
    let fixpointResult = emptyMutationResult();

    const write = db.transaction(() => {
      const fixpointSeeds = new Set<string>();

      if (nodesToWrite.length > 0) {
        const upsertNodeStmt = db.prepare(`
          INSERT INTO factory_work_item_dag_nodes (
            project_key, id, item_key, title, source, status, priority,
            failure_policy, is_blocked, blocked_reason, blocker_ids_json,
            claimed_by, claimed_at, claim_lease_until, external_url, metadata_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, '[]', NULL, NULL, NULL, ?, ?, ?, ?)
          ON CONFLICT (project_key, id) DO UPDATE SET
            item_key = excluded.item_key,
            title = excluded.title,
            source = excluded.source,
            status = excluded.status,
            priority = excluded.priority,
            failure_policy = excluded.failure_policy,
            external_url = excluded.external_url,
            metadata_json = excluded.metadata_json,
            claimed_by = CASE
              WHEN excluded.status IN ('open', 'backlog', 'done', 'failed', 'canceled') THEN NULL
              ELSE factory_work_item_dag_nodes.claimed_by
            END,
            claimed_at = CASE
              WHEN excluded.status IN ('open', 'backlog', 'done', 'failed', 'canceled') THEN NULL
              ELSE factory_work_item_dag_nodes.claimed_at
            END,
            claim_lease_until = CASE
              WHEN excluded.status IN ('open', 'backlog', 'done', 'failed', 'canceled') THEN NULL
              ELSE factory_work_item_dag_nodes.claim_lease_until
            END,
            updated_at = excluded.updated_at
        `);

        for (const item of nodesToWrite) {
          upsertNodeStmt.run(
            projectKey,
            item.entry.id,
            item.entry.key,
            item.entry.title,
            item.entry.source,
            item.entry.status,
            item.entry.priority,
            item.entry.failurePolicy,
            item.entry.externalUrl,
            item.entry.metadataJson,
            now,
            now,
          );
          if (item.statusOrPolicyChanged) {
            fixpointSeeds.add(item.entry.id);
          }
        }
      }

      if (edgesToRemove.length > 0) {
        const deleteEdgeStmt = db.prepare(`
          DELETE FROM factory_work_item_dag_edges
          WHERE project_key = ? AND from_id = ? AND to_id = ? AND kind = ? AND source = ?
        `);
        const waiterStmt = db.prepare(`
          SELECT to_id FROM factory_work_item_dag_edges
          WHERE project_key = ? AND from_id = ? AND kind = 'waits-for'
        `);
        for (const row of edgesToRemove) {
          if (row.kind === "parent-child") {
            const waiters = waiterStmt.all(projectKey, row.from_id) as Array<{ to_id: string }>;
            for (const waiter of waiters) {
              fixpointSeeds.add(waiter.to_id);
            }
          }
          const info = deleteEdgeStmt.run(projectKey, row.from_id, row.to_id, row.kind, edgeSource);
          if (info.changes > 0) {
            removedEdgeCount += 1;
            if (isBlockingDagEdgeKind(row.kind as FactoryWorkItemDagEdgeKind)) {
              fixpointSeeds.add(row.to_id);
            }
          }
        }
      }

      if (edgesToWrite.length > 0) {
        const getEdgeStmt = db.prepare(`
          SELECT source FROM factory_work_item_dag_edges
          WHERE project_key = ? AND from_id = ? AND to_id = ? AND kind = ?
        `);
        const upsertEdgeStmt = db.prepare(`
          INSERT INTO factory_work_item_dag_edges (
            project_key, from_id, to_id, kind, wait_gate, failure_policy, source, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (project_key, from_id, to_id, kind) DO UPDATE SET
            wait_gate = excluded.wait_gate,
            failure_policy = excluded.failure_policy
          WHERE factory_work_item_dag_edges.source = excluded.source
        `);
        const getNodeMetaStmt = db.prepare(`
          SELECT metadata_json FROM factory_work_item_dag_nodes
          WHERE project_key = ? AND id = ?
        `);
        const updateNodeMetaStmt = db.prepare(`
          UPDATE factory_work_item_dag_nodes
          SET metadata_json = ?, updated_at = ?
          WHERE project_key = ? AND id = ?
        `);

        for (const edge of edgesToWrite) {
          const existingRow = getEdgeStmt.get(projectKey, edge.fromId, edge.toId, edge.kind) as
            | { source: string }
            | undefined;
          if (existingRow && existingRow.source !== edgeSource) {
            continue;
          }
          if (!existingRow) {
            // Re-check against the live DB graph (including local/other-source edges)
            // so cross-source cycles can never violate the persisted DAG invariant.
            const liveAccessor = this.createTxGraphAccessor(projectKey);
            const cycle = wouldEdgeCreateCycle(edge, liveAccessor);
            if (cycle.hasCycle) {
              rejectedCyclicEdges.push({ fromId: edge.fromId, toId: edge.toId, kind: edge.kind });
              if (cycle.cyclePath) {
                externalCycleGroups.push(cycle.cyclePath);
              }
              for (const [nodeId, peerId] of [[edge.fromId, edge.toId], [edge.toId, edge.fromId]] as const) {
                const row = getNodeMetaStmt.get(projectKey, nodeId) as { metadata_json: string | null } | undefined;
                if (!row) continue;
                const cycleMap = extractExternalCycleBySource(row.metadata_json);
                const nextPeers = [...new Set([...(cycleMap[edgeSource] ?? []), peerId])].sort();
                cycleMap[edgeSource] = nextPeers;
                const nextMeta = composeMetadataJson(parseMetadata(row.metadata_json), cycleMap);
                updateNodeMetaStmt.run(nextMeta, now, projectKey, nodeId);
                fixpointSeeds.add(nodeId);
              }
              continue;
            }
          }
          const info = upsertEdgeStmt.run(
            projectKey,
            edge.fromId,
            edge.toId,
            edge.kind,
            edge.waitGate ?? null,
            edge.failurePolicy ?? null,
            edgeSource,
            now,
          );
          if (info.changes > 0) {
            syncedEdgeCount += 1;
            if (isBlockingDagEdgeKind(edge.kind)) {
              fixpointSeeds.add(edge.toId);
            }
          }
        }
      }

      if (fixpointSeeds.size > 0) {
        fixpointResult = this.applyIncrementalFixpointInTx(projectKey, [...fixpointSeeds], now);
      }
    });
    write.immediate();

    const result: FactoryWorkItemDagSyncResult = {
      changedCount: nodesToWrite.length + syncedEdgeCount + removedEdgeCount + fixpointResult.changedCount,
      unblockedNodeIds: fixpointResult.unblockedNodeIds,
      newlyBlockedNodeIds: fixpointResult.newlyBlockedNodeIds,
      cascadedNodes: fixpointResult.cascadedNodes,
      syncedNodeCount: nodesToWrite.length,
      syncedEdgeCount,
      removedEdgeCount,
      externalCycleGroups,
      rejectedCyclicEdges,
    };
    this.emitMutationEvents(projectKey, result, now, result.changedCount > 0 ? "synced" : undefined);
    return result;
  }
}
