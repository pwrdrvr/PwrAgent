import { hash } from "node:crypto";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ForgeFeedback } from "../workflows/forge-feedback";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../log", () => ({ getMainLogger: () => ({ warn }) }));

type Input = Parameters<ForgeFeedback["observe"]>[0];
type Item = Parameters<Input["deliver"]>[0];
const since = 1_700_000_000_000;
const minute = 60_000;
const repository: Input["repository"] = { host: "github.com", provider: "github", owner: "org", repo: "repo" };
const target = { key: "org/repo#7:binding", number: 7, since, repository };
const comments = "list_issue_comments";
const reviews = "list_pull_request_reviews";
const threads = "list_pull_request_review_threads";
const row = (id: number, text = "private text", at = since) => ({
  id, body: { text, truncated: false }, createdAt: new Date(at).toISOString(),
});
const inline = (commentId: number) => ({ ...row(999), commentId });
const empty = { comments: [], reviews: [], threads: [] };

let clock: ReturnType<typeof createSimulatedClock>;
let observer: ForgeFeedback;
let delivered: Item[];
const deliver = async (item: Item) => { delivered.push(item); };

beforeEach(() => {
  clock = createSimulatedClock(since);
  observer = new ForgeFeedback(clock.now);
  delivered = [];
  warn.mockClear();
});

afterEach(() => {
  observer.stop();
  clock.restore();
});

it("routes only post-binding evidence by exact forge ID and distinguishes edits across restarts", async () => {
  let text = "private text";
  const call = vi.fn(async (_name: string, _args: Record<string, unknown>) => ({
    comments: [
      row(1, text, since - 1), row(2, " "), row(0), row(1.5), row(3, "x".repeat(4001)),
      { ...row(4), body: { text, truncated: true } }, { ...row(5), createdAt: undefined }, row(6, text),
    ],
    reviews: [{ ...row(6), submittedAt: new Date(since).toISOString() }, row(7)],
    threads: [{ isResolved: true, comments: [inline(8)] }, { comments: [inline(9)] }],
  }));
  const poll = () => observer.observe({ ...target, call, deliver });
  await poll();
  const pr = { repository, number: 7 };
  expect(call.mock.calls.map(([name, args]) => [name, args])).toEqual([
    [comments, { ...pr, page: 1, perPage: 20, kind: "pr" }],
    [reviews, { ...pr, page: 1, perPage: 20 }],
    [threads, { ...pr, perPage: 10 }],
  ]);
  const digest = expect.stringMatching(/^[a-f0-9]{64}$/);
  expect(delivered).toEqual([
    { kind: "comment", commentId: 6, revision: digest },
    { kind: "review", commentId: 6, revision: digest },
    { kind: "inline", commentId: 9, revision: digest },
  ]);
  const original = delivered.slice();
  clock.advance(5 * minute);
  await poll();
  expect(delivered).toEqual(original);
  text = "changed at the same timestamp";
  clock.advance(5 * minute);
  await poll();
  expect(delivered).toHaveLength(4);
  expect(delivered[3]!.revision).not.toBe(original[0]!.revision);
  observer.stop();
  observer = new ForgeFeedback();
  await poll();
  expect(delivered.slice(4)).toEqual([delivered[3], ...original.slice(1)]);
});

it("waits for later GitLab discussion pages to classify overlapping MR notes, even resolved ones", async () => {
  const call = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === comments) return { comments: [row(1), row(2), row(3)] };
    if (!args.after) return { threads: [], next: { after: "2" } };
    return { threads: [{ comments: [inline(2)] }, { isResolved: true, comments: [inline(3)] }] };
  });
  const poll = () => observer.observe({
    ...target, repository: { ...repository, host: "gitlab.com", provider: "gitlab", owner: "a/b" }, call, deliver,
  });
  await poll();
  expect(delivered).toEqual([]);
  clock.advance(minute);
  await poll();
  expect(call.mock.calls.map(([name, args]) => [name, args.after])).toEqual([
    [comments, undefined], [threads, undefined], [threads, "2"],
  ]);
  expect(delivered.map(item => [item.kind, item.commentId]).sort()).toEqual([["comment", 1], ["inline", 2]]);
});

