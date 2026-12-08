import type { TestInfo } from "@playwright/test";
import {
  BOUNDARY_TRIPWIRE_KINDS,
  formatBoundaryTripwireEvent,
  type BoundaryTripwireEvent,
  type BoundaryTripwireKind,
  type BoundaryTripwireSnapshot,
} from "@pwragent/shared/boundary-tripwire";

export type E2eBoundaryTripwireGateConfig =
  | "enforce"
  | "ignore"
  | {
      allowedKinds?: readonly BoundaryTripwireKind[];
    };

export type ResolvedBoundaryTripwireGateOptions = {
  enabled: boolean;
  allowedKinds: ReadonlySet<BoundaryTripwireKind>;
};

export type E2eBoundaryTripwireSnapshots = {
  main?: BoundaryTripwireSnapshot;
  renderers: BoundaryTripwireSnapshot[];
};

export type UnexpectedBoundaryTripwireSummary = {
  events: BoundaryTripwireEvent[];
  overflowCounts: Array<{ surface: "main" | "renderer"; kind: BoundaryTripwireKind; count: number }>;
};

export class BoundaryTripwireGateError extends Error {
  readonly unexpectedEvents: BoundaryTripwireEvent[];
  readonly overflowCounts: UnexpectedBoundaryTripwireSummary["overflowCounts"];
  readonly snapshots: E2eBoundaryTripwireSnapshots;

  constructor(
    summary: UnexpectedBoundaryTripwireSummary,
    snapshots: E2eBoundaryTripwireSnapshots,
  ) {
    const overflowTotal = summary.overflowCounts.reduce((acc, item) => acc + item.count, 0);
    const totalUnexpected = summary.events.length + overflowTotal;
    const lines: string[] = [
      `Unexpected runtime boundary tripwires fired during E2E run (${totalUnexpected} event(s)):`,
    ];
    for (const event of summary.events.slice(0, 16)) {
      lines.push(`  - ${formatBoundaryTripwireEvent(event)}`);
    }
    if (summary.events.length > 16) {
      lines.push(`  - ...and ${summary.events.length - 16} more event(s)`);
    }
    for (const overflow of summary.overflowCounts) {
      lines.push(
        `  - [ring-overflow] surface=${overflow.surface} kind=${overflow.kind} count=${overflow.count}`,
      );
    }
    super(lines.join("\n"));
    this.name = "BoundaryTripwireGateError";
    this.unexpectedEvents = summary.events;
    this.overflowCounts = summary.overflowCounts;
    this.snapshots = snapshots;
  }
}

export function resolveBoundaryTripwireGateOptions(
  config: E2eBoundaryTripwireGateConfig | undefined,
  isReplayLaunch: boolean,
): ResolvedBoundaryTripwireGateOptions {
  if (config === "ignore") {
    return { enabled: false, allowedKinds: new Set() };
  }
  if (config === "enforce") {
    return { enabled: true, allowedKinds: new Set() };
  }
  if (config && typeof config === "object") {
    return {
      enabled: true,
      allowedKinds: new Set(config.allowedKinds ?? []),
    };
  }
  return {
    enabled: isReplayLaunch,
    allowedKinds: new Set(),
  };
}

function collectFromSnapshot(
  snapshot: BoundaryTripwireSnapshot | undefined,
  surface: "main" | "renderer",
  allowedKinds: ReadonlySet<BoundaryTripwireKind>,
  events: BoundaryTripwireEvent[],
  overflowCounts: UnexpectedBoundaryTripwireSummary["overflowCounts"],
): void {
  if (!snapshot) return;
  const seenCounts = new Map<BoundaryTripwireKind, number>();
  for (const event of snapshot.events) {
    if (allowedKinds.has(event.kind)) continue;
    events.push(event);
    seenCounts.set(event.kind, (seenCounts.get(event.kind) ?? 0) + 1);
  }
  // If the 64-slot ring buffer wrapped and evicted earlier disallowed events,
  // countsByKind still preserves the cumulative total.
  for (const kind of BOUNDARY_TRIPWIRE_KINDS) {
    if (allowedKinds.has(kind)) continue;
    const totalCount = snapshot.countsByKind[kind] ?? 0;
    const seen = seenCounts.get(kind) ?? 0;
    if (totalCount > seen) {
      overflowCounts.push({ surface, kind, count: totalCount - seen });
    }
  }
}

export function collectUnexpectedBoundaryTripwires(
  snapshots: E2eBoundaryTripwireSnapshots,
  allowedKinds: ReadonlySet<BoundaryTripwireKind>,
): UnexpectedBoundaryTripwireSummary {
  const events: BoundaryTripwireEvent[] = [];
  const overflowCounts: UnexpectedBoundaryTripwireSummary["overflowCounts"] = [];
  collectFromSnapshot(snapshots.main, "main", allowedKinds, events, overflowCounts);
  for (const renderer of snapshots.renderers) {
    collectFromSnapshot(renderer, "renderer", allowedKinds, events, overflowCounts);
  }
  return { events, overflowCounts };
}

export function assertNoUnexpectedBoundaryTripwires(
  snapshots: E2eBoundaryTripwireSnapshots,
  options: ResolvedBoundaryTripwireGateOptions,
): void {
  if (!options.enabled) return;
  const summary = collectUnexpectedBoundaryTripwires(snapshots, options.allowedKinds);
  if (summary.events.length > 0 || summary.overflowCounts.length > 0) {
    throw new BoundaryTripwireGateError(summary, snapshots);
  }
}

type RegisteredGateEntry = {
  capture: () => Promise<E2eBoundaryTripwireSnapshots>;
  options: ResolvedBoundaryTripwireGateOptions;
};

/**
 * Retains pre-close boundary tripwire snapshots for each Electron app launched
 * during a Playwright attempt, attaches unexpected snapshots for diagnostics,
 * and fails passing replay attempts when any unexpected tripwire fired without
 * masking a primary test failure.
 */
export class ElectronBoundaryTripwireGate {
  private readonly entries: RegisteredGateEntry[] = [];

  register(
    read: () => Promise<E2eBoundaryTripwireSnapshots>,
    options: ResolvedBoundaryTripwireGateOptions,
  ): () => Promise<E2eBoundaryTripwireSnapshots> {
    let cached: Promise<E2eBoundaryTripwireSnapshots> | undefined;
    const capture = () =>
      (cached ??= Promise.resolve()
        .then(read)
        .catch((): E2eBoundaryTripwireSnapshots => ({ renderers: [] })));
    this.entries.push({ capture, options });
    return capture;
  }

  async finalize(testInfo: Pick<TestInfo, "status" | "attach">): Promise<void> {
    const alreadyFailed =
      testInfo.status === "failed"
      || testInfo.status === "timedOut"
      || testInfo.status === "interrupted";
    let firstError: BoundaryTripwireGateError | undefined;
    for (const [index, entry] of this.entries.entries()) {
      if (!entry.options.enabled) continue;
      const snapshots = await entry.capture();
      const summary = collectUnexpectedBoundaryTripwires(snapshots, entry.options.allowedKinds);
      if (summary.events.length === 0 && summary.overflowCounts.length === 0) continue;
      await testInfo.attach(`boundary-tripwires-${index + 1}.json`, {
        body: JSON.stringify(snapshots, null, 2),
        contentType: "application/json",
      });
      firstError ??= new BoundaryTripwireGateError(summary, snapshots);
    }
    if (!alreadyFailed && firstError) {
      throw firstError;
    }
  }
}
