import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgeReferenceKey,
  forgeReferenceWebUrl,
  parseForgeReferenceUrl,
  type ForgeReferenceIdentity,
  type ForgeStackSummary,
  type TranscriptForgeReferenceStatuses,
} from "@pwragent/shared/contracts/forge-references";
import { ForgeNumberKinds } from "../pr-status/forge-number-kinds";
import {
  buildGithubNumberKindQuery,
  createForgeReferenceFetchers,
  githubIssueState,
  readGithubNumberKindAnswer,
  readGithubStackAnswer,
  readGitlabIssueAnswer,
} from "../pr-status/forge-reference-fetchers";
import { ForgeReadError } from "../pr-status/forge-tool-contract";
import {
  OPEN_STACK_REFRESH_MS,
  REFRESH_BATCH_WINDOW_MS,
  TranscriptForgeReferences,
  type ForgeReferenceFetchers,
  type GithubNumberAnswer,
} from "../pr-status/transcript-forge-references";

/*
 * Rules for issue and stack chips' status, checked against random sequences
 * of windows subscribing, hiding, unsubscribing and time passing:
 *
 * 1. One read per number at a time, however many windows and chips show it.
 * 2. A number nobody shows is never read.
 * 3. A number that has an answer refreshes only while some window shows it,
 *    and no sooner than its state's interval, less the batching window that
 *    lets refreshes share a query (a failed read retries sooner).
 * 4. An answer reaches only windows subscribed to that number.
 * 5. Every number a window shows gets an answer once its read succeeds.
 * 6. A number learned to be a PR costs no further read.
 */

type Kind = "open_issue" | "closed_issue" | "pull_request" | "open_stack" | "merged_stack" | "missing" | "flaky";
const NUMBERS = [11, 12, 13, 14, 15, 16, 17];

function identity(number: number): ForgeReferenceIdentity {
  return { forge: "github", host: "github.com", owner: "example", repo: "project", number };
}

function stack(number: number, open: boolean): ForgeStackSummary {
  return {
    ...identity(number), kind: "stack", url: forgeReferenceWebUrl(identity(number), "stack"), open, trunk: "main",
    layers: [{ number: number + 100, state: "merged", url: "https://github.com/example/project/pull/1" }, { number: number + 101, state: open ? "open" : "merged", url: "https://github.com/example/project/pull/2" }],
  };
}

/** `latencyMs` models a read queued behind forge admission (cooldowns, slots, a 32-deep queue). */
function fakeForge(kinds: ReadonlyMap<number, Kind>, latencyMs = 0) {
  const settle = async () => {
    await (latencyMs ? new Promise((resolve) => setTimeout(resolve, latencyMs)) : Promise.resolve());
  };
  const inFlight = new Set<number>();
  const reads: Array<{ number: number; at: number; ok: boolean }> = [];
  /** When each read began; rule 2 is about starting a read. */
  const starts: number[] = [];
  const violations: string[] = [];
  let flakyCalls = 0;
  const start = (number: number) => {
    if (inFlight.has(number)) violations.push(`two reads of ${number} at once`);
    inFlight.add(number);
    starts.push(number);
  };
  const fetchers: ForgeReferenceFetchers = {
    isAllowed: () => true,
    async resolveGithubNumbers(_repository, numbers) {
      for (const number of numbers) start(number);
      await settle();
      const answers = new Map<number, GithubNumberAnswer>();
      for (const number of numbers) {
        inFlight.delete(number);
        const kind = kinds.get(number)!;
        if (kind === "flaky" && flakyCalls++ % 2 === 0) {
          reads.push({ number, at: Date.now(), ok: false });
          continue;
        }
        // A stack's kind query is not its answer; the stack read is.
        const stackCandidate = kind === "open_stack" || kind === "merged_stack";
        reads.push({ number, at: Date.now(), ok: !stackCandidate });
        if (kind === "open_issue" || kind === "closed_issue" || kind === "flaky") {
          answers.set(number, { kind: "issue", issue: { ...identity(number), kind: "issue", url: forgeReferenceWebUrl(identity(number), "issue"), state: kind === "closed_issue" ? "completed" : "open" } });
        } else if (kind === "pull_request") {
          answers.set(number, { kind: "pull_request" });
        } else if (kind === "missing") {
          answers.set(number, { kind: "missing" });
        } else {
          answers.set(number, { kind: "absent" });
        }
      }
      return answers;
    },
    async readGithubStack(reference) {
      start(reference.number);
      await settle();
      inFlight.delete(reference.number);
      reads.push({ number: reference.number, at: Date.now(), ok: true });
      const kind = kinds.get(reference.number);
      return kind === "open_stack" ? stack(reference.number, true) : kind === "merged_stack" ? stack(reference.number, false) : "missing";
    },
    async readGitlabIssue() {
      return undefined;
    },
  };
  return { fetchers, reads, starts, violations };
}

