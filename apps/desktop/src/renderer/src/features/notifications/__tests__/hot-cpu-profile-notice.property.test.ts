import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  HotCpuFinalCaptureFailedEvent,
  HotCpuPostCapEvent,
  HotCpuProfileCapturedEvent,
  HotCpuRuleMatch,
} from "../../../../../shared/hot-cpu-profile";
import type { UncoalescedDurableNotice } from "../app-notice-state";
import {
  buildHotCpuCaptureNotice,
  buildHotCpuPostCapNotice,
  CPU_PROFILE_NOTICE_SHAPE,
  type HotCpuRearmGroup,
} from "../hot-cpu-profile-notice";

// The rule (#4673's, applied to the CPU notices): a batch of CPU profile
// notices pages through one bottom-anchored card, so every notice of the
// kind, in every state Rearm moves it through, must be one shape. The card
// is drawn by `fixedShape`: one text line and a fixed number of fact rows,
// each a single line. A notice that wrote a second sentence, a status row
// above its message, or more facts than the shape holds would change the
// card's height between pages, which is what the operator saw.

type RearmOutcome = "rearmed" | "refused" | "failed";

const ruleMatch = fc.record({
  id: fc.constantFrom("spike", "sustained", "slowburn"),
  thresholdPercent: fc.integer({ min: 1, max: 400 }),
  durationMs: fc.integer({ min: 1, max: 120 }).map((seconds) => seconds * 1_000),
  sampleCount: fc.integer({ min: 1, max: 60 }),
  intervalMs: fc.constant(1_000),
  measuredDurationMs: fc.integer({ min: 1_000, max: 120_000 }),
  triggerCpuPercent: fc.double({ min: 1, max: 400, noNaN: true }),
  peakCpuPercent: fc.double({ min: 1, max: 400, noNaN: true }),
  minimumCpuPercent: fc.double({ min: 1, max: 400, noNaN: true }),
  usedElectronInterval: fc.boolean(),
}) as fc.Arbitrary<HotCpuRuleMatch>;

const target = fc.constantFrom("main", "renderer") as fc.Arbitrary<"main" | "renderer">;
const sessionDirectoryName = fc.stringMatching(/^hot-cpu-[a-z0-9-]{4,40}$/);
const profileFilename = fc.integer({ min: 1, max: 9_999 })
  .map((index) => `main-hot-${String(index).padStart(4, "0")}.cpuprofile`);
const capturedAt = fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2027, 0, 1) })
  .map((time) => new Date(time).toISOString());

const capture: fc.Arbitrary<HotCpuProfileCapturedEvent> = fc.record({
  sourceHostname: fc.option(fc.stringMatching(/^[A-Za-z0-9-]{1,60}\.local$/), { nil: undefined }),
  target,
  capturedAt,
  captureLimit: fc.option(fc.integer({ min: 1, max: 50 }), { nil: undefined }),
  heapSnapshotArtifacts: fc.array(
    fc.record({ filename: fc.constant("heap.heapsnapshot"), path: fc.constant("/x"), phase: fc.constant("before") }),
    { maxLength: 3 },
  ),
  profileFilename,
  profilePath: fc.constant("/example/profile.cpuprofile"),
  sessionDirectory: fc.constant("/example"),
  sessionDirectoryName,
  triggerConsecutiveSamples: fc.integer({ min: 1, max: 60 }),
  triggerCpuPercent: fc.double({ min: 1, max: 400, noNaN: true }),
  triggerMode: fc.constantFrom("spike", "sustained", "slowburn"),
  matchedRules: fc.array(ruleMatch, { minLength: 0, maxLength: 3 }),
  triggerThresholdPercent: fc.integer({ min: 1, max: 400 }),
});

const failedCapture: fc.Arbitrary<HotCpuFinalCaptureFailedEvent> = fc.record({
  capturedAt,
  captureLimit: fc.integer({ min: 1, max: 50 }),
  profileFilename,
  sessionDirectoryName,
  target,
});

const postCap: fc.Arbitrary<HotCpuPostCapEvent> = fc.record({
  captureCount: fc.integer({ min: 1, max: 50 }),
  capturedAt,
  sessionId: fc.uuid(),
  target,
  rearm: fc.option(
    fc.record({ captureLimit: fc.integer({ min: 1, max: 50 }), profileFilename, sessionDirectoryName }),
    { nil: undefined },
  ),
});

const event = fc.oneof(
  capture.map((value) => ({ kind: "capture" as const, value })),
  failedCapture.map((value) => ({ kind: "failed" as const, value })),
  postCap.map((value) => ({ kind: "post-cap" as const, value })),
);

type NoticeEvent = typeof event extends fc.Arbitrary<infer T> ? T : never;

