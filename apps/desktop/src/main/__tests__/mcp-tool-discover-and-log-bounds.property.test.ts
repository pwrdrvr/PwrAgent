import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  ResourceAuthority,
  ResourceDomain,
  ResourceInstructionsRef,
} from "@pwragent/shared/contracts/resource-checkouts";
import type {
  ManageThreadDependenciesRequest,
  ThreadDependency,
} from "@pwragent/shared/contracts/thread-dependencies";
import { createResourceCheckoutToolHandler } from "../agent-tools/pwragent-resource-checkout-agent-tools";
import { compactAgentDependencyResponse } from "../app-server/thread-dependencies-federation";
import type { DesktopResourceCheckoutService } from "../resource-checkouts/resource-checkout-service";
import type { AgentToolCallContext } from "../agent-tools/agent-tool-definition";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import { buildForgeReadToolDefinitions } from "../agent-tools/pwragent-forge-agent-tools";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";

const github: ForgeRepository = { provider: "github", host: "github.com", owner: "fixture", repo: "project" };
const toolContext = { backend: "codex", threadId: "my-thread", transport: "mcp" } as unknown as AgentToolCallContext;

describe("Rule 3: resource_checkout_discover compact default projection", () => {
  function buildView(params: {
    capacity: number;
    otherGrants: number;
    myGrantUnits: number;
    otherQueued: number;
    myQueued: boolean;
    instructions: ResourceInstructionsRef | null;
  }): { authority: ResourceAuthority; resource: ResourceDomain } {
    const authority: ResourceAuthority = {
      authorityId: "machine:host:cpu",
      kind: "machine_broker",
      status: "reachable",
      epoch: 1,
      label: "Machine checkout authority",
      endpointLabel: "Shared PwrAgent root",
    };
    const allocations: ResourceDomain["allocations"] = [
      ...Array.from({ length: params.otherGrants }, (_, i) => ({
        allocationId: `other-alloc-${i}`,
        state: "granted" as const,
        holder: {
          kind: "thread" as const,
          thread: {
            backend: "codex" as const,
            threadId: `other-thread-${i}`,
            title: `Long unrelated thread title number ${i} doing heavy workspace build and tests`,
            instanceId: "inst-1",
            instanceLabel: "Studio · default",
          },
        },
        taskLabel: `Heavy unrelated task purpose ${i} `.repeat(5),
        executorLabel: "No managed job",
        grantedAt: 1_000,
        deadlineAt: 60_000,
        renewalsUsed: 0,
        renewalsAllowed: 1,
        authorityEpoch: 1,
        generation: 1,
        units: 1,
        lastKnown: false,
        viewerOwns: false,
      })),
      ...(params.myGrantUnits > 0 ? [{
        allocationId: "my-alloc",
        state: "granted" as const,
        holder: {
          kind: "thread" as const,
          thread: { backend: "codex" as const, threadId: "my-thread", title: "My thread", instanceId: "inst-1", instanceLabel: "Studio · default" },
        },
        taskLabel: "Focused unit tests",
        executorLabel: "No managed job",
        grantedAt: 1_000,
        deadlineAt: 60_000,
        renewalsUsed: 0,
        renewalsAllowed: 1,
        authorityEpoch: 1,
        generation: 2,
        units: params.myGrantUnits,
        lastKnown: false,
        viewerOwns: true,
      }] : []),
    ];
    const queue: ResourceDomain["queue"] = [
      ...Array.from({ length: params.otherQueued }, (_, i) => ({
        queueEntryId: `q-other-${i}`,
        position: i + 1,
        requester: {
          kind: "thread" as const,
          thread: {
            backend: "codex" as const,
            threadId: `queued-thread-${i}`,
            title: `Queued thread ${i} waiting for full test suite and typecheck verification`,
            instanceId: "inst-1",
            instanceLabel: "Studio · default",
          },
        },
        purpose: `Queued verification run ${i} `.repeat(4),
        requestedAt: 1_000 + i,
        expectedDurationMs: 120_000,
        units: 4,
        eligibility: { eligible: true as const },
        viewerOwns: false,
      })),
      ...(params.myQueued ? [{
        queueEntryId: "q-mine",
        position: params.otherQueued + 1,
        requester: {
          kind: "thread" as const,
          thread: { backend: "codex" as const, threadId: "my-thread", title: "My thread", instanceId: "inst-1", instanceLabel: "Studio · default" },
        },
        purpose: "My queued run",
        requestedAt: 5_000,
        expectedDurationMs: 60_000,
        units: 4,
        eligibility: { eligible: true as const },
        viewerOwns: true,
      }] : []),
    ];
    const inUse = params.otherGrants + params.myGrantUnits;
    const resource: ResourceDomain = {
      resourceId: "machine:host:cpu",
      canonicalKey: "machine:host:cpu",
      displayName: "This machine",
      kindLabel: "Machine compute",
      aliases: [],
      conflictDomainIds: ["machine:host:cpu"],
      relatedResourceIds: [],
      placement: "machine",
      visibility: "machine",
      allocationScope: "machine",
      authorityId: authority.authorityId,
      condition: inUse >= params.capacity || queue.length > 0 ? "busy" : "available",
      sharing: { mode: "counted", capacity: params.capacity, inUse, unitLabel: "CPU slots" },
      enforcement: {
        coverage: "advisory",
        summary: "This authority coordinates cooperative CPU reservations across local profiles.",
        gaps: ["Environment setup, environment actions, automation gates, agent shell commands, terminals, CI, and other applications are outside checkout enforcement."],
      },
      allocations,
      queue,
      readiness: [],
      advertisements: Array.from({ length: 5 }, (_, i) => ({
        instanceId: `inst-${i}`,
        instanceLabel: `Profile ${i}`,
        profile: `profile-${i}`,
        isViewer: i === 0,
        onViewerMachine: true,
        freshness: "fresh" as const,
        observedAt: 1_000,
      })),
      routes: [{
        routeId: "local-process",
        kind: "local_process",
        label: "Local processes",
        status: "available",
        enforcement: "advisory",
        detail: "Agents and operators coordinate machine CPU checkouts cooperatively through the checkout tools.",
      }],
      instructions: params.instructions,
      policy: {
        useScope: "Local profiles",
        manageScope: "Operator",
        maxHoldMs: 1_800_000,
        renewalRule: "One renewal while no requester is waiting, within the maximum hold.",
        queueOrder: "backfill",
        costCeilingLabel: "No spending permission",
        finalEffect: "Release reserved CPU slots",
      },
      cleanup: { state: "not_applicable", detail: "No managed cleanup has been recorded." },
      recovery: null,
      recoveries: [],
      ownershipConflict: null,
      definition: { revision: 2, updatedAt: 1_000, publication: "published" },
      actions: { request: { allowed: true } },
    };
    return { authority, resource };
  }

  it("keeps default discover payload O(1) across large queues and preserves opt-in diagnostics", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 4, max: 32 }),
        fc.integer({ min: 0, max: 10 }),
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 0, max: 40 }),
        fc.boolean(),
        fc.option(fc.constant<ResourceInstructionsRef>({
          revision: 1,
          title: "Operating instructions",
          source: "pwragent",
          sourceLabel: "Operator-managed definition",
          excerpt: "Use 4 CPUs for focused tests.",
          updatedAt: 1_000,
        }), { nil: null }),
        async (capacity, rawOtherGrants, rawMyUnits, otherQueued, myQueued, instructions) => {
          const otherGrants = Math.min(rawOtherGrants, capacity);
          const myGrantUnits = Math.min(rawMyUnits, capacity - otherGrants);
          const view = buildView({ capacity, otherGrants, myGrantUnits, otherQueued, myQueued, instructions });
          const service = {
            threadActor: () => ({ key: "thread:codex:my-thread" }),
            discover: async () => [view],
          } as unknown as DesktopResourceCheckoutService;
          const handler = createResourceCheckoutToolHandler(service);

          const compact = await handler("resource_checkout_discover", {}, toolContext) as Array<{ resource: Record<string, unknown> }>;
          expect(compact).toHaveLength(1);
          const r = compact[0]!.resource;
          expect(r.resourceId).toBe("machine:host:cpu");
          expect(r.displayName).toBe("This machine");
          expect(r.capacity).toBe(capacity);
          expect(r.availableUnits).toBe(Math.max(0, capacity - (otherGrants + myGrantUnits)));
          expect(r.queueDepth).toBe(otherQueued + (myQueued ? 1 : 0));
          expect(r.myGrants).toHaveLength(myGrantUnits > 0 ? 1 : 0);
          expect(r.myQueued).toHaveLength(myQueued ? 1 : 0);
          expect(r.queue).toBeUndefined();
          expect(r.allocations).toBeUndefined();
          expect(r.advertisements).toBeUndefined();
          // Constant size independent of queue length / other threads' allocations.
          expect(JSON.stringify(compact).length).toBeLessThan(1_800);

          const withQueue = await handler("resource_checkout_discover", { includeQueue: true }, toolContext) as Array<{ resource: Record<string, unknown> }>;
          expect(withQueue[0]!.resource.queue).toHaveLength(otherQueued + (myQueued ? 1 : 0));
          expect(withQueue[0]!.resource.allocations).toHaveLength(otherGrants + (myGrantUnits > 0 ? 1 : 0));

          const full = await handler("resource_checkout_discover", { verbose: true }, toolContext);
          expect(full).toEqual([view]);
        },
      ),
      { numRuns: 30 },
    );
  });
});

