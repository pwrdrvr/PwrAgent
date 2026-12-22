import type { FederationTelemetryNavigationSummary } from "@pwragent/shared/contracts/federation-tools";
import { getMainLogger } from "../log";
import { navigationTrafficFrame, summarizeNavigationTraffic, type NavigationTrafficFrame } from "./federation-navigation-traffic";

const log = getMainLogger("pwragent:federation-transport");
let expiresAt = 0;
const WINDOW_MS = 60_000;
const MAX_SUMMARY_GROUPS = 256;
const DEFAULT_TOP_TALKERS_LIMIT = 20;
const MAX_TOP_TALKERS_LIMIT = 50;
const MAX_RECORD_FIELDS = 40;
// A correlated navigation response can fill a record before the transport
// appends its peer ID. Keep hop, logical endpoints and accounting first.
const CORE_FIELDS = [
  "peerId", "sourceInstanceId", "targetInstanceId", "protocol", "lane", "frameType", "envelopeKind",
  "messageKind", "method", "wireBytes", "byteCount", "uncompressedBytes", "dataByteCount", "compressed",
  "requestId", "envelopeId",
];
type FrameFields = Record<string, string | number | boolean | undefined>;

function boundedFrameFields(fields: FrameFields): FrameFields {
  const result: FrameFields = Object.create(null);
  let count = 0;
  const retain = (key: string) => {
    const value = fields[key];
    if (value === undefined || Object.hasOwn(result, key)) return;
    result[key] = typeof value === "string" ? value.slice(0, 256) : value;
    count++;
  };
  for (const key of CORE_FIELDS) retain(key);
  for (const key of Object.keys(fields)) {
    if (count >= MAX_RECORD_FIELDS) break;
    retain(key);
  }
  return result;
}

export type FederationTrafficTopTalker = {
  peerId: string;
  protocol: "pwf3" | "legacy";
  direction: "sent" | "received";
  lane: string;
  frameType: string;
  method?: string;
  count: number;
  wireBytes: number;
  uncompressedBytes?: number;
  compressedCount?: number;
};

export type FederationTrafficWindowSummary = {
  windowMs: number;
  capturedAt: number;
  recordCount: number;
  capacityDropped: number;
  totalWireBytesSent: number;
  totalWireBytesReceived: number;
  totalUncompressedBytesSent: number;
  totalUncompressedBytesReceived: number;
  topTalkers: FederationTrafficTopTalker[];
  truncated: boolean;
  /** Legacy navigation RPCs, by peer alias. Absent without an alias function. */
  navigation?: FederationTelemetryNavigationSummary;
};

export type FederationTrafficSummaryOptions = {
  peerId?: string;
  limit?: number;
  localInstanceId?: string;
  peerAlias?: (peerId: string) => string;
};

type TrafficRecordSummary = {
  direction: "sent" | "received";
  protocol: "pwf3" | "legacy";
  peerId: string;
  lane: string;
  frameType: string;
  method?: string;
  wireBytes: number;
  uncompressedBytes?: number;
  compressed?: boolean;
};

function readNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

function readShortLabel(value: unknown, fallback: string, maxLen = 64): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : fallback;
}

function buildRecordSummary(direction: "sent" | "received", fields: FrameFields): TrafficRecordSummary {
  const protocol = fields.protocol === "pwf3" ? "pwf3" : "legacy";
  const peerRaw =
    fields.peerId
    ?? (direction === "sent" ? fields.targetInstanceId : fields.sourceInstanceId);
  const peerId = readShortLabel(peerRaw, "unknown", 128);
  const lane = readShortLabel(fields.lane, protocol === "pwf3" ? "unknown" : "legacy", 32);
  const frameType = readShortLabel(
    fields.frameType ?? fields.envelopeKind ?? fields.messageKind,
    protocol === "pwf3" ? "unknown" : "envelope",
    48,
  );
  const method = typeof fields.method === "string" && fields.method.trim().length > 0
    ? fields.method.trim().slice(0, 64)
    : undefined;
  const wireBytes = readNonNegativeInt(fields.wireBytes)
    ?? readNonNegativeInt(fields.byteCount)
    ?? 0;
  const uncompressedBytes = readNonNegativeInt(fields.uncompressedBytes)
    ?? readNonNegativeInt(fields.dataByteCount);
  const compressed = typeof fields.compressed === "boolean" ? fields.compressed : undefined;
  return {
    direction,
    protocol,
    peerId,
    lane,
    frameType,
    ...(method ? { method } : {}),
    wireBytes,
    ...(uncompressedBytes !== undefined ? { uncompressedBytes } : {}),
    ...(compressed !== undefined ? { compressed } : {}),
  };
}

