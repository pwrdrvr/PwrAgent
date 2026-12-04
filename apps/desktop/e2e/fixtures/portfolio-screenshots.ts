// Invented data for the print-portfolio captures in
// `portfolio-screenshots.inspect.spec.ts`. It extends the README showcase
// (`showcase-screenshots.ts`): the same Riley Chen persona, repositories and
// fixed home root, plus worktrees, a task plan, real diffs, a code review and
// pull request state. Nothing runs a real agent and nothing reads the
// capturing machine.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SqliteThreadReviewStorage } from "@pwragent/sqlite-storage/thread-review-storage-sqlite";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { SqliteOverlayStore } from "../../src/main/state/overlay-store-sqlite";
import { StateDb } from "../../src/main/state/state-db";
import { ThreadReviewService } from "../../src/main/thread-reviews/thread-review-service";
import { stateDbPathForHomeRoot } from "./readme-state-seeding";
import {
  git,
  SHOWCASE_CHAT_THREAD,
  SHOWCASE_CODEX_MODELS,
  type ShowcaseLocalRepo,
} from "./showcase-screenshots";

const MINUTE = 60_000;

export const PORTFOLIO_REVIEW_THREAD = {
  id: "showcase-payments-v2",
  title: "Move checkout to the payments v2 API",
} as const;

export type PortfolioWorktrees = {
  paymentsV2: string;
  tenantLimits: string;
};

/**
 * Real Git worktrees beside the showcase checkouts, so the Directories lens
 * has worktree threads and the review thread has a branch of its own.
 */
export function createPortfolioWorktrees(
  homeRoot: string,
  repos: Record<ShowcaseLocalRepo, string>,
): PortfolioWorktrees {
  const root = path.join(homeRoot, "code", "worktrees");
  mkdirSync(root, { recursive: true });
  const paymentsV2 = path.join(root, "storefront-payments-v2");
  const tenantLimits = path.join(root, "billing-tenant-limits");
  git(repos.storefront, ["worktree", "add", "--quiet", "-b", "feat/payments-v2", paymentsV2, "main"]);
  writeFileSync(
    path.join(paymentsV2, "src/checkout/payments.ts"),
    [
      'import { PaymentsV2Client } from "./payments-v2-client";',
      "",
      "export const payments = new PaymentsV2Client({ retries: 3 });",
      "",
    ].join("\n"),
    "utf8",
  );
  git(paymentsV2, ["add", "--", "src/checkout/payments.ts"]);
  git(paymentsV2, ["commit", "--quiet", "-m", "Move checkout onto the payments v2 client"], "2026-11-27T15:40:00Z");
  git(repos["billing-service"], ["worktree", "add", "--quiet", "-b", "feat/tenant-rate-limits", tenantLimits, "main"]);
  return { paymentsV2, tenantLimits };
}

type ThreadSeed = {
  id: string;
  title: string;
  repo: ShowcaseLocalRepo;
  ageMinutes: number;
  active?: boolean;
  worktreePath?: string;
  model?: string;
};

function threadSeeds(worktrees: PortfolioWorktrees, reviewThreadActive: boolean): ThreadSeed[] {
  return [
    { id: SHOWCASE_CHAT_THREAD.id, title: SHOWCASE_CHAT_THREAD.title, repo: "storefront", ageMinutes: 4 },
    {
      id: PORTFOLIO_REVIEW_THREAD.id,
      title: PORTFOLIO_REVIEW_THREAD.title,
      repo: "storefront",
      ageMinutes: 9,
      active: reviewThreadActive,
      worktreePath: worktrees.paymentsV2,
    },
    { id: "showcase-gallery-lazy", title: "Lazy-load the product gallery images", repo: "storefront", ageMinutes: 126 },
    {
      id: "showcase-tenant-limits",
      title: "Add per-tenant rate limits to the invoice API",
      repo: "billing-service",
      ageMinutes: 15,
      active: true,
      worktreePath: worktrees.tenantLimits,
    },
    { id: "showcase-invoice-export", title: "Paginate the invoice export endpoint", repo: "billing-service", ageMinutes: 52 },
    { id: "showcase-offline-orders", title: "Offline mode for the order history screen", repo: "mobile-app", ageMinutes: 38, active: true },
    { id: "showcase-deep-link", title: "Fix the push notification deep link on Android", repo: "mobile-app", ageMinutes: 95 },
    { id: "showcase-staging-pg", title: "Upgrade staging to Postgres 18", repo: "infra", ageMinutes: 70 },
  ];
}

