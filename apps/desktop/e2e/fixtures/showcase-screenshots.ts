// Invented showcase data for the README / pwragent.ai Star Map and Agents
// captures in `readme-screenshots.inspect.spec.ts`.
//
// Everything here is made up: the Riley Chen persona, the repositories, the
// machines, the pull requests and the transcript. Nothing runs a real agent.
// The local threads are a replay fixture written at launch, because their
// directories have to be real Git checkouts (the launchpad and the terminal
// both read them) and those live under a fixed home root, so no temp path
// or operator path can reach the frame.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { GatewayThreadSeed } from "./federation-gateway";

const fixturesDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Fixed home root for the showcase captures. The terminal prints its cwd's
 * last component and Git prints repository paths in errors; a fixed root
 * keeps both identical on every run and every Mac.
 */
export const SHOWCASE_HOME_ROOT = "/tmp/pwragent-showcase-home";

export const SHOWCASE_PERSONA = {
  displayName: "Riley Chen",
  username: "rileychen",
  localMachine: "riley-macbook",
  remoteMachine: "riley-workstation",
} as const;

/** Repositories checked out on the local (captured) machine. */
export const SHOWCASE_LOCAL_REPOS = [
  "storefront",
  "billing-service",
  "mobile-app",
  "infra",
] as const;

export type ShowcaseLocalRepo = (typeof SHOWCASE_LOCAL_REPOS)[number];

/**
 * The Codex catalog the replayed Codex reports. A real Codex app server
 * reports its own model list; this is the list a current one returns.
 */
export const SHOWCASE_CODEX_MODELS: BackendModelOption[] = [
  {
    id: "gpt-6.2-astra",
    label: "GPT-6.2-Astra",
    current: true,
    supportsReasoning: true,
    supportsFast: true,
    supportsSteering: true,
  },
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2-Sol",
    supportsReasoning: true,
    supportsFast: true,
    supportsSteering: true,
  },
  {
    id: "gpt-6.1-terra",
    label: "GPT-6.1-Terra",
    supportsReasoning: true,
    supportsFast: true,
    supportsSteering: true,
  },
  {
    id: "gpt-6-luna",
    label: "GPT-6-Luna",
    supportsReasoning: true,
    supportsFast: true,
    supportsSteering: true,
  },
];

/** The Claude catalog the fake Claude Code CLI reports on initialize. */
const SHOWCASE_CLAUDE_MODELS = [
  { value: "claude-opus-5-5", displayName: "Opus 5.5", description: "Most capable" },
  { value: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "Everyday work" },
  { value: "claude-haiku-5-5", displayName: "Haiku 5.5", description: "Fastest" },
];

export function resetShowcaseHomeRoot(): string {
  rmSync(SHOWCASE_HOME_ROOT, { recursive: true, force: true });
  mkdirSync(SHOWCASE_HOME_ROOT, { recursive: true });
  return SHOWCASE_HOME_ROOT;
}

export function showcaseRepoPath(homeRoot: string, repo: string): string {
  return path.join(homeRoot, "code", repo);
}

export function git(cwd: string, args: string[], date?: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: SHOWCASE_HOME_ROOT,
      // Ignore the capturing operator's Git config: signing, hooks, and
      // their identity must not reach the fixture history.
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: SHOWCASE_PERSONA.displayName,
      GIT_AUTHOR_EMAIL: "riley.chen@example.invalid",
      GIT_COMMITTER_NAME: SHOWCASE_PERSONA.displayName,
      GIT_COMMITTER_EMAIL: "riley.chen@example.invalid",
      ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
    },
  });
}

type RepoFile = { file: string; body: string };