type Command =
  | { type: "show"; sender: number; number: number; visible: boolean }
  | { type: "drop"; sender: number; number: number }
  | { type: "close"; sender: number }
  | { type: "wait"; ms: number };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ type: fc.constant("show" as const), sender: fc.constantFrom(1, 2), number: fc.constantFrom(...NUMBERS), visible: fc.boolean() }),
  fc.record({ type: fc.constant("drop" as const), sender: fc.constantFrom(1, 2), number: fc.constantFrom(...NUMBERS) }),
  fc.record({ type: fc.constant("close" as const), sender: fc.constantFrom(1, 2) }),
  fc.record({ type: fc.constant("wait" as const), ms: fc.constantFrom(60, 1_000, 20_000, 60_000, 150_000, 6 * 60_000, 31 * 60_000) }),
);

const kindArb = fc.tuple(...NUMBERS.map(() => fc.constantFrom<Kind>("open_issue", "closed_issue", "pull_request", "open_stack", "merged_stack", "missing", "flaky")));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("transcript forge references", () => {
  it("keeps the read, refresh and delivery rules under any window activity", async () => {
    await fc.assert(fc.asyncProperty(kindArb, fc.constantFrom(0, 30_000, 200_000), fc.array(commandArb, { minLength: 1, maxLength: 30 }), async (kindList, latencyMs, commands) => {
      vi.setSystemTime(1_000_000);
      const kinds = new Map(NUMBERS.map((number, index) => [number, kindList[index]!]));
      const forge = fakeForge(kinds, latencyMs);
      const numberKinds = new ForgeNumberKinds(() => Date.now());
      const service = new TranscriptForgeReferences({ fetchers: forge.fetchers, kinds: () => numberKinds });
      // The model: who shows what, and whether visibly.
      const shown = new Map<number, Map<number, boolean>>();
      const delivered: Array<{ sender: number; number: number }> = [];
      const publish = (sender: number) => (statuses: TranscriptForgeReferenceStatuses) => {
        for (const { reference } of statuses.statuses) {
          delivered.push({ sender, number: reference.number });
          if (!shown.get(sender)?.has(reference.number)) forge.violations.push(`window ${sender} got ${reference.number} it does not show`);
        }
      };
      const url = (number: number) => `https://github.com/example/project/issues/${number}`;
      const subscribed = (number: number) => [...shown.values()].some((numbers) => numbers.has(number));
      const visible = (number: number) => [...shown.values()].some((numbers) => numbers.get(number) === true);
      const readsBefore = new Map<number, number>();

      for (const command of commands) {
        if (command.type === "show") {
          const numbers = shown.get(command.sender) ?? new Map<number, boolean>();
          numbers.set(command.number, command.visible);
          shown.set(command.sender, numbers);
          service.set(command.sender, { removedUrls: [], updates: [{ url: url(command.number), visible: command.visible }] }, publish(command.sender));
        } else if (command.type === "drop") {
          shown.get(command.sender)?.delete(command.number);
          service.set(command.sender, { removedUrls: [url(command.number)], updates: [] }, publish(command.sender));
        } else if (command.type === "close") {
          shown.delete(command.sender);
          service.clearSender(command.sender);
        } else {
          for (const number of NUMBERS) readsBefore.set(number, forge.starts.filter((start) => start === number).length);
          await vi.advanceTimersByTimeAsync(command.ms);
          for (const number of NUMBERS) {
            const added = forge.starts.filter((start) => start === number).length - (readsBefore.get(number) ?? 0);
            // Rule 2.
            if (added > 0 && !subscribed(number)) forge.violations.push(`read ${number} that no window shows`);
          }
        }
      }
      // A stack takes two reads in a row: the kind query, then the stack.
      await vi.advanceTimersByTimeAsync(2 * latencyMs + 100);

      // Rule 1 and 4 were recorded as they happened.
      expect(forge.violations).toEqual([]);
      // Rule 3: after a read that answered, the next read waits a refresh interval.
      for (const number of NUMBERS) {
        const reads = forge.reads.filter((read) => read.number === number);
        for (let index = 1; index < reads.length; index += 1) {
          if (!reads[index - 1]!.ok) continue;
          expect(reads[index]!.at - reads[index - 1]!.at).toBeGreaterThanOrEqual(OPEN_STACK_REFRESH_MS - REFRESH_BATCH_WINDOW_MS);
        }
        // Rule 6. A missing number may be allocated later, so it expires.
        if (kinds.get(number) === "pull_request") {
          expect(reads.filter((read) => read.ok).length).toBeLessThanOrEqual(1);
        }
      }
      // Rule 5: a number a window still shows has its answer once read.
      for (const number of NUMBERS) {
        if (!visible(number) || !forge.reads.some((read) => read.number === number && read.ok)) continue;
        if (kinds.get(number) === "flaky") continue;
        expect(service.peek(forgeReferenceKey(identity(number)))).toBeDefined();
      }
      service.clear();
    }), { numRuns: Number(process.env.MBT_RUNS ?? 30) });
  });

  // Shrunk from the model: a read queued behind forge admission outlived the
  // number's last chip, the grace period evicted its entry, and showing the
  // number again started a second read beside the first.
  it("never starts a second read of a number whose first read outlived its last chip", async () => {
    const forge = fakeForge(new Map([[11, "open_issue"]]), 200_000);
    const service = new TranscriptForgeReferences({ fetchers: forge.fetchers, kinds: () => new ForgeNumberKinds() });
    const issue = "https://github.com/example/project/issues/11";
    service.set(1, { removedUrls: [], updates: [{ url: issue, visible: true }] }, vi.fn());
    await vi.advanceTimersByTimeAsync(100);
    service.set(1, { removedUrls: [issue], updates: [] }, vi.fn());
    await vi.advanceTimersByTimeAsync(150_000);
    const publish = vi.fn();
    service.set(1, { removedUrls: [], updates: [{ url: issue, visible: true }] }, publish);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(forge.violations).toEqual([]);
    expect(forge.reads).toHaveLength(1);
    expect(publish).toHaveBeenCalledWith({ statuses: [expect.objectContaining({ key: "github.com/example/project#11" })] });
    service.clear();
  });

  // Shrunk from the model: one slow read held a service-wide lock, so a
  // number shown meanwhile, even in another repository, waited for it.
  it("answers a number shown while another number's read is slow", async () => {
    const forge = fakeForge(new Map([[11, "open_issue"], [12, "open_issue"]]), 200_000);
    const service = new TranscriptForgeReferences({ fetchers: forge.fetchers, kinds: () => new ForgeNumberKinds() });
    service.set(1, { removedUrls: [], updates: [{ url: "https://github.com/example/project/issues/11", visible: true }] }, vi.fn());
    await vi.advanceTimersByTimeAsync(10_000);
    const publish = vi.fn();
    service.set(2, { removedUrls: [], updates: [{ url: "https://github.com/example/project/issues/12", visible: true }] }, publish);
    await vi.advanceTimersByTimeAsync(200_100);
    expect(publish).toHaveBeenCalledWith({ statuses: [expect.objectContaining({ key: "github.com/example/project#12" })] });
    service.clear();
  });

  // Shrunk from the model: the window closed during a stack's kind query,
  // and the stack read still went out for a number nobody showed.
  it("reads no stack for a number every window stopped showing", async () => {
    const forge = fakeForge(new Map([[14, "merged_stack"]]), 30_000);
    const service = new TranscriptForgeReferences({ fetchers: forge.fetchers, kinds: () => new ForgeNumberKinds() });
    service.set(1, { removedUrls: [], updates: [{ url: "https://github.com/example/project/stack/14", visible: false }] }, vi.fn());
    await vi.advanceTimersByTimeAsync(20_000);
    service.clearSender(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(forge.starts).toEqual([14]);
    service.clear();
  });

  // Scaling audit: numbers first seen at different moments each refreshed
  // with a request of their own, so a long thread's visible issue links cost
  // one request per number per interval (50 links: 300 requests in 30
  // minutes). Refreshes now align and share one query per repository.
  it("shares refresh queries between issue links seen at different times", async () => {
    let requests = 0;
    const answer = (number: number): GithubNumberAnswer => ({ kind: "issue", issue: { ...identity(number), kind: "issue", url: forgeReferenceWebUrl(identity(number), "issue"), state: "open" } });
    const service = new TranscriptForgeReferences({
      kinds: () => new ForgeNumberKinds(),
      fetchers: {
        isAllowed: () => true,
        async resolveGithubNumbers(_repository, numbers) {
          requests += 1;
          return new Map(numbers.map((number) => [number, answer(number)]));
        },
        readGithubStack: async () => undefined,
        readGitlabIssue: async () => undefined,
      },
    });
    for (let number = 1; number <= 50; number += 1) {
      service.set(1, { removedUrls: [], updates: [{ url: `https://github.com/example/project/issues/${number}`, visible: true }] }, () => {});
      await vi.advanceTimersByTimeAsync(2_000);
    }
    requests = 0;
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(requests).toBeLessThanOrEqual(30);
    service.clear();
  });

  it("sends one message per window for a batch of answers", async () => {
    const forge = fakeForge(new Map(NUMBERS.map((number) => [number, "open_issue" as const])));
    const service = new TranscriptForgeReferences({ fetchers: forge.fetchers, kinds: () => new ForgeNumberKinds() });
    const publish = vi.fn();
    service.set(1, { removedUrls: [], updates: NUMBERS.map((number) => ({ url: `https://github.com/example/project/issues/${number}`, visible: true })) }, publish);
    await vi.advanceTimersByTimeAsync(100);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]![0].statuses).toHaveLength(NUMBERS.length);
    service.clear();
  });

  // Review: with no gh login or the forge switched off, every read failed and
  // the chip loaded forever where the author's plain link used to be.
  it("falls back to the authored link after repeated failures, and recovers", async () => {
    let up = false;
    const kinds = new ForgeNumberKinds();
    const service = new TranscriptForgeReferences({
      kinds: () => kinds,
      fetchers: {
        isAllowed: () => true,
        resolveGithubNumbers: async (_repository, numbers) => up
          ? new Map(numbers.map((number) => [number, { kind: "issue", issue: { ...identity(number), kind: "issue", url: forgeReferenceWebUrl(identity(number), "issue"), state: "open" } } as GithubNumberAnswer]))
          : undefined,
        readGithubStack: async () => undefined,
        readGitlabIssue: async () => undefined,
      },
    });
    const publish = vi.fn();
    service.set(1, { removedUrls: [], updates: [{ url: "https://github.com/example/project/issues/11", visible: true }] }, publish);
    await vi.advanceTimersByTimeAsync(100 + 15_000 + 30_000 + 1_000);
    expect(publish).toHaveBeenLastCalledWith({ statuses: [expect.objectContaining({ reference: expect.objectContaining({ kind: "missing" }) })] });
    expect(kinds.read(identity(11))).toBeUndefined();
    up = true;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(publish).toHaveBeenLastCalledWith({ statuses: [expect.objectContaining({ reference: expect.objectContaining({ kind: "issue" }) })] });
    service.clear();
  });

  it("shares one read between two windows showing the same number", async () => {
    const forge = fakeForge(new Map([[11, "open_issue"]]));
    const service = new TranscriptForgeReferences({ fetchers: forge.fetchers, kinds: () => new ForgeNumberKinds() });
    const first = vi.fn();
    const second = vi.fn();
    service.set(1, { removedUrls: [], updates: [{ url: "https://github.com/example/project/issues/11", visible: true }] }, first);
    service.set(2, { removedUrls: [], updates: [{ url: "https://github.com/EXAMPLE/project/pull/11#discussion", visible: true }] }, second);
    await vi.advanceTimersByTimeAsync(100);
    expect(forge.reads).toHaveLength(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    service.clear();
  });

  it("reads a stack only after GitHub says the number is neither an issue nor a PR", async () => {
    const forge = fakeForge(new Map([[14, "open_stack"]]));
    const kinds = new ForgeNumberKinds();
    const learned = vi.fn();
    const service = new TranscriptForgeReferences({ fetchers: forge.fetchers, kinds: () => kinds, onKindsLearned: learned });
    const publish = vi.fn();
    service.set(1, { removedUrls: [], updates: [{ url: "https://github.com/example/project/issues/14", visible: true }] }, publish);
    await vi.advanceTimersByTimeAsync(100);
    expect(publish).toHaveBeenLastCalledWith({ statuses: [expect.objectContaining({ reference: expect.objectContaining({ kind: "stack", url: "https://github.com/example/project/stack/14" }) })] });
    expect(kinds.read(identity(14))).toBe("stack");
    expect(learned).toHaveBeenCalled();
    service.clear();
  });

  it("keeps a result for a window that scrolls back within the grace period", async () => {
    const forge = fakeForge(new Map([[12, "closed_issue"]]));
    const service = new TranscriptForgeReferences({ fetchers: forge.fetchers, kinds: () => new ForgeNumberKinds() });
    const issue = "https://github.com/example/project/issues/12";
    service.set(1, { removedUrls: [], updates: [{ url: issue, visible: true }] }, vi.fn());
    await vi.advanceTimersByTimeAsync(100);
    service.set(1, { removedUrls: [issue], updates: [] }, vi.fn());
    await vi.advanceTimersByTimeAsync(60_000);
    const snapshot = service.set(1, { removedUrls: [], updates: [{ url: issue, visible: true }] }, vi.fn());
    await vi.advanceTimersByTimeAsync(100);
    expect(snapshot.statuses).toHaveLength(1);
    expect(forge.reads).toHaveLength(1);
    service.clear();
  });
});

