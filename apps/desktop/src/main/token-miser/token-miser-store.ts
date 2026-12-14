import type {
  InspectTokenMiserOutputRequest,
  InspectTokenMiserOutputResponse,
} from "@pwragent/shared/contracts/tool-output-incidents";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { BoundedCommandCaller, BoundedCommandDelivery, BoundedCommandReceipt } from "./bounded-command";
import { mapTokenMiserFiles, withTokenMiserFileOperation } from "./token-miser-file-io";
import { TokenMiserOutputCache } from "./token-miser-output-cache";
import type { OrderedTokenMiserMetadata, TokenMiserObjectRecord, TokenMiserStorage } from "@pwragent/owner-core/token-miser-storage";
import {
  TOKEN_MISER_ESTIMATED_BYTES_PER_TOKEN,
  TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES,
  estimateTokenCount,
  tokenMiserMetadataBackend,
  tokenMiserProviderModelVisibleCapBytes,
  utf8ByteLength,
  type TokenMiserGateScores,
  type TokenMiserHelperRouteReason,
  type TokenMiserHelperUsage,
  type TokenMiserCodeModeObservation,
  type TokenMiserGroupMemberSummary,
  type TokenMiserObjectMetadata,
  type TokenMiserSummary,
  type TokenMiserSummarySource,
} from "./token-miser-types.js";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";

const OUTPUT_HANDLE = /^o[1-9][0-9]*$/u;
const OBSERVATION_DIRECTORY = "code-mode-observations";
const MAX_SEARCH_RESULTS = 100;
const MAX_READ_LINES = 2_000;
const MAX_GROUP_BATCH_OPERATIONS = 16;
const DEFAULT_GROUP_BATCH_OUTPUT_CHARACTERS = 20_000;
const MAX_GROUP_BATCH_OUTPUT_CHARACTERS = 40_000;
const RETRIEVAL_DELIVERY_TTL_MS = 2 * 60_000;
const REPLAY_COUNTER_KEYS = ["parentRequestsObservedAfterGate", "cachedReplayCount", "cachedBaselineTokens", "cachedRevealedTokens"] as const;
type ParentReplayRequest = {
  cumulativeInputTokens: number;
  requestEpoch?: string;
};

type ReplayCounter = typeof REPLAY_COUNTER_KEYS[number];
type PendingReplayUpdate = {
  view: TokenMiserObjectMetadata;
  deltas: Partial<Record<ReplayCounter, number>>;
  baseRequestEpoch?: string;
};

function mergeReplayUpdate(metadata: TokenMiserObjectMetadata, pending?: PendingReplayUpdate): TokenMiserObjectMetadata {
  if (!pending) return metadata;
  const merged = { ...metadata };
  for (const key of REPLAY_COUNTER_KEYS) {
    if (pending.deltas[key]) merged[key] = (metadata[key] ?? 0) + pending.deltas[key]!;
  }
  // A different epoch written since we buffered this work belongs to the
  // other instance. Do not replace its request cursor with our older epoch.
  if (metadata.parentRequestEpoch === pending.view.parentRequestEpoch) {
    merged.lastParentCumulativeInputTokens = Math.max(
      metadata.lastParentCumulativeInputTokens ?? -1,
      pending.view.lastParentCumulativeInputTokens ?? -1,
    );
  } else if (metadata.parentRequestEpoch === pending.baseRequestEpoch) {
    merged.parentRequestEpoch = pending.view.parentRequestEpoch;
    merged.lastParentCumulativeInputTokens = pending.view.lastParentCumulativeInputTokens;
  }
  return merged;
}

async function readStoredFile(filePath: string): Promise<string> {
  return await withTokenMiserFileOperation(() => fs.readFile(filePath, "utf8"));
}

export type TokenMiserStoredObject = {
  metadata: TokenMiserObjectMetadata;
  output: string;
};

export type TokenMiserSearchMatch = {
  line: number;
  text: string;
};

export type TokenMiserReadResult = {
  objectId: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  text: string;
};

export type TokenMiserGroupStoredMember = {
  objectId: string;
  handle?: string;
  toolCallId: string;
  toolName: string;
  output: string;
};

export type TokenMiserGroupStoredOutput = {
  version: 1;
  groupId: string;
  members: TokenMiserGroupStoredMember[];
};

export type TokenMiserGroupBatchOperation = {
  objectId: string;
  mode: "full" | "search" | "head" | "tail";
  query?: string;
  maxMatches?: number;
  lines?: number;
};

export type TokenMiserGroupBatchResult = {
  sourceObjectId: string;
  groupId: string;
  results: Array<{
    objectId: string;
    mode: TokenMiserGroupBatchOperation["mode"];
    text?: string;
    totalCharacters?: number;
    totalLines?: number;
    truncated?: boolean;
    error?: "member_not_found" | "query_required";
  }>;
  truncated: boolean;
};

export type TokenMiserRetrievalDelivery = {
  deliveryId: string;
  text: string;
};

type PendingRetrievalDelivery = {
  generation: string;
  createdAt: number;
  objectId?: string;
  threadId: string;
  visibleText: string;
  visibleTextOffset: number;
  kind?: "summary" | "source";
  wrappedText: string;
  allowJsonString?: boolean;
  capture?: BoundedCommandReceipt;
};

type PendingCaptureReads = { caller: BoundedCommandCaller; hasDigest: boolean; bytes: number };

function deliveryTextForms(pending: PendingRetrievalDelivery): string[] {
  // text({ objectId, summary }) encodes the entire summary as a JSON string.
  // Only the exact issued value, including both receipts, is eligible.
  return pending.allowJsonString
    ? [pending.wrappedText, JSON.stringify(pending.wrappedText)]
    : [pending.wrappedText];
}

export type TokenMiserUsageSummary = {
  interceptionCount: number;
  boundedCaptureCount?: number;
  passThroughCount: number;
  policyPassThroughCount: number;
  helperPassThroughCount: number;
  helperDecisionCount: number;
  originalCharacters: number;
  baselineParentTokens: number;
  replacementTokens: number;
  retrievedTokens: number;
  estimatedParentTokensSaved: number;
  cachedReplayCount: number;
  cachedBaselineTokens: number;
  cachedRevealedTokens: number;
  estimatedCachedReplayTokensSaved: number;
};

export type TokenMiserThreadUsageSummary = TokenMiserUsageSummary & {
  interceptions: Array<{
    objectId: string;
    originalOutputAvailable: boolean;
    turnId: string;
    toolUseId: string;
    toolName: string;
    createdAt: number;
    originalCharacters: number;
    baselineParentTokens: number;
    replacementCharacters: number;
    replacementTokens: number;
    retrievedCharacters: number;
    retrievedTokens: number;
    estimatedParentTokensSaved: number;
    cachedReplayCount: number;
    cachedBaselineTokens: number;
    cachedRevealedTokens: number;
    estimatedCachedReplayTokensSaved: number;
    replayTrackingVersion?: 2;
    disposition?: "summarized" | "passed_through";
    decisionSource?: "helper" | "policy";
    groupMembers?: TokenMiserGroupMemberSummary[];
    summary?: TokenMiserSummary;
  }>;
  codeMode: {
    unclassifiedCellCount: number;
    callCount: number;
    commandCellCount: number | null;
    directCommandCellCount: number | null;
    dispatchClusterCount: number | null;
    multiInvocationClusterCount: number | null;
    largestDispatchCluster: number | null;
    nestedCommandInvocationCount: number | null;
    patchCellCount: number | null;
    otherCellCount: number | null;
    pollingCellCount: number | null;
    directCount: number;
    summarizedCount: number;
    passThroughCount: number;
    retrievalCount: number;
    capturedNestedInvocationCount: number | null;
    observations: Array<TokenMiserCodeModeObservation & {
      disposition: "direct" | "summarized" | "passed_through" | "retrieval";
    }>;
  };
};

/**
 * Why a metadata write happened. Replay-counter writes fire once per active
 * gate per model request and change nothing the gate card or its usage line
 * shows, so the registry can keep its in-memory view fresh without paying for
 * a full ledger republish on each one.
 */
export type TokenMiserMetadataUpdateReason =
  | "replay"
  | "retrieval"
  | "stopped"
  | "restore-stop"
  | "stored"
  | "flushed";

export type TokenMiserStoreOptions = {
  storage: TokenMiserStorage<TokenMiserObjectMetadata, TokenMiserCodeModeObservation>;
  onMetadataUpdated?: (
    metadata: TokenMiserObjectMetadata,
    reason: TokenMiserMetadataUpdateReason,
  ) => void | Promise<void>;
  onCodeModeObservationUpdated?: (
    observation: TokenMiserCodeModeObservation,
  ) => void | Promise<void>;
  onBoundedCommandAccountingUpdated?: (caller: BoundedCommandCaller) => void;
};

export type TokenMiserStoreParams = {
  handle?: string;
  objectId?: string;
  backend?: AppServerBackendKind;
  threadId: string;
  turnId: string;
  toolUseId: string;
  toolName: string;
  output: string;
  /** UTF-8 bytes that could have entered the parent before preservation encoding. */
  baselineCharacters?: number;
  /**
   * Optional provider-enforced ceiling for the original model-visible result.
   * Code mode supplies its resolved `max_output_tokens`; direct hook results
   * retain the historical 10k-token cap below.
   */
  baselineParentTokenCap?: number;
  /** UTF-8 bytes; the legacy field name is retained in persisted metadata. */
  replacementCharacters: number;
  summary: TokenMiserSummary;
  summarySource?: TokenMiserSummarySource;
  summaryCharacters?: number;
  usefulDetailCount?: number;
  helperRouteReason?: TokenMiserHelperRouteReason;
  gateScores?: TokenMiserGateScores;
  disposition?: "summarized" | "passed_through";
  groupId?: string;
  groupMembers?: TokenMiserGroupMemberSummary[];
  helperUsage?: TokenMiserHelperUsage;
  parentCumulativeInputTokens?: number;
  parentModel?: string;
  parentServiceTier?: string;
  now?: number;
};

export type TokenMiserStagedObject = {
  metadata: TokenMiserObjectMetadata;
  /** Verify the temporary reservation before its replacement is delivered. */
  persist(): Promise<void>;
  /** Persist accepted accounting and publish its fixed decision note. */
  commit(): Promise<void>;
  /** Remove an object whose replacement was not accepted by the caller. */
  discard(): Promise<void>;
};

const HANDLE_BLOCK_SIZE = 256;

export class TokenMiserStore {
  private readonly archivedThreads = new Set<string>();
  private legacyImportKey?: string;
  private readonly outputs = new TokenMiserOutputCache();
  private nextHandle = 0;
  private handlesRemaining = 0;
  private readonly updateLocks = new Map<string, Promise<void>>();
  private readonly pendingRetrievalDeliveries =
    new Map<string, { createdAt: number; backend: AppServerBackendKind; threadId: string; turnId: string }>();
  private readonly replayUpdates = new Map<string, PendingReplayUpdate>();
  private readonly captureReads = new Map<string, Map<string, PendingCaptureReads>>();
  private readonly parentRequestUsage = new Map<string, {
    threadId: string;
    requestEpoch: string;
    cumulativeInputTokens: number;
    cachedInputTokens?: number;
    uncachedInputTokens?: number;
    outputTokens?: number;
    charged: boolean;
  }>();
  private readonly parentContextTokens = new Map<string, {
    threadId: string;
    usedTokens: number;
    charged: boolean;
  }>();
  private readonly outputGenerations = new Map<string, string>();
  private readonly currentTurns = new Map<string, string>();
  private readonly outputTurns = new Map<string, { backend: AppServerBackendKind; threadId: string; turnId: string }>();
  private readonly owners = new Map<string, string>();