/** Metadata only: never retain an envelope, payload, or closure over one. */
export class FederationTrafficHistory {
  private readonly records = new Map<number, {
    at: number;
    json: string;
    bytes: number;
    summary: TrafficRecordSummary;
    navigation?: NavigationTrafficFrame;
  }>();
  private sequence = 0;
  private bytes = 0;
  private dropped = 0;

  constructor(private readonly maxRecords = 4096, private readonly maxBytes = 4 * 1024 * 1024) {
    if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new Error("Traffic history limits must be positive integers.");
    }
  }

  record(direction: "sent" | "received", fields: FrameFields, now = Date.now()): void {
    this.prune(now);
    const bounded = boundedFrameFields(fields);
    const summary = buildRecordSummary(direction, bounded);
    // A navigation reply can carry more fields than a record keeps.
    const navigation = summary.protocol === "legacy"
      ? navigationTrafficFrame(direction, fields, summary.wireBytes) : undefined;
    const json = JSON.stringify({ at: now, direction, ...bounded });
    // The retained navigation frame counts against the same budget.
    const bytes = Buffer.byteLength(json) + (navigation ? Buffer.byteLength(JSON.stringify(navigation)) : 0);
    if (bytes > this.maxBytes) { this.dropped += 1; return; }
    while (this.records.size >= this.maxRecords || this.bytes + bytes > this.maxBytes) {
      this.removeOldest();
      this.dropped += 1;
    }
    this.records.set(++this.sequence, {
      at: now,
      json,
      bytes,
      summary,
      ...(navigation ? { navigation } : {}),
    });
    this.bytes += bytes;
  }

  summarize(
    now = Date.now(),
    options?: FederationTrafficSummaryOptions,
  ): FederationTrafficWindowSummary {
    this.prune(now);
    const limit = Math.max(
      1,
      Math.min(
        options?.limit !== undefined && Number.isInteger(options.limit)
          ? options.limit
          : DEFAULT_TOP_TALKERS_LIMIT,
        MAX_TOP_TALKERS_LIMIT,
      ),
    );
    const filterPeer = options?.peerId;
    const groups = new Map<string, FederationTrafficTopTalker>();
    let recordCount = 0;
    let totalWireBytesSent = 0;
    let totalWireBytesReceived = 0;
    let totalUncompressedBytesSent = 0;
    let totalUncompressedBytesReceived = 0;

    const cutoff = now - WINDOW_MS;
    for (const { at, summary } of this.records.values()) {
      if (at <= cutoff) continue;
      if (filterPeer && summary.peerId !== filterPeer) continue;
      recordCount += 1;
      const uncompressed = summary.uncompressedBytes ?? summary.wireBytes;
      if (summary.direction === "sent") {
        totalWireBytesSent += summary.wireBytes;
        totalUncompressedBytesSent += uncompressed;
      } else {
        totalWireBytesReceived += summary.wireBytes;
        totalUncompressedBytesReceived += uncompressed;
      }
      let key = `${summary.peerId}\0${summary.protocol}\0${summary.direction}\0${summary.lane}\0${summary.frameType}\0${summary.method ?? ""}`;
      const overflow = !groups.has(key) && groups.size >= MAX_SUMMARY_GROUPS;
      if (overflow) {
        key = `other\0${summary.protocol}\0${summary.direction}\0other\0other\0`;
      }
      let bucket = groups.get(key);
      if (!bucket) {
        bucket = {
          peerId: overflow ? "other" : summary.peerId,
          protocol: summary.protocol,
          direction: summary.direction,
          lane: overflow ? "other" : summary.lane,
          frameType: overflow ? "other" : summary.frameType,
          ...(overflow || !summary.method ? {} : { method: summary.method }),
          count: 0,
          wireBytes: 0,
        };
        groups.set(key, bucket);
      }
      bucket.count += 1;
      bucket.wireBytes += summary.wireBytes;
      if (summary.uncompressedBytes !== undefined) {
        bucket.uncompressedBytes = (bucket.uncompressedBytes ?? 0) + summary.uncompressedBytes;
      }
      if (summary.compressed === true) {
        bucket.compressedCount = (bucket.compressedCount ?? 0) + 1;
      }
    }

    const sorted = [...groups.values()].sort(
      (a, b) => b.wireBytes - a.wireBytes || b.count - a.count || a.peerId.localeCompare(b.peerId),
    );
    const peerAlias = options?.peerAlias;
    const navigation = peerAlias ? summarizeNavigationTraffic(this.navigationFrames(cutoff, filterPeer), {
      localInstanceId: options.localInstanceId, peerAlias, limit,
    }) : undefined;
    return {
      windowMs: WINDOW_MS,
      capturedAt: now,
      recordCount,
      capacityDropped: this.dropped,
      totalWireBytesSent,
      totalWireBytesReceived,
      totalUncompressedBytesSent,
      totalUncompressedBytesReceived,
      topTalkers: sorted.slice(0, limit),
      truncated: sorted.length > limit,
      ...(navigation ? { navigation } : {}),
    };
  }

  private *navigationFrames(cutoff: number, peerId: string | undefined): Generator<NavigationTrafficFrame> {
    for (const { at, summary, navigation } of this.records.values()) {
      if (at > cutoff && navigation && (!peerId || summary.peerId === peerId)) yield navigation;
    }
  }

  reset(): void {
    this.records.clear();
    this.bytes = 0;
    this.dropped = 0;
  }

  snapshot(now = Date.now()): string {
    this.prune(now);
    return [JSON.stringify({ type: "federation-traffic-history", capturedAt: now, windowMs: WINDOW_MS,
      records: this.records.size, bytes: this.bytes, capacityDropped: this.dropped }),
    ...[...this.records.values()].map((record) => record.json)].join("\n") + "\n";
  }

  private removeOldest(): void {
    const key = this.records.keys().next().value;
    if (key === undefined) return;
    this.bytes -= this.records.get(key)!.bytes;
    this.records.delete(key);
  }

  private prune(now: number): void {
    for (const record of this.records.values()) {
      if (record.at > now - WINDOW_MS) break;
      this.removeOldest();
    }
  }
}