/** A commit's diff for one file, in the shape a transcript edit carries. */
function commitFileDiff(repoPath: string, commit: string, file: string) {
  const raw = git(repoPath, ["show", "--format=", "--unified=3", commit, "--", file]);
  const start = raw.indexOf("--- ");
  const diff = start === -1 ? raw : raw.slice(start);
  const lines = diff.split("\n");
  return {
    kind: "update" as const,
    additions: lines.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length,
    removals: lines.filter((line) => line.startsWith("-") && !line.startsWith("---")).length,
    diff,
  };
}

function turn(id: string, durationMs: number) {
  return { id, status: "completed" as const, durationMs };
}

/** The open thread of the main-window capture: plan, commands, edits, reply. */
function planTranscript(now: number, storefront: string) {
  const reply = [
    "The spec timed out in `cart.spec.ts` waiting for the order total. The payment iframe mounts after the total renders, so the assertion raced it.",
    "",
    "I replaced the fixed sleep with a wait for the iframe's ready event and committed the fix on `fix/cart-e2e`. The spec passed 20 runs in a row locally. I'm watching CI on #128 next.",
  ].join("\n");
  const specDiff = commitFileDiff(storefront, "HEAD~1", "e2e/cart.spec.ts");
  const cartDiff = commitFileDiff(storefront, "HEAD", "src/cart/cart.ts");
  return {
    entries: [
      {
        type: "message",
        id: "portfolio-message-1",
        role: "user",
        text: "The cart E2E spec keeps failing on the PR. Can you find out why and fix it?",
        createdAt: now - 26 * MINUTE,
      },
      {
        type: "plan",
        id: "portfolio-plan-1",
        createdAt: now - 25 * MINUTE,
        steps: [
          { step: "Reproduce the cart spec failure locally with --repeat-each", status: "completed" },
          { step: "Trace why the order total assertion times out", status: "completed" },
          { step: "Wait for the payment iframe's ready event instead of sleeping", status: "completed" },
          { step: "Run the spec 20 times and confirm it stays green", status: "completed" },
          { step: "Push the fix and watch CI on #128", status: "in_progress" },
        ],
      },
      {
        type: "message",
        id: "portfolio-message-2",
        role: "assistant",
        text: "It fails about one run in five. I'll reproduce it locally first, then fix the spec.",
        createdAt: now - 25 * MINUTE,
      },
      {
        type: "activity",
        id: "portfolio-command-1",
        summary: "pnpm exec playwright test e2e/cart.spec.ts --repeat-each 5 (38.2s)",
        createdAt: now - 22 * MINUTE,
        details: [
          {
            id: "portfolio-command-1-detail",
            kind: "command",
            label: "pnpm exec playwright test e2e/cart.spec.ts --repeat-each 5 (38.2s)",
            status: "completed",
            command: {
              displayCommand: "pnpm exec playwright test e2e/cart.spec.ts --repeat-each 5",
              rawCommand: "/bin/zsh -lc 'pnpm exec playwright test e2e/cart.spec.ts --repeat-each 5'",
              output: [
                "Running 5 tests using 1 worker",
                "",
                "  1) e2e/cart.spec.ts:4:1 › cart shows the order total at checkout",
                "     Error: Timed out 5000ms waiting for expect(locator).toHaveText(expected)",
                "",
                "  1 failed",
                "  4 passed (38.2s)",
                "",
              ].join("\n"),
              exitCode: 1,
              durationMs: 38_200,
            },
          },
        ],
        turn: turn("portfolio-turn-1", 61_000),
      },
      {
        type: "activity",
        id: "portfolio-edit-1",
        summary: "Edited 2 files",
        createdAt: now - 14 * MINUTE,
        details: [
          {
            id: "portfolio-edit-1-spec",
            kind: "write",
            label: "Update cart.spec.ts",
            path: path.join(storefront, "e2e/cart.spec.ts"),
            fileDiff: specDiff,
          },
          {
            id: "portfolio-edit-1-cart",
            kind: "write",
            label: "Update cart.ts",
            path: path.join(storefront, "src/cart/cart.ts"),
            fileDiff: cartDiff,
          },
        ],
        turn: turn("portfolio-turn-1", 61_000),
      },
      {
        type: "activity",
        id: "portfolio-command-2",
        summary: "pnpm exec playwright test e2e/cart.spec.ts --repeat-each 20 (2m 31s)",
        createdAt: now - 9 * MINUTE,
        details: [
          {
            id: "portfolio-command-2-detail",
            kind: "command",
            label: "pnpm exec playwright test e2e/cart.spec.ts --repeat-each 20 (2m 31s)",
            status: "completed",
            command: {
              displayCommand: "pnpm exec playwright test e2e/cart.spec.ts --repeat-each 20",
              rawCommand: "/bin/zsh -lc 'pnpm exec playwright test e2e/cart.spec.ts --repeat-each 20'",
              output: "Running 20 tests using 1 worker\n\n  20 passed (2.5m)\n",
              exitCode: 0,
              durationMs: 151_000,
            },
          },
        ],
        turn: turn("portfolio-turn-1", 61_000),
      },
      {
        type: "message",
        id: "portfolio-message-3",
        role: "assistant",
        phase: "final",
        text: reply,
        createdAt: now - 4 * MINUTE,
      },
      {
        type: "activity",
        id: "portfolio-usage",
        summary: "Turn usage: 31,204 uncached in · 412,880 cached · 2,118 out · $0.21 list price",
        createdAt: now - 4 * MINUTE,
        status: "completed",
        details: [
          {
            id: "portfolio-usage-detail",
            kind: "read",
            label: "Cost: $0.21 list price for GPT-6.2-Astra Standard",
            status: "completed",
          },
        ],
        turn: { turnId: "portfolio-turn-1" },
        // The priced row the Pricing panel totals. The three costs add up to
        // the summary line's $0.21.
        usageLine: {
          backend: "codex",
          cachedInputCostMicros: 103_220,
          cachedInputTokens: 412_880,
          completedAt: now - 4 * MINUTE,
          createdAt: now - 25 * MINUTE,
          currency: "USD",
          fastMode: false,
          inputTokens: 444_084,
          model: "gpt-6.2-astra",
          outputCostMicros: 31_770,
          outputTokens: 2_118,
          priceStatus: "priced",
          provider: "openai",
          pricingCatalogId: "openai-api",
          pricingCatalogVersion: "2026-11-20",
          pricingRateId: "openai:2026-11-20:gpt-6.2-astra:standard",
          reasoningEffort: "xhigh",
          reasoningOutputTokens: 640,
          scope: "turn",
          serviceTier: "standard",
          settingsConfidence: "exact",
          settingsSource: "turn-context",
          source: "hydration",
          sourceItemId: "portfolio-usage",
          status: "finalized",
          threadId: SHOWCASE_CHAT_THREAD.id,
          totalCostMicros: 213_000,
          totalTokens: 446_202,
          turnId: "portfolio-turn-1",
          uncachedInputCostMicros: 78_010,
          uncachedInputTokens: 31_204,
          usageLineId: "portfolio-usage-line",
          usageTurnId: `openai:codex:${SHOWCASE_CHAT_THREAD.id}:portfolio-turn-1`,
        },
      },
    ],
    messages: [],
    lastUserMessage: "The cart E2E spec keeps failing on the PR. Can you find out why and fix it?",
    lastAssistantMessage: reply,
    threadStatus: "idle",
    pagination: { supportsPagination: false, hasPreviousPage: false },
  };
}