  constructor(
    private readonly rootDir: string,
    private readonly options: TokenMiserStoreOptions,
  ) {}

  private turnScopeKey(threadId: string, backend: AppServerBackendKind = "codex"): string {
    return `${backend}:${threadId}`;
  }

  /** Release only this thread's previous originals; duplicate starts are harmless. */
  startTurn(threadId: string, turnId: string, backend: AppServerBackendKind = "codex"): void {
    const scopeKey = this.turnScopeKey(threadId, backend);
    if (this.currentTurns.get(scopeKey) === turnId) return;
    this.parentRequestUsage.delete(scopeKey);
    this.parentContextTokens.delete(scopeKey);
    this.currentTurns.set(scopeKey, turnId);
    for (const [id, owner] of this.outputTurns) {
      if (owner.backend !== backend || owner.threadId !== threadId || owner.turnId === turnId) continue;
      this.outputs.remove(id);
      this.outputGenerations.delete(id);
      this.outputTurns.delete(id);
    }
    for (const [id, pending] of this.pendingRetrievalDeliveries) {
      if (pending.backend === backend && pending.threadId === threadId && pending.turnId !== turnId) {
        this.abandonRetrievalDelivery(id);
      }
    }
  }

  private isCurrentTurn(threadId: string, turnId: string, backend: AppServerBackendKind = "codex"): boolean {
    const current = this.currentTurns.get(this.turnScopeKey(threadId, backend));
    return current === undefined || current === turnId;
  }

  private threadKey(threadId: string): string {
    return createHash("sha256").update(threadId).digest("hex");
  }

  private threadRoot(key: string): string {
    return path.join(this.rootDir, "threads", key);
  }

  private get storage() { return this.options.storage; }

  issueOutputHandle(): string {
    if (!this.handlesRemaining) {
      this.nextHandle = this.storage.reserveOutputHandles(HANDLE_BLOCK_SIZE);
      this.handlesRemaining = HANDLE_BLOCK_SIZE;
    }
    this.handlesRemaining--;
    return `o${this.nextHandle++}`;
  }

  private async groupObjectId(threadId: string, groupId: string): Promise<string | undefined> {
    const id = this.outputs.resolveId(groupId);
    if (id !== groupId) return id;
    if (!this.outputs.hasNativeGroup(JSON.stringify([threadId, groupId]))) return undefined;
    // Historical groups used the native cell ID. Keep that lookup for old clients.
    const legacy = (await this.listMetadata(threadId)).find((entry) => entry.groupId === groupId);
    if (!legacy) return undefined;
    // A native cell name may resemble an expired handle. Only older, unaliased
    // groups could have issued that native name as their public reference.
    if (OUTPUT_HANDLE.test(groupId) && this.outputs.publicReference(legacy.objectId) !== legacy.objectId) return undefined;
    return legacy.objectId;
  }

  async store(params: TokenMiserStoreParams): Promise<TokenMiserObjectMetadata> {
    const staged = await this.stage(params);
    await staged.commit();
    return staged.metadata;
  }

  async stage(params: TokenMiserStoreParams): Promise<TokenMiserStagedObject> {
    const generation = await this.readRetentionGeneration(params.threadId);
    if (await this.isArchived(params.threadId)) throw new Error("Token Miser originals are unavailable for an archived thread.");
    const objectId = params.objectId ?? randomUUID();
    if (!isSafeObjectId(objectId)) {
      throw new Error("Invalid Token Miser object id.");
    }
    if (await this.readMetadata(objectId, params.threadId)) throw new Error("Token Miser object id already exists.");
    const originalCharacters =
      params.baselineCharacters ?? utf8ByteLength(params.output);
    const providerCapBytes = tokenMiserProviderModelVisibleCapBytes(
      params.backend ?? "codex",
    );
    const metadata: TokenMiserObjectMetadata = {
      version: 1,
      objectId,
      threadId: params.threadId,
      turnId: params.turnId,
      toolUseId: params.toolUseId,
      toolName: params.toolName,
      ...(params.backend ? { backend: params.backend } : {}),
      createdAt: params.now ?? Date.now(),
      originalCharacters,
      baselineParentTokens: Math.min(
        estimateTokenCount(
          Math.min(originalCharacters, providerCapBytes),
        ),
        normalizePositiveInteger(
          params.baselineParentTokenCap,
          Number.MAX_SAFE_INTEGER,
        ),
      ),
      replacementCharacters: params.replacementCharacters,
      retrievedCharacters: 0,
      replayTrackingVersion: 2,
      parentRequestsObservedAfterGate: 0,
      cachedReplayCount: 0,
      cachedBaselineTokens: 0,
      cachedRevealedTokens: 0,
      ...(params.parentCumulativeInputTokens !== undefined
        ? {
            lastParentCumulativeInputTokens:
              params.parentCumulativeInputTokens,
          }
        : {}),
      summary: { summary: params.disposition === "passed_through" ? "Output passed through." : "Output summarized.", usefulDetails: [] },
      ...(params.summarySource ? { summarySource: params.summarySource } : {}),
      ...(params.summaryCharacters !== undefined
        ? { summaryCharacters: normalizePositiveInteger(params.summaryCharacters, 0) }
        : params.summary.summary.trim()
          ? { summaryCharacters: utf8ByteLength(params.summary.summary.trim()) }
          : {}),
      ...(params.usefulDetailCount !== undefined
        ? { usefulDetailCount: normalizePositiveInteger(params.usefulDetailCount, 0) }
        : params.summary.usefulDetails.length > 0
          ? { usefulDetailCount: params.summary.usefulDetails.length }
          : {}),
      ...(params.helperRouteReason ? { helperRouteReason: params.helperRouteReason } : {}),
      ...(params.gateScores ? { gateScores: safeGateScores(params.gateScores) } : {}),
      ...(params.disposition ? { disposition: params.disposition } : {}),
      ...(params.groupId ? { groupId: params.groupId } : {}),
      ...(params.groupMembers ? { groupMembers: params.groupMembers.map((member) => ({ objectId: member.objectId, toolCallId: member.toolCallId, toolName: member.toolName, summary: "Output summarized." })) } : {}),
      ...(params.helperUsage ? { helperUsage: safeHelperUsage(params.helperUsage) } : {}),
      ...(params.parentModel ? { parentModel: params.parentModel } : {}),
      ...(params.parentServiceTier
        ? { parentServiceTier: params.parentServiceTier }
        : {}),
    };
    const backend = tokenMiserMetadataBackend(metadata);
    if (this.owners.has(objectId)) throw new Error("Token Miser object id already reserved.");
    if (!this.isCurrentTurn(params.threadId, params.turnId, backend)) {
      throw new Error("Token Miser original output expired or unavailable.");
    }
    // Reserve before returning a replacement. The closure retains no raw text.
    // An aliased group never issued a handle-shaped native cell name as its reference.
    const nativeGroupKey = params.groupId && (!params.handle || !OUTPUT_HANDLE.test(params.groupId))
      ? JSON.stringify([params.threadId, params.groupId]) : undefined;
    const retained = params.disposition === "passed_through"
      || this.outputs.put(objectId, params.output, "turn", [
        params.summary.summary,
        ...params.summary.usefulDetails,
        ...(params.summary.suggestedNextStep ? [params.summary.suggestedNextStep] : []),
      ].join("\n"), params.handle, nativeGroupKey);
    if (!retained) throw new Error("Token Miser temporary output capacity exceeded.");
    this.owners.set(objectId, this.threadKey(params.threadId));
    this.outputGenerations.set(objectId, generation);
    this.outputTurns.set(objectId, { backend, threadId: params.threadId, turnId: params.turnId });
    let persisted = false;
    let committed = false;
    let discarded = false;
    let operation = Promise.resolve();
    const serialize = async (next: () => Promise<void>): Promise<void> => {
      operation = operation.catch(() => undefined).then(next);
      await operation;
    };
    const persist = async (): Promise<void> => {
      await serialize(async () => {
        if (!await this.isCurrentRetention(metadata.threadId, generation)
          || !this.isCurrentTurn(metadata.threadId, metadata.turnId, backend)) {
          this.outputs.remove(objectId);
          throw new Error("Token Miser original output expired or unavailable.");
        }
        if (persisted || committed || discarded) {
          return;
        }
        if (metadata.disposition !== "passed_through" && this.outputs.get(objectId) === undefined) {
          throw new Error("Token Miser original output expired or unavailable.");
        }
        persisted = true;
      });
    };
    return {
      metadata,
      persist,
      commit: async () => {
        await serialize(async () => {
          if (committed || discarded) {
            return;
          }
          if (!await this.isCurrentRetention(metadata.threadId, generation)
            || !this.isCurrentTurn(metadata.threadId, metadata.turnId, backend)) {
            this.outputs.remove(objectId);
            throw new Error("Token Miser original output expired or unavailable.");
          }
          if (!persisted) {
            if (metadata.disposition !== "passed_through" && this.outputs.get(objectId) === undefined) {
              throw new Error("Token Miser original output expired or unavailable.");
            }
            persisted = true;
          }
          this.writeMetadata(metadata);
          committed = true;
          await this.options.onMetadataUpdated?.(metadata, "stored");
        });
      },
      discard: async () => {
        await serialize(async () => {
          if (committed || discarded) {
            return;
          }
          await this.remove(objectId);
          persisted = false;
          discarded = true;
        });
      },
    };
  }

  async readMetadata(objectId: string, threadId?: string): Promise<TokenMiserObjectMetadata | undefined> {
    const metadata = this.readPersistedMetadata(objectId, threadId);
    return metadata ? this.withPendingAccounting(metadata) : undefined;
  }

  readPersistedMetadata(objectId: string, threadId?: string): TokenMiserObjectMetadata | undefined {
    if (!isSafeObjectId(objectId)) return undefined;
    return this.storage.readMetadata(objectId, threadId);
  }

  /** Internal read: no delivery marker and no parent retrieval accounting. */
  async readSelectionSource(params: {
    objectId: string;
    memberId?: string;
    groupId?: string;
    threadId: string;
    backend?: AppServerBackendKind;
  }): Promise<{ text: string; turnId: string; objectId: string; memberId?: string } | undefined> {
    const objectId = params.groupId
      ? await this.groupObjectId(params.threadId, params.groupId)
      : params.objectId;
    if (!objectId) return undefined;
    const stored = await this.readAuthorizedObject(objectId, params.threadId, params.backend);
    if (!stored) return undefined;
    const memberId = params.groupId ? params.objectId : params.memberId;
    if (memberId) {
      if (!stored.metadata.groupId) return undefined;
      const group = parseGroupStoredOutput(stored.output, stored.metadata.groupId);
      const member = group?.members.find((entry) => entry.objectId === memberId || entry.handle === memberId);
      return member ? {
        text: member.output,
        turnId: stored.metadata.turnId,
        objectId: this.outputs.publicReference(stored.metadata.objectId),
        memberId: member.handle ?? member.objectId,
      } : undefined;
    }
    if (stored.metadata.groupId) return undefined;
    return { text: stored.output, turnId: stored.metadata.turnId, objectId: this.outputs.publicReference(stored.metadata.objectId) };
  }