describe("forge reference URLs", () => {
  const identityArb = fc.record({
    forge: fc.constantFrom<"github" | "gitlab">("github", "gitlab"),
    owner: fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,8}$/),
    group: fc.option(fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,6}$/), { nil: undefined }),
    repo: fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,8}$/),
    number: fc.integer({ min: 1, max: 1_000_000 }),
  }).map(({ forge, owner, group, repo, number }): ForgeReferenceIdentity => ({
    forge,
    host: forge === "github" ? "github.com" : "gitlab.com",
    owner: forge === "gitlab" && group ? `${owner}/${group}` : owner,
    repo,
    number,
  }));

  it("parses every canonical page back to the same number and key", () => {
    fc.assert(fc.property(identityArb, fc.constantFrom<"issue" | "stack" | "pull_request">("issue", "stack", "pull_request"), (reference, kind) => {
      const url = forgeReferenceWebUrl(reference, kind);
      const parsed = parseForgeReferenceUrl(url);
      if (reference.forge === "gitlab" && kind !== "issue") {
        // GitLab merge requests are PR links; it has no numbered stacks.
        expect(parsed?.pathKind ?? "pull_request").not.toBe("stack");
        return;
      }
      expect(parsed).toMatchObject({ forge: reference.forge, owner: reference.owner, repo: reference.repo, number: reference.number });
      expect(forgeReferenceKey(parsed!)).toBe(forgeReferenceKey(reference));
    }));
  });

  it.each([
    "http://github.com/example/project/issues/1",
    "https://user:token@github.com/example/project/issues/1",
    "https://github.com:8443/example/project/issues/1",
    "https://github.example.com/example/project/issues/1",
    "https://gitlab.example.com/group/project/-/issues/1",
    "https://gitlab.com/group/project/issues/1",
    "https://github.com/example/project/issues/0",
    "https://github.com/example/project/discussions/1",
    "https://github.com/example/project/issues/new",
  ])("leaves %s a plain link", (url) => {
    expect(parseForgeReferenceUrl(url)).toBeUndefined();
  });
});