const REPO_FILES: Record<ShowcaseLocalRepo, RepoFile[]> = {
  storefront: [
    { file: "package.json", body: '{\n  "name": "storefront",\n  "private": true\n}\n' },
    { file: "README.md", body: "# storefront\n\nCustomer-facing web store.\n" },
    { file: "src/cart/cart.ts", body: "export const cart = [];\n" },
    { file: "src/checkout/payments.ts", body: "export const payments = {};\n" },
    { file: "e2e/cart.spec.ts", body: "// cart flow\n" },
  ],
  "billing-service": [
    { file: "go.mod", body: "module example.invalid/billing\n\ngo 1.26\n" },
    { file: "README.md", body: "# billing-service\n" },
    { file: "internal/invoice/invoice.go", body: "package invoice\n" },
  ],
  "mobile-app": [
    { file: "package.json", body: '{\n  "name": "mobile-app",\n  "private": true\n}\n' },
    { file: "README.md", body: "# mobile-app\n" },
    { file: "src/screens/OrderHistory.tsx", body: "export {};\n" },
  ],
  infra: [
    { file: "README.md", body: "# infra\n" },
    { file: "terraform/staging/main.tf", body: "# staging\n" },
  ],
};

// Portfolio captures only: storefront file bodies long enough for the
// Changes view to show a diff worth reading. The README captures keep the
// one-line bodies above, so their frames do not move.
const PORTFOLIO_CART_SPEC_BASE = [
  'import { expect, test } from "@playwright/test";',
  'import { addToCart, openCheckout } from "./helpers/cart";',
  "",
  'test("cart shows the order total at checkout", async ({ page }) => {',
  '  await page.goto("/products/trail-mug");',
  "  await addToCart(page, { quantity: 2 });",
  "  await openCheckout(page);",
  "",
  "  await page.waitForTimeout(500);",
  '  await expect(page.getByTestId("order-total")).toHaveText("$36.00");',
  "});",
  "",
].join("\n");

const PORTFOLIO_CART_SPEC_FIXED = [
  'import { expect, test } from "@playwright/test";',
  'import { addToCart, openCheckout } from "./helpers/cart";',
  'import { waitForPaymentFrame } from "./helpers/payments";',
  "",
  'test("cart shows the order total at checkout", async ({ page }) => {',
  '  await page.goto("/products/trail-mug");',
  "  await addToCart(page, { quantity: 2 });",
  "  await openCheckout(page);",
  "",
  "  // The payment iframe mounts after the total renders and lays the",
  "  // summary out again. Wait for its ready event instead of sleeping.",
  "  await waitForPaymentFrame(page);",
  '  await expect(page.getByTestId("order-total")).toHaveText("$36.00");',
  "});",
  "",
].join("\n");

const PORTFOLIO_CART_BASE = [
  "export type CartLine = { sku: string; quantity: number; unitPriceCents: number };",
  "",
  "export const cart: CartLine[] = [];",
  "",
  "export function cartTotalCents(lines: CartLine[] = cart): number {",
  "  return lines.reduce((sum, line) => sum + line.quantity * line.unitPriceCents, 0);",
  "}",
  "",
].join("\n");

const PORTFOLIO_CART_FIXED = [
  "export type CartLine = { sku: string; quantity: number; unitPriceCents: number };",
  "",
  "export const cart: CartLine[] = [];",
  "",
  "export function cartTotalCents(lines: CartLine[] = cart): number {",
  "  return lines.reduce((sum, line) => sum + line.quantity * line.unitPriceCents, 0);",
  "}",
  "",
  "/** Resolves once the cart summary has rendered its totals. */",
  "export const cartReady = new Promise<void>((resolve) => {",
  '  window.addEventListener("cart:ready", () => resolve(), { once: true });',
  "});",
  "",
].join("\n");

function portfolioBaseFile(repo: ShowcaseLocalRepo, entry: RepoFile): RepoFile {
  if (repo !== "storefront") return entry;
  if (entry.file === "e2e/cart.spec.ts") return { ...entry, body: PORTFOLIO_CART_SPEC_BASE };
  if (entry.file === "src/cart/cart.ts") return { ...entry, body: PORTFOLIO_CART_BASE };
  return entry;
}

function writeRepoFile(repoPath: string, entry: RepoFile): void {
  const target = path.join(repoPath, entry.file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, entry.body, "utf8");
}

/**
 * Real Git checkouts for the local repositories, each with a short history
 * and a bare `origin`. `storefront` sits on a feature branch with commits it
 * has not pushed, so its thread lands in the Star Map's Unpushed category.
 */