/** Every version of every notice the batch shows, through each Rearm press. */
async function noticeVersions(
  events: readonly NoticeEvent[],
  outcomes: readonly RearmOutcome[],
): Promise<UncoalescedDurableNotice[]> {
  const versions: UncoalescedDurableNotice[] = [];
  const latest = new Map<string, UncoalescedDurableNotice>();
  const record = (notice: UncoalescedDurableNotice) => {
    versions.push(notice);
    latest.set(notice.id, notice);
  };
  let press = 0;
  const rearm = async () => {
    const outcome = outcomes[press++ % outcomes.length];
    if (outcome === "failed") throw new Error("IPC failure");
    return outcome === "rearmed";
  };
  const rearmGroup: HotCpuRearmGroup = new Map();
  for (const item of events) {
    record(item.kind === "post-cap"
      ? buildHotCpuPostCapNotice(item.value, rearm, record, rearmGroup)
      : buildHotCpuCaptureNotice(item.value, rearm, record, rearmGroup));
  }
  // Press Rearm on whatever each notice offers now, as the operator would
  // while paging, until no notice offers it or the presses run out.
  for (let round = 0; round < outcomes.length; round += 1) {
    const offered = [...latest.values()].flatMap((notice) => notice.actions ?? []);
    if (offered.length === 0) break;
    await offered[round % offered.length]?.onClick();
  }
  return versions;
}

function visibleLines(notice: UncoalescedDurableNotice): string[] {
  return [
    notice.title,
    notice.status?.label ?? notice.message,
    ...(notice.facts ?? []).flatMap((fact) => [fact.label, fact.value]),
  ];
}

describe("CPU profile notices", () => {
  it("keep one shape for every notice and every Rearm state", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(event, { minLength: 1, maxLength: 6 }),
      fc.array(fc.constantFrom<RearmOutcome>("rearmed", "refused", "failed"), { minLength: 1, maxLength: 6 }),
      async (events, outcomes) => {
        const versions = await noticeVersions(events, outcomes);
        for (const notice of versions) {
          expect(notice.fixedShape).toBeDefined();
          expect(notice.fixedShape).toEqual(CPU_PROFILE_NOTICE_SHAPE);
          expect(notice.facts?.length ?? 0).toBeLessThanOrEqual(CPU_PROFILE_NOTICE_SHAPE.factRows);
          for (const line of visibleLines(notice)) {
            expect(line).not.toMatch(/\n/);
          }
        }
      },
    ));
  });

  // Rearm keeps a notice's facts and replaces only its text line, so no line
  // below the title may claim the limit once the batch has been rearmed.
  it("never shows a rearmed batch as at its limit", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(event, { minLength: 1, maxLength: 6 }),
      async (events) => {
        const versions = await noticeVersions(events, ["rearmed"]);
        for (const notice of versions.filter((version) => version.status?.state === "success")) {
          for (const line of visibleLines(notice).slice(1)) {
            expect(line).not.toMatch(/limit/i);
          }
        }
      },
    ));
  });

  // The screenshots that reported the wiggle: two captures of one batch, the
  // final one with its limit, 4 of 6 and 5 of 6 in the stack.
  it("draws the final capture and the one before it with the same rows", () => {
    const base = {
      sourceHostname: "Example-MBP.local",
      target: "main",
      capturedAt: "2026-11-30T19:25:22.000Z",
      profilePath: "/example/main-hot-0004.cpuprofile",
      sessionDirectory: "/example",
      sessionDirectoryName: "hot-cpu-2026-11-30-1421-861a2f",
      triggerConsecutiveSamples: 1,
      triggerCpuPercent: 82.4,
      triggerMode: "spike",
      triggerThresholdPercent: 50,
      matchedRules: [{
        id: "spike",
        thresholdPercent: 50,
        durationMs: 2_000,
        sampleCount: 1,
        intervalMs: 1_000,
        measuredDurationMs: 2_000,
        triggerCpuPercent: 82.4,
        peakCpuPercent: 82.4,
        minimumCpuPercent: 82.4,
        usedElectronInterval: false,
      }],
    } satisfies Omit<HotCpuProfileCapturedEvent, "profileFilename">;
    const fourth = buildHotCpuCaptureNotice({ ...base, profileFilename: "main-hot-0004.cpuprofile" });
    const fifth = buildHotCpuCaptureNotice(
      { ...base, profileFilename: "main-hot-0005.cpuprofile", captureLimit: 5, triggerCpuPercent: 51.8 },
      async () => true,
      () => {},
    );
    expect(fourth.message).toBe("Spike matched at 82.4% CPU.");
    expect(fifth.message).toBe("Capture limit (5) reached. CPU sampling continues.");
    expect(fourth.facts?.map((fact) => fact.label)).toEqual(fifth.facts?.map((fact) => fact.label));
    expect(fourth.facts?.find((fact) => fact.label === "Rule")?.value).toBe("Spike ≥50% for 2 s, 1 sample");
    expect(fourth.fixedShape).toEqual(fifth.fixedShape);
  });
});
