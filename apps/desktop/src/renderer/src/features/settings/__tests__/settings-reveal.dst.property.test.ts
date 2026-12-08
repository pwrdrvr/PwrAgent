import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  SETTINGS_REVEAL_EXPIRY_MS,
  SETTINGS_REVEAL_FALLBACK_MS,
  SettingsRevealController,
  settingsFieldRevealMatches,
  settingsSectionRevealMatches,
  type SettingsRevealRequest,
  type SettingsRevealTimers,
} from "../settings-reveal-controller";
import type { SettingsRevealTarget } from "../settings-search";

// The Settings search reveal lifecycle on a virtual clock: the real
// controller and match rules, with a page whose fields and cards mount and
// unmount as panes load, and whose targets re-check the live request exactly
// when React's effects would (on mount, and when the request changes).
//
// Promises, checked against an oracle that reads them straight off the
// operation log:
// - a request reveals its field at most once, when a matching field is on the
//   page while the request is live (from its issue until it is replaced or
//   expires);
// - its card reveals at most once, only when the field had not appeared by
//   the fallback time, and only while the request is live;
// - a card or group result reveals its card at most once, while live;
// - nothing reveals for a replaced or expired request.

type Target =
  | { kind: "field"; name: string; label: string; slug?: string }
  | { kind: "card"; name: string; slug: string; title: string; group: false }
  | { kind: "group"; name: string; title: string };

const TARGETS: readonly Target[] = [
  { kind: "field", name: "alpha in A", label: "Alpha", slug: "card-a" },
  { kind: "field", name: "alpha in B", label: "Alpha", slug: "card-b" },
  { kind: "field", name: "beta loose", label: "Beta" },
  { kind: "card", name: "card A", slug: "card-a", title: "Card A", group: false },
  { kind: "card", name: "card B", slug: "card-b", title: "Card B", group: false },
  { kind: "group", name: "group", title: "Group" },
];

const REQUESTS: readonly SettingsRevealTarget[] = [
  { kind: "field", label: "Alpha", sectionSlug: "card-a" },
  { kind: "field", label: "Alpha", sectionSlug: "card-b" },
  { kind: "field", label: "Beta" },
  { kind: "section", label: "Card A", sectionSlug: "card-a" },
  { kind: "section", label: "Group", group: true },
];

type Op =
  | { op: "issue"; request: number }
  | { op: "mount"; target: number }
  | { op: "unmount"; target: number }
  | { op: "advance"; ms: number };

const opArbitrary: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ op: fc.constant("issue" as const), request: fc.nat(REQUESTS.length - 1) }),
  fc.record({ op: fc.constant("mount" as const), target: fc.nat(TARGETS.length - 1) }),
  fc.record({ op: fc.constant("unmount" as const), target: fc.nat(TARGETS.length - 1) }),
  // Steps that land before, on, and past the fallback and the expiry.
  fc.record({ op: fc.constant("advance" as const), ms: fc.constantFrom(300, 900, 1_200, 2_500, 5_000) }),
);
const scenarioArbitrary = fc.array(opArbitrary, { minLength: 1, maxLength: 30, size: "max" });

type Reveal = { request: number; kind: "field" | "section"; at: number };

/** A deterministic timer queue: due timers fire in time order on advance. */
class VirtualTimers implements SettingsRevealTimers {
  now = 0;
  private next = 1;
  private readonly queue = new Map<number, { at: number; run: () => void }>();

  setTimeout = (run: () => void, ms: number) => {
    const handle = this.next++;
    this.queue.set(handle, { at: this.now + ms, run });
    return handle;
  };

  clearTimeout = (handle: number) => {
    this.queue.delete(handle);
  };

  advance(ms: number) {
    const until = this.now + ms;
    for (;;) {
      const due = [...this.queue.entries()]
        .filter(([, timer]) => timer.at <= until)
        .sort(([leftHandle, left], [rightHandle, right]) => left.at - right.at || leftHandle - rightHandle)[0];
      if (!due) break;
      this.queue.delete(due[0]);
      this.now = due[1].at;
      due[1].run();
    }
    this.now = until;
  }
}