  async readBytes(params: { objectId: string; threadId: string; byteOffset: number; backend?: AppServerBackendKind }) {
    if (!Number.isSafeInteger(params.byteOffset) || params.byteOffset < 0) throw new Error("Invalid byte offset.");
    const stored = await this.readAuthorizedObject(params.objectId, params.threadId, params.backend);
    if (!stored || stored.metadata.groupId) return undefined;
    return this.outputs.bytePage(stored.metadata.objectId, params.byteOffset);
  }

  async readLines(params: {
    objectId: string;
    threadId: string;
    startLine?: number;
    endLine?: number;
    backend?: AppServerBackendKind;
  }): Promise<TokenMiserReadResult | undefined> {
    const stored = await this.readAuthorizedObject(params.objectId, params.threadId, params.backend);
    if (!stored || stored.metadata.groupId) {
      return undefined;
    }
    const lines = splitLines(stored.output);
    const startLine = clampInteger(params.startLine ?? 1, 1, Math.max(1, lines.length));
    const requestedEnd = params.endLine ?? startLine + 199;
    const endLine = clampInteger(
      requestedEnd,
      startLine,
      Math.min(lines.length, startLine + MAX_READ_LINES - 1),
    );
    const text = lines.slice(startLine - 1, endLine).join("\n");
    const result = {
      objectId: params.objectId,
      startLine,
      endLine,
      totalLines: lines.length,
      text,
    };
    return result;
  }

