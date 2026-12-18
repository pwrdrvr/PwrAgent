import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  forgeReferenceKey,
  forgeReferenceWebUrl,
  type ForgeReferenceIdentity,
} from "@pwragent/shared/contracts/forge-references";
import { FORGE_MISSING_NUMBER_TTL_MS, getForgeNumberKinds, resetForgeNumberKinds } from "../pr-status/forge-number-kinds";
import { GithubGraphqlPrClient } from "../pr-status/github-graphql-client";
import { PrPollingScheduler, TIER_CADENCE_MS } from "../pr-status/pr-polling-scheduler";
import {
  TranscriptForgeReferences,
  type ForgeReferenceFetchers,
  type GithubNumberAnswer,
} from "../pr-status/transcript-forge-references";
import { TranscriptPrSubscriptions } from "../pr-status/transcript-pr-subscriptions";

/*
 * The promise, across the PR poll, the kind cache and issue/stack reads: a
 * transcript link to a GitHub number settles on what that number is, even
 * when the number is allocated after the link was written. Agents name the
 * next PR or issue before creating it; GitHub answers NOT_FOUND for such a
 * number exactly as it does for an issue or a stack.
 *
 * The fixture wires the owner's real pieces the way DesktopAppServerService
 * does, and plays the renderer: a PR link the owner calls "not a PR" is
 * subscribed as a forge reference, visibly. The forge is a model whose
 * numbers can be allocated as PRs, issues or stacks at any step.
 */

type ForgeKind = "pull_request" | "issue" | "stack";
type Command =
  | { type: "allocate"; number: number; kind: ForgeKind }
  | { type: "wait"; ms: number };
type Scenario = { links: number[]; commands: Command[] };

const NUMBERS = [21, 22, 23, 24];
const repository = { forge: "github" as const, host: "github.com", owner: "example", repo: "project" };
const identity = (number: number): ForgeReferenceIdentity => ({ ...repository, number });
const pullUrl = (number: number) => `https://github.com/example/project/pull/${number}`;

function prNode(number: number) {
  return {
    number, title: `PR ${number}`, url: pullUrl(number), state: "OPEN", isDraft: false,
    commits: { totalCount: 1, nodes: [{ commit: { id: `c${number}`, oid: `o${number}`, statusCheckRollup: null } }] },
  };
}

function fixture() {
  const forge = new Map<number, ForgeKind>();
  const subscriptions = new TranscriptPrSubscriptions();
  const client = new GithubGraphqlPrClient({
    getToken: async () => "token",
    sleep: async () => {},
    request: async (_query, variables) => {
      const data: Record<string, unknown> = {};
      const errors: unknown[] = [];
      for (let index = 0; `p${index}` in variables; index += 1) {
        const number = Number(variables[`p${index}`]);
        if (forge.get(number) === "pull_request") {
          data[`r${index}`] = { pullRequest: prNode(number) };
        } else {
          data[`r${index}`] = { pullRequest: null };
          errors.push({ type: "NOT_FOUND", path: [`r${index}`, "pullRequest"] });
        }
      }
      if (errors.length) throw Object.assign(new Error("partial"), { data, errors });
      return data;
    },
  });
  const fetchers: ForgeReferenceFetchers = {
    isAllowed: () => true,
    async resolveGithubNumbers(_repository, numbers) {
      const answers = new Map<number, GithubNumberAnswer>();
      for (const number of numbers) {
        const kind = forge.get(number);
        answers.set(number, kind === "issue"
          ? { kind: "issue", issue: { ...identity(number), kind: "issue", url: forgeReferenceWebUrl(identity(number), "issue"), state: "open" } }
          : kind === "pull_request" ? { kind: "pull_request" } : { kind: "absent" });
      }
      return answers;
    },
    async readGithubStack(reference) {
      return forge.get(reference.number) === "stack"
        ? { ...reference, kind: "stack", url: forgeReferenceWebUrl(reference, "stack"), open: true, layers: [{ number: 1, state: "open", url: pullUrl(1) }] }
        : "missing";
    },
    async readGitlabIssue() {
      return undefined;
    },
  };
  const references = new TranscriptForgeReferences({
    fetchers,
    onKindsLearned: (identities) => subscriptions.applyKnownKinds(identities.map((learned) => forgeReferenceKey(learned))),
  });
  const subscribeReference = (keys: readonly string[]) => {
    for (const key of keys) {
      const number = Number(key.split("#")[1]);
      references.set(1, { removedUrls: [], updates: [{ url: pullUrl(number), visible: true }] }, () => {});
    }
  };
  const scheduler = new PrPollingScheduler({
    listTargets: () => subscriptions.targets(),
    getFocusedThreadKeys: () => new Set(),
    isWindowVisible: () => true,
    tryTakeToken: () => true,
    fetchPullRequests: async (refs) => await client.fetchPullRequests(refs),
    applyResults: async (prs, fetchedAt) => {
      subscriptions.observe(prs, fetchedAt);
      return [];
    },
    onPollUnavailable: (targets, failed) => {
      if (!failed) subscriptions.applyKnownKinds(targets.map((target) => target.prKey));
    },
    onTargetsHandled: (keys) => subscriptions.markHandled(keys),
  });
  return { forge, subscriptions, references, scheduler, subscribeReference };
}