describe("forge reference fetchers", () => {
  it("puts owner, name and numbers in variables, never in the query text", () => {
    const { query, variables, aliases } = buildGithubNumberKindQuery([7, 8]);
    expect(query).not.toMatch(/\b[78]\b/);
    expect(variables).toEqual({ v0: 7, v1: 8 });
    expect(aliases).toEqual(["n0", "n1"]);
  });

  it.each([
    ["OPEN", null, "open"],
    ["CLOSED", "COMPLETED", "completed"],
    ["CLOSED", null, "completed"],
    ["CLOSED", "NOT_PLANNED", "not_planned"],
    ["CLOSED", "DUPLICATE", "not_planned"],
  ] as const)("maps GitHub %s/%s to %s", (state, reason, expected) => {
    expect(githubIssueState(state, reason)).toBe(expected);
  });

  it("reads issues, PRs and stack candidates from one answer", () => {
    const answers = readGithubNumberKindAnswer({ host: "github.com", owner: "o", repo: "r" }, [1, 2, 3], {
      data: { repository: {
        n0: { __typename: "Issue", number: 1, title: " Sign packages ", state: "CLOSED", stateReason: "NOT_PLANNED", createdAt: "2026-12-01T00:00:00Z", labels: { nodes: [{ name: "linux" }] } },
        n1: { __typename: "PullRequest", number: 2 },
        n2: null,
      } },
    });
    expect(answers?.get(1)).toMatchObject({ kind: "issue", issue: { title: "Sign packages", state: "not_planned", labels: ["linux"], url: "https://github.com/o/r/issues/1" } });
    expect(answers?.get(2)).toEqual({ kind: "pull_request" });
    expect(answers?.get(3)).toEqual({ kind: "absent" });
  });

  it("reads a stack's layers bottom first, and refuses a partial one", () => {
    const reference = identity(4487);
    const stackAnswer = readGithubStackAnswer(reference, {
      open: true,
      base: { ref: "main" },
      pull_requests: [
        { number: 4368, state: "closed", merged_at: "2026-12-01T00:00:00Z", title: "base", html_url: "https://github.com/example/project/pull/4368" },
        { number: 4371, state: "open", draft: true, html_url: "https://evil.example/pull/4371" },
      ],
    });
    expect(stackAnswer).toMatchObject({ kind: "stack", open: true, trunk: "main", url: "https://github.com/example/project/stack/4487" });
    expect(stackAnswer?.layers.map((layer) => [layer.number, layer.state, layer.url])).toEqual([
      [4368, "merged", "https://github.com/example/project/pull/4368"],
      [4371, "open", "https://github.com/example/project/pull/4371"],
    ]);
    expect(readGithubStackAnswer(reference, { pull_requests: [{ state: "open" }] })).toBeUndefined();
  });

  it("reads a GitLab issue only when the answer is that issue", () => {
    const reference: ForgeReferenceIdentity = { forge: "gitlab", host: "gitlab.com", owner: "g/sub", repo: "p", number: 14 };
    expect(readGitlabIssueAnswer(reference, { iid: 14, title: "Mirror", state: "closed" })).toMatchObject({ state: "closed", url: "https://gitlab.com/g/sub/p/-/issues/14" });
    expect(readGitlabIssueAnswer(reference, { iid: 15, state: "opened" })).toBeUndefined();
  });

  it("treats not found as missing and other failures as no answer", async () => {
    const requestGithub = vi.fn<(...args: unknown[]) => Promise<unknown>>();
    const fetchers = createForgeReferenceFetchers({ requestGithub, readGitlab: vi.fn(), isAllowed: () => true });
    requestGithub.mockRejectedValueOnce(new ForgeReadError("not_found", "Not Found"));
    expect(await fetchers.readGithubStack(identity(9))).toBe("missing");
    requestGithub.mockRejectedValueOnce(new ForgeReadError("rate_limited", "budget"));
    expect(await fetchers.readGithubStack(identity(9))).toBeUndefined();
    requestGithub.mockRejectedValueOnce(new ForgeReadError("rejected", "GitHub GraphQL refused the request: Could not resolve to a Repository with the name 'o/r'."));
    expect((await fetchers.resolveGithubNumbers({ host: "github.com", owner: "o", repo: "r" }, [1]))?.get(1)).toEqual({ kind: "missing" });
  });
});