/** Run the real controller under the page model; return what revealed. */
function replay(ops: readonly Op[]): Reveal[] {
  const timers = new VirtualTimers();
  const mounted = new Set<number>();
  const reveals: Reveal[] = [];
  const idToIssue = new Map<number, number>();
  let issues = 0;

  const check = (index: number, request: SettingsRevealRequest | undefined) => {
    if (!request) return;
    const target = TARGETS[index]!;
    const kind = target.kind === "field" ? "field" : "section";
    const matches = target.kind === "field"
      ? settingsFieldRevealMatches(request, target.label, target.slug)
      : settingsSectionRevealMatches(request, target.kind === "group"
        ? { title: target.title, group: true }
        : { slug: target.slug, title: target.title, group: false });
    if (matches && controller.claim(`${request.id}:${kind}`)) {
      reveals.push({ request: idToIssue.get(request.id)!, kind, at: timers.now });
    }
  };
  // Every mounted target's effect re-runs when the request changes.
  const controller = new SettingsRevealController(timers, (request) => {
    for (const index of mounted) check(index, request);
  });

  for (const op of ops) {
    if (op.op === "issue") {
      // Ids count up from 1 per issue; record the mapping before the targets
      // re-check, which happens inside `issue`.
      const issueIndex = issues++;
      idToIssue.set(issueIndex + 1, issueIndex);
      controller.issue(REQUESTS[op.request]!);
    } else if (op.op === "mount") {
      if (mounted.has(op.target)) continue;
      mounted.add(op.target);
      check(op.target, controller.current());
    } else if (op.op === "unmount") {
      mounted.delete(op.target);
    } else {
      timers.advance(op.ms);
    }
  }
  controller.dispose();
  return reveals;
}

/** The promises, read off the operation log without the controller. */
function oracle(ops: readonly Op[]): Reveal[] {
  // A logical timeline: each op happens at (time, step); timers that fire in
  // an advance happen before the next op.
  type Moment = { at: number; step: number };
  const before = (left: Moment, right: Moment) => left.at < right.at || (left.at === right.at && left.step < right.step);
  const mountEvents: Array<{ target: number; moment: Moment }> = [];
  const intervals: Array<{ target: number; from: Moment; to?: Moment }> = [];
  const issued: Array<{ request: number; moment: Moment; end?: Moment }> = [];
  let now = 0;
  const live = new Map<number, number>();
  ops.forEach((op, step) => {
    const moment = { at: now, step };
    if (op.op === "issue") {
      const previous = issued.at(-1);
      if (previous && (previous.end === undefined || before(moment, previous.end))) previous.end = moment;
      issued.push({ request: op.request, moment });
    } else if (op.op === "mount") {
      if (live.has(op.target)) return;
      live.set(op.target, intervals.length);
      intervals.push({ target: op.target, from: moment });
      mountEvents.push({ target: op.target, moment });
    } else if (op.op === "unmount") {
      const open = live.get(op.target);
      if (open !== undefined) intervals[open]!.to = moment;
      live.delete(op.target);
    } else {
      now += op.ms;
    }
  });
  // A timer fires only if the clock got that far; past the last advance it
  // never does, and the window stays open to the end of the trace.
  const finalNow = now;
  const traceEnd: Moment = { at: Number.POSITIVE_INFINITY, step: 0 };
  const timerAt = (at: number): Moment => (at <= finalNow ? { at, step: -1 } : traceEnd);
  const expiryOf = (issue: { moment: Moment }): Moment => timerAt(issue.moment.at + SETTINGS_REVEAL_EXPIRY_MS);
  // Timers fire inside an advance, so they come before any op at that time:
  // step -1 sorts them first among moments with the same time.
  const endOf = (issue: (typeof issued)[number]) => {
    const expiry = expiryOf(issue);
    return issue.end && before(issue.end, expiry) ? issue.end : expiry;
  };
  // Present at `moment`: mounted at or before it and not yet unmounted.
  const presentAt = (target: number, moment: Moment) => intervals.some((interval) =>
    interval.target === target && !before(moment, interval.from) && (!interval.to || before(moment, interval.to)));
  /** Earliest moment in [from, to) at which one of `targets` is on the page. */
  const firstPresence = (targets: number[], from: Moment, to: Moment): Moment | undefined => {
    if (!before(from, to)) return undefined;
    if (targets.some((target) => presentAt(target, from))) return from;
    return mountEvents
      .filter((event) => targets.includes(event.target) && before(from, event.moment) && before(event.moment, to))
      .sort((left, right) => (before(left.moment, right.moment) ? -1 : 1))[0]?.moment;
  };

  const expected: Reveal[] = [];
  issued.forEach((issue, issueIndex) => {
    const request = REQUESTS[issue.request]!;
    const end = endOf(issue);
    if (request.kind === "field") {
      const fields = TARGETS.flatMap((target, index) =>
        target.kind === "field" && target.label === request.label
        && (request.sectionSlug === undefined || request.sectionSlug === target.slug) ? [index] : []);
      const field = firstPresence(fields, issue.moment, end);
      if (field) expected.push({ request: issueIndex, kind: "field", at: field.at });
      if (request.sectionSlug !== undefined) {
        const fallback = timerAt(issue.moment.at + SETTINGS_REVEAL_FALLBACK_MS);
        const fieldInTime = field !== undefined && before(field, fallback);
        if (!fieldInTime) {
          const cards = TARGETS.flatMap((target, index) =>
            target.kind === "card" && target.slug === request.sectionSlug ? [index] : []);
          const card = firstPresence(cards, fallback, end);
          if (card) expected.push({ request: issueIndex, kind: "section", at: card.at });
        }
      }
    } else {
      const cards = TARGETS.flatMap((target, index) =>
        request.group
          ? target.kind === "group" && target.title === request.label ? [index] : []
          : target.kind === "card" && target.slug === request.sectionSlug ? [index] : []);
      const card = firstPresence(cards, issue.moment, end);
      if (card) expected.push({ request: issueIndex, kind: "section", at: card.at });
    }
  });
  return expected;
}