  async inspectOutput(
    params: Omit<InspectTokenMiserOutputRequest, "backend" | "federationTarget">,
  ): Promise<InspectTokenMiserOutputResponse> {
    if (params.source !== "original" && params.source !== "summary") {
      throw new Error("Invalid output source.");
    }
    const offset = params.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid output offset.");
    const stored = await this.readAuthorizedObject(params.objectId, params.threadId);
    if (!stored) return { available: false };
    const text = params.source === "original" ? stored.output : this.outputs.getDetail(stored.metadata.objectId);
    if (text === undefined) return { available: false };
    // Character pages bound IPC and rendering even for a single enormous line.
    const start = Math.min(offset, text.length);
    let end = Math.min(start + 16_000, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end -= 1;
    return {
      available: true,
      text: text.slice(start, end),
      offset: start,
      ...(end < text.length ? { nextOffset: end } : {}),
      totalCharacters: text.length,
    };
  }

  async readAll(params: {
    objectId: string;
    threadId: string;
    backend?: AppServerBackendKind;
  }): Promise<TokenMiserReadResult | undefined> {
    const stored = await this.readAuthorizedObject(params.objectId, params.threadId, params.backend);
    if (!stored || stored.metadata.groupId) {
      return undefined;
    }
    const lines = splitLines(stored.output);
    const result = {
      objectId: params.objectId,
      startLine: 1,
      endLine: lines.length,
      totalLines: lines.length,
      text: stored.output,
    };
    return result;
  }

  async search(params: {
    objectId: string;
    threadId: string;
    query: string;
    maxResults?: number;
    backend?: AppServerBackendKind;
  }): Promise<{ objectId: string; totalLines: number; matches: TokenMiserSearchMatch[] } | undefined> {
    const stored = await this.readAuthorizedObject(params.objectId, params.threadId, params.backend);
    if (!stored || stored.metadata.groupId) {
      return undefined;
    }
    // Locale-independent: toLocaleLowerCase maps I to a dotless i under tr/az,
    // so a Turkish-locale host would miss matches that are plainly present.
    const query = params.query.trim().toLowerCase();
    const lines = splitLines(stored.output);
    const maxResults = clampInteger(params.maxResults ?? 20, 1, MAX_SEARCH_RESULTS);
    const matches: TokenMiserSearchMatch[] = [];
    if (query) {
      for (let index = 0; index < lines.length && matches.length < maxResults; index += 1) {
        if (lines[index]!.toLowerCase().includes(query)) {
          matches.push({
            line: index + 1,
            text: lines[index]!,
          });
        }
      }
    }
    const result = {
      objectId: params.objectId,
      totalLines: lines.length,
      matches,
    };
    return result;
  }

  async readGroupBatch(params: {
    groupId: string;
    threadId: string;
    operations: TokenMiserGroupBatchOperation[];
    maxOutputChars?: number;
    backend?: AppServerBackendKind;
  }): Promise<TokenMiserGroupBatchResult | undefined> {
    const id = await this.groupObjectId(params.threadId, params.groupId);
    const stored = id && await this.readAuthorizedObject(id, params.threadId, params.backend);
    if (!stored || !stored.metadata.groupId || !stored.metadata.groupMembers?.length) {
      return undefined;
    }
    const group = parseGroupStoredOutput(stored.output, stored.metadata.groupId);
    if (!group) {
      return undefined;
    }
    const operations = params.operations.slice(0, MAX_GROUP_BATCH_OPERATIONS);
    const members = new Map(group.members.map((member) => [member.objectId, member]));
    for (const member of group.members) {
      if (member.handle) members.set(member.handle, member);
    }
    const results = operations.map((operation) =>
      readGroupMember(members.get(operation.objectId), operation)
    );
    const maxOutputChars = clampInteger(
      params.maxOutputChars ?? DEFAULT_GROUP_BATCH_OUTPUT_CHARACTERS,
      5_000,
      MAX_GROUP_BATCH_OUTPUT_CHARACTERS,
    );
    const result = boundGroupBatchResult({
      sourceObjectId: this.outputs.publicReference(stored.metadata.objectId),
      groupId: params.groupId,
      results,
      truncated: params.operations.length > operations.length,
    }, maxOutputChars);
    return result;
  }

  async prepareRetrievalDelivery(params: {
    objectId: string;
    threadId: string;
    visibleText: string;
    kind?: "summary" | "source";
    backend?: AppServerBackendKind;
  }): Promise<TokenMiserRetrievalDelivery | undefined> {
    const objectId = this.outputs.resolveId(params.objectId);
    const generation = this.outputGenerations.get(objectId);
    if (generation === undefined || !await this.isCurrentRetention(params.threadId, generation)) return undefined;
    const metadata = await this.readMetadata(objectId, params.threadId);
    if (
      !metadata
      || metadata.threadId !== params.threadId
      || (params.backend !== undefined && tokenMiserMetadataBackend(metadata) !== params.backend)
      || metadata.disposition === "passed_through"
      || this.outputs.get(objectId) === undefined
      || this.outputGenerations.get(objectId) !== generation
    ) {
      return undefined;
    }
    return this.prepareExactDelivery({
      ...params,
      backend: tokenMiserMetadataBackend(metadata),
      objectId,
      generation,
      turnId: metadata.turnId,
    });
  }

  /** Host-issued schemas and bounded command excerpts can pass through Code Mode together.
   * Issue only for an owner-produced result after its normal policy and identity checks.
   * The receipt is ephemeral; issuing or consuming it makes no SQLite writes.
   */
  async prepareOwnerTextDelivery(params: {
    threadId: string;
    turnId: string;
    visibleText: string;
    allowJsonString?: boolean;
    capture?: BoundedCommandReceipt;
    backend?: AppServerBackendKind;
  }): Promise<TokenMiserRetrievalDelivery | undefined> {
    const backend = params.backend ?? "codex";
    if (!this.isCurrentTurn(params.threadId, params.turnId, backend) || await this.isArchived(params.threadId)) return undefined;
    const generation = await this.readRetentionGeneration(params.threadId);
    if (!this.isCurrentTurn(params.threadId, params.turnId, backend)) return undefined;
    return this.prepareExactDelivery({ ...params, backend, generation });
  }

  private prepareExactDelivery(params: {
    objectId?: string;
    backend?: AppServerBackendKind;
    threadId: string;
    turnId: string;
    visibleText: string;
    allowJsonString?: boolean;
    kind?: "summary" | "source";
    generation: string;
    capture?: BoundedCommandReceipt;
  }): TokenMiserRetrievalDelivery | undefined {
    const now = Date.now();
    for (const [deliveryId, pending] of this.pendingRetrievalDeliveries) {
      if (now - pending.createdAt <= RETRIEVAL_DELIVERY_TTL_MS) break;
      this.abandonRetrievalDelivery(deliveryId);
    }
    const deliveryId = randomUUID();
    const begin = `<pwragent_token_miser_retrieval id="${deliveryId}">`;
    const end = `</pwragent_token_miser_retrieval id="${deliveryId}">`;
    const wrappedText = `${begin}\n${params.visibleText}\n${end}`;
    if (!this.outputs.put(deliveryId, JSON.stringify({
      generation: params.generation,
      createdAt: now,
      objectId: params.objectId,
      threadId: params.threadId,
      visibleText: params.visibleText,
      visibleTextOffset: begin.length + 1,
      kind: params.kind,
      wrappedText,
      allowJsonString: params.allowJsonString,
      capture: params.capture,
    }))) return undefined;
    this.pendingRetrievalDeliveries.set(deliveryId, {
      createdAt: now,
      backend: params.backend ?? "codex",
      threadId: params.threadId,
      turnId: params.turnId,
    });
    return { deliveryId, text: wrappedText };
  }

  private matchRetrievalDeliveries(output: string, threadId: string, generation: string) {
    const matches: Array<{ deliveryId: string; pending: PendingRetrievalDelivery; start: number; end: number }> = [];
    if (!this.pendingRetrievalDeliveries.size) return matches;
    const candidates = new Map<string, { pending: PendingRetrievalDelivery; forms: string[] }>();
    // A marker locates a candidate only. Verify the complete owner-issued raw
    // or JSON-quoted value at this offset before treating it as a delivery.
    const openers = /<pwragent_token_miser_retrieval id=(\\?)"([a-f0-9-]{36})/gu;
    for (const match of output.matchAll(openers)) {
      const id = match[2]!;
      const reference = this.pendingRetrievalDeliveries.get(id);
      if (reference?.threadId !== threadId) continue;
      let candidate = candidates.get(id);
      if (!candidate) {
        const text = this.outputs.get(id);
        if (!text || Date.now() - reference.createdAt > RETRIEVAL_DELIVERY_TTL_MS) {
          this.abandonRetrievalDelivery(id);
          continue;
        }
        const pending = JSON.parse(text) as PendingRetrievalDelivery;
        candidate = { pending, forms: deliveryTextForms(pending) };
        candidates.set(id, candidate);
      }
      if (candidate.pending.generation !== generation) continue;
      const quoted = !!match[1];
      const start = match.index - (quoted ? 1 : 0);
      const form = candidate.forms[quoted ? 1 : 0];
      if (start >= 0 && form && output.startsWith(form, start)) {
        matches.push({ deliveryId: id, pending: candidate.pending, start, end: start + form.length });
      }
    }
    return matches;
  }

  /** Match only live, thread-owned deliveries, never script text or marker syntax. */
  async partitionRetrievalOutput(params: { output: string; threadId: string }): Promise<Array<{
    text: string;
    retrieval: boolean;
  }>> {
    if (await this.isArchived(params.threadId)) {
      return [{ text: params.output, retrieval: false }];
    }
    const generation = await this.readRetentionGeneration(params.threadId);
    const matches = this.matchRetrievalDeliveries(params.output, params.threadId, generation);
    const parts: Array<{ text: string; retrieval: boolean }> = [];
    let offset = 0;
    for (const match of matches) {
      if (match.start < offset) continue;
      if (match.start > offset) {
        parts.push({ text: params.output.slice(offset, match.start), retrieval: false });
      }
      parts.push({ text: params.output.slice(match.start, match.end), retrieval: true });
      offset = match.end;
    }
    if (offset < params.output.length) {
      parts.push({ text: params.output.slice(offset), retrieval: false });
    }
    return parts;
  }

  async confirmModelVisibleRetrievals(params: {
    maxVisibleBytes?: number;
    output: string;
    threadId: string;
  }): Promise<number> {
    // One Code Mode cell can emit several individually bounded retrievals, but
    // Codex applies one shared ceiling to the outer result. Its truncator keeps
    // both the beginning and end, so attribute only the intersections with
    // those exact UTF-8 byte-budgeted ranges.
    if (await this.isArchived(params.threadId)) return 0;
    const generation = await this.readRetentionGeneration(params.threadId);
    const matches = this.matchRetrievalDeliveries(params.output, params.threadId, generation);
    if (!matches.length) return 0;
    const visibleRanges = codexVisibleStringRanges(
      params.output,
      normalizePositiveInteger(params.maxVisibleBytes, Number.MAX_SAFE_INTEGER),
    );
    const charges = new Map<string, { pending: PendingRetrievalDelivery; bytes: number }>();
    for (const { deliveryId, start, end, pending } of matches) {
      const charge = charges.get(deliveryId) ?? { pending, bytes: 0 };
      charges.set(deliveryId, charge);
      // Unattributed host text proves provenance without charging a delivery.
      if (!pending.objectId && !pending.capture) continue;
      const quoted = params.output[start] === '"';
      const visibleStart = start + (quoted
        ? JSON.stringify(pending.wrappedText.slice(0, pending.visibleTextOffset)).length - 1
        : pending.visibleTextOffset);
      const visibleEnd = quoted
        ? end - JSON.stringify(pending.wrappedText.slice(pending.visibleTextOffset + pending.visibleText.length)).length + 1
        : visibleStart + pending.visibleText.length;
      for (const range of visibleRanges) {
        const from = Math.max(visibleStart, range.start);
        const to = Math.min(visibleEnd, range.end);
        if (to > from) charge.bytes += utf8ByteLength(params.output.slice(from, to));
      }
    }
    let confirmedCharacters = 0;
    let captureBaselineBytes = normalizePositiveInteger(params.maxVisibleBytes, TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES);
    for (const [deliveryId, { pending, bytes }] of charges) {
      if (!this.pendingRetrievalDeliveries.has(deliveryId)) continue;
      this.abandonRetrievalDelivery(deliveryId);
      if (pending.capture) {
        const allocated = this.recordBoundedCommandDelivery({
          ...pending.capture, deliveredBytes: bytes, maxVisibleBytes: captureBaselineBytes,
        });
        // The first visible digest for each capture consumes the cell's shared
        // baseline. Round the debit to tokens so small slices cannot overcount.
        captureBaselineBytes = Math.max(0, captureBaselineBytes - (allocated ?? 0) * TOKEN_MISER_ESTIMATED_BYTES_PER_TOKEN);
        confirmedCharacters += bytes;
        continue;
      }
      if (!pending.objectId) continue;
      await this.recordRetrieval(pending.objectId, bytes, pending.kind);
      confirmedCharacters += bytes;
    }
    return confirmedCharacters;
  }

  abandonRetrievalDelivery(deliveryId: string): void {
    this.pendingRetrievalDeliveries.delete(deliveryId);
    this.outputs.remove(deliveryId);
  }

  private readonly pricingListeners = new Map<string, Set<(id: string) => void>>();

  watchPricingMetadata(threadId: string, changed: (id: string) => void) {
    const watcher = this.storage.watchPricingMetadata?.(threadId, changed);
    if (!watcher) return undefined;
    const listeners = this.pricingListeners.get(threadId) ?? new Set();
    this.pricingListeners.set(threadId, listeners);
    listeners.add(changed);
    const current = (row: OrderedTokenMiserMetadata<TokenMiserObjectMetadata>) => ({
      ...row, entry: this.withPendingAccounting(row.entry),
    });
    return {
      dataVersion: () => watcher.dataVersion(),
      observationCount: () => watcher.observationCount(),
      all: () => watcher.all().map(current),
      get: (id: string) => {
        const row = watcher.get(id);
        return row && current(row);
      },
      close: () => {
        watcher.close();
        listeners.delete(changed);
        if (!listeners.size) this.pricingListeners.delete(threadId);
      },
    };
  }

  async listMetadata(threadId?: string): Promise<TokenMiserObjectMetadata[]> {
    return this.storage.listMetadata(threadId).map((entry) => this.withPendingAccounting(entry));
  }

  private withPendingAccounting(entry: TokenMiserObjectMetadata): TokenMiserObjectMetadata {
    const providerCapTokens = estimateTokenCount(
      tokenMiserProviderModelVisibleCapBytes(tokenMiserMetadataBackend(entry)),
    );
    if (!entry.captureBackend) {
      const merged = mergeReplayUpdate(entry, this.replayUpdates.get(entry.objectId));
      const capped = Math.min(merged.baselineParentTokens, providerCapTokens);
      return capped === merged.baselineParentTokens
        ? merged
        : { ...merged, baselineParentTokens: capped };
    }
    const pending = this.captureReads.get(entry.threadId)?.get(entry.objectId);
    const baselineParentTokens = Math.min(entry.baselineParentTokens, providerCapTokens);
    if (!pending?.bytes && baselineParentTokens === entry.baselineParentTokens) return entry;
    return { ...entry, baselineParentTokens, retrievedCharacters: entry.retrievedCharacters + (pending?.bytes ?? 0) };
  }

  recordBoundedCommandDelivery({ caller, objectId, itemId, originalBytes, deliveredBytes, kind, maxVisibleBytes }: BoundedCommandDelivery): number | undefined {
    if (!caller.turnId || deliveredBytes <= 0) return;
    const reads = this.captureReads.get(caller.threadId) ?? new Map<string, PendingCaptureReads>();
    const pending = reads.get(objectId) ?? {
      caller, hasDigest: this.storage.readMetadata(objectId, caller.threadId)?.captureBackend === caller.backend, bytes: 0,
    };
    if (kind === "excerpt" || pending.hasDigest) {
      pending.bytes += deliveredBytes;
      reads.set(objectId, pending);
      this.captureReads.set(caller.threadId, reads);
      if (pending.hasDigest) {
        for (const notify of this.pricingListeners.get(caller.threadId) ?? []) notify(objectId);
      }
      return;
    }
    const providerCapBytes = tokenMiserProviderModelVisibleCapBytes(caller.backend);
    const baselineBytes = Math.min(originalBytes, providerCapBytes, maxVisibleBytes ?? Infinity);
    const baselineParentTokens = estimateTokenCount(baselineBytes);
    // The file and the summary stay with the live capture. Only byte counts persist.
    this.storage.writeMetadata({
      version: 1, objectId, threadId: caller.threadId, turnId: caller.turnId, toolUseId: itemId,
      toolName: "capture_token_miser_command", captureBackend: caller.backend, createdAt: Date.now(),
      originalCharacters: originalBytes, baselineParentTokens,
      replacementCharacters: deliveredBytes, retrievedCharacters: pending.bytes,
      summary: { summary: "Bounded command output delivered.", usefulDetails: [] },
    });
    reads.set(objectId, { ...pending, hasDigest: true, bytes: 0 });
    this.captureReads.set(caller.threadId, reads);
    this.options.onBoundedCommandAccountingUpdated?.(caller);
    return baselineParentTokens;
  }

  flushBoundedCommandReads(threadId: string, ended?: BoundedCommandCaller): void {
    const reads = this.captureReads.get(threadId);
    if (!reads) return;
    const matching = [...reads].filter(([, { caller }]) => !ended
      || (caller.backend === ended.backend && caller.turnId === ended.turnId));
    const dirty = matching.filter(([, entry]) => entry.hasDigest && entry.bytes > 0);
    if (dirty.length) {
      this.storage.runExclusive(() => {
        for (const [id, pending] of dirty) {
          const entry = this.storage.readMetadata(id, threadId);
          if (entry?.captureBackend) {
            this.storage.writeMetadata({ ...entry, retrievedCharacters: entry.retrievedCharacters + pending.bytes });
          }
        }
      });
    }
    for (const [id] of matching) reads.delete(id);
    if (!reads.size) this.captureReads.delete(threadId);
    const callers = new Map(dirty.map(([, pending]) => [pending.caller.backend, pending.caller]));
    for (const caller of callers.values()) this.options.onBoundedCommandAccountingUpdated?.(caller);
  }

  *listOpenReplayPages(limit: number, threadId: string): Iterable<TokenMiserObjectRecord[]> {
    let afterId: string | undefined;
    for (;;) {
      const entries = this.storage.readOpenReplayPage(threadId, afterId, limit);
      if (!entries.length) return;
      yield entries;
      if (entries.length < limit) return;
      afterId = entries[entries.length - 1]!.objectId;
    }
  }

  *listMetadataPages(limit: number, threadId?: string, persistedOnly = false): Iterable<TokenMiserObjectMetadata[]> {
    let after: TokenMiserObjectRecord | undefined;
    for (;;) {
      const { entries, next } = this.storage.readMetadataPage(after, limit, threadId);
      if (entries.length === 0) return;
      yield persistedOnly ? entries : entries.map((entry) => this.withPendingAccounting(entry));
      if (!next) return;
      after = next;
    }
  }

  async recordCodeModeObservation(params: Omit<
    TokenMiserCodeModeObservation,
    "version" | "observationId" | "createdAt"
  > & { createdAt?: number }, publish = true): Promise<TokenMiserCodeModeObservation> {
    const observationId = createHash("sha256")
      .update(JSON.stringify([params.threadId, params.turnId, params.callId]))
      .digest("hex");
    const observation: TokenMiserCodeModeObservation = {
      version: 1,
      observationId,
      threadId: params.threadId,
      turnId: params.turnId,
      callId: params.callId,
      cellId: params.cellId,
      createdAt: params.createdAt ?? Date.now(),
      outputCharacters: params.outputCharacters,
      maxOutputTokens: params.maxOutputTokens,
      scriptStatus: ["completed", "running", "failed", "cancelled"].includes(params.scriptStatus) ? params.scriptStatus : "unknown",
      retrieval: params.retrieval,
      capturedNestedInvocationCount: params.capturedNestedInvocationCount,
      ...(params.capturedCommandInvocationCount === undefined
        ? {}
        : { capturedCommandInvocationCount: params.capturedCommandInvocationCount }),
      ...(params.capturedPollingInvocationCount === undefined
        ? {}
        : { capturedPollingInvocationCount: params.capturedPollingInvocationCount }),
      ...(params.capturedPatchInvocationCount === undefined
        ? {}
        : { capturedPatchInvocationCount: params.capturedPatchInvocationCount }),
      ...(params.capturedOtherInvocationCount === undefined
        ? {}
        : { capturedOtherInvocationCount: params.capturedOtherInvocationCount }),
    };
    this.storage.recordObservation(observation);
    if (publish) await this.options.onCodeModeObservationUpdated?.(observation);
    return observation;
  }

  async listCodeModeObservations(
    threadId?: string,
  ): Promise<TokenMiserCodeModeObservation[]> {
    return this.storage.listObservations(threadId);
  }

  async summarizeUsage(params?: {
    threadId?: string;
  }): Promise<TokenMiserUsageSummary> {
    const metadata = await this.listMetadata(params?.threadId);
    return summarizeMetadata(metadata);
  }

  async summarizeThreadUsage(
    threadId: string,
    metadataSnapshot?: TokenMiserObjectMetadata[],
    includeCodeMode = true,
  ): Promise<TokenMiserThreadUsageSummary> {
    // Accounting and savings can share the same current metadata snapshot.
    const metadata = (metadataSnapshot ?? await this.listMetadata(threadId))
      .filter((entry) => entry.threadId === threadId);
    const generation = metadata.some((entry) => this.outputs.get(entry.objectId) !== undefined)
      ? await this.readRetentionGeneration(threadId)
      : undefined;
    const archived = await this.isArchived(threadId);
    const observations = includeCodeMode ? await this.listCodeModeObservations(threadId) : [];
    const metadataByToolUseId = new Map(
      metadata.filter((entry) => !entry.captureBackend).map((entry) => [entry.toolUseId, entry]),
    );
    const codeModeObservations = observations.map((observation) => {
      const disposition = observation.retrieval
        ? "retrieval" as const
        : metadataByToolUseId.get(observation.callId)?.disposition
          ?? "direct" as const;
      // Legacy zeroes meant no hooks arrived, not that no tools executed.
      const capturedNestedInvocationCount = observation.capturedNestedInvocationCount || null;
      return { ...observation, capturedNestedInvocationCount, disposition };
    });
    const capturedCells = codeModeObservations.filter(
      (entry) => entry.capturedNestedInvocationCount !== null,
    );
    const capturedCount = (count: number) => capturedCells.length > 0 ? count : null;
    const commandCount = (entry: TokenMiserCodeModeObservation) =>
      entry.capturedCommandInvocationCount
      ?? (entry.retrieval ? 0 : entry.capturedNestedInvocationCount ?? 0);
    const commandCells = codeModeObservations.filter(
      (entry) => commandCount(entry) > 0,
    );
    const dispatchClusterSizes = commandCells.map(
      commandCount,
    );
    return {
      ...summarizeMetadata(metadata),
      interceptions: metadata.map((entry) => {
        const replacementTokens = estimateTokenCount(
          entry.replacementCharacters,
        );
        const retrievedTokens = estimateTokenCount(entry.retrievedCharacters);
        return {
          objectId: entry.objectId,
          originalOutputAvailable: !archived
            && this.outputGenerations.get(entry.objectId) === generation
            && this.outputs.get(entry.objectId) !== undefined,
          turnId: entry.turnId,
          toolUseId: entry.toolUseId,
          toolName: entry.toolName,
          createdAt: entry.createdAt,
          originalCharacters: entry.originalCharacters,
          baselineParentTokens: entry.baselineParentTokens,
          replacementCharacters: entry.replacementCharacters,
          replacementTokens,
          retrievedCharacters: entry.retrievedCharacters,
          retrievedTokens,
          estimatedParentTokensSaved:
            entry.baselineParentTokens - replacementTokens - retrievedTokens,
          cachedReplayCount: entry.cachedReplayCount ?? 0,
          cachedBaselineTokens: entry.cachedBaselineTokens ?? 0,
          cachedRevealedTokens: entry.cachedRevealedTokens ?? 0,
          estimatedCachedReplayTokensSaved:
            (entry.cachedBaselineTokens ?? 0)
            - (entry.cachedRevealedTokens ?? 0),
          ...(entry.captureBackend ? { boundedCapture: true as const } : {}),
          ...(entry.replayTrackingVersion
            ? { replayTrackingVersion: entry.replayTrackingVersion }
            : {}),
          ...(entry.disposition ? { disposition: entry.disposition } : {}),
          ...(entry.helperUsage
            ? { decisionSource: "helper" as const }
            : entry.disposition === "passed_through"
              ? { decisionSource: "policy" as const }
              : {}),
          ...(entry.groupMembers ? { groupMembers: entry.groupMembers } : {}),
          ...(entry.summary ? { summary: entry.summary } : {}),
        };
      }),
      codeMode: {
        unclassifiedCellCount: codeModeObservations.length - capturedCells.length,
        callCount: codeModeObservations.length,
        commandCellCount: capturedCount(commandCells.length),
        directCommandCellCount: capturedCount(commandCells.filter(
          (entry) => entry.disposition === "direct",
        ).length),
        dispatchClusterCount: capturedCount(dispatchClusterSizes.length),
        multiInvocationClusterCount: capturedCount(dispatchClusterSizes.filter(
          (size) => size > 1,
        ).length),
        largestDispatchCluster: capturedCells.length === 0
          ? null
          : dispatchClusterSizes.length > 0
            ? Math.max(...dispatchClusterSizes)
            : 0,
        nestedCommandInvocationCount: capturedCount(dispatchClusterSizes.reduce(
          (total, size) => total + size,
          0,
        )),
        patchCellCount: capturedCount(capturedCells.filter(
          (entry) => (entry.capturedPatchInvocationCount ?? 0) > 0,
        ).length),
        otherCellCount: capturedCount(capturedCells.filter(
          (entry) => !entry.retrieval
            && (
              entry.capturedNestedInvocationCount === 0
              || (entry.capturedOtherInvocationCount ?? 0) > 0
            ),
        ).length),
        pollingCellCount: capturedCount(capturedCells.filter(
          (entry) => (entry.capturedPollingInvocationCount ?? 0) > 0,
        ).length),
        directCount: codeModeObservations.filter(
          (entry) => entry.disposition === "direct",
        ).length,
        summarizedCount: codeModeObservations.filter(
          (entry) => entry.disposition === "summarized",
        ).length,
        passThroughCount: codeModeObservations.filter(
          (entry) => entry.disposition === "passed_through",
        ).length,
        retrievalCount: codeModeObservations.filter(
          (entry) => entry.disposition === "retrieval",
        ).length,
        capturedNestedInvocationCount: capturedCount(codeModeObservations.reduce(
          (total, entry) => total + (entry.capturedNestedInvocationCount ?? 0),
          0,
        )),
        observations: codeModeObservations,
      },
    };
  }

  async flushThread(threadId: string): Promise<void> {
    await this.flushEntries([...this.replayUpdates.entries()]
      .filter(([, pending]) => pending.view.threadId === threadId).map(([id]) => id));
  }

  async flushAll(): Promise<void> {
    await Promise.allSettled([...this.updateLocks.values()]);
    await this.flushEntries([...this.replayUpdates.keys()]);
    for (const threadId of this.captureReads.keys()) this.flushBoundedCommandReads(threadId);
  }

  private async flushEntries(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const committed: TokenMiserObjectMetadata[] = [];
    this.storage.runExclusive(() => {
      for (const id of ids) {
        const current = this.readPersistedMetadata(id);
        const pending = this.replayUpdates.get(id);
        if (!current || !pending) continue;
        const merged = mergeReplayUpdate(current, pending);
        this.writeMetadata(merged);
        committed.push(merged);
      }
    });
    for (const entry of committed) this.replayUpdates.delete(entry.objectId);
    for (const entry of committed) await this.options.onMetadataUpdated?.(entry, "flushed");
  }

  private async isArchived(threadId: string): Promise<boolean> {
    return this.archivedThreads.has(threadId) || await this.hasArchiveMarker(threadId);
  }

  private async hasArchiveMarker(threadId: string): Promise<boolean> {
    return this.storage.isArchived(this.threadKey(threadId));
  }

  private async readRetentionGeneration(threadId: string): Promise<string> {
    return this.storage.readRetentionGeneration(this.threadKey(threadId));
  }

  private async isCurrentRetention(threadId: string, generation: string | undefined): Promise<boolean> {
    return generation !== undefined
      && !await this.isArchived(threadId)
      && generation === await this.readRetentionGeneration(threadId);
  }

  async restoreThread(threadId: string): Promise<void> {
    this.storage.restoreThread(this.threadKey(threadId));
    this.archivedThreads.delete(threadId);
  }

  async archiveThread(threadId: string): Promise<void> {
    for (const [scopeKey, entry] of this.parentRequestUsage) {
      if (entry.threadId === threadId) this.parentRequestUsage.delete(scopeKey);
    }
    for (const [scopeKey, entry] of this.parentContextTokens) {
      if (entry.threadId === threadId) this.parentContextTokens.delete(scopeKey);
    }
    const key = this.threadKey(threadId);
    this.archivedThreads.add(threadId);
    for (const [objectId, owner] of this.owners) {
      if (owner === key) {
        this.outputs.remove(objectId);
        this.outputTurns.delete(objectId);
      }
    }
    for (const [id, pending] of this.pendingRetrievalDeliveries) {
      if (pending.threadId === threadId) this.abandonRetrievalDelivery(id);
    }
    this.storage.archiveThread(key, randomUUID());
    this.archivedThreads.delete(threadId);
    this.flushBoundedCommandReads(threadId);
    await this.flushThread(threadId);
  }

  private get legacyMigrationKey(): string {
    return this.legacyImportKey ??= `token_miser_files_migrated:${createHash("sha256").update(this.rootDir).digest("hex")}`;
  }

  hasCompletedLegacyImport(): boolean {
    return this.storage.hasLegacyMigration(this.legacyMigrationKey);
  }

  async hasLegacyFiles(): Promise<boolean> {
    return await withTokenMiserFileOperation(() => fs.stat(this.rootDir)).then(
      (stat) => stat.isDirectory(),
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
  }

  async prune(_params?: { maxAgeMs: number; maxBytes: number; now?: number }): Promise<void> {
    if (this.hasCompletedLegacyImport()) return;
    const metadata: TokenMiserObjectMetadata[] = [];
    const observations: TokenMiserCodeModeObservation[] = [];
    const retention: Array<{ key: string; generation: string; archived: number }> = [];
    const files: string[] = [];
    const directories: string[] = [];
    const scan = async (directory: string, kind: "objects" | "observations", threadKey?: string): Promise<void> => {
      const names = await withTokenMiserFileOperation(() => fs.readdir(directory, { withFileTypes: true }))
        .catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
      directories.push(directory);
      await mapTokenMiserFiles(names.filter((entry) => entry.isFile()).map((entry) => entry.name), async (name) => {
        const file = path.join(directory, name);
        if (name.endsWith(".txt") || name.endsWith(".tmp")) { files.push(file); return; }
        if (threadKey && (name === "archived" || name === "retention-generation")) {
          const generation = await readStoredFile(file).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          });
          if (generation === undefined) return;
          retention.push({ key: threadKey, generation, archived: name === "archived" ? 1 : 0 });
          files.push(file);
          return;
        }
        if (!name.endsWith(".json")) return;
        const contents = await readStoredFile(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        // Another process may have committed and removed this legacy file.
        if (contents === undefined) return;
        const raw = JSON.parse(contents) as TokenMiserObjectMetadata & TokenMiserCodeModeObservation;
        if (raw.version !== 1 || typeof raw.threadId !== "string"
          || (threadKey !== undefined && this.threadKey(raw.threadId) !== threadKey)) {
          throw new Error("Invalid legacy Token Miser record; migration stopped.");
        }
        if (kind === "objects") {
          if (!isSafeObjectId(raw.objectId) || name !== `${raw.objectId}.json`) throw new Error("Invalid legacy Token Miser object id.");
          metadata.push(safeMetadata(raw));
        } else {
          if (typeof raw.observationId !== "string" || name !== `${raw.observationId}.json`) throw new Error("Invalid legacy Token Miser observation id.");
          observations.push(safeObservation(raw));
        }
        files.push(file);
      });
    };
    const threadsRoot = path.join(this.rootDir, "threads");
    const keys = await withTokenMiserFileOperation(() => fs.readdir(threadsRoot))
      .catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
    for (const key of keys.filter((key) => /^[a-f0-9]{64}$/.test(key))) {
      await scan(this.threadRoot(key), "objects", key);
      await scan(path.join(this.threadRoot(key), OBSERVATION_DIRECTORY), "observations", key);
    }
    // Prefer the newer thread layout if an interrupted older migration left
    // both its source and destination record on disk.
    await scan(this.rootDir, "objects");
    await scan(path.join(this.rootDir, OBSERVATION_DIRECTORY), "observations");
    // Commit all imported accounting before deleting any legacy content. A retry
    // never replaces counters that the SQLite writer has advanced since import.
    this.storage.importLegacyRecords({ metadata, observations, retention });
    await mapTokenMiserFiles(files, async (file) => {
      await withTokenMiserFileOperation(() => fs.rm(file, { force: true })).catch(async (error: NodeJS.ErrnoException) => {
        // Concurrent Windows unlink can report EPERM after another importer
        // removed the file. Confirm absence before accepting that result.
        if (error.code === "EPERM") {
          const missing = await withTokenMiserFileOperation(() => fs.lstat(file)).then(
            () => false,
            (statError: NodeJS.ErrnoException) => {
              if (statError.code === "ENOENT") return true;
              throw statError;
            },
          );
          if (missing) return;
        }
        throw error;
      });
    });
    for (const directory of [...directories.sort((a, b) => b.length - a.length), threadsRoot, this.rootDir]) {
      await withTokenMiserFileOperation(() => fs.rmdir(directory)).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTEMPTY") return;
        // Windows can report EPERM when another importer has removed the same
        // directory. Accept only the confirmed postcondition, not permission
        // failures against a directory that still exists.
        if (error.code === "EPERM") {
          const missing = await withTokenMiserFileOperation(() => fs.stat(directory)).then(
            () => false,
            (statError: NodeJS.ErrnoException) => {
              if (statError.code === "ENOENT") return true;
              throw statError;
            },
          );
          if (missing) return;
        }
        throw error;
      });
    }
    this.storage.completeLegacyMigration(this.legacyMigrationKey);
  }

  private async readAuthorizedObject(
    reference: string,
    threadId: string,
    backend?: AppServerBackendKind,
  ): Promise<TokenMiserStoredObject | undefined> {
    const objectId = this.outputs.resolveId(reference);
    if (!await this.isCurrentRetention(threadId, this.outputGenerations.get(objectId))) return undefined;
    const metadata = await this.readMetadata(objectId, threadId);
    if (
      !metadata
      || metadata.threadId !== threadId
      || (backend !== undefined && tokenMiserMetadataBackend(metadata) !== backend)
      || metadata.disposition === "passed_through"
    ) {
      return undefined;
    }
    const output = this.outputs.get(objectId);
    return output === undefined ? undefined : { metadata, output };
  }

  async confirmDirectRetrieval(params: {
    objectId: string;
    threadId: string;
    bytes: number;
    kind?: "summary" | "source";
    backend?: AppServerBackendKind;
  }): Promise<boolean> {
    if (params.bytes <= 0 || await this.isArchived(params.threadId)) {
      return false;
    }
    const resolvedId = this.outputs.resolveId(params.objectId);
    const metadata = await this.readMetadata(resolvedId, params.threadId);
    if (
      !metadata
      || metadata.threadId !== params.threadId
      || (params.backend !== undefined && tokenMiserMetadataBackend(metadata) !== params.backend)
      || metadata.disposition === "passed_through"
    ) {
      return false;
    }
    await this.recordRetrieval(resolvedId, params.bytes, params.kind);
    return true;
  }

  private async recordRetrieval(objectId: string, characters: number, kind?: "summary" | "source"): Promise<void> {
    if (characters <= 0) {
      return;
    }
    await this.updateMetadata(objectId, (metadata) => {
      metadata.retrievedCharacters += characters;
      if (kind === "summary") metadata.focusedSummaryCharacters = (metadata.focusedSummaryCharacters ?? 0) + characters;
      // When the raw output already exceeded the harness's model-visible cap
      // (e.g. >10 KB on Antigravity or >30 KB on Claude), unfiltered execution
      // would have blindly truncated it and forced a follow-up query anyway.
      // Charge only the revealed retrieval tokens rather than a phantom extra
      // full parent round-trip.
      const harnessWouldHaveTruncated =
        estimateTokenCount(metadata.originalCharacters) > metadata.baselineParentTokens;
      if (harnessWouldHaveTruncated) {
        return true;
      }
      const scopeKey = this.turnScopeKey(metadata.threadId, tokenMiserMetadataBackend(metadata));
      const request = this.parentRequestUsage.get(scopeKey);
      if (request) {
        if (!request.charged) {
          // One requesting round can deliver several saved results. Charge its
          // entire round-trip (cached input + uncached input + output) once
          // across all gates alongside the existing retrieval write, assuming
          // the retrieval forced an extra model turn.
          const cachedTokens = request.cachedInputTokens ?? 0;
          const uncachedTokens = request.uncachedInputTokens ?? 0;
          const outputTokens = request.outputTokens ?? 0;
          metadata.retrievalRequestCachedTokens = (metadata.retrievalRequestCachedTokens ?? 0) + cachedTokens;
          metadata.cachedRevealedTokens = (metadata.cachedRevealedTokens ?? 0) + cachedTokens;
          if (uncachedTokens > 0) {
            metadata.retrievalRequestUncachedTokens = (metadata.retrievalRequestUncachedTokens ?? 0) + uncachedTokens;
          }
          if (outputTokens > 0) {
            metadata.retrievalRequestOutputTokens = (metadata.retrievalRequestOutputTokens ?? 0) + outputTokens;
          }
          request.charged = true;
        }
      } else {
        // Backends without mid-turn per-request usage (such as Antigravity ACP)
        // still report context window fill. Charge a conservative full-round
        // penalty once per distinct context-window snapshot so extra retrieval
        // round-trips never appear free and parallel retrievals in the same
        // model request are never double-charged.
        const context = this.parentContextTokens.get(scopeKey);
        if (context && context.usedTokens > 0 && !context.charged) {
          const cachedTokens = context.usedTokens;
          const uncachedTokens = Math.max(1_000, Math.round(context.usedTokens * 0.05));
          const outputTokens = 1_000;
          metadata.retrievalRequestCachedTokens = (metadata.retrievalRequestCachedTokens ?? 0) + cachedTokens;
          metadata.cachedRevealedTokens = (metadata.cachedRevealedTokens ?? 0) + cachedTokens;
          metadata.retrievalRequestUncachedTokens = (metadata.retrievalRequestUncachedTokens ?? 0) + uncachedTokens;
          metadata.retrievalRequestOutputTokens = (metadata.retrievalRequestOutputTokens ?? 0) + outputTokens;
          context.charged = true;
        }
      }
      return true;
    });
  }

  /** Usage of the request that selected the tools now being executed.
   * The registry calls this only after accepting a thread request boundary.
   * Unknown cache usage replaces the old snapshot rather than charging stale
   * usage. No snapshot is reconstructed after restart. */
  recordParentRequestUsage(params: {
    backend?: AppServerBackendKind;
    threadId: string;
    requestEpoch: string;
    cumulativeInputTokens: number;
    cachedInputTokens?: number;
    uncachedInputTokens?: number;
    outputTokens?: number;
  }): void {
    const scopeKey = this.turnScopeKey(params.threadId, params.backend);
    const previous = this.parentRequestUsage.get(scopeKey);
    if (previous?.requestEpoch === params.requestEpoch
      && params.cumulativeInputTokens <= previous.cumulativeInputTokens) return;
    this.parentRequestUsage.set(scopeKey, { ...params, charged: false });
  }

  /** Latest in-memory context-window fill for backends that do not emit
   * mid-turn per-request token usage (zero SQLite writes). */
  recordParentContextTokens(params: {
    backend?: AppServerBackendKind;
    threadId: string;
    usedTokens: number;
  }): void {
    if (!Number.isFinite(params.usedTokens) || params.usedTokens <= 0) return;
    const rounded = Math.round(params.usedTokens);
    const scopeKey = this.turnScopeKey(params.threadId, params.backend);
    const existing = this.parentContextTokens.get(scopeKey);
    if (existing && existing.usedTokens === rounded) {
      return;
    }
    this.parentContextTokens.set(scopeKey, {
      threadId: params.threadId,
      usedTokens: rounded,
      charged: false,
    });
    if (this.parentContextTokens.size > 1_000) {
      this.parentContextTokens.delete(this.parentContextTokens.keys().next().value!);
    }
  }

  async recordParentModelRequest(params: ParentReplayRequest & {
    objectId: string;
  }): Promise<TokenMiserObjectMetadata | undefined> {
    return this.applyParentModelRequest(params);
  }

  /** A page of ready gates can share a cold SQLite snapshot. A gate with an
   * earlier update queued must read its base after that update, under its own
   * lock. Buffered replay views need no storage read in either case. */
  recordParentModelRequests(
    request: ParentReplayRequest,
    objectIds: readonly string[],
    observePrevious?: (index: number, entry: TokenMiserObjectMetadata) => void,
  ): Promise<(TokenMiserObjectMetadata | undefined)[]> {
    const ready = new Set(objectIds.filter(id =>
      isSafeObjectId(id) && !this.updateLocks.has(id) && !this.replayUpdates.has(id)));
    let rows: Map<string, TokenMiserObjectMetadata> | undefined;
    const readCold = (id: string) => {
      if (!ready.has(id)) return this.readPersistedMetadata(id);
      if (!rows) {
        try {
          rows = new Map(this.storage.readMetadataByIds([...ready]).map(entry => [entry.objectId, entry]));
        } catch {
          // Isolate a malformed payload to its own update, as individual reads do.
          ready.clear();
          return this.readPersistedMetadata(id);
        }
      }
      return rows.get(id);
    };
    return Promise.all(objectIds.map((objectId, index) => this.applyParentModelRequest(
      { ...request, objectId }, readCold,
      observePrevious && ((entry) => observePrevious(index, entry)),
    )));
  }

  private applyParentModelRequest(
    params: ParentReplayRequest & { objectId: string },
    readCold?: (id: string) => TokenMiserObjectMetadata | undefined,
    observePrevious?: (entry: TokenMiserObjectMetadata) => void,
  ): Promise<TokenMiserObjectMetadata | undefined> {
    return this.updateMetadata(params.objectId, (metadata) => {
      // The caller owns the request boundary: it holds one cursor for the whole
      // thread, so every gate is offered the same events. This per-gate mark
      // stays as a backstop against a caller that has no cursor, and it can
      // never disagree with one that does — the thread cursor is seeded from
      // the highest gate mark and only ever moves above it, so anything the
      // caller accepts is already above every gate's own mark.
      observePrevious?.({ ...metadata });
      const requestEpochChanged = Boolean(
        params.requestEpoch
        && params.requestEpoch !== metadata.parentRequestEpoch,
      );
      if (
        metadata.replayTrackingVersion !== 2
        || metadata.replayTrackingStoppedAt !== undefined
        || (
          !requestEpochChanged
          && params.cumulativeInputTokens
            <= (metadata.lastParentCumulativeInputTokens ?? -1)
        )
      ) {
        return false;
      }
      if (params.requestEpoch) {
        metadata.parentRequestEpoch = params.requestEpoch;
      }
      metadata.lastParentCumulativeInputTokens = params.cumulativeInputTokens;
      metadata.parentRequestsObservedAfterGate =
        (metadata.parentRequestsObservedAfterGate ?? 0) + 1;
      // The first completed request launched the tool whose output was gated.
      // The second is the first request that receives the replacement summary,
      // already priced as uncached input. Only later requests replay it from
      // cache and would have replayed the original payload from cache too.
      if (metadata.parentRequestsObservedAfterGate <= 2) {
        return true;
      }
      metadata.cachedReplayCount = (metadata.cachedReplayCount ?? 0) + 1;
      metadata.cachedBaselineTokens =
        (metadata.cachedBaselineTokens ?? 0) + metadata.baselineParentTokens;
      metadata.cachedRevealedTokens =
        (metadata.cachedRevealedTokens ?? 0)
        + estimateTokenCount(
          metadata.replacementCharacters + metadata.retrievedCharacters,
        );
      return true;
    }, "replay", readCold);
  }

  async stopReplayTracking(params: {
    objectId: string;
    stoppedAt?: number;
  }): Promise<TokenMiserObjectMetadata | undefined> {
    return await this.updateMetadata(params.objectId, (metadata) => {
      if (
        metadata.replayTrackingVersion !== 2
        || metadata.replayTrackingStoppedAt !== undefined
      ) {
        return false;
      }
      metadata.replayTrackingStoppedAt = params.stoppedAt ?? Date.now();
      return true;
    }, "stopped");
  }

  /**
   * Close replay tracking for a batch of gates in one exclusive SQLite
   * transaction, under the same per-object locks as ordinary updates.
   */
  async stopReplayTrackingBatch(params: {
    objectIds: readonly string[];
    stoppedAt?: number;
  }): Promise<TokenMiserObjectMetadata[]> {
    const objectIds = [...new Set(params.objectIds)];
    if (objectIds.length === 0) return [];
    const stoppedAt = params.stoppedAt ?? Date.now();
    const previous = objectIds.flatMap((id) => this.updateLocks.get(id) ?? []);
    const changed: TokenMiserObjectMetadata[] = [];
    const batch = Promise.allSettled(previous).then(async () => {
      this.storage.runExclusive(() => {
        for (const id of objectIds) {
          const row = this.readPersistedMetadata(id);
          if (!row) {
            this.replayUpdates.delete(id);
            continue;
          }
          const current = mergeReplayUpdate(row, this.replayUpdates.get(id));
          if (
            current.replayTrackingVersion !== 2
            || current.replayTrackingStoppedAt !== undefined
          ) {
            continue;
          }
          const metadata: TokenMiserObjectMetadata = {
            ...current,
            replayTrackingStoppedAt: stoppedAt,
          };
          this.writeMetadata(metadata);
          changed.push(metadata);
        }
      });
      for (const entry of changed) {
        this.replayUpdates.delete(entry.objectId);
        for (const notify of this.pricingListeners.get(entry.threadId) ?? []) {
          notify(entry.objectId);
        }
      }
      for (const entry of changed) {
        await this.options.onMetadataUpdated?.(entry, "stopped");
      }
    });
    for (const id of objectIds) this.updateLocks.set(id, batch);
    try {
      await batch;
      return changed;
    } finally {
      for (const id of objectIds) {
        if (this.updateLocks.get(id) === batch) this.updateLocks.delete(id);
      }
    }
  }

  /** Restore one page under the same locks as ordinary replay updates. */
  async restoreReplayTracking(params: {
    objectIds: readonly string[];
    stoppedAt: number;
    threadId: string;
  }): Promise<TokenMiserObjectMetadata[]> {
    const entries: TokenMiserObjectMetadata[] = [];
    const previous = params.objectIds.flatMap((id) => this.updateLocks.get(id) ?? []);
    const restore = Promise.allSettled(previous).then(async () => {
      const changed: TokenMiserObjectMetadata[] = [];
      this.storage.runExclusive(() => {
        for (const id of params.objectIds) {
          const row = this.readPersistedMetadata(id);
          if (!row || row.threadId !== params.threadId) continue;
          const current = mergeReplayUpdate(row, this.replayUpdates.get(id));
          if (row.replayTrackingVersion === 2 && row.replayTrackingStoppedAt === undefined
            && row.createdAt < params.stoppedAt) {
            current.replayTrackingStoppedAt = params.stoppedAt;
            this.writeMetadata(current);
            changed.push(current);
          }
          entries.push(current);
        }
      });
      for (const entry of changed) this.replayUpdates.delete(entry.objectId);
      for (const entry of changed) await this.options.onMetadataUpdated?.(entry, "restore-stop");
    });
    for (const id of params.objectIds) this.updateLocks.set(id, restore);
    try {
      await restore;
      return entries;
    } finally {
      for (const id of params.objectIds) {
        if (this.updateLocks.get(id) === restore) this.updateLocks.delete(id);
      }
    }
  }

  private async updateMetadata(
    objectId: string,
    update: (metadata: TokenMiserObjectMetadata) => boolean,
    reason: TokenMiserMetadataUpdateReason = "retrieval",
    readReplayBase?: (id: string) => TokenMiserObjectMetadata | undefined,
  ): Promise<TokenMiserObjectMetadata | undefined> {
    // Swallow the predecessor's rejection: this chain only serializes access,
    // so one failed write must not stop every queued update behind it from
    // running — which would silently retire the gate.
    const previous = (this.updateLocks.get(objectId) ?? Promise.resolve())
      .catch(() => undefined);
    let updated: TokenMiserObjectMetadata | undefined;
    const next = previous.then(async () => {
      const apply = () => {
        const pending = this.replayUpdates.get(objectId);
        if (reason === "flushed" && !pending) return;
        const row = reason === "replay" && pending ? pending.view
          : readReplayBase ? readReplayBase(objectId) : this.readPersistedMetadata(objectId);
        if (!row) { this.replayUpdates.delete(objectId); return; }
        const current = reason === "replay" ? row : mergeReplayUpdate(row, pending);
        const metadata = { ...current };
        if (!update(metadata)) return;
        if (reason === "replay") {
          const deltas = { ...pending?.deltas };
          for (const key of REPLAY_COUNTER_KEYS) {
            const delta = (metadata[key] ?? 0) - (current[key] ?? 0);
            if (delta) deltas[key] = (deltas[key] ?? 0) + delta;
          }
          this.replayUpdates.set(objectId, {
            view: metadata, deltas,
            baseRequestEpoch: pending ? pending.baseRequestEpoch : current.parentRequestEpoch,
          });
        } else {
          this.writeMetadata(metadata);
        }
        updated = metadata;
      };
      // Keep read/modify/write under one cross-connection write lock. Replay
      // request events only update RAM and do not open a SQLite transaction.
      if (reason === "replay") apply();
      else this.storage.runExclusive(apply);
      if (updated) {
        if (reason !== "replay") this.replayUpdates.delete(objectId);
        for (const notify of this.pricingListeners.get(updated.threadId) ?? []) notify(objectId);
        await this.options.onMetadataUpdated?.(updated, reason);
      }
    });
    this.updateLocks.set(objectId, next);
    try {
      await next;
    } finally {
      if (this.updateLocks.get(objectId) === next) {
        this.updateLocks.delete(objectId);
      }
    }
    return updated;
  }

  private async remove(objectId: string): Promise<void> {
    this.outputTurns.delete(objectId);
    this.outputs.remove(objectId);
    this.storage.removeMetadata(objectId);
  }

  private writeMetadata(metadata: TokenMiserObjectMetadata): void {
    this.owners.set(metadata.objectId, this.threadKey(metadata.threadId));
    this.storage.writeMetadata(safeMetadata(metadata));
  }
}