export function createShowcaseRepos(
  homeRoot: string,
  options?: { portfolio?: boolean },
): Record<ShowcaseLocalRepo, string> {
  const portfolio = options?.portfolio === true;
  const paths = {} as Record<ShowcaseLocalRepo, string>;
  for (const repo of SHOWCASE_LOCAL_REPOS) {
    const repoPath = showcaseRepoPath(homeRoot, repo);
    const remotePath = path.join(homeRoot, "remotes", `${repo}.git`);
    mkdirSync(repoPath, { recursive: true });
    mkdirSync(remotePath, { recursive: true });
    git(remotePath, ["init", "--bare", "--initial-branch=main", "--quiet"]);
    git(repoPath, ["init", "--initial-branch=main", "--quiet"]);
    git(repoPath, ["remote", "add", "origin", remotePath]);
    const files = REPO_FILES[repo];
    files.forEach((entry, index) => {
      writeRepoFile(repoPath, portfolio ? portfolioBaseFile(repo, entry) : entry);
      git(repoPath, ["add", "--", entry.file]);
      git(
        repoPath,
        ["commit", "--quiet", "-m", index === 0 ? "Initial commit" : `Add ${entry.file}`],
        `2026-11-${String(10 + index).padStart(2, "0")}T15:00:00Z`,
      );
    });
    git(repoPath, ["push", "--quiet", "-u", "origin", "main"]);
    paths[repo] = repoPath;
  }

  const storefront = paths.storefront;
  git(storefront, ["checkout", "--quiet", "-b", "fix/cart-e2e"]);
  writeRepoFile(storefront, {
    file: "e2e/cart.spec.ts",
    body: portfolio
      ? PORTFOLIO_CART_SPEC_FIXED
      : "// cart flow\n// wait for the payment iframe before asserting totals\n",
  });
  git(storefront, ["add", "--", "e2e/cart.spec.ts"]);
  git(storefront, ["commit", "--quiet", "-m", "Wait for the payment iframe in the cart spec"], "2026-11-27T16:10:00Z");
  writeRepoFile(storefront, {
    file: "src/cart/cart.ts",
    body: portfolio
      ? PORTFOLIO_CART_FIXED
      : "export const cart = [];\nexport const cartReady = true;\n",
  });
  git(storefront, ["add", "--", "src/cart/cart.ts"]);
  git(storefront, ["commit", "--quiet", "-m", "Expose cart readiness for the E2E harness"], "2026-11-27T16:24:00Z");
  return paths;
}

/**
 * Shell start-up files under the fixture HOME. The prompt shows only the
 * current directory's name: no user, host, or path.
 */
