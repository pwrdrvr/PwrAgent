import type {
  FederationTelemetryNavigationCounts,
  FederationTelemetryNavigationGroup,
  FederationTelemetryNavigationSummary,
} from "@pwragent/shared/contracts/federation-tools";
import { safeNavigationDiagnosticTrigger } from "../../shared/navigation-diagnostic-cause";

const METHOD = "backend.getNavigationQueryPage";
const MAX_GROUPS = 256;
const QUERY_KINDS = new Set(["directory-index", "directory", "lens", "children", "group-members", "exact",
  "search", "messaging-threads", "messaging-projects", "model-inventory", "star-map", "star-map-geometry"]);
const READ_REASONS = new Set(["demand", "refresh", "continuation", "rebaseline", "pins"]);
type Reply = "full" | "delta" | "emptyDelta" | "unchanged" | "rangeUnchanged" | "errors";
const REPLIES: Record<string, Reply> = { full: "full", delta: "delta", unchanged: "unchanged", "range-unchanged": "rangeUnchanged" };

/** Extracted once per frame. Identities and fingerprints never leave this module. */
export type NavigationTrafficFrame = {
  kind: "request" | "reply";
  peerId: string;
  requestId: string;
  role: FederationTelemetryNavigationGroup["role"];
  source?: string;
  target?: string;
  query: string;
  trigger: string;
  page: FederationTelemetryNavigationGroup["page"];
  /** Fingerprints of the query, cursor and both bases. */
  question: string;
  reply?: Reply;
  rows: number;
  wireBytes: number;
};

type Fields = Record<string, string | number | boolean | undefined>;
const text = (value: unknown): string | undefined => typeof value === "string" && value.length <= 256 ? value : undefined;
const count = (value: unknown): number => {
  const parsed = typeof value === "string" ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
};

export function navigationTrafficFrame(direction: "sent" | "received", fields: Fields, wireBytes: number): NavigationTrafficFrame | undefined {
  if (fields.method !== METHOD) return undefined;
  const envelope = fields.envelopeKind;
  if (envelope !== "request" && envelope !== "response" && envelope !== "error") return undefined;
  const requestId = text(fields.requestId);
  const peerId = text(fields.peerId) ?? text(direction === "sent" ? fields.targetInstanceId : fields.sourceInstanceId);
  if (!requestId || !peerId) return undefined;
  const request = envelope === "request";
  const query = text(fields.navigationQuery);
  const reason = text(fields.navigationReadReason);
  // Match OTLP span attribution: the event or caller, then the read reason.
  const trigger = safeNavigationDiagnosticTrigger(fields.navigationTrigger)
    ?? (reason && READ_REASONS.has(reason) ? reason : "other");
  const rows = count(fields.navigationRows) + count(fields.navigationDirectories);
  const reply = envelope === "error" ? "errors" : REPLIES[String(fields.navigationReply)];
  return {
    kind: request ? "request" : "reply", peerId, requestId,
    role: (request ? direction === "sent" : direction === "received") ? "outbound" : "inbound",
    source: text(fields.sourceInstanceId), target: text(fields.targetInstanceId),
    query: query && QUERY_KINDS.has(query) ? query : "other", trigger,
    page: fields.navigationCursor === "true" ? "continuation" : "first",
    question: JSON.stringify([fields.navigationQueryFingerprint, fields.navigationCursorFingerprint,
      fields.navigationBaseline, fields.navigationPageBase]),
    ...(request ? {} : { reply: reply === "delta" && !rows ? "emptyDelta" : reply ?? "full" }),
    rows: request ? 0 : rows, wireBytes,
  };
}

function counts(): FederationTelemetryNavigationCounts {
  return { requests: 0, requestWireBytes: 0, replies: 0, replyWireBytes: 0, rows: 0, full: 0, delta: 0, emptyDelta: 0,
    unchanged: 0, rangeUnchanged: 0, errors: 0, duplicateRefreshes: 0, staleRetries: 0 };
}

function add(target: FederationTelemetryNavigationCounts, source: FederationTelemetryNavigationCounts): void {
  for (const key of Object.keys(target) as (keyof FederationTelemetryNavigationCounts)[]) target[key] += source[key];
}

/** Frames in arrival order. A repeated question names the same page from the same bases. */
export function summarizeNavigationTraffic(frames: Iterable<NavigationTrafficFrame>, options: {
  localInstanceId?: string;
  peerAlias: (peerId: string) => string;
  limit: number;
}): FederationTelemetryNavigationSummary | undefined {
  const groups = new Map<string, FederationTelemetryNavigationGroup>();
  const requests = new Map<string, { group: FederationTelemetryNavigationGroup; question: string }>();
  const answers = new Map<string, Reply | "pending">();
  for (const frame of frames) {
    const link = JSON.stringify([frame.peerId, frame.requestId]);
    if (frame.kind === "reply") {
      const request = requests.get(link);
      if (!request) continue;
      requests.delete(link);
      request.group.replies += 1;
      request.group.replyWireBytes += frame.wireBytes;
      request.group.rows += frame.rows;
      request.group[frame.reply!] += 1;
      answers.set(request.question, frame.reply!);
      continue;
    }
    const local = frame.role === "outbound" ? frame.source : frame.target;
    const route = options.localInstanceId && local && local !== options.localInstanceId ? "relay" : "local";
    const peer = options.peerAlias(frame.peerId);
    let key = JSON.stringify([peer, frame.role, route, frame.query, frame.trigger, frame.page]);
    const overflow = !groups.has(key) && groups.size >= MAX_GROUPS;
    if (overflow) key = JSON.stringify([null, frame.role]);
    let group = groups.get(key);
    if (!group) {
      group = overflow
        ? { peer: "other", role: frame.role, route: "local", query: "other", trigger: "other", page: "first", ...counts() }
        : { peer, role: frame.role, route, query: frame.query, trigger: frame.trigger, page: frame.page, ...counts() };
      groups.set(key, group);
    }
    group.requests += 1;
    group.requestWireBytes += frame.wireBytes;
    const question = JSON.stringify([frame.peerId, frame.role, frame.question]);
    const previous = answers.get(question);
    if (previous === "full" || previous === "delta") group.staleRetries += 1;
    else if (previous !== undefined && previous !== "errors") group.duplicateRefreshes += 1;
    answers.set(question, "pending");
    requests.set(link, { group, question });
  }
  if (!groups.size) return undefined;
  const sorted = [...groups.values()].sort((left, right) => right.requests - left.requests
    || right.replyWireBytes - left.replyWireBytes || JSON.stringify(left).localeCompare(JSON.stringify(right)));
  const total = counts();
  for (const group of sorted) add(total, group);
  return { ...total, groups: sorted.slice(0, options.limit), truncated: sorted.length > options.limit };
}