function isValidHelperBackend(value: unknown): value is AppServerBackendKind {
  return value === "codex"
    || value === "claude"
    || (typeof value === "string" && /^acp:[a-z0-9-]+$/u.test(value));
}

function safeHelperUsage(value: TokenMiserHelperUsage): TokenMiserHelperUsage {
  return {
    ...(value.accountKey ? { accountKey: value.accountKey } : {}),
    ...(isValidHelperBackend(value.helperBackend)
      ? { helperBackend: value.helperBackend }
      : {}),
    helperThreadId: value.helperThreadId,
    helperTurnId: value.helperTurnId,
    model: value.model,
    reasoningEffort: value.reasoningEffort,
    serviceTier: value.serviceTier,
    tokenUsage: safeTokenUsage(value.tokenUsage),
  };
}

const VALID_SUMMARY_SOURCES = new Set<TokenMiserSummarySource>([
  "helper_summary",
  "deterministic_digest",
  "gate_pass_through",
  "helper_pass_through",
  "policy_pass_through",
]);
const VALID_HELPER_ROUTE_REASONS = new Set<TokenMiserHelperRouteReason>([
  "over_cap",
  "size_threshold",
  "gate_summary",
  "ungated",
]);

function safeGateScores(value: TokenMiserGateScores | undefined): TokenMiserGateScores | undefined {
  if (!value || typeof value !== "object") return undefined;
  const finiteScore = (n: unknown): number | undefined =>
    typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1 ? n : undefined;
  const miss = finiteScore(value.miss);
  const summary = finiteScore(value.summary);
  const noise = finiteScore(value.noise);
  if (miss === undefined || summary === undefined || noise === undefined) return undefined;
  const needsExactText = finiteScore(value.needsExactText);
  return {
    miss,
    summary,
    noise,
    ...(needsExactText !== undefined ? { needsExactText } : {}),
  };
}