it("never classifies a new note using a discussion snapshot older than its page", async () => {
  const poll = () => observer.observe({
    ...target, repository: { ...repository, provider: "gitlab" }, deliver,
    call: async (name, args) => {
      if (name === threads) return { threads: clock.now() === since ? [] : [{ comments: [inline(21)] }] };
      return args.page === 1 ? { comments: [], nextPage: 2 } : { comments: [row(21), row(22)] };
    },
  });
  await poll();
  clock.advance(minute);
  await poll();
  clock.advance(5 * minute);
  await poll();
  expect(delivered.map(item => [item.kind, item.commentId]).sort()).toEqual([["comment", 22], ["inline", 21]]);
});

it("does not churn hot watches when a rotation exceeds cache capacity", async () => {
  const call = vi.fn(async () => empty);
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < 129; i++) {
      await observer.observe({ ...target, key: String(i), number: i + 1, call, deliver });
    }
  }
  expect(call).toHaveBeenCalledTimes(128 * 3);
  clock.advance(5 * minute);
  await observer.observe({ ...target, key: "128", number: 129, call, deliver });
  expect(call).toHaveBeenCalledTimes(129 * 3);
});

it.each([129, 257])("eventually admits all %i bindings in a fixed-order rotation without early reads", async size => {
  const polled = new Map<number, number>();
  const early: number[] = [];
  const call: Input["call"] = async (name, args) => {
    const number = Number(args.number);
    if (name === comments) {
      if (clock.now() - (polled.get(number) ?? 0) < 5 * minute) early.push(number);
      polled.set(number, clock.now());
    }
    return empty;
  };
  for (let pass = 0; pass < 4; pass++) {
    for (let number = 1; number <= size; number++) {
      await observer.observe({ ...target, key: String(number), number, call, deliver });
    }
    clock.advance(5 * minute);
  }
  expect(early).toEqual([]);
  expect(polled.size).toBe(size);
});

it("protects a rejected delivery cooldown even when the read deadline permits eviction", async () => {
  const attempts: number[] = [];
  const poll = (number: number) => observer.observe({
    ...target, key: String(number), number,
    call: async () => ({ ...empty, comments: number === 1 ? [row(1), row(2), row(3)] : [] }),
    deliver: async ({ commentId }) => {
      attempts.push(commentId);
      if (commentId === 1) throw new Error("busy");
    },
  });
  for (let n = 1; n <= 128; n++) await poll(n);
  clock.advance(4 * minute);
  for (let n = 1; n <= 128; n++) await poll(n);
  clock.advance(minute);
  await poll(129);
  await poll(1);
  expect(attempts).toEqual([3, 2, 1]);
  clock.advance(4 * minute);
  await poll(1);
  expect(attempts).toEqual([3, 2, 1, 1]);
});

it("tracks cooldowns by elapsed time even across a backward wall clock correction", async () => {
  let elapsed = 0;
  const feedback = new ForgeFeedback(() => elapsed);
  const call = vi.fn(async () => empty);
  await feedback.observe({ ...target, call, deliver });
  clock.jump(-60 * minute);
  elapsed = 5 * minute;
  await feedback.observe({ ...target, call, deliver });
  expect(call).toHaveBeenCalledTimes(6);
  feedback.stop();
});

it("retracts earlier candidates when repeated IDs are no longer eligible", async () => {
  const poll = () => observer.observe({
    ...target, deliver,
    call: async (name, args) => {
      if (name === threads) return args.after
        ? { threads: [{ isResolved: true, comments: [inline(9)] }] }
        : { threads: [{ comments: [inline(9)] }], next: { after: "2" } };
      return args.page === 1
        ? { ...empty, comments: [row(1), row(2), row(3)], nextPage: 2 }
        : { ...empty, comments: [row(1, " "), row(2, "x".repeat(4001)), { ...row(3), body: { text: "x", truncated: true } }] };
    },
  });
  await poll();
  clock.advance(minute);
  await poll();
  expect(delivered).toEqual([]);
});