export function writeShowcaseShellProfile(homeRoot: string): void {
  writeFileSync(
    path.join(homeRoot, ".zshrc"),
    [
      "unsetopt PROMPT_SP",
      "PROMPT='%F{208}%1~%f %F{244}$%f '",
      "RPROMPT=''",
      "export GIT_PAGER=cat PAGER=cat",
      "export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1",
      "export LSCOLORS=ExGxFxdxCxegedabagacad",
      "alias ls='ls -G'",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(path.join(homeRoot, ".bashrc"), "PS1='\\W $ '\n", "utf8");
}

export function writeShowcaseConfig(params: {
  homeRoot: string;
  instanceLabel: string;
  extraToml?: string;
}): string {
  const configPath = path.join(
    params.homeRoot,
    ".pwragent/profiles/default/config.toml",
  );
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(
    configPath,
    [
      "[federation]",
      `instance_label = ${JSON.stringify(params.instanceLabel)}`,
      "",
      params.extraToml ?? "",
    ].join("\n"),
    "utf8",
  );
  return configPath;
}

/**
 * A fake signed-in Claude Code CLI on PATH, so the Claude provider is
 * available and reports a current catalog without a network or account.
 * It is the test-owned wire fixture the Claude E2E uses, with the version
 * and model list swapped for showcase values.
 */
export function writeShowcaseClaudeCli(homeRoot: string): { binDir: string; configDir: string } {
  const binDir = path.join(homeRoot, ".showcase-bin");
  const cliDir = path.join(binDir, "node_modules/@anthropic-ai/claude-code");
  mkdirSync(cliDir, { recursive: true });
  const source = readFileSync(
    path.resolve(fixturesDir, "../../src/main/__tests__/fixtures/claude-owner-cli.cjs"),
    "utf8",
  );
  const modelsLiteral = '[{ value: "fable", displayName: "Fixture Fable", description: "Fixture" }]';
  const versionLiteral = '"999.0.0 (Claude Code)\\n"';
  if (!source.includes(modelsLiteral) || !source.includes(versionLiteral)) {
    throw new Error("claude-owner-cli.cjs changed shape; update writeShowcaseClaudeCli");
  }
  const cli = path.join(cliDir, "cli.js");
  writeFileSync(
    cli,
    source
      .replace(modelsLiteral, JSON.stringify(SHOWCASE_CLAUDE_MODELS))
      .replace(versionLiteral, '"2.3.14 (Claude Code)\\n"'),
    "utf8",
  );
  chmodSync(cli, 0o755);
  symlinkSync(cli, path.join(binDir, "claude"));
  const configDir = path.join(homeRoot, ".claude");
  mkdirSync(configDir, { recursive: true });
  return { binDir, configDir };
}

/**
 * Fake ACP agent CLIs. Each answers its discovery probe (`--version` and the
 * help command the strategy checks) and a minimal ACP session, reporting an
 * invented model list, so the Agents frame does not depend on which agent
 * CLIs the capturing Mac has installed.
 */
const SHOWCASE_ACP_AGENTS: Array<{
  command: string;
  version: string;
  help: string;
  models: Array<{ modelId: string; name: string }>;
}> = [
  {
    command: "agy",
    version: "agy 1.6.2",
    help: "Usage: agy acp [flags]\n",
    models: [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "gemini-4-flash", name: "Gemini 4 Flash" },
    ],
  },
  {
    command: "gemini",
    version: "0.52.0",
    help: "Usage: gemini [options]\n  --acp  Start the agent in ACP mode\n",
    models: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
  },
  {
    command: "grok",
    version: "grok 1.1.4",
    help: "Run the agent over stdio\n",
    models: [{ modelId: "grok-5", name: "Grok 5" }],
  },
  {
    command: "kimi",
    version: "kimi-code 2.3.0",
    help: "Usage: kimi acp [options]\n",
    models: [{ modelId: "kimi-k3", name: "Kimi K3" }],
  },
  {
    command: "qwen",
    version: "0.31.0",
    // Discovery accepts a `qwen` only when its help names Qwen Code.
    help: "Qwen Code\nUsage: qwen [options]\n  --acp  Start the agent in ACP mode\n",
    models: [{ modelId: "qwen4-coder", name: "Qwen4 Coder" }],
  },
];

/**
 * Write the fake ACP agents. Returns the discovery root that later builds
 * confine E2E discovery to (`<root>/.local/bin`) and that bin directory,
 * which also goes first on PATH for builds that discover from PATH.
 */
export function writeShowcaseAcpAgents(homeRoot: string): { root: string; binDir: string } {
  const root = path.join(homeRoot, ".showcase-acp");
  const binDir = path.join(root, ".local", "bin");
  mkdirSync(binDir, { recursive: true });
  for (const agent of SHOWCASE_ACP_AGENTS) {
    const target = path.join(binDir, agent.command);
    writeFileSync(
      target,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write(${JSON.stringify(`${agent.version}\n`)});
  process.exit(0);
}
if (args.includes("--help")) {
  process.stdout.write(${JSON.stringify(agent.help)});
  process.exit(0);
}
const models = ${JSON.stringify({
        availableModels: agent.models,
        currentModelId: agent.models[0]?.modelId,
      })};
const input = require("node:readline").createInterface({ input: process.stdin });
input.on("line", (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request == null || request.id === undefined) return;
  let result = {};
  if (request.method === "initialize") {
    result = { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] };
  } else if (request.method === "session/new") {
    result = { sessionId: "showcase-session", models };
  } else if (request.method === "session/load") {
    result = { models };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});
`,
      "utf8",
    );
    chmodSync(target, 0o755);
  }
  return { root, binDir };
}

const MINUTE = 60_000;

type LocalThreadSeed = {
  id: string;
  title: string;
  repo: ShowcaseLocalRepo;
  ageMinutes: number;
  active?: boolean;
};

export const SHOWCASE_CHAT_THREAD = {
  id: "showcase-cart-e2e",
  title: "Stabilize the flaky cart E2E spec",
} as const;

const LOCAL_THREADS: LocalThreadSeed[] = [
  { id: SHOWCASE_CHAT_THREAD.id, title: SHOWCASE_CHAT_THREAD.title, repo: "storefront", ageMinutes: 4 },
  { id: "showcase-payments-v2", title: "Move checkout to the payments v2 API", repo: "storefront", ageMinutes: 9, active: true },
  { id: "showcase-tenant-limits", title: "Add per-tenant rate limits to the invoice API", repo: "billing-service", ageMinutes: 15, active: true },
  { id: "showcase-offline-orders", title: "Offline mode for the order history screen", repo: "mobile-app", ageMinutes: 38, active: true },
];

function chatTranscript(now: number) {
  const prompt = [
    "PwrAgent scheduled this repair turn because CI failed on an attached pull request.",
    "",
    "- Pull request: #128 Stabilize the flaky cart E2E spec",
    "- Failed check: e2e (cart)",
  ].join("\n");
  const reply = [
    "The [failed job](https://github.com/riley-labs/storefront/actions/runs/4417) timed out in `cart.spec.ts` waiting for the order total. The payment iframe mounts after the total renders, so the assertion raced it.",
    "",
    "I made the spec wait for the iframe's ready event and committed the fix on `fix/cart-e2e`. The spec passed 20 runs in a row locally.",
  ].join("\n");
  return {
    entries: [
      {
        type: "message",
        id: "showcase-message-1",
        role: "user",
        text: "The cart E2E spec keeps failing on the PR. Can you find out why and fix it?",
        createdAt: now - 26 * MINUTE,
      },
      {
        type: "message",
        id: "showcase-message-2",
        role: "assistant",
        text: "It fails about one run in five. I'll watch the PR and fix the spec when CI reports a failure.",
        createdAt: now - 25 * MINUTE,
      },
      {
        type: "message",
        id: "showcase-message-3",
        role: "user",
        text: prompt,
        createdAt: now - 8 * MINUTE,
        origin: {
          kind: "pwragent",
          prAutomation: {
            kind: "auto-fix",
            prKey: "github.com/riley-labs/storefront#128",
            prNumber: 128,
            prTitle: "Stabilize the flaky cart E2E spec",
            failedCheckUrl: "https://github.com/riley-labs/storefront/actions/runs/4417",
            headSha: "4f1c2a9e8b7d6c5f4e3a2b1c0d9e8f7a6b5c4d3e",
            eventKinds: ["ci-failure"],
          },
        },
      },
      {
        type: "message",
        id: "showcase-message-4",
        role: "assistant",
        text: reply,
        createdAt: now - 4 * MINUTE,
      },
      {
        type: "activity",
        id: "showcase-usage",
        summary: "Turn usage: 31,204 uncached in · 412,880 cached · 2,118 out · $0.21 list price",
        createdAt: now - 4 * MINUTE,
        status: "completed",
        details: [],
      },
    ],
    messages: [],
    lastUserMessage: prompt,
    lastAssistantMessage: reply,
    pagination: { supportsPagination: false, hasPreviousPage: false },
  };
}

/**
 * The local machine's replay fixture: Codex threads over the real
 * checkouts, a current Codex catalog, and the chat card's transcript.
 */
export function writeShowcaseReplayFixture(params: {
  homeRoot: string;
  repos: Record<ShowcaseLocalRepo, string>;
  now?: number;
}): string {
  const now = params.now ?? Date.now();
  const fixture = {
    metadata: {
      backend: "codex",
      scenario: "readme-showcase",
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
          // thread/start and turn/start make Codex a provider the new-thread
          // menu offers. Nothing in the captures starts a thread.
          methods: ["thread/list", "thread/read", "skills/list", "thread/start", "turn/start"],
        },
      },
      {
        id: "thread-list-1",
        kind: "response",
        method: "thread/list",
        result: LOCAL_THREADS.map((thread) => ({
          id: thread.id,
          title: thread.title,
          titleSource: "explicit",
          source: "codex",
          executionMode: "auto",
          model: "gpt-6.2-astra",
          reasoningEffort: "xhigh",
          ...(thread.active ? { threadStatus: "active" } : {}),
          linkedDirectories: [
            {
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
        id: "thread-read-1",
        kind: "response",
        method: "thread/read",
        result: chatTranscript(now),
      },
    ],
  };
  const fixturePath = path.join(params.homeRoot, ".showcase-replay.fixture.json");
  writeFileSync(fixturePath, JSON.stringify(fixture, null, 2), "utf8");
  return fixturePath;
}

function pr(params: {
  repo: string;
  number: number;
  title: string;
  state: PrSummary["state"];
}): PrSummary {
  return {
    provider: "github",
    number: params.number,
    org: "riley-labs",
    repo: params.repo,
    title: params.title,
    url: `https://github.com/riley-labs/${params.repo}/pull/${params.number}`,
    state: params.state,
  };
}