function safeTokenUsage(value: unknown, depth = 0): unknown {
  if (!value || typeof value !== "object" || depth > 8) return undefined;
  const result: Record<string, unknown> = {};
  const counts = new Set(["inputTokens", "outputTokens", "totalTokens", "cachedInputTokens", "cacheWriteInputTokens", "reasoningOutputTokens", "modelContextWindow", "input_tokens", "output_tokens", "total_tokens", "cached_input_tokens", "reasoning_output_tokens", "cache_read_input_tokens", "cached_tokens", "reasoning_tokens"]);
  const containers = new Set(["tokenUsage", "token_usage", "info", "last", "last_token_usage", "total", "total_token_usage", "data", "payload", "usage", "result", "input_tokens_details", "output_tokens_details"]);
  for (const [key, entry] of Object.entries(value)) {
    if (counts.has(key) && typeof entry === "number" && Number.isFinite(entry) && entry >= 0) result[key] = entry;
    else if (containers.has(key)) result[key] = safeTokenUsage(entry, depth + 1);
  }
  return result;
}

function safeMetadata(value: TokenMiserObjectMetadata): TokenMiserObjectMetadata {
  const result = {} as TokenMiserObjectMetadata;
  // Deliberate allowlist: legacy JSON and helper objects may have extra content.
  const keys = ["version", "objectId", "threadId", "turnId", "toolUseId", "toolName", "backend", "captureBackend", "createdAt", "originalCharacters", "baselineParentTokens", "replacementCharacters", "retrievedCharacters", "focusedSummaryCharacters", "replayTrackingVersion", "parentRequestsObservedAfterGate", "lastParentCumulativeInputTokens", "cachedReplayCount", "cachedBaselineTokens", "cachedRevealedTokens", "retrievalRequestCachedTokens", "retrievalRequestUncachedTokens", "retrievalRequestOutputTokens", "replayTrackingStoppedAt", "parentRequestEpoch", "disposition", "groupId", "parentModel", "parentServiceTier"] as const;
  for (const key of keys) {
    Object.assign(result, { [key]: value[key] });
  }
  result.summary = { summary: value.disposition === "passed_through" ? "Output passed through." : "Output summarized.", usefulDetails: [] };
  if (value.summarySource && VALID_SUMMARY_SOURCES.has(value.summarySource)) {
    result.summarySource = value.summarySource;
  }
  if (typeof value.summaryCharacters === "number" && Number.isFinite(value.summaryCharacters) && value.summaryCharacters >= 0) {
    result.summaryCharacters = Math.floor(value.summaryCharacters);
  }
  if (typeof value.usefulDetailCount === "number" && Number.isFinite(value.usefulDetailCount) && value.usefulDetailCount >= 0) {
    result.usefulDetailCount = Math.floor(value.usefulDetailCount);
  }
  if (value.helperRouteReason && VALID_HELPER_ROUTE_REASONS.has(value.helperRouteReason)) {
    result.helperRouteReason = value.helperRouteReason;
  }
  const safeScores = safeGateScores(value.gateScores);
  if (safeScores) result.gateScores = safeScores;
  if (value.helperUsage) result.helperUsage = safeHelperUsage(value.helperUsage);
  if (value.groupMembers) result.groupMembers = value.groupMembers.map((member) => ({
    objectId: member.objectId, toolCallId: member.toolCallId, toolName: member.toolName, summary: "Output summarized.",
  }));
  return result;
}