export const PORTFOLIO_REVIEW_FINDINGS = [
  {
    title: "Send an idempotency key when a charge is retried",
    body: "`chargeOrder` retries a timed-out request without an idempotency key. A charge that succeeded on the server but timed out on the client is charged again. Derive the key from the order ID and attempt group, and send it on every attempt.",
    priority: 0,
    confidence: 0.96,
    file: "src/checkout/payments.ts",
    lines: [48, 57],
  },
  {
    title: "Verify the webhook signature before marking the order paid",
    body: "The handler updates the order to `paid` and only then checks `X-Payments-Signature`. A forged `payment.succeeded` event marks an unpaid order as paid before the request is rejected. Verify the signature first and return 401 without touching the order.",
    priority: 1,
    confidence: 0.93,
    file: "src/checkout/webhooks.ts",
    lines: [22, 31],
  },
  {
    title: "Do not assume two minor units for every currency",
    body: "`toMinorUnits` multiplies by 100. JPY has no minor unit and KWD has three, so those totals are sent to the v2 API off by a factor of 100 or 10. Use the currency's exponent from the v2 currency table.",
    priority: 2,
    confidence: 0.88,
    file: "src/checkout/money.ts",
    lines: [12, 15],
  },
  {
    title: "Remove the leftover v1 client import from the cart summary",
    body: "The cart summary still imports `PaymentsV1Client` for a type only. The import keeps the v1 bundle in the checkout chunk. Import the shared `PaymentMethod` type instead.",
    priority: 3,
    confidence: 0.81,
    file: "src/cart/summary.ts",
    lines: [3, 3],
  },
] as const;