const history = new FederationTrafficHistory();

export function recordFederationTraffic(direction: "sent" | "received", fields: FrameFields): void {
  history.record(direction, fields);
}

export function snapshotFederationTrafficHistory(): string {
  return history.snapshot();
}

export function summarizeFederationTrafficHistory(
  options?: FederationTrafficSummaryOptions,
  now = Date.now(),
): FederationTrafficWindowSummary {
  return history.summarize(now, options);
}

export function resetFederationTrafficHistory(): void {
  history.reset();
}

/** Process-local diagnostic window; never persisted or extended by activity reads. */
export function federationTrafficCaptureUntil(now = Date.now()): number | undefined {
  return now < expiresAt ? expiresAt : undefined;
}

export function setFederationTrafficCapture(enabled: boolean): void {
  expiresAt = enabled ? Date.now() + WINDOW_MS : 0;
  log.info(enabled ? "federation detailed traffic capture started" : "federation detailed traffic capture stopped", {
    expiresAt: enabled ? expiresAt : undefined,
    durationMs: enabled ? WINDOW_MS : 0,
  });
}


let historyWrite: Promise<unknown> = Promise.resolve();

/** Snapshot at the trigger, then serialize atomic writes from multiple windows. */
export function saveFederationTrafficHistory(directory: string): Promise<string> {
  const contents = snapshotFederationTrafficHistory();
  const write = historyWrite.catch(() => undefined).then(async () => {
    const { writeFile, mkdir, rename } = await import("node:fs/promises");
    await mkdir(directory, { recursive: true });
    const file = `${directory}/federation-traffic-${process.pid}.jsonl`;
    await writeFile(`${file}.tmp`, contents, { mode: 0o600 });
    await rename(`${file}.tmp`, file);
    return file;
  });
  historyWrite = write;
  return write;
}