function summarizeMetadata(
  metadata: TokenMiserObjectMetadata[],
): TokenMiserUsageSummary {
  const boundedCaptureCount = metadata.filter((entry) => entry.captureBackend).length;
  const baselineParentTokens = metadata.reduce(
    (total, entry) => total + entry.baselineParentTokens,
    0,
  );
  const replacementTokens = metadata.reduce(
    (total, entry) => total + estimateTokenCount(entry.replacementCharacters),
    0,
  );
  const retrievedTokens = metadata.reduce(
    (total, entry) => total + estimateTokenCount(entry.retrievedCharacters),
    0,
  );
  const cachedBaselineTokens = metadata.reduce(
    (total, entry) => total + (entry.cachedBaselineTokens ?? 0),
    0,
  );
  const cachedRevealedTokens = metadata.reduce(
    (total, entry) => total + (entry.cachedRevealedTokens ?? 0),
    0,
  );
  return {
    interceptionCount: metadata.length,
    ...(boundedCaptureCount ? { boundedCaptureCount } : {}),
    passThroughCount: metadata.filter(
      (entry) => entry.disposition === "passed_through",
    ).length,
    policyPassThroughCount: metadata.filter(
      (entry) => entry.disposition === "passed_through" && !entry.helperUsage,
    ).length,
    helperPassThroughCount: metadata.filter(
      (entry) => entry.disposition === "passed_through" && Boolean(entry.helperUsage),
    ).length,
    helperDecisionCount: metadata.filter(
      (entry) => Boolean(entry.helperUsage),
    ).length,
    originalCharacters: metadata.reduce(
      (total, entry) => total + entry.originalCharacters,
      0,
    ),
    baselineParentTokens,
    replacementTokens,
    retrievedTokens,
    estimatedParentTokensSaved:
      baselineParentTokens - replacementTokens - retrievedTokens,
    cachedReplayCount: metadata.reduce(
      (total, entry) => total + (entry.cachedReplayCount ?? 0),
      0,
    ),
    cachedBaselineTokens,
    cachedRevealedTokens,
    estimatedCachedReplayTokensSaved:
      cachedBaselineTokens - cachedRevealedTokens,
  };
}