/** The review thread's transcript: a request, then a finished code review. */
function reviewTranscript(now: number, worktree: string) {
  const explanation = "The move to the payments v2 client is mostly complete, but two paths can charge or credit an order incorrectly. Fix those before this merges.";
  return {
    entries: [
      {
        type: "message",
        id: "portfolio-review-message-1",
        role: "user",
        text: "Checkout is on the payments v2 client now. Review the branch against main before I ask the team to look at #131.",
        createdAt: now - 21 * MINUTE,
      },
      {
        type: "message",
        id: "portfolio-review-message-2",
        role: "assistant",
        text: "`feat/payments-v2` is rebased onto `origin/main` and pushed. Starting a review of the branch against `main`.",
        createdAt: now - 20 * MINUTE,
      },
      {
        type: "review",
        id: "portfolio-review-entered",
        displayText: "Review changes against main",
        review: "changes against 'main'",
        createdAt: now - 20 * MINUTE,
      },
      {
        type: "review",
        id: "portfolio-review",
        review: explanation,
        createdAt: now - 12 * MINUTE,
        output: {
          overall_correctness: "patch is incorrect",
          overall_explanation: explanation,
          overall_confidence_score: 0.92,
          findings: PORTFOLIO_REVIEW_FINDINGS.map((finding) => ({
            title: finding.title,
            body: finding.body,
            priority: finding.priority,
            confidence_score: finding.confidence,
            code_location: {
              absolute_file_path: path.join(worktree, finding.file),
              line_range: { start: finding.lines[0], end: finding.lines[1] },
            },
          })),
        },
        turn: { id: "portfolio-review-turn", status: "completed" },
      },
    ],
    messages: [],
    threadStatus: "idle",
    pagination: { supportsPagination: false, hasPreviousPage: false },
  };
}

/**
 * The portfolio replay fixture: eight Codex threads over the real checkouts
 * and worktrees, the plan transcript for the cart thread and the review
 * transcript for the payments thread. The captures open no other thread.
 */
export function writePortfolioReplayFixture(params: {
  homeRoot: string;
  repos: Record<ShowcaseLocalRepo, string>;
  worktrees: PortfolioWorktrees;
  /** The review capture shows a finished review, so its thread is idle there. */
  reviewThreadActive: boolean;
  now?: number;
}): string {
  const now = params.now ?? Date.now();
  const fixture = {
    metadata: {
      backend: "codex",
      scenario: "portfolio-showcase",
      threadId: SHOWCASE_CHAT_THREAD.id,
      models: SHOWCASE_CODEX_MODELS,
    },
    steps: [
      {
        id: "initialize-1",
        kind: "response",
        method: "initialize",
        result: {
          serverInfo: { name: "Replay Codex", version: "1.0.0" },
          methods: ["thread/list", "thread/read", "skills/list", "thread/start", "turn/start"],
        },
      },
      {
        id: "thread-list-1",
        kind: "response",
        method: "thread/list",
        result: threadSeeds(params.worktrees, params.reviewThreadActive).map((thread) => ({
          id: thread.id,
          title: thread.title,
          titleSource: "explicit",
          source: "codex",
          executionMode: "auto",
          model: thread.model ?? "gpt-6.2-astra",
          reasoningEffort: "xhigh",
          ...(thread.active ? { threadStatus: "active" } : {}),
          linkedDirectories: [
            thread.worktreePath
              ? {
                id: `showcase-worktree-${thread.id}`,
                kind: "worktree",
                label: thread.repo,
                path: params.repos[thread.repo],
                worktreePath: thread.worktreePath,
              }
              : {
                id: `showcase-dir-${thread.repo}`,
                kind: "local",
                label: thread.repo,
                path: params.repos[thread.repo],
              },
          ],
          inbox: { inInbox: true, reason: "new-thread" },
          createdAt: now - (thread.ageMinutes + 30) * MINUTE,
          updatedAt: now - thread.ageMinutes * MINUTE,
        })),
      },
      {
        id: "thread-read-review",
        kind: "response",
        method: "thread/read",
        threadId: PORTFOLIO_REVIEW_THREAD.id,
        result: reviewTranscript(now, params.worktrees.paymentsV2),
      },
      {
        id: "thread-read-1",
        kind: "response",
        method: "thread/read",
        // Keyed like the review read: the replay validator refuses a block
        // that mixes keyed and unkeyed reads.
        threadId: SHOWCASE_CHAT_THREAD.id,
        result: planTranscript(now, params.repos.storefront),
      },
      { id: "skills-1", kind: "response", method: "skills/list", result: { data: [] } },
    ],
  };
  const fixturePath = path.join(params.homeRoot, ".showcase-replay.fixture.json");
  writeFileSync(fixturePath, JSON.stringify(fixture, null, 2), "utf8");
  return fixturePath;
}