it.each(["2", "x".repeat(501), ""])("requires a valid discussion continuation before classifying notes %#", async invalid => {
  let retry = false;
  const poll = () => observer.observe({
    ...target, repository: { ...repository, provider: "gitlab" }, deliver,
    call: async (name, args) => {
      if (name === comments) return { comments: [row(1), row(2)] };
      if (!args.after) return { threads: [], next: { after: "2" } };
      return retry ? { threads: [{ isResolved: true, comments: [inline(1)] }] } : { threads: [], next: { after: invalid } };
    },
  });
  await poll();
  clock.advance(minute);
  await poll();
  expect(delivered).toEqual([]);
  retry = true;
  clock.advance(5 * minute);
  await poll();
  expect(delivered.map(item => item.commentId)).toEqual([2]);
});

it("keeps independent reads and deliveries progressing while another source is busy", async () => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const poll = () => observer.observe({
    ...target,
    call: async () => {
      const n = clock.now() === since ? 1 : 2;
      return { comments: [row(n)], reviews: [{ ...row(n), submittedAt: row(n).createdAt }], threads: [{ comments: [inline(n)] }] };
    },
    deliver: async item => {
      delivered.push(item);
      if (item.kind === "comment") await blocked;
    },
  });
  const first = poll();
  await new Promise<void>(resolve => setImmediate(resolve));
  clock.advance(5 * minute);
  const second = poll();
  await new Promise<void>(resolve => setImmediate(resolve));
  release();
  await Promise.all([first, second]);
  expect(delivered.map(item => item.kind + item.commentId).sort()).toEqual(["comment1", "inline1", "inline2", "review1", "review2"]);
});

it("keeps binding cutoffs separate on the same pull request", async () => {
  const call = vi.fn(async () => ({ ...empty, comments: [row(9)] }));
  await observer.observe({ ...target, since: NaN, call, deliver });
  expect(call).not.toHaveBeenCalled();
  await observer.observe({ ...target, call, deliver });
  await observer.observe({ ...target, key: "org/repo#7:other", since: since + 1, call, deliver });
  expect(call).toHaveBeenCalledTimes(6);
  expect(delivered.map(item => item.commentId)).toEqual([9]);
});

it("resumes later pages within the script's ten-page window and drains newest first without more reads", async () => {
  const call = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name !== comments) return empty;
    const page = Number(args.page);
    return { comments: [row(page)], nextPage: page + 1 };
  });
  const poll = () => observer.observe({ ...target, call, deliver });
  for (let page = 1; page <= 10; page++) {
    await poll();
    clock.advance(minute - 1);
    await poll();
    expect(call.mock.calls.filter(([name]) => name === comments)).toHaveLength(page);
    clock.advance(1);
  }
  expect(delivered.map(item => item.commentId)).toEqual([10, 9]);
  expect(call).toHaveBeenCalledTimes(14);
  for (let i = 0; i < 4; i++) {
    await poll();
    clock.advance(minute);
  }
  expect(call.mock.calls.filter(([name]) => name === comments)).toHaveLength(10);
  expect(delivered.map(item => item.commentId)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
});

it.each(["github", "gitlab"] as const)("drains each %s snapshot once even when new feedback fills every poll", async provider => {
  const ids = [1, 2, 3];
  const reads: string[] = [];
  const poll = () => observer.observe({
    ...target, repository: { ...repository, provider }, deliver,
    call: async name => {
      reads.push(name);
      if (name === threads) return { threads: [{ comments: ids.map(id => inline(id + 10)) }] };
      if (name === reviews) return { reviews: ids.map(id => ({ ...row(id), submittedAt: row(id).createdAt })) };
      const notes = ids.map(id => row(id, "comment", since + 1));
      // The oldest overlapping note still needs its original discussion IDs in batch two.
      if (provider === "gitlab") notes.push(row(11));
      return { comments: notes };
    },
  });
  const expectIds = (expected: number[]) => {
    const seen = (kind: Item["kind"]) => delivered.filter(item => item.kind === kind).map(item => item.commentId);
    expect(seen("comment")).toEqual(expected);
    expect(seen("review")).toEqual(provider === "github" ? expected : []);
    expect(seen("inline")).toEqual(expected.map(id => id + 10));
  };
  await poll();
  expectIds([3, 2]);
  ids.push(4, 5);
  clock.advance(5 * minute);
  await poll();
  await poll();
  expectIds([3, 2, 1]);
  expect(reads).toEqual(provider === "github" ? [comments, reviews, threads] : [comments, threads]);
  clock.advance(5 * minute);
  await poll();
  expectIds([3, 2, 1, 5, 4]);
});