function parseGroupStoredOutput(
  value: string,
  groupId: string,
): TokenMiserGroupStoredOutput | undefined {
  try {
    const parsed = JSON.parse(value) as Partial<TokenMiserGroupStoredOutput>;
    if (
      parsed.version !== 1
      || parsed.groupId !== groupId
      || !Array.isArray(parsed.members)
      || !parsed.members.every((member) =>
        member
        && typeof member.objectId === "string"
        && typeof member.toolCallId === "string"
        && typeof member.toolName === "string"
        && typeof member.output === "string"
      )
    ) {
      return undefined;
    }
    return parsed as TokenMiserGroupStoredOutput;
  } catch {
    return undefined;
  }
}

function readGroupMember(
  member: TokenMiserGroupStoredMember | undefined,
  operation: TokenMiserGroupBatchOperation,
): TokenMiserGroupBatchResult["results"][number] {
  if (!member) {
    return {
      objectId: operation.objectId,
      mode: operation.mode,
      error: "member_not_found",
    };
  }
  const lines = splitLines(member.output);
  let text: string;
  if (operation.mode === "search") {
    const query = operation.query?.trim().toLowerCase();
    if (!query) {
      return {
        objectId: operation.objectId,
        mode: operation.mode,
        error: "query_required",
      };
    }
    const maxMatches = clampInteger(operation.maxMatches ?? 20, 1, 100);
    const matches: string[] = [];
    for (let index = 0; index < lines.length && matches.length < maxMatches; index += 1) {
      if (lines[index]!.toLowerCase().includes(query)) {
        matches.push(`${index + 1}: ${lines[index]}`);
      }
    }
    text = matches.join("\n");
  } else if (operation.mode === "head") {
    const count = clampInteger(operation.lines ?? 100, 1, 500);
    text = lines.slice(0, count).join("\n");
  } else if (operation.mode === "tail") {
    const count = clampInteger(operation.lines ?? 100, 1, 500);
    text = lines.slice(Math.max(0, lines.length - count)).join("\n");
  } else {
    text = member.output;
  }
  return {
    objectId: operation.objectId,
    mode: operation.mode,
    text,
    totalCharacters: member.output.length,
    totalLines: lines.length,
  };
}

function boundGroupBatchResult(
  result: TokenMiserGroupBatchResult,
  maxOutputChars: number,
): TokenMiserGroupBatchResult {
  let serializedLength = JSON.stringify(result, null, 2).length;
  if (serializedLength <= maxOutputChars) {
    return result;
  }
  result.truncated = true;
  for (let index = result.results.length - 1; index >= 0; index -= 1) {
    const entry = result.results[index]!;
    if (!entry.text) {
      continue;
    }
    const overflow = serializedLength - maxOutputChars;
    const retainedLength = Math.max(0, entry.text.length - overflow - 32);
    entry.text = entry.mode === "tail"
      ? entry.text.slice(-retainedLength)
      : entry.text.slice(0, retainedLength);
    entry.truncated = true;
    serializedLength = JSON.stringify(result, null, 2).length;
    if (serializedLength <= maxOutputChars) {
      break;
    }
  }
  return result;
}

function isSafeObjectId(value: string): boolean {
  return /^[0-9a-f-]{36}$/i.test(value);
}

function splitLines(value: string): string[] {
  return value.split(/\r?\n/);
}

function clampInteger(value: number, minimum: number, maximum: number): number {
  const normalized = Number.isFinite(value) ? Math.floor(value) : minimum;
  return Math.min(maximum, Math.max(minimum, normalized));
}

function normalizePositiveInteger(
  value: number | undefined,
  fallback: number,
): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

export function codexVisibleStringRanges(
  text: string,
  maxBytes: number,
): Array<{ start: number; end: number }> {
  const totalBytes = utf8ByteLength(text);
  if (totalBytes <= maxBytes) {
    return [{ start: 0, end: text.length }];
  }
  const leftBudget = Math.floor(maxBytes / 2);
  const rightBudget = maxBytes - leftBudget;
  const prefixEnd = utf8PrefixEnd(text, leftBudget);
  const suffixStart = Math.max(
    prefixEnd,
    utf8SuffixStart(text, totalBytes - rightBudget),
  );
  return [
    { start: 0, end: prefixEnd },
    { start: suffixStart, end: text.length },
  ].filter((range) => range.end > range.start);
}

function utf8PrefixEnd(text: string, maxBytes: number): number {
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    const characterBytes = utf8ByteLength(character);
    if (bytes + characterBytes > maxBytes) {
      break;
    }
    bytes += characterBytes;
    end += character.length;
  }
  return end;
}

function utf8SuffixStart(text: string, targetByteOffset: number): number {
  let bytes = 0;
  let index = 0;
  for (const character of text) {
    if (bytes >= targetByteOffset) {
      return index;
    }
    bytes += utf8ByteLength(character);
    index += character.length;
  }
  return text.length;
}

function safeObservation(value: TokenMiserCodeModeObservation): TokenMiserCodeModeObservation {
  const result: Record<string, unknown> = {};
  for (const key of ["version", "observationId", "threadId", "turnId", "callId", "cellId", "createdAt", "outputCharacters", "maxOutputTokens", "retrieval", "capturedNestedInvocationCount", "capturedCommandInvocationCount", "capturedPollingInvocationCount", "capturedPatchInvocationCount", "capturedOtherInvocationCount"] as const) {
    if (value[key] !== undefined) result[key] = value[key];
  }
  result.scriptStatus = ["completed", "running", "failed", "cancelled"].includes(value.scriptStatus) ? value.scriptStatus : "unknown";
  return result as TokenMiserCodeModeObservation;
}