const sortReveals = (reveals: Reveal[]) =>
  [...reveals].sort((left, right) => left.request - right.request || left.at - right.at || left.kind.localeCompare(right.kind));

describe("Settings search reveal lifecycle", () => {
  it("reveals exactly what the promises allow, under any order of loads, results and time", () => {
    fc.assert(fc.property(scenarioArbitrary, (ops) => {
      expect(sortReveals(replay(ops))).toEqual(sortReveals(oracle(ops)));
    }), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
  });

  // Named cases for the edges the property crosses.
  it("reveals a field that loads late, after its card stood in", () => {
    const ops: Op[] = [
      { op: "mount", target: 3 },
      { op: "issue", request: 0 },
      { op: "advance", ms: 1_200 },
      { op: "mount", target: 0 },
    ];
    expect(sortReveals(replay(ops))).toEqual([
      { request: 0, kind: "field", at: 1_200 },
      { request: 0, kind: "section", at: 1_200 },
    ]);
  });

  it("reveals nothing for a result replaced before its field loaded", () => {
    const ops: Op[] = [
      { op: "issue", request: 0 },
      { op: "issue", request: 2 },
      { op: "mount", target: 0 },
      { op: "advance", ms: 2_500 },
      { op: "mount", target: 3 },
    ];
    expect(replay(ops)).toEqual([]);
  });

  it("reveals nothing once the request expired", () => {
    const ops: Op[] = [
      { op: "issue", request: 0 },
      { op: "advance", ms: 5_000 },
      { op: "mount", target: 0 },
      { op: "mount", target: 3 },
    ];
    expect(replay(ops)).toEqual([]);
  });

  it("does not stand the card in for a field that was already shown", () => {
    const ops: Op[] = [
      { op: "mount", target: 0 },
      { op: "mount", target: 3 },
      { op: "issue", request: 0 },
      { op: "advance", ms: 2_500 },
    ];
    expect(replay(ops)).toEqual([{ request: 0, kind: "field", at: 0 }]);
  });
});