/** Advance in poll-sized steps so the scheduler and reference timers both run. */
async function wait(scheduler: PrPollingScheduler, ms: number) {
  const step = TIER_CADENCE_MS.focused + 1;
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    await scheduler.tick();
    await vi.advanceTimersByTimeAsync(Math.min(step, ms - elapsed));
  }
}

async function replay({ links, commands }: Scenario) {
  resetForgeNumberKinds();
  const { forge, subscriptions, references, scheduler, subscribeReference } = fixture();
  try {
    const snapshot = subscriptions.set(1, { removedUrls: [], updates: links.map((number) => ({ url: pullUrl(number), visible: true })) },
      (statuses) => subscribeReference(statuses.notPullRequests ?? []));
    subscribeReference(snapshot.notPullRequests ?? []);
    await wait(scheduler, 1);
    for (const command of commands) {
      if (command.type === "allocate") {
        // A number is allocated once and keeps its kind.
        if (!forge.has(command.number)) forge.set(command.number, command.kind);
      } else {
        await wait(scheduler, command.ms);
      }
    }
    // Long enough for every expiry and refresh the design allows.
    await wait(scheduler, FORGE_MISSING_NUMBER_TTL_MS * 2 + 60_000);
    for (const number of links) {
      const key = forgeReferenceKey(identity(number));
      const kind = forge.get(number);
      const settled = {
        number,
        status: subscriptions.getCachedStatus(key) ? "pull_request" : undefined,
        reference: references.peek(key)?.reference.kind,
      };
      if (kind === "pull_request") expect(settled).toMatchObject({ number, status: "pull_request" });
      else if (kind) expect(settled).toMatchObject({ number, status: undefined, reference: kind });
      else expect(settled).toMatchObject({ number, status: undefined, reference: "missing" });
    }
  } finally {
    references.clear();
    subscriptions.clear();
  }
}

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ type: fc.constant("allocate" as const), number: fc.constantFrom(...NUMBERS), kind: fc.constantFrom<ForgeKind>("pull_request", "issue", "stack") }),
  fc.record({ type: fc.constant("wait" as const), ms: fc.constantFrom(60_000, 10 * 60_000, 31 * 60_000) }),
);
const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  links: fc.uniqueArray(fc.constantFrom(...NUMBERS), { minLength: 1, maxLength: NUMBERS.length }),
  commands: fc.array(commandArb, { maxLength: 6 }),
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
  resetForgeNumberKinds();
});

// The next PR's number, linked before the PR exists: NOT_FOUND first, a PR later.
it("chips a PR linked before it was opened once it exists", async () => {
  await replay({ links: [21], commands: [{ type: "wait", ms: 60_000 }, { type: "allocate", number: 21, kind: "pull_request" }] });
});

it("settles a PR link on the number's eventual kind", async () => {
  await fc.assert(fc.asyncProperty(scenarioArb, replay), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("never lets a missing number's expiry outlive a proven issue", () => {
  const kinds = getForgeNumberKinds();
  kinds.record(identity(30), "not_pull_request");
  kinds.record(identity(30), "issue");
  vi.advanceTimersByTime(FORGE_MISSING_NUMBER_TTL_MS * 3);
  expect(kinds.read(identity(30))).toBe("issue");
});

// An unallocated number answers NOT_FOUND like an issue does, so the PR
// poll's "not a PR" must not outlive a missing number's expiry.
it("lets a not-a-PR answer expire like a missing number", () => {
  const kinds = getForgeNumberKinds();
  kinds.record(identity(31), "not_pull_request");
  vi.advanceTimersByTime(FORGE_MISSING_NUMBER_TTL_MS - 1);
  expect(kinds.read(identity(31))).toBe("not_pull_request");
  vi.advanceTimersByTime(1);
  expect(kinds.read(identity(31))).toBeUndefined();
});
