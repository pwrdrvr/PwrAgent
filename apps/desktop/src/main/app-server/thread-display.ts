import { createHash } from "node:crypto";
import {
  hasInlineReasoningBodyText,
  summarizeReasoningPreview,
} from "@pwragent/shared/codex-protocol-items";
import { aggregateToolAccounting } from "@pwragent/shared/thread-tool-display";
import {
  anchorTurnUsageEntries,
  buildTurnUsageActivityEntryFromLine,
  preferTurnUsageLine,
  reconcileCompletedTurnUsageEntries,
} from "@pwragent/shared/thread-usage-display";
import { buildThreadPricingDisplay, type PricingHistoryPage } from "@pwragent/shared/thread-pricing-display";
import {
  CODEX_NATIVE_SUBAGENT_PANEL_RETENTION_MS,
  isThreadSubAgentVisibleInPanel,
} from "@pwragent/shared/subagent-visibility";
import { subAgentLens, type SubAgentLens } from "@pwragent/shared/subagent-kind";
import { buildThreadIncidentSummary } from "@pwragent/shared/thread-incident-summary";
import {
  type AppServerReadThreadRequest,
  type AppServerReadThreadResponse,
  type AppServerThreadActivityDetail,
  type AppServerThreadMessageEntry,
  type ThreadDisplayRead,
  THREAD_DISPLAY_MAX_ACCOUNTING_TURNS,
  THREAD_DISPLAY_MAX_PAGE_ROWS,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  type NavigationThreadSummary,
  type ThreadSubAgentSummary,
  isAcpBackendId,
} from "@pwragent/shared/contracts/navigation";
import { isOverlayOwnedTranscriptEntry } from "./overlay-transcript-entries";
import { type ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { type TokenMiserGateAccountingTotals } from "@pwragent/shared/token-miser-savings-summary";

// Preserve the end of the diagnostic, where a build usually reports the error.
const FAILURE_PREVIEW_BYTES = 1_024;
function failurePreview(value: string | undefined): string | undefined {
  if (!value || (value.length <= FAILURE_PREVIEW_BYTES && Buffer.byteLength(value) <= FAILURE_PREVIEW_BYTES)) return value;
  const suffix = Buffer.from(value.slice(-FAILURE_PREVIEW_BYTES));
  let start = suffix.length - FAILURE_PREVIEW_BYTES + Buffer.byteLength("…");
  while ((suffix[start] & 0xc0) === 0x80) start++;
  return "…" + suffix.toString("utf8", start);
}

function collapseActivityDetail(detail: AppServerThreadActivityDetail): AppServerThreadActivityDetail {
  const command = detail.command;
  if (!detail.markdown && !command?.displayCommand && !command?.rawCommand && !command?.output) return detail;
  const failed = detail.status === "failed";
  const markdown = failed ? failurePreview(detail.markdown) : undefined;
  const displayCommand = failed ? failurePreview(command?.displayCommand) : "";
  const rawCommand = failed ? failurePreview(command?.rawCommand) : undefined;
  const output = failed ? failurePreview(command?.output) : undefined;
  if (markdown === detail.markdown && (!command || (command.displayCommand === displayCommand
    && command.rawCommand === rawCommand && command.output === output))) return detail;
  return { ...detail, markdown,
    command: command ? { ...command, displayCommand: displayCommand ?? "", rawCommand, output,
      ...(failed && output !== command.output ? { outputDeferred: true } : {}),
    } : undefined,
  };
}

/** One page of the sub-agents panel, read from the card table by `readThreadSubAgentPanel`. */
export type ThreadSubAgentPanel = {
  subAgents: ThreadSubAgentSummary[];
  subAgentCounts: Record<SubAgentLens, number>;
  subAgentLens: SubAgentLens;
  /** What the page's revision hashes; never the cards themselves. */
  revisionSource: unknown;
};

/** The cards a display read needs, already narrowed by the owner. None of them is every card. */
export type ThreadDisplayCards = {
  nativeUsageUsdMicros?: number;
  pricingHistoryPage?: PricingHistoryPage;
  /** The cards the pricing ledger's lines name, with live state merged in. */
  pricingSubAgents?: ThreadSubAgentSummary[];
  /** Sums over every gate card, for the savings fallback the named cards cannot give. */
  tokenMiserGateTotals?: TokenMiserGateAccountingTotals;
  /** The `subagents` resource's page. */
  subAgentPanel?: ThreadSubAgentPanel;
  /** The `subagent` resource's card. */
  subAgent?: ThreadSubAgentSummary;
};

/** The revision a paged display resource's cursors carry. Transcript and accounting have none. */
export function threadDisplayRevision(demand: ThreadDisplayRead, revisionSource: unknown): string | undefined {
  return demand.resource === "transcript" || demand.resource === "accounting" ? undefined
    : createHash("sha256").update(JSON.stringify([demand.resource, demand.deferPricingGates, demand.pricingGateGroup, revisionSource])).digest("base64url");
}

/** The page a demand asks for, once its cursor is checked against the revision it was issued under. */
export function threadDisplayPage(demand: ThreadDisplayRead, revision: string | undefined): { offset: number; limit: number } {
  if (demand.cursor && demand.cursor.split(":")[0] !== revision) throw new Error("Thread display history changed. Refresh the panel before loading more.");
  return threadDisplayRange(demand);
}

export function threadDisplayRange(demand: ThreadDisplayRead): { offset: number; limit: number } {
  let offset = 0;
  if (demand.cursor) {
    const [, cursorOffset] = demand.cursor.split(":");
    offset = Number(cursorOffset);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid thread display cursor.");
  }
  // A viewer refresh re-reads all its loaded rows in one page.
  const limit = Math.min(THREAD_DISPLAY_MAX_PAGE_ROWS, Math.max(1, Math.floor(demand.limit ?? 20)));
  if (!Number.isFinite(limit)) throw new Error("Invalid thread display page size.");
  return { offset, limit };
}

export function threadDisplayAccountingTurns(demand: ThreadDisplayRead) {
  const turns = demand.turns ?? [];
  if (turns.length > THREAD_DISPLAY_MAX_ACCOUNTING_TURNS) throw new Error("Too many display turns in one request.");
  return turns;
}

const compareNewestFirst = (left: ThreadSubAgentSummary, right: ThreadSubAgentSummary) =>
  (right.createdAt ?? 0) - (left.createdAt ?? 0)
  || (left.monitorId < right.monitorId ? -1 : left.monitorId > right.monitorId ? 1 : 0);

/**
 * One page of cards newest first (`createdAt` descending, then monitor id),
 * with live cards merged into the stored rows in order. `read` pages the
 * stored rows in that order, leaving out every live card's monitor id, and
 * `storedCount` is how many such rows there are. Live cards, which only the
 * owner's memory holds, are at most a turn's worth, so a page reads at most
 * `limit` plus that many stored rows, whatever its offset.
 */
export async function readMergedSubAgentPage(params: {
  offset: number;
  limit: number;
  storedCount: number;
  live: readonly ThreadSubAgentSummary[];
  read: (offset: number, limit: number) => Promise<ThreadSubAgentSummary[]>;
}): Promise<ThreadSubAgentSummary[]> {
  const { offset, limit, read } = params;
  if (params.live.length === 0) return await read(offset, limit);
  if (offset >= params.storedCount + params.live.length) return [];
  const live = [...params.live].sort(compareNewestFirst);
  // Each live card ahead of a stored row moves it down one place, so the
  // stored rows on this page start at most that many places earlier.
  let start = Math.max(0, offset - live.length);
  if (start >= params.storedCount) start = 0;
  const stored = await read(start, offset + limit - start);
  const first = stored[0];
  const ahead = start === 0 || !first ? [] : live.filter((card) => compareNewestFirst(card, first) < 0);
  const merged = [...stored, ...live.filter((card) => !ahead.includes(card))].sort(compareNewestFirst);
  const base = start + ahead.length;
  return merged.slice(offset - base, offset - base + limit);
}

/**
 * The sub-agents panel page: lens counts and one lens page from the card
 * table, newest first (`createdAt` descending, then monitor id). Live cards,
 * which only the owner's memory holds, replace their stored rows and merge
 * into the page in order; they are at most a turn's worth.
 */
export async function readThreadSubAgentPanel(params: {
  demand: ThreadDisplayRead;
  now: number;
  /** Changes on every stored card write; see `readThreadSubAgentRevision`. */
  storedRevision: unknown;
  live: { monitorIds: readonly string[]; cards: readonly ThreadSubAgentSummary[] };
  reader: {
    counts(params: { visibleSince: number; excludeMonitorIds: readonly string[] }): Promise<Record<SubAgentLens, number>>;
    page(params: { lens: SubAgentLens; visibleSince: number; excludeMonitorIds: readonly string[]; offset: number; limit: number }): Promise<ThreadSubAgentSummary[]>;
  };
}): Promise<ThreadSubAgentPanel> {
  const { demand, live, reader } = params;
  const visibleSince = params.now - CODEX_NATIVE_SUBAGENT_PANEL_RETENTION_MS;
  const excludeMonitorIds = live.monitorIds;
  const liveCards = live.cards.filter((card) => isThreadSubAgentVisibleInPanel(card, params.now));
  const subAgentCounts = await reader.counts({ visibleSince, excludeMonitorIds });
  for (const card of liveCards) subAgentCounts[subAgentLens(card)] += 1;
  const selectedLens = demand.subAgentLens && subAgentCounts[demand.subAgentLens] > 0 ? demand.subAgentLens
    : subAgentCounts.harness > 0 ? "harness" : subAgentCounts.pwragent > 0 ? "pwragent" : "token-miser";
  const revisionSource = { stored: params.storedRevision, live: live.cards, selectedLens, subAgentCounts };
  const { offset, limit } = threadDisplayPage(demand, threadDisplayRevision(demand, revisionSource));
  const liveInLens = liveCards.filter((card) => subAgentLens(card) === selectedLens);
  const subAgents = await readMergedSubAgentPage({
    offset,
    limit,
    storedCount: subAgentCounts[selectedLens] - liveInLens.length,
    live: liveInLens,
    read: (from, count) => reader.page({ lens: selectedLens, visibleSince, excludeMonitorIds, offset: from, limit: count }),
  });
  return { subAgents, subAgentCounts, subAgentLens: selectedLens, revisionSource };
}

/** Stream-hashes reasoning arrays without allocating a full-body JSON string copy. */
function hashReasoningBody(summary: readonly string[], content: readonly string[]): string {
  const hash = createHash("sha256");
  hash.update(String(summary.length));
  for (const part of summary) {
    hash.update("\0");
    hash.update(String(part.length));
    hash.update(":");
    hash.update(part);
  }
  hash.update("\0|\0");
  hash.update(String(content.length));
  for (const part of content) {
    hash.update("\0");
    hash.update(String(part.length));
    hash.update(":");
    hash.update(part);
  }
  return hash.digest("hex");
}

function isDeferredActivityInlineCard(
  entry: Extract<AppServerReadThreadResponse["replay"]["entries"][number], { type: "activity" }>,
): boolean {
  return entry.details.some((detail) => detail.command?.subAgent
    || (entry.details.length === 1
      && detail.label.trim().toLowerCase() === entry.summary.trim().toLowerCase()
      && /(?:^|[/.]|__)(?:read_thread|send_message_to_thread|watch_thread_pull_request)$/i.test(detail.command?.rawCommand?.trim() ?? "")));
}

function isDeferrableAcpActivity(
  entry: Extract<AppServerReadThreadResponse["replay"]["entries"][number], { type: "activity" }>,
): boolean {
  if (
    !entry.turn?.id
    || entry.status === "in_progress"
    || (entry.turn.status === "in_progress" && entry.status === undefined)
    || entry.tone
    || isOverlayOwnedTranscriptEntry(entry)
    || entry.id.startsWith("live-")
    || entry.id.startsWith("turn-failed:")
    || entry.id.startsWith("acp-retry:")
    || entry.id.startsWith("context-compaction-")
    || entry.id.startsWith("acp-compaction:")
    || entry.id.startsWith("acp-compact:")
    || entry.id.startsWith("acp-notice:")
    || entry.id.startsWith("notice:")
  ) {
    return false;
  }
  return !entry.details.some((detail) =>
    detail.status === "in_progress"
    || Boolean(detail.mcpAppResourceUri)
    || Boolean(detail.images?.length)
    || Boolean(detail.imageGeneration)
    || Boolean(detail.guardianReview)
    || (Boolean(detail.browserUse) && !entry.browserUse)
    || (entry.details.length === 1 && detail.kind === "write" && Boolean(detail.fileDiff)),
  );
}

/** One owner projection for local IPC and federation; no provider data is needed on the viewer. */
export function projectThreadDisplay(
  response: AppServerReadThreadResponse,
  request: AppServerReadThreadRequest,
  thread?: Pick<NavigationThreadSummary, "turnFailureLog" | "reasoningEffort"> & ThreadDisplayCards & { activeTurnId?: string },
): AppServerReadThreadResponse {
  const demand = request.display;
  if (!demand) return response;
  if (demand.pricingGateGroup && (demand.resource !== "pricing"
    || typeof demand.pricingGateGroup.usageLineId !== "string" || !demand.pricingGateGroup.usageLineId
    || !["primary", "small"].includes(demand.pricingGateGroup.filter))) throw new Error("Invalid pricing gate group.");
  const panel = thread?.subAgentPanel;
  const revisionSource = demand.resource === "native-usage" ? thread?.nativeUsageUsdMicros
    : demand.resource === "tools" ? response.toolAccounting
    : demand.resource === "subagents" ? panel?.revisionSource
      : demand.resource === "subagent" ? thread?.subAgent
        : { pricing: thread?.pricingHistoryPage?.revision ?? response.pricing, tokenMiser: response.toolAccounting?.tokenMiser,
          subAgents: thread?.pricingSubAgents, gateTotals: thread?.tokenMiserGateTotals,
          turnFailures: thread?.turnFailureLog,
          reasoningEffort: thread?.reasoningEffort, activeTurnId: thread?.activeTurnId };
  // Transcript/accounting revisions describe the visible totals below. Hashing
  // the complete overlay or internal ledger evidence invalidates an identical
  // transcript after selected-thread enrichment and ordinary metadata updates.
  const revision = threadDisplayRevision(demand, revisionSource);
  const { offset, limit } = threadDisplayPage(demand, revision);
  const pricing = buildThreadPricingDisplay(demand.resource === "accounting" ? {} : {
    pricing: response.pricing,
    historyPage: thread?.pricingHistoryPage,
    subAgents: thread?.pricingSubAgents,
    tokenMiserGateTotals: thread?.tokenMiserGateTotals,
    tokenMiserAccounting: response.toolAccounting?.tokenMiser,
    turnFailures: thread?.turnFailureLog,
    threadReasoningEffort: thread?.reasoningEffort,
    activeTurnId: thread?.activeTurnId ?? (response.threadStatus !== "idle" ? response.replay.entries.find((entry) => entry.turn?.status === "in_progress")?.turn?.id : undefined),
    offset: demand.resource === "pricing" ? offset : 0,
    limit: demand.resource === "pricing" ? limit : 0,
    deferGates: demand.deferPricingGates,
    gateSelection: demand.pricingGateGroup,
  });
  const { rows: _rows, spendByModel: _spendByModel, ...pricingSummary } = pricing;
  const messageIds = new Set(response.replay.entries.filter((entry) => entry.type === "message").map((entry) => entry.id));
  // Some providers expose messages without timeline entries. Keep them once,
  // in message order beside their next known timeline anchor.
  const messagesBefore = new Map<string, AppServerThreadMessageEntry[]>();
  const addedMessageIds = new Set<string>();
  let pendingMessages: AppServerThreadMessageEntry[] = [];
  for (const message of response.replay.messages) {
    if (messageIds.has(message.id)) {
      if (pendingMessages.length) messagesBefore.set(message.id, pendingMessages);
      pendingMessages = [];
    } else if (!addedMessageIds.has(message.id)) {
      pendingMessages.push({ ...message, type: "message" });
      addedMessageIds.add(message.id);
    }
  }
  const transcriptEntries = [
    ...response.replay.entries.flatMap((entry) => [...(messagesBefore.get(entry.id) ?? []), entry]),
    ...pendingMessages,
  ];
  // Reconciliation anchors completed turns it rewrites; the active turn and
  // any total it leaves alone still follow the same rule.
  let entries = demand.resource === "transcript" ? anchorTurnUsageEntries(reconcileCompletedTurnUsageEntries({
    entries: transcriptEntries, lines: response.pricing?.lines, activeTurnId: thread?.activeTurnId,
  })) : [];
  if (demand.resource === "accounting") {
    const turns = new Map(threadDisplayAccountingTurns(demand).map((turn) => [turn.id, turn]));
    const lines = new Map<string, ThreadUsageLineRecord>();
    for (const line of response.pricing?.lines ?? []) {
      const turn = line.turnId ? turns.get(line.turnId) : undefined;
      if (!turn || turn.id === thread?.activeTurnId || line.scope !== "turn" || line.status === "superseded" || line.turnUsageAttributed === false
        || (line.completedAt === undefined && turn.completedAt === undefined)) continue;
      lines.set(turn.id, preferTurnUsageLine(lines.get(turn.id), line));
    }
    entries = [...lines].flatMap(([turnId, line]) => {
      const turn = turns.get(turnId)!;
      const startedAt = turn.startedAt ?? line.startedAt;
      const completedAt = line.completedAt ?? turn.completedAt;
      const entry = buildTurnUsageActivityEntryFromLine({ line, turn: {
        ...turn, startedAt, completedAt,
        status: turn.status === "failed" || turn.status === "cancelled" || turn.status === "interrupted" ? turn.status : "completed",
        durationMs: turn.durationMs ?? (startedAt !== undefined && completedAt !== undefined ? Math.max(0, completedAt - startedAt) : undefined),
      } });
      return entry ? [entry] : [];
    });
  }
  // Usage activities already contain their presentation; the attached ledger
  // record is for inspection clients and is not part of the display contract.
  entries = entries.map((entry) => {
    if (entry.type === "activity") {
      const projected = { ...entry, usageLine: undefined };
      // Completed provider activities can be resolved by their stable turn/id.
      // Overlay-owned and live rows remain inline; their details are not owned
      // by the provider's turn item API. Usage rows are already compact displays.
      // A thread read, message, or PR-watch call that the renderer draws as a
      // dedicated card stays inline: the card is drawn from the call's result.
      // That is only a lone call whose label is the entry's summary
      // (`singleDirectDetail`); anywhere else it is an ordinary row and defers
      // like any other.
      const eligibleForActivityDeferral =
        (response.backend === "codex"
          && Boolean(entry.turn?.id)
          && entry.turn?.status !== "in_progress"
          && entry.id.startsWith("activity-")
          && entry.status !== "in_progress")
        || (isAcpBackendId(response.backend) && isDeferrableAcpActivity(entry));
      if (demand.deferActivityDetails && eligibleForActivityDeferral
        && entry.turn?.id
        && !isDeferredActivityInlineCard(entry)
        && Buffer.byteLength(JSON.stringify(entry.details.map((detail) => [detail.markdown,
          detail.command?.displayCommand, detail.command?.rawCommand, detail.command?.output]))) > 2_048) {
        // File diffs stay available to Edits. A small failure can likewise
        // remain complete even when the group crosses the collapse threshold.
        const details = entry.details.map(collapseActivityDetail);
        if (details.every((detail, index) => detail === entry.details[index])) return projected;
        const collapsedArtifacts = entry.artifacts?.length
          ? entry.artifacts
          : entry.details.flatMap((detail) =>
              detail.artifact && detail.status !== "failed"
                ? [{
                    ...detail.artifact,
                    ...(typeof entry.createdAt === "number" ? { touchedAt: entry.createdAt } : {}),
                  }]
                : [],
            );
        return { ...projected,
          ...(collapsedArtifacts.length > 0 ? { artifacts: collapsedArtifacts } : {}),
          detailsRef: entry.detailsRef ?? { backend: response.backend, threadId: response.threadId,
            turnId: entry.turn.id, entryId: entry.id,
            revision: createHash("sha256").update(JSON.stringify(entry.details)).digest("hex"),
            ...(entry.itemIds ? { itemIds: entry.itemIds } : {}),
          },
          details,
        };
      }
      return projected;
    }
    if (entry.type === "reasoning") {
      // Settled reasoning blocks start collapsed in the transcript. When the
      // viewer opts into deferred reasoning bodies, ship only metadata plus a
      // bounded 1-line preview and hydrate summary/content on demand.
      const isSettled =
        entry.status !== "in_progress"
        && entry.turn?.status !== "in_progress"
        && (!thread?.activeTurnId || entry.turn?.id !== thread.activeTurnId);
      if (demand.deferReasoningBodies && isSettled && hasInlineReasoningBodyText(entry)) {
        const preview = summarizeReasoningPreview(entry);
        const revision = hashReasoningBody(entry.summary, entry.content);
        return {
          ...entry,
          summary: [],
          content: [],
          ...(preview ? { preview } : {}),
          bodyDeferred: true,
          bodyRef: {
            backend: response.backend,
            threadId: response.threadId,
            ...(entry.turn?.id ? { turnId: entry.turn.id } : {}),
            entryId: entry.id,
            revision,
          },
        };
      }
      return entry;
    }
    if (entry.type !== "message") return entry;
    // The renderer synthesizes a text part when parts are absent. Providers
    // commonly repeat the entire message (including large pasted logs) here.
    const part = entry.parts?.[0];
    if (entry.parts?.length === 1 && part?.type === "text" && part.text === entry.text) {
      return { ...entry, parts: undefined };
    }
    return entry;
  });
  const tools = response.toolAccounting;
  const toolsPage = demand.resource === "tools" && tools
    ? { summaries: tools.summaries, alerts: tools.alerts, invocations: tools.invocations.slice(offset, offset + limit) }
    : undefined;
  const totalRows = demand.resource === "pricing" ? pricing.totalRows : demand.resource === "subagents" ? panel?.subAgentCounts[panel.subAgentLens] ?? 0 : tools?.invocations.length ?? 0;
  return {
    backend: response.backend,
    fetchedAt: response.fetchedAt,
    readDurationMs: response.readDurationMs,
    threadId: response.threadId,
    tokenMiserEnabled: response.tokenMiserEnabled,
    tokenMiserOverride: response.tokenMiserOverride,
    monitorJobSuggestionsEnabled: response.monitorJobSuggestionsEnabled,
    pendingRequest: response.pendingRequest,
    threadStatus: response.threadStatus,
    replay: {
      entries, messages: [],
      ...(demand.resource === "transcript" && response.replay.contextWindow
        ? { contextWindow: response.replay.contextWindow } : {}),
      pagination: response.replay.pagination,
      threadStatus: response.replay.threadStatus,
      agentName: response.replay.agentName,
    },
    display: {
      pricing: thread?.nativeUsageUsdMicros === undefined ? pricingSummary : { ...pricingSummary, nativeUsageUsdMicros: thread.nativeUsageUsdMicros },
      ...(demand.resource === "subagents" ? {
        subAgents: panel?.subAgents ?? [],
        subAgentCounts: panel?.subAgentCounts ?? { harness: 0, "token-miser": 0, pwragent: 0 },
        subAgentLens: panel?.subAgentLens ?? "token-miser",
      } : {}),
      ...(demand.resource === "subagent" ? { subAgent: thread?.subAgent } : {}),
      ...(demand.resource === "incident" && tools ? { incident: buildThreadIncidentSummary({
        backend: response.backend, threadId: response.threadId, accounting: tools,
        usageLines: response.pricing?.lines, firstWarningAt: demand.firstWarningAt,
        largeOutputThresholdChars: demand.largeOutputThresholdChars,
      }) } : {}),
      ...(demand.resource === "pricing" ? {
        pricingPage: response.backend === "codex" && pricing.summary && !demand.pricingGateGroup
          ? { ...pricing, nativeUsageDeferred: true } : pricing,
      } : {}),
      ...(toolsPage ? { toolsPage, toolTotals: aggregateToolAccounting(tools) } : {}),
      ...((demand.resource === "pricing" || demand.resource === "tools" || demand.resource === "subagents") && offset + limit < totalRows
        ? { nextCursor: `${revision}:${offset + limit}` } : {}),
      revision: revision ?? createHash("sha256")
        .update(JSON.stringify([demand.resource, demand.resource === "accounting" ? entries : pricingSummary]))
        .digest("base64url"),
    },
  };
}