describe("Rule 4: read_ci_job_log payload bounds, failure extraction, and line-range pagination", () => {
  const ghJob = {
    id: 202,
    run_id: 101,
    name: "unit",
    status: "completed",
    conclusion: "failure",
    steps: [
      ...Array.from({ length: 40 }, (_, i) => ({ name: `Passing setup step ${i}`, number: i + 1, status: "completed", conclusion: "success" })),
      { name: "Run tests", number: 41, status: "completed", conclusion: "failure" },
    ],
    html_url: "https://github.com/fixture/project/actions/runs/101/job/202",
  };

  function makeClient(logText: string) {
    const fetcher = vi.fn<typeof fetch>(async (url) =>
      String(url).endsWith("/jobs/202")
        ? new Response(JSON.stringify(ghJob), { status: 200 })
        : new Response(logText, { status: 200 }));
    return new ForgeCiClient({
      fetch: fetcher,
      githubToken: async () => "fixture-token",
      gitlab: { readApi: vi.fn() },
      enabled: () => true,
      takeToken: () => true,
    });
  }

  it("caps default and maximum maxChars, omits passing steps, and extracts earlier failure lines", async () => {
    const filler = "2026-12-13T00:00:00Z [info] running post-job cleanup and uploading cache artifacts\n";
    const bigLog = `${"startup line\n".repeat(20)}FAIL src/foo.test.ts:42 expected 1 to equal 2\nError: assertion failed\n${filler.repeat(300)}`;
    const result = await makeClient(bigLog).execute("read_ci_job_log", github, { jobId: 202 }) as {
      job: Record<string, unknown>;
      log: {
        text: string;
        retainedChars: number;
        totalLines: number;
        startLine: number;
        endLine: number;
        failureExcerpts: string[];
        failureLineRange?: { firstLine: number; lastLine: number };
      };
    };

    // Default cap stays bounded well below 100 KB (at most 8,000 retained chars).
    expect(result.log.retainedChars).toBeLessThanOrEqual(8_000);
    expect(JSON.stringify(result).length).toBeLessThan(15_000);
    // Compact job metadata omits the 40 passing steps while keeping failedSteps.
    expect(result.job.steps).toBeUndefined();
    expect(result.job.failedSteps).toHaveLength(1);
    // Failure occurred before the tail, yet failureExcerpts still surfaces it with line range.
    expect(result.log.failureExcerpts.some((line) => line.includes("FAIL src/foo.test.ts:42"))).toBe(true);
    expect(result.log.failureLineRange).toEqual({ firstLine: 21, lastLine: 22 });

    // Agent can jump straight to the failure line range via startLine/endLine.
    const targeted = await makeClient(bigLog).execute("read_ci_job_log", github, {
      jobId: 202,
      startLine: 20,
      endLine: 24,
    }) as { log: { text: string; startLine: number; endLine: number } };
    expect(targeted.log.text).toContain("FAIL src/foo.test.ts:42");
    expect(targeted.log.text).toContain("Error: assertion failed");
    expect(targeted.log.startLine).toBe(20);
    expect(targeted.log.endLine).toBe(24);
  });

  it("rejects maxChars above 24000 and invalid line-range arguments before dispatch", async () => {
    const handler = vi.fn();
    const readTool = buildForgeReadToolDefinitions(handler).find((d) => d.name === "read_ci_job_log")!;
    for (const bad of [
      { jobId: 202, maxChars: 24_001 },
      { jobId: 202, startLine: 0 },
      { jobId: 202, startLine: 10, endLine: 5 },
      { jobId: 202, startLine: 1, beforeChar: 100, logSnapshot: "a".repeat(64) },
    ]) {
      expect(await readTool.dispatch(bad, toolContext)).toMatchObject({ ok: false, code: "invalid_arguments" });
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns exact bounded line slices for arbitrary startLine/endLine ranges", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-z0-9 _:-]{1,30}$/), { minLength: 5, maxLength: 60 }),
        fc.integer({ min: 1, max: 60 }),
        fc.integer({ min: 0, max: 20 }),
        async (lines, rawStart, span) => {
          const total = lines.length;
          const startLine = ((rawStart - 1) % total) + 1;
          const endLine = Math.min(total, startLine + span);
          const rawLog = lines.join("\n");
          const res = await makeClient(rawLog).execute("read_ci_job_log", github, {
            jobId: 202,
            startLine,
            endLine,
          }) as { log: { text: string; startLine: number; endLine: number; totalLines: number } };
          expect(res.log.totalLines).toBe(total);
          expect(res.log.startLine).toBe(startLine);
          expect(res.log.endLine).toBe(endLine);
          expect(res.log.text).toBe(lines.slice(startLine - 1, endLine).join("\n"));
        },
      ),
      { numRuns: 30 },
    );
  });

  it("forward line-range pagination reconstructs the entire log without skipping lines when maxChars truncates", async () => {
    const lineArb = fc.stringMatching(/^[a-z0-9 _:-]{1,18}$/);
    await fc.assert(
      fc.asyncProperty(
        fc.array(lineArb, { minLength: 5, maxLength: 30, size: "max" }),
        fc.integer({ min: 18, max: 45 }),
        fc.boolean(),
        async (lines, maxChars, trailingNewline) => {
          const rawLog = lines.join("\n") + (trailingNewline ? "\n" : "");
          const ci = makeClient(rawLog);
          const collected: string[] = [];
          let nextStart: number | undefined = 1;
          let snapshot: string | undefined;
          let guard = 0;
          while (nextStart !== undefined) {
            expect(++guard).toBeLessThanOrEqual(lines.length + 2);
            const page = await ci.execute("read_ci_job_log", github, {
              jobId: 202,
              startLine: nextStart,
              maxChars,
              ...(snapshot ? { logSnapshot: snapshot } : {}),
            }) as {
              log: {
                text: string;
                startLine: number;
                endLine: number;
                totalLines: number;
                logSnapshot: string;
                nextLines?: { startLine: number; logSnapshot: string } | null;
              };
            };
            expect(page.log.text.length).toBeLessThanOrEqual(maxChars);
            expect(page.log.startLine).toBe(nextStart);
            collected.push(...page.log.text.split("\n"));
            snapshot = page.log.logSnapshot;
            nextStart = page.log.nextLines?.startLine;
          }
          expect(collected).toEqual(lines);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 30) },
    );
  });

  it("pinned regression: maxChars landing exactly on a newline does not drop the following line", async () => {
    // 4-char lines separated by "\n": "aaaa\nbbbb\ncccc\ndddd"
    // maxChars = 10 lands right on the "\n" after "bbbb" ("aaaa\nbbbb\n").
    const lines = ["aaaa", "bbbb", "cccc", "dddd"];
    const ci = makeClient(lines.join("\n"));
    const first = await ci.execute("read_ci_job_log", github, { jobId: 202, startLine: 1, maxChars: 10 }) as {
      log: { text: string; startLine: number; endLine: number; nextLines?: { startLine: number; logSnapshot: string } | null };
    };
    expect(first.log.text).toBe("aaaa\nbbbb");
    expect(first.log.endLine).toBe(2);
    expect(first.log.nextLines?.startLine).toBe(3);
    const second = await ci.execute("read_ci_job_log", github, {
      jobId: 202,
      startLine: first.log.nextLines!.startLine,
      maxChars: 10,
      logSnapshot: first.log.nextLines!.logSnapshot,
    }) as { log: { text: string; startLine: number; endLine: number; nextLines?: { startLine: number; logSnapshot: string } | null } };
    expect(second.log.text).toBe("cccc\ndddd");
    expect(second.log.endLine).toBe(4);
    expect(second.log.nextLines).toBeUndefined();
  });

  it("reports truncated: false when line-range read covers an entire newline-terminated log within maxChars", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-z0-9 _:-]{1,30}$/), { minLength: 1, maxLength: 25 }),
        fc.boolean(),
        async (lines, trailingNewline) => {
          const rawLog = lines.join("\n") + (trailingNewline ? "\n" : "");
          const res = await makeClient(rawLog).execute("read_ci_job_log", github, {
            jobId: 202,
            startLine: 1,
            endLine: lines.length,
            maxChars: Math.max(100, rawLog.length + 10),
          }) as {
            log: {
              text: string;
              truncated: boolean;
              startLine: number;
              endLine: number;
              totalLines: number;
              next: unknown;
              nextLines?: unknown;
              summaryKind: string;
            };
          };
          expect(res.log.text).toBe(lines.join("\n"));
          expect(res.log.truncated).toBe(false);
          expect(res.log.startLine).toBe(1);
          expect(res.log.endLine).toBe(lines.length);
          expect(res.log.totalLines).toBe(lines.length);
          expect(res.log.next).toBeNull();
          expect(res.log.nextLines).toBeUndefined();
          expect(res.log.summaryKind).toContain("retained page");
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 30) },
    );
  });

  it("reports availableUnits as 0 when resource condition is unreachable", async () => {
    const service = {
      threadActor: () => ({ key: "thread:codex:my-thread" }),
      discover: async () => [{
        authority: {
          authorityId: "machine:host:cpu",
          kind: "machine_broker",
          status: "reachable",
          epoch: 1,
          label: "Machine checkout authority",
          endpointLabel: "Shared PwrAgent root",
        },
        resource: {
          resourceId: "machine:host:cpu",
          canonicalKey: "machine:host:cpu",
          displayName: "This machine",
          kindLabel: "Machine compute",
          aliases: [],
          conflictDomainIds: ["machine:host:cpu"],
          relatedResourceIds: [],
          placement: "machine",
          visibility: "machine",
          allocationScope: "machine",
          authorityId: "machine:host:cpu",
          condition: "unreachable",
          sharing: { mode: "counted", capacity: 8, inUse: 0, unitLabel: "CPU slots" },
          enforcement: { coverage: "advisory", summary: "", gaps: [] },
          allocations: [],
          queue: [],
          readiness: [],
          advertisements: [],
          routes: [],
          instructions: null,
          policy: {
            useScope: "Local profiles",
            manageScope: "Operator",
            maxHoldMs: 1_800_000,
            renewalRule: "",
            queueOrder: "backfill",
            costCeilingLabel: "",
            finalEffect: "",
          },
          cleanup: { state: "not_applicable", detail: "" },
          recovery: null,
          recoveries: [],
          ownershipConflict: null,
          definition: { revision: 1, updatedAt: 1, publication: "published" },
          actions: {},
        },
      }],
    } as unknown as DesktopResourceCheckoutService;
    const handler = createResourceCheckoutToolHandler(service);
    const compact = await handler("resource_checkout_discover", {}, toolContext) as Array<{ resource: { availableUnits: number } }>;
    expect(compact[0]!.resource.availableUnits).toBe(0);
  });
});