it("refreshes a rejected snapshot after cooldown when its newest discussion is resolved", async () => {
  let resolved = false;
  const poll = () => observer.observe({
    ...target, repository: { ...repository, provider: "gitlab" },
    call: async name => name === comments ? { comments: [row(3)] } : {
      threads: [{ comments: [inline(1), inline(2)] }, { isResolved: resolved, comments: [inline(3)] }],
    },
    deliver: async item => {
      if (item.commentId === 3) throw new Error("busy");
      await deliver(item);
    },
  });
  await poll();
  resolved = true;
  clock.advance(5 * minute);
  await poll();
  expect(delivered.map(item => item.commentId)).toEqual([2, 1]);
});

it("isolates read failures and rejected deliveries, retries the failed cursor and logs no forge content", async () => {
  const offsets: unknown[] = [];
  const call: Input["call"] = async (name, args) => {
    if (name !== threads) return { comments: [row(1), row(2)], reviews: [{ ...row(3), submittedAt: row(3).createdAt }] };
    offsets.push(args.after);
    if (!args.after) return { threads: [], next: { after: "opaque" } };
    if (offsets.length === 2) throw new Error("private text");
    return { threads: [{ comments: [inline(4)] }] };
  };
  const accept = vi.fn(deliver).mockRejectedValueOnce(new Error("private text"));
  const poll = () => observer.observe({ ...target, call, deliver: accept });
  await poll();
  expect(delivered.map(item => item.commentId)).toEqual([3]);
  clock.advance(minute);
  await poll();
  expect(accept).toHaveBeenCalledTimes(2);
  clock.advance(5 * minute);
  await poll();
  expect(offsets).toEqual([undefined, "opaque", "opaque"]);
  expect(delivered.map(item => item.commentId).sort()).toEqual([1, 2, 3, 4]);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private text");
});

it("matches a ledger of accepted revisions under stale reads, edits, retries and duplicate observations", async () => {
  const change = fc.record({ text: fc.constantFrom("a", "b", "c"), failed: fc.boolean(), reject: fc.boolean() });
  await fc.assert(fc.asyncProperty(fc.array(change, { minLength: 3, maxLength: 12 }), async steps => {
    const feedback = new ForgeFeedback(clock.now);
    const ledger = new Map<string, Item>();
    const actual: Item[] = [];
    for (const { text, failed, reject } of steps) {
      clock.advance(5 * minute);
      if (!failed && !reject) {
        const revision = hash("sha256", `["comment",5,"2023-11-14T22:13:20.000Z",null,null,"${text}"]`);
        ledger.set(text, { kind: "comment", commentId: 5, revision });
      }
      const input: Input = {
        ...target,
        call: async name => {
          if (name === comments && failed) throw new Error("unavailable");
          return { ...empty, comments: [row(5, text)] };
        },
        deliver: async item => {
          if (reject) throw new Error("unavailable");
          actual.push(item);
        },
      };
      await feedback.observe(input);
      await feedback.observe(input);
      expect(actual).toEqual([...ledger.values()]);
    }
    feedback.stop();
  }), { numRuns: dstRunCount(10) });
});