function remoteDir(repo: string) {
  return {
    id: `/home/riley/code/${repo}`,
    kind: "local" as const,
    label: repo,
    path: `/home/riley/code/${repo}`,
  };
}

/** Threads owned by the remote machine, with the state that ranks them. */
export function showcaseRemoteThreads(now = Date.now()): GatewayThreadSeed[] {
  const seeds: Array<{
    id: string;
    title: string;
    repo: string;
    ageMinutes: number;
    active?: boolean;
    pinnedRank?: string;
    navigation?: GatewayThreadSeed["navigation"];
  }> = [
    { id: "ws-indexer-profile", title: "Profile the search indexer on large catalogs", repo: "search-indexer", ageMinutes: 6, active: true, pinnedRank: "a0" },
    { id: "ws-indexer-shards", title: "Rebalance index shards after the merge", repo: "search-indexer", ageMinutes: 44,
      navigation: { prs: [pr({ repo: "search-indexer", number: 311, title: "Rebalance index shards", state: "pending" })] } },
    { id: "ws-thumb-cache", title: "Cache thumbnails at the edge", repo: "media-worker", ageMinutes: 22,
      navigation: {
        needsInput: true,
        agent: {
          name: "Release Captain",
          instructionLineCount: 18,
          instructionsTooLong: false,
          updatedAt: now - 3 * 24 * 60 * MINUTE,
        },
      } },
    { id: "ws-nightly-bisect", title: "Bisect the nightly build regression", repo: "infra", ageMinutes: 31,
      navigation: {
        prs: [pr({ repo: "infra", number: 87, title: "Pin the toolchain for nightly builds", state: "failing" })],
        gitWorkingState: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 2 },
      } },
  ];
  return seeds.map((seed) => ({
    id: seed.id,
    title: seed.title,
    updatedAt: now - seed.ageMinutes * MINUTE,
    ...(seed.active ? { threadStatus: "active" as const } : {}),
    ...(seed.pinnedRank ? { pinnedRank: seed.pinnedRank } : {}),
    linkedDirectories: [remoteDir(seed.repo)],
    ...(seed.navigation ? { navigation: seed.navigation } : {}),
  }));
}

export function showcaseRemoteDirectories() {
  const repos = ["search-indexer", "media-worker", "infra"];
  return repos.map((repo) => ({
    key: `riley-workstation:${repo}`,
    label: repo,
    path: `/home/riley/code/${repo}`,
  }));
}

/** The stand-in shell session typed into the chat card's terminal. */
export const SHOWCASE_TERMINAL_COMMANDS = [
  "git log --oneline -4",
  "git status -sb",
  "ls",
] as const;