function portfolioPr(params: {
  number: number;
  title: string;
  branch: string;
  state: PrSummary["state"];
  additions: number;
  deletions: number;
  changedFiles: number;
  commitCount: number;
  headSha: string;
}): PrSummary {
  return {
    provider: "github.com",
    number: params.number,
    org: "riley-labs",
    repo: "storefront",
    title: params.title,
    url: `https://github.com/riley-labs/storefront/pull/${params.number}`,
    headRefName: params.branch,
    baseRefName: "main",
    headSha: params.headSha,
    state: params.state,
    checkState: params.state === "failing" ? "failing" : params.state === "passing" ? "passing" : "pending",
    lifecycleState: "open",
    reviewState: "ready_for_review",
    mergeState: "mergeable",
    additions: params.additions,
    deletions: params.deletions,
    changedFiles: params.changedFiles,
    commitCount: params.commitCount,
  } as PrSummary;
}

/**
 * Pull request state for the two captured threads, with Auto-fix on, and a
 * review tracking boundary older than the fixture's review so the review is
 * tracked as open work. Run it as a `preLaunchHook`.
 */
export async function seedPortfolioState(homeRoot: string, now = Date.now()): Promise<void> {
  const stateDb = StateDb.open(stateDbPathForHomeRoot(homeRoot), { profileName: "default" });
  try {
    const overlay = new SqliteOverlayStore(stateDb);
    const cart = { backend: "codex" as const, threadId: SHOWCASE_CHAT_THREAD.id };
    await overlay.setThreadPullRequests({
      ...cart,
      prs: [portfolioPr({
        number: 128,
        title: "Stabilize the flaky cart E2E spec",
        branch: "fix/cart-e2e",
        state: "pending",
        additions: 9,
        deletions: 1,
        changedFiles: 2,
        commitCount: 2,
        headSha: "4f1c2a9e8b7d6c5f4e3a2b1c0d9e8f7a6b5c4d3e",
      })],
      fetchedAt: now,
    });
    await overlay.setThreadPrAutoDispatchEnabled({ ...cart, enabled: true });
    const review = { backend: "codex" as const, threadId: PORTFOLIO_REVIEW_THREAD.id };
    await overlay.setThreadPullRequests({
      ...review,
      prs: [portfolioPr({
        number: 131,
        title: "Move checkout to the payments v2 API",
        branch: "feat/payments-v2",
        state: "passing",
        additions: 412,
        deletions: 187,
        changedFiles: 14,
        commitCount: 6,
        headSha: "8d2b6f1a9c3e5d7f0a1b2c3d4e5f60718293a4b5",
      })],
      fetchedAt: now,
    });
    await overlay.setThreadPrAutoDispatchEnabled({ ...review, enabled: true });
    new ThreadReviewService(new SqliteThreadReviewStorage(stateDb), undefined, () => now - 60 * MINUTE);
  } finally {
    stateDb.close();
  }
}