it("coalesces observers and fences late completions after stop under scheduled provider and delivery races", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.integer({ min: 1, max: 5 }), async (scheduler, stop, size) => {
    const feedback = new ForgeFeedback();
    const ids = Array.from({ length: size }, (_, i) => i + 1);
    const reads: string[] = [];
    const requests: AbortSignal[] = [];
    const starts: number[] = [];
    let stopped = false;
    let late = false;
    const input: Input = {
      ...target,
      call: (name, _args, signal) => {
        late ||= stopped;
        reads.push(name);
        requests.push(signal);
        return scheduler.schedule(Promise.resolve({ ...empty, comments: ids.map(id => row(id)) }), name);
      },
      deliver: item => {
        late ||= stopped;
        starts.push(item.commentId);
        return scheduler.schedule(Promise.resolve(), "deliver");
      },
    };
    const first = feedback.observe(input);
    const other = scheduler.schedule(Promise.resolve(), "reobserve").then(() => {
      clock.jump(-minute);
      return feedback.observe(input);
    });
    const shutdown = scheduler.schedule(Promise.resolve(), "stop").then(() => {
      if (stop) {
        stopped = true;
        feedback.stop();
      }
    });
    let done = false;
    const result = Promise.all([first, other, shutdown]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    await result;
    expect(late).toBe(false);
    expect(reads[0]).toBe(comments);
    expect(new Set(reads).size).toBe(reads.length);
    expect(requests.every(signal => signal.aborted === stop)).toBe(true);
    const expected = ids.reverse().slice(0, 2);
    expect(starts).toEqual(stop ? expected.slice(0, starts.length) : expected);
    feedback.stop();
    clock.set(since);
  }), { numRuns: dstRunCount(20) });
});

it.each(["github", "gitlab"] as const)("finishes %s paginated scans at cold rotation cadence", async provider => {
  const seen = new Set<number>();
  for (let pass = 0; pass < 14; pass++) {
    for (let number = 1; number <= 256; number++) {
      await observer.observe({
        ...target, key: String(number), number, repository: { ...repository, provider },
        call: async (name, args) => {
          if (name === threads && !args.after) return { threads: [], next: { after: "two" } };
          if (name !== comments) return empty;
          // More than one delivery batch. Re-reading the first page
          // must not starve the oldest comment after eviction.
          return args.page === 1 ? { comments: [row(number), row(number + 256)], nextPage: 2 }
            : { comments: [row(number + 512)] };
        },
        deliver: async item => { seen.add(item.commentId); },
      });
    }
    clock.advance(5 * minute);
  }
  expect(seen.size).toBe(256 * 3);
});

it("starts GitLab discussion coverage after the notes response even in the same poll", async () => {
  let posted = false;
  const poll = () => observer.observe({
    ...target, repository: { ...repository, provider: "gitlab" }, deliver,
    call: async name => {
      if (name === threads) return { threads: posted ? [{ comments: [inline(7)] }] : [] };
      await Promise.resolve();
      posted = true;
      return { comments: [row(7)] };
    },
  });
  await poll();
  clock.advance(5 * minute);
  await poll();
  expect(delivered.map(item => item.kind)).toEqual(["inline"]);
});

it("withholds an unmatched GitLab note if a resolved discussion is truncated", async () => {
  await observer.observe({
    ...target, repository: { ...repository, provider: "gitlab" }, deliver,
    call: async name => name === comments ? { comments: [row(21)] } : {
      threads: [{ isResolved: true, commentCount: 21, comments: Array.from({ length: 20 }, (_, i) => inline(i + 1)) }],
    },
  });
  expect(delivered).toEqual([]);
});

it("delivers standalone notes beside late replies in a resolved GitLab discussion", async () => {
  await observer.observe({
    ...target, repository: { ...repository, provider: "gitlab" }, deliver,
    call: async name => name === comments ? { comments: [row(21), row(22)] } : {
      threads: [{ isResolved: true, commentCount: 21, additionalCommentIds: [21],
        comments: Array.from({ length: 20 }, (_, i) => inline(i + 1)) }],
    },
  });
  expect(delivered.map(item => item.commentId)).toEqual([22]);
});