describe("Rule 5: compactAgentDependencyResponse older-peer federation compatibility", () => {
  const RUN_A = "https://github.com/example/app/actions/runs/1001";
  const RUN_B = "https://github.com/example/app/actions/runs/2002";

  function makeDep(patch: Partial<ThreadDependency> & Pick<ThreadDependency, "id">): ThreadDependency {
    return {
      backend: "codex",
      threadId: "consumer",
      conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_A } }],
      mode: "all",
      onFailure: "notify",
      continuation: "Default plan",
      deliver: "agent",
      status: "waiting",
      evidence: [],
      createdAt: 100,
      updatedAt: 100,
      ...patch,
    };
  }

  it("selects the reused duplicate wait instead of a newer unrelated wait on older-peer create", () => {
    const reused = makeDep({
      id: "dep-run-a",
      conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_A } }],
      continuation: "Check run A when finished.",
      createdAt: 100,
      updatedAt: 100,
    });
    const newerUnrelated = makeDep({
      id: "dep-run-b",
      conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_B } }],
      continuation: "Check run B when finished.",
      createdAt: 500,
      updatedAt: 500,
    });
    const request: ManageThreadDependenciesRequest = {
      action: "create",
      backend: "codex",
      threadId: "consumer",
      conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: `${RUN_A}/attempts/1` } }],
      continuation: "Reworded plan for run A.",
      brief: true,
    };
    const compacted = compactAgentDependencyResponse({ dependencies: [newerUnrelated, reused] }, request);
    expect(compacted.dependencies).toHaveLength(1);
    expect(compacted.dependencies[0]!.id).toBe("dep-run-a");
    expect(compacted.dependencies[0]!.continuation).toBeUndefined();
  });

  it("handles brand-new immediately delivered create and ignores cancelled/historical rows with the same condition", () => {
    const cancelledOld = makeDep({
      id: "dep-cancelled",
      status: "cancelled",
      createdAt: 50,
      updatedAt: 400,
      continuation: "Old cancelled plan",
    });
    const activeReused = makeDep({
      id: "dep-active",
      status: "waiting",
      createdAt: 100,
      updatedAt: 100,
      continuation: "Active plan",
    });
    const dupReq: ManageThreadDependenciesRequest = {
      action: "create",
      backend: "codex",
      threadId: "consumer",
      conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_A } }],
      continuation: "Active plan",
      brief: true,
    };
    expect(compactAgentDependencyResponse({ dependencies: [cancelledOld, activeReused] }, dupReq).dependencies[0]!.id)
      .toBe("dep-active");

    const deliveredNow = makeDep({
      id: "dep-immediate",
      status: "delivered",
      createdAt: 600,
      updatedAt: 600,
      continuation: "Immediate plan",
    });
    const otherActive = makeDep({
      id: "dep-other",
      conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_B } }],
      status: "waiting",
      createdAt: 200,
      updatedAt: 200,
      continuation: "Other plan",
    });
    const immediateReq: ManageThreadDependenciesRequest = {
      action: "create",
      backend: "codex",
      threadId: "consumer",
      conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_A } }],
      continuation: "Immediate plan",
      brief: true,
    };
    expect(compactAgentDependencyResponse({ dependencies: [otherActive, deliveredNow] }, immediateReq).dependencies[0]!.id)
      .toBe("dep-immediate");
  });

  it("property: older-peer duplicate create always returns the matching dependency regardless of unrelated newer waits", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 0, max: 5 }),
        (extraCount, targetSlot) => {
          const slot = targetSlot % (extraCount + 1);
          const targetRun = `https://github.com/example/app/actions/runs/${9000 + slot}`;
          const deps: ThreadDependency[] = [];
          for (let i = 0; i <= extraCount; i++) {
            const url = `https://github.com/example/app/actions/runs/${9000 + i}`;
            deps.push(makeDep({
              id: `dep-${i}`,
              conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url } }],
              continuation: `Plan for ${i}`,
              // Give non-target dependencies strictly larger timestamps to try to mislead naive max(updatedAt).
              createdAt: i === slot ? 100 : 1_000 + i * 10,
              updatedAt: i === slot ? 100 : 2_000 + i * 10,
            }));
          }
          const req: ManageThreadDependenciesRequest = {
            action: "create",
            backend: "codex",
            threadId: "consumer",
            conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: targetRun } }],
            continuation: `Plan for ${slot}`,
            brief: true,
          };
          const out = compactAgentDependencyResponse({ dependencies: deps }, req);
          expect(out.dependencies).toHaveLength(1);
          expect(out.dependencies[0]!.id).toBe(`dep-${slot}`);
          expect(out.dependencies[0]!.continuation).toBeUndefined();
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 30) },
    );
  });
});
