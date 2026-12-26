import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildForgePrToolDefinitions } from "../agent-tools/pwragent-forge-pr-agent-tools";
import { resolveArtifactType, validateForgePrToolArgs } from "../pr-status/forge-pr-tool-contract";
import { FORGE_ARTIFACT_BODY_FILE_MAX_BYTES, pageArtifactBody, readValidatedArtifactBodyFile } from "../pr-status/forge-pr-tool-shared";
import { ForgePrToolService } from "../pr-status/forge-pr-tool-service";
import { computeGithubStackExtensionDelta, parseGhPrArtifactPublishOutput, type GhRunner } from "../pr-status/github-pr-tool-client";
import { forgetGithubForgeStacks, readGithubForgeStack, recordGithubForgeStack } from "../stacks/github-forge-stacks";
import { ctx, harness, json, pull, repo } from "./github-pr-tool-test-fixture";

const nativeStack = (numbers: number[]) => ({
  number: 42, open: true, base: { ref: "main" },
  pull_requests: numbers.map((number, index) => pull(number, {
    head: { ref: `layer-${index}` },
    base: { ref: index ? `layer-${index - 1}` : "main" },
  })),
});

type StackReceipt = "complete" | "empty" | "server_error" | "disconnect";
type StackAttempt = { chain: "pair" | "longer"; receipt: StackReceipt };

async function replayStackRegistration(numbers: number[], attempts: readonly StackAttempt[]) {
  const chains = { pair: numbers.slice(0, 2), longer: numbers };
  // The fixture commits one of these overlapping chains at the forge, before
  // returning any response. A second write that overlaps it is rejected.
  let registered: number[] | undefined;
  const { calls, client } = harness((call) => {
    if (call.method === "GET") {
      if (call.url.endsWith("/stacks/42")) {
        return registered ? json(nativeStack(registered)) : json({ message: "Not Found" }, 404);
      }
      expect(new URL(call.url).searchParams.get("pull_request")).toBe(String(numbers[0]));
      return json(registered ? [nativeStack(registered)] : []);
    }
    expect(call.method).toBe("POST");
    if (call.url.endsWith("/stacks/42/add")) {
      const added = (call.body as { pull_requests: number[] }).pull_requests;
      registered = [...(registered ?? []), ...added];
      if (attempt.receipt === "empty") return new Response(null, { status: 200 });
      if (attempt.receipt === "server_error") return json({ message: "GitHub could not deliver the receipt" }, 500);
      if (attempt.receipt === "disconnect") throw new TypeError("connection closed before response");
      return json(nativeStack(registered), 200);
    }
    expect(call.body).toEqual({ pull_requests: chains[attempt.chain] });
    if (registered) return json({ message: "PRs already stacked" }, 422);
    registered = chains[attempt.chain];
    if (attempt.receipt === "empty") return new Response(null, { status: 201 });
    if (attempt.receipt === "server_error") return json({ message: "GitHub could not deliver the receipt" }, 500);
    if (attempt.receipt === "disconnect") throw new TypeError("connection closed before response");
    return json(nativeStack(registered), 201);
  });
  const definition = buildForgePrToolDefinitions((operation, args) => client.execute(operation, args, ctx()))
    .find((tool) => tool.name === "create_pull_request_stack")!;
  const winner = attempts[0]!;
  let expectedMembers: number[] | undefined = winner.receipt === "disconnect" ? undefined : chains[winner.chain];
  let disconnected = false;
  let attempt: StackAttempt;
  for (const [index, step] of attempts.entries()) {
    attempt = step;
    const before = calls.length;
    const result = await definition.dispatch({ pullRequests: chains[step.chain] }, { backend: "codex", threadId: "t", transport: "codex_dynamic_tool" });
    const context = { index, step, calls: calls.slice(before).map((call) => call.method), result };
    if (disconnected) {
      // The shared transport's cooldown stops all subsequent HTTP calls.
      expect(context).toMatchObject({ calls: [], result: { ok: false, code: "rate_limited" } });
    } else if (index === 0 && winner.receipt === "disconnect") {
      disconnected = true;
      expect(context).toMatchObject({ calls: ["POST"], result: { ok: false, code: "provider_error" } });
    } else if (expectedMembers && chains[step.chain].length > expectedMembers.length) {
      // Extending the existing stack appends the new top layer via POST /stacks/42/add.
      expectedMembers = chains[step.chain];
      if (step.receipt === "disconnect") {
        disconnected = true;
        expect(context).toMatchObject({ calls: ["POST", "GET", "POST"], result: { ok: false, code: "provider_error" } });
      } else {
        const needsAddReadback = step.receipt !== "complete";
        // Both empty 200 (invalid_response) and 500 (provider_error) trigger
        // GET /stacks/42 readback with uncertain creator attribution (created: null).
        const addCreated = needsAddReadback ? null : true;
        expect(context).toMatchObject({
          calls: needsAddReadback ? ["POST", "GET", "POST", "GET"] : ["POST", "GET", "POST"],
          result: {
            ok: true,
            data: {
              created: addCreated,
              action: "added",
              providerRequests: needsAddReadback ? 4 : 3,
              stack: { number: 42, pullRequests: expectedMembers },
            },
          },
        });
      }
    } else if (expectedMembers && chains[step.chain].length < expectedMembers.length) {
      // A shorter request does not match the longer existing stack and preserves the rejection.
      expect(context).toMatchObject({ calls: ["POST", "GET"], result: { ok: false, code: "rejected" } });
    } else {
      const needsReadback = index !== 0 || step.receipt !== "complete";
      const created = index !== 0 ? false : step.receipt === "server_error" ? null : true;
      expect(context).toMatchObject({
        calls: needsReadback ? ["POST", "GET"] : ["POST"],
        result: { ok: true, data: { created, providerRequests: needsReadback ? 2 : 1, stack: { number: 42, pullRequests: chains[step.chain] } } },
      });
    }
  }
  if (!disconnected) expect(registered).toEqual(expectedMembers);
}

describe("GitHub stack registration", () => {
  beforeEach(() => forgetGithubForgeStacks());
  afterEach(() => forgetGithubForgeStacks());
  async function expectNativeRegistration(numbers: number[]) {
    const { calls, client } = harness((call) => call.method === "POST" && call.url.endsWith("/repos/fixture/project/stacks")
      ? json(nativeStack(numbers), 201)
      : json({ message: "Unexpected route" }, 500));
    const service = new ForgePrToolService({
      enabled: () => true, clients: { github: client, gitlab: { execute: vi.fn() } }, defaultMergeMethod: () => "squash",
    });
    const scope = { remotes: [repo], attached: [], directories: [], privateRoots: [] };
    const definition = buildForgePrToolDefinitions(async (operation, args) => {
      const prepared = await service.prepare(operation, args, scope);
      return await service.execute(operation, { ...prepared.args, repository: prepared.repository }, scope);
    }).find((entry) => entry.name === "create_pull_request_stack");
    expect(definition, "A chain of published PRs needs a native GitHub registration tool").toBeDefined();
    const result = await definition!.dispatch({ pullRequests: numbers }, { backend: "codex", threadId: "t", transport: "codex_dynamic_tool" });
    expect(result).toMatchObject({ ok: true, data: { created: true, providerRequests: 1, stack: { number: 42, base: "main", pullRequests: numbers } } });
    expect(calls).toEqual([{ url: "https://api.github.com/repos/fixture/project/stacks", method: "POST", body: { pull_requests: numbers }, accept: "application/vnd.github+json" }]);
  }

  it("registers the terminal layout PR above its fix PR on GitHub", () => expectNativeRegistration([4658, 4665]));

  it("preserves the requested bottom-first order at a fixed provider request count", async () => {
    await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.integer({ min: 1, max: 10000 }), { minLength: 2, maxLength: 16 }), expectNativeRegistration), { numRuns: 5 });
    for (const size of [8, 16, 32]) {
      await expectNativeRegistration(Array.from({ length: size }, (_, index) => size - index));
    }
  });

  it("reads membership after GitHub creates the stack with an empty receipt", () =>
    replayStackRegistration([4658, 4665, 4680], [{ chain: "pair", receipt: "empty" }]));

  it("confirms membership after a server error without claiming which write created it", () =>
    replayStackRegistration([1, 2, 3], [
      { chain: "pair", receipt: "server_error" },
      { chain: "pair", receipt: "complete" },
      { chain: "longer", receipt: "complete" },
    ]));

  it("confirms stack extension via GET /stacks/{n} when POST /stacks/{n}/add returns an empty or 500 receipt", async () => {
    await replayStackRegistration([10, 20, 30], [
      { chain: "pair", receipt: "complete" },
      { chain: "longer", receipt: "empty" },
    ]);
    await replayStackRegistration([10, 20, 30], [
      { chain: "pair", receipt: "complete" },
      { chain: "longer", receipt: "server_error" },
    ]);
  });

  it("matches GitHub membership across failed receipts, repeat calls and overlapping chains", async () => {
    const step = fc.record({
      chain: fc.constantFrom("pair", "longer"),
      receipt: fc.constantFrom("complete", "empty", "server_error", "disconnect"),
    });
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(fc.integer({ min: 1, max: 10000 }), { minLength: 3, maxLength: 3 }),
      fc.array(step, { minLength: 1, maxLength: 8, size: "max" }),
      replayStackRegistration,
    ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  });

  it.each([false, true])("settles racing registrations while the winning receipt is pending (same chain %s)", async (sameChain) => {
    const firstCommitted = Promise.withResolvers<void>();
    const firstReceipt = Promise.withResolvers<Response>();
    const pair = [4658, 4665];
    const { calls, client } = harness((call) => {
      if (call.method === "GET") return json([nativeStack(pair)]);
      if (call.url.endsWith("/stacks/42/add")) {
        const added = (call.body as { pull_requests: number[] }).pull_requests;
        return json(nativeStack([...pair, ...added]), 200);
      }
      if (calls.length > 1) return json({ message: "PRs already stacked" }, 422);
      firstCommitted.resolve();
      return firstReceipt.promise;
    });
    const create = (pullRequests: number[]) => client.execute("create_pull_request_stack", { pullRequests }, ctx());
    const winner = create(pair);
    try {
      await firstCommitted.promise;
      if (sameChain) {
        await expect(create(pair)).resolves.toMatchObject({ created: false, stack: { number: 42, pullRequests: pair } });
      } else {
        await expect(create([...pair, 4680])).resolves.toMatchObject({ created: true, action: "added", stack: { number: 42, pullRequests: [...pair, 4680] } });
      }
    } finally {
      firstReceipt.resolve(new Response(null, { status: 201 }));
    }
    await expect(winner).resolves.toMatchObject({ created: true, stack: { number: 42, pullRequests: pair } });
    // Confirmation of the first registration may read back its original pair.
    // It cannot replace the extension already confirmed by the second tool.
    expect(readGithubForgeStack("github.com:fixture/project", 42)?.layers.map((layer) => layer.number))
      .toEqual(sameChain ? pair : [...pair, 4680]);
    expect(calls.map((call) => call.method)).toEqual(sameChain ? ["POST", "POST", "GET", "GET"] : ["POST", "POST", "GET", "POST", "GET"]);
  });

  it("confirms an already registered chain after GitHub rejects a repeat", async () => {
    const { calls, client } = harness((call) => call.method === "POST"
      ? json({ message: "PRs already stacked" }, 422)
      : json([nativeStack([4658, 4665])]));
    await expect(client.execute("create_pull_request_stack", { pullRequests: [4658, 4665] }, ctx())).resolves.toMatchObject({
      created: false, providerRequests: 2, stack: { number: 42, base: "main", pullRequests: [4658, 4665] },
    });
    expect(calls.map((call) => [call.method, new URL(call.url).search])).toEqual([["POST", ""], ["GET", "?pull_request=4658"]]);
  });

  it("preserves the rejection when GitHub has different members", async () => {
    const { calls, client } = harness((call) => call.method === "POST"
      ? json({ message: "PRs already stacked" }, 422)
      : json([nativeStack([4658, 4665, 4680])]));
    await expect(client.execute("create_pull_request_stack", { pullRequests: [4658, 4665] }, ctx()))
      .rejects.toMatchObject({ code: "rejected", message: expect.stringContaining("PRs already stacked") });
    expect(calls.map((call) => call.method)).toEqual(["POST", "GET"]);
  });

  it("reports GitHub write permission failures after one request", async () => {
    const { calls, client } = harness(() => json({ message: "Resource not accessible by integration" }, 403));
    await expect(client.execute("create_pull_request_stack", { pullRequests: [4658, 4665] }, ctx()))
      .rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("Pull requests write access") });
    expect(calls.map((call) => call.method)).toEqual(["POST"]);
  });

  it("requires GitHub to confirm the ordered members before reporting creation", async () => {
    const reversed = nativeStack([4665, 4658]);
    const { calls, client } = harness((call) => call.method === "POST" ? json(reversed, 201) : json([reversed]));
    await expect(client.execute("create_pull_request_stack", { pullRequests: [4658, 4665] }, ctx()))
      .rejects.toMatchObject({ code: "invalid_response" });
    expect(calls.map((call) => call.method)).toEqual(["POST", "GET"]);
  });

  it("computes stack extension deltas strictly for non-forking top extensions", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.integer({ min: 1, max: 10000 }), { minLength: 2, maxLength: 6 }),
      fc.uniqueArray(fc.integer({ min: 10001, max: 20000 }), { minLength: 1, maxLength: 4 }),
      fc.integer({ min: 1, max: 6 }),
      (existing, additions, suffixLen) => {
        const overlap = Math.min(existing.length, suffixLen);
        const requested = [...existing.slice(existing.length - overlap), ...additions];
        expect(computeGithubStackExtensionDelta(existing, requested)).toEqual(additions);
        // Forking from below the top layer must never produce an extension delta.
        if (existing.length >= 2) {
          expect(computeGithubStackExtensionDelta(existing, [existing[0]!, additions[0]!])).toBeUndefined();
        }
        // Shorter subset of existing must not produce a delta.
        expect(computeGithubStackExtensionDelta(existing, existing.slice(0, existing.length - 1))).toBeUndefined();
        // Duplicate PR numbers in the appended delta must be rejected.
        expect(computeGithubStackExtensionDelta(existing, [existing[existing.length - 1]!, additions[0]!, additions[0]!])).toBeUndefined();
      },
    ), { numRuns: 50 });
  });

  describe("automatic stack registration scaling and resilience", () => {
    const pullWithDefaultBranch = (number: number, headRef: string, baseRef: string, extra: Record<string, unknown> = {}) => pull(number, {
      head: { ref: headRef, sha: "a".repeat(40), repo: { full_name: "fixture/project" } },
      base: { ref: baseRef, sha: "b".repeat(40), repo: { default_branch: "main" } },
      ...extra,
    });

    it("makes zero extra stack requests for standalone PRs targeting the default branch, fork PRs, or already-stacked PRs", async () => {
      let nextPr = 1;
      const prs = new Map<number, ReturnType<typeof pullWithDefaultBranch>>();
      const { calls, client } = harness((call) => {
        if (call.method === "POST" && call.url.endsWith("/pulls")) {
          const body = call.body as { head: string; base: string };
          const number = nextPr++;
          const isFork = body.head.includes(":");
          const created = pullWithDefaultBranch(number, body.head.replace(/^[^:]+:/, ""), body.base, {
            head: {
              ref: body.head.replace(/^[^:]+:/, ""),
              sha: "a".repeat(40),
              repo: { full_name: isFork ? "forker/project" : "fixture/project" },
            },
          });
          prs.set(number, created);
          return json(created, 201);
        }
        const getMatch = call.url.match(/\/pulls\/(\d+)$/);
        if (call.method === "GET" && getMatch) {
          return json(prs.get(Number(getMatch[1]))!);
        }
        if (call.method === "PATCH" && getMatch) {
          return json(prs.get(Number(getMatch[1]))!);
        }
        throw new Error(`Unexpected extra request: ${call.method} ${call.url}`);
      });

      // Scaling check: N = 10 standalone PRs explicitly passing base: "main" make 0 stack lookups.
      for (let i = 0; i < 10; i++) {
        const result = await client.execute("create_pull_request", { title: `feat ${i}`, head: `feat-${i}`, base: "main" }, ctx()) as { providerRequests: number; githubStack?: unknown };
        expect(result.providerRequests).toBe(2);
        expect(result.githubStack).toBeUndefined();
      }
      // Fork PR targeting a non-default branch makes 0 stack lookups.
      const forkResult = await client.execute("create_pull_request", { title: "fork", head: "forker:fix", base: "feat-1" }, ctx()) as { providerRequests: number; githubStack?: unknown };
      expect(forkResult.providerRequests).toBe(2);
      expect(forkResult.githubStack).toBeUndefined();

      // Already-stacked PR updated with base makes 0 stack lookups.
      prs.set(99, pullWithDefaultBranch(99, "layer-2", "layer-1", { stack: { number: 7 } }));
      const updateResult = await client.execute("update_pull_request", { number: 99, base: "layer-1" }, ctx()) as { providerRequests: number; githubStack?: unknown };
      expect(updateResult.providerRequests).toBe(3); // GET current + PATCH + GET updated
      expect(updateResult.githubStack).toBeUndefined();
      expect(calls.some((call) => call.url.includes("/pulls?") || call.url.includes("/stacks"))).toBe(false);
    });

    it("keeps automatic stack registration O(1) per stacked PR (linear total) across stack depths 2..16 even when GET /pulls omits .stack", async () => {
      for (const depth of [2, 4, 8, 16]) {
        forgetGithubForgeStacks();
        let nextPr = 1;
        const prs = new Map<number, ReturnType<typeof pullWithDefaultBranch>>();
        let stackMembers: number[] | undefined;
        let stackLookupRequests = 0;
        const { client } = harness((call) => {
          if (call.method === "POST" && call.url.endsWith("/pulls")) {
            const body = call.body as { head: string; base: string };
            const number = nextPr++;
            const created = pullWithDefaultBranch(number, body.head, body.base);
            prs.set(number, created);
            return json(created, 201);
          }
          const getPrMatch = call.url.match(/\/pulls\/(\d+)$/);
          if (call.method === "GET" && getPrMatch) {
            return json(prs.get(Number(getPrMatch[1]))!);
          }
          if (call.method === "GET" && call.url.includes("/pulls?")) {
            stackLookupRequests++;
            const headParam = new URL(call.url).searchParams.get("head") ?? "";
            const branch = headParam.replace(/^fixture:/, "");
            // Deliberately omit `.stack` from PR list payloads to simulate GitHub list summaries.
            const matches = [...prs.values()].filter((pr) => pr.head.ref === branch);
            return json(matches);
          }
          if (call.method === "POST" && call.url.endsWith("/stacks")) {
            stackLookupRequests++;
            const req = (call.body as { pull_requests: number[] }).pull_requests;
            if (stackMembers) return json({ message: "PRs already stacked" }, 422);
            stackMembers = [...req];
            return json(nativeStack(stackMembers), 201);
          }
          if (call.method === "POST" && call.url.endsWith("/stacks/42/add")) {
            stackLookupRequests++;
            const delta = (call.body as { pull_requests: number[] }).pull_requests;
            stackMembers = [...(stackMembers ?? []), ...delta];
            return json(nativeStack(stackMembers), 200);
          }
          throw new Error(`Unexpected request: ${call.method} ${call.url}`);
        });

        for (let layer = 1; layer <= depth; layer++) {
          const base = layer === 1 ? "main" : `layer-${layer - 1}`;
          const result = await client.execute(
            "create_pull_request",
            { title: `Layer ${layer}`, head: `layer-${layer}`, base },
            ctx(),
          ) as { providerRequests: number; githubStack?: { number: number; pullRequests: number[]; action: string } };
          if (layer === 1) {
            expect(result.providerRequests).toBe(2);
            expect(result.githubStack).toBeUndefined();
          } else {
            // Exactly 2 extra stack requests per stacked PR (GET parent + POST create/add), never O(depth)!
            expect(result.providerRequests).toBe(4);
            expect(result.githubStack).toEqual({
              number: 42,
              base: "main",
              pullRequests: Array.from({ length: layer }, (_, index) => index + 1),
              action: layer === 2 ? "created" : "added",
            });
          }
        }
        // Total stack requests across building a D-layer stack is strictly linear: 2 * (D - 1).
        expect(stackLookupRequests).toBe(2 * (depth - 1));
      }
    });

    it("extends an existing GitHub stack on cold cache when GET /pulls omits .stack, and recovers from stale cached stacks", async () => {
      const prs = new Map<number, ReturnType<typeof pullWithDefaultBranch>>([
        [10, pullWithDefaultBranch(10, "layer-1", "main")],
        [20, pullWithDefaultBranch(20, "layer-2", "layer-1")],
      ]);
      let stackMembers = [10, 20];
      // Seed a stale cached stack #999 for PR #20 to verify graceful fallback on 404.
      recordGithubForgeStack({
        repository: "github.com:fixture/project",
        number: 999,
        trunk: "main",
        layers: [
          { number: 10, branch: "layer-1", open: true, merged: false },
          { number: 20, branch: "layer-2", open: true, merged: false },
        ],
      });
      const { client } = harness((call) => {
        if (call.method === "POST" && call.url.endsWith("/pulls")) {
          const created = pullWithDefaultBranch(30, "layer-3", "layer-2");
          prs.set(30, created);
          return json(created, 201);
        }
        const getPrMatch = call.url.match(/\/pulls\/(\d+)$/);
        if (call.method === "GET" && getPrMatch) return json(prs.get(Number(getPrMatch[1]))!);
        if (call.method === "GET" && call.url.includes("/pulls?")) {
          const branch = (new URL(call.url).searchParams.get("head") ?? "").replace(/^fixture:/, "");
          return json([...prs.values()].filter((pr) => pr.head.ref === branch));
        }
        if (call.method === "POST" && call.url.endsWith("/stacks/999/add")) {
          return json({ message: "Stack not found" }, 404);
        }
        if (call.method === "POST" && call.url.endsWith("/stacks")) {
          return json({ message: "PRs already stacked" }, 422);
        }
        if (call.method === "GET" && call.url.includes("/stacks?pull_request=10")) {
          return json([nativeStack(stackMembers)]);
        }
        if (call.method === "POST" && call.url.endsWith("/stacks/42/add")) {
          const delta = (call.body as { pull_requests: number[] }).pull_requests;
          stackMembers = [...stackMembers, ...delta];
          return json(nativeStack(stackMembers), 200);
        }
        throw new Error(`Unexpected request: ${call.method} ${call.url}`);
      });

      const result = await client.execute(
        "create_pull_request",
        { title: "Layer 3", head: "layer-3", base: "layer-2" },
        ctx(),
      ) as { githubStack?: { number: number; base: string; pullRequests: number[]; action: string }; stackWarning?: string };
      expect(result.stackWarning).toBeUndefined();
      expect(result.githubStack).toEqual({
        number: 42,
        base: "main",
        pullRequests: [10, 20, 30],
        action: "added",
      });
    });
  });

  it("points an uncertain stack write with no checkout to the live GitHub PR", async () => {
    const { calls, client } = harness(() => { throw new TypeError("connection closed before response"); });
    const attached = [{ number: 4665, headRefName: "test/thread-terminal-layout-ci" }];
    await expect(client.execute("create_pull_request_stack", { pullRequests: [4658, 4665] }, ctx({ attached })))
      .rejects.toMatchObject({
        code: "provider_error",
        message: expect.stringContaining("Check the PR on GitHub for the native stack before retrying. https://github.com/fixture/project/pull/4658"),
      });
    expect(calls.map((call) => call.method)).toEqual(["POST"]);
  });

  describe("pull request artifacts properties", () => {
    it("reconstructs any artifact body exactly across pageArtifactBody pages", () => {
      fc.assert(fc.property(
        fc.string({ minLength: 0, maxLength: 500 }),
        fc.integer({ min: 1, max: 120 }),
        (fullBody, maxChars) => {
          let reconstructed = "";
          let startChar = 0;
          let steps = 0;
          while (true) {
            const page = pageArtifactBody(fullBody, { startChar, maxChars });
            expect(page.trust).toBe("untrusted");
            expect(page.totalChars).toBe(fullBody.length);
            expect(page.startChar).toBe(startChar);
            expect(page.endChar - page.startChar).toBeLessThanOrEqual(maxChars);
            reconstructed += page.text;
            steps++;
            expect(steps).toBeLessThanOrEqual(Math.ceil(fullBody.length / maxChars) + 1);
            if (!page.next) {
              expect(page.endChar).toBe(fullBody.length);
              break;
            }
            expect(page.next.startChar).toBe(page.endChar);
            expect(page.next.startChar).toBeGreaterThan(startChar);
            startChar = page.next.startChar;
          }
          expect(reconstructed).toBe(fullBody);
        },
      ), { numRuns: 60 });
    });

    it("parses non-TTY gh pr-artifact publish TSV rows cleanly including empty fields and trailing spaces", () => {
      const tsvField = fc.string({ minLength: 0, maxLength: 40 }).filter((s) => !/[\r\n\t]/.test(s));
      fc.assert(fc.property(
        fc.constantFrom("created" as const, "updated" as const, "skipped" as const, "failed" as const),
        fc.option(fc.integer({ min: 1, max: 999_999 }), { nil: undefined }),
        tsvField,
        tsvField,
        fc.option(tsvField, { nil: undefined }),
        fc.constantFrom("\n", "\r\n"),
        (status, number, name, source, reason, eol) => {
          const line = [status, number === undefined ? "" : String(number), name, source, reason ?? ""].join("\t");
          const parsed = parseGhPrArtifactPublishOutput(`${eol}${line}${eol}`);
          expect(parsed).toEqual({
            status,
            ...(number !== undefined ? { number } : {}),
            name,
            source,
            ...(reason && reason.trim() ? { reason: reason.trim() } : {}),
          });
        },
      ), { numRuns: 60 });
    });

    it("enforces artifact argument invariants and WHATWG URL path confinement for arbitrary artifact names", () => {
      const safeName = fc.string({ minLength: 1, maxLength: 80 })
        .filter((s) => {
          const trimmed = s.trim();
          return trimmed.length > 0
            && trimmed !== "."
            && trimmed !== ".."
            && ![...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
        });
      fc.assert(fc.property(
        safeName,
        fc.constantFrom(undefined, "generic" as const, "embedded_html" as const),
        fc.constantFrom("/tmp/report.md", "/tmp/report.html", "/tmp/report.HTM"),
        fc.boolean(),
        (artifactName, artifactType, bodyFile, withAttachments) => {
          // URL-encoding artifactName never traverses out of /pulls/1/artifacts/<segment>.
          const encoded = encodeURIComponent(artifactName);
          expect(encoded).not.toMatch(/[/?#]/);
          expect(decodeURIComponent(encoded)).toBe(artifactName);
          const resolvedUrl = new URL(`https://api.github.com/repos/fixture/project/pulls/1/artifacts/${encoded}`);
          expect(resolvedUrl.pathname).toBe(`/repos/fixture/project/pulls/1/artifacts/${encoded}`);

          // Mutual exclusion of body and bodyFile always fails before network/CLI execution.
          expect(() => validateForgePrToolArgs("publish_pull_request_artifact", {
            number: 1, artifactName, body: "hi", bodyFile,
          })).toThrow(/exactly one of body or bodyFile/);
          expect(() => validateForgePrToolArgs("publish_pull_request_artifact", {
            number: 1, artifactName,
          })).toThrow(/exactly one of body or bodyFile/);

          // embedded_html (explicit or inferred from .html/.htm) always refuses attachments.
          const resolved = resolveArtifactType(artifactType, bodyFile);
          const args = {
            number: 1,
            artifactName,
            ...(artifactType ? { artifactType } : {}),
            bodyFile,
            ...(withAttachments ? { attachments: [{ path: "/tmp/shot.png" }] } : {}),
          };
          if (resolved === "embedded_html" && withAttachments) {
            expect(() => validateForgePrToolArgs("publish_pull_request_artifact", args)).toThrow(/embedded_html/);
          } else {
            expect(() => validateForgePrToolArgs("publish_pull_request_artifact", args)).not.toThrow();
          }

          // delete_pull_request_artifact requires exactly one of artifactNumber or artifactName.
          expect(() => validateForgePrToolArgs("delete_pull_request_artifact", {
            number: 1, artifactNumber: 7, artifactName,
          })).toThrow(/exactly one of artifactNumber or artifactName/);
          expect(() => validateForgePrToolArgs("delete_pull_request_artifact", { number: 1 }))
            .toThrow(/exactly one of artifactNumber or artifactName/);
        },
      ), { numRuns: 60 });
    });

    it("rejects dot-segment artifactName URL traversal and numeric delete artifactName counterexamples", () => {
      for (const badName of [".", "..", " . ", " .. "]) {
        expect(() => validateForgePrToolArgs("publish_pull_request_artifact", {
          number: 1, artifactName: badName, body: "hi",
        })).toThrow(/artifactName/);
        expect(() => validateForgePrToolArgs("delete_pull_request_artifact", {
          number: 1, artifactName: badName,
        })).toThrow(/artifactName/);
      }
      for (const numericName of ["1", "42", " 99 "]) {
        expect(() => validateForgePrToolArgs("delete_pull_request_artifact", {
          number: 1, artifactName: numericName,
        })).toThrow(/artifactNumber/);
      }
    });

    it("preserves empty TSV columns and trailing spaces in parseGhPrArtifactPublishOutput", () => {
      // Counterexample: trimEnd() previously stripped trailing tabs, dropping "failed\t\t\t\t"
      // and trimming trailing spaces off artifact names when source/reason were empty.
      expect(parseGhPrArtifactPublishOutput("failed\t\t\t\t\n")).toEqual({
        status: "failed",
        name: "",
        source: "",
      });
      expect(parseGhPrArtifactPublishOutput("created\t7\treport \t\t\n")).toEqual({
        status: "created",
        number: 7,
        name: "report ",
        source: "",
      });
    });

    it("fails fast without firing a second request or dropping commit_oid when PR head lookup fails", async () => {
      const { calls, client } = harness(() => json({ message: "Not Found" }, 404));
      await expect(client.execute(
        "publish_pull_request_artifact",
        { number: 9, artifactName: "report", body: "# Report" },
        ctx(),
      )).rejects.toMatchObject({ code: "not_found" });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.method).toBe("GET");
    });

    it("normalizes uppercase commitOid SHAs on list_pull_request_artifacts", async () => {
      const upperSha = "ABCDEF".repeat(6) + "1234";
      const { calls, client } = harness(() => json([]));
      await client.execute("list_pull_request_artifacts", { number: 9, commitOid: upperSha }, ctx());
      expect(new URL(calls[0]!.url).searchParams.get("commit_oid")).toBe(upperSha.toLowerCase());
    });

    it("passes leading-dash artifactName safely, surfaces partial upload warnings, and avoids fabricating null commitOid on readback failure", async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-artifact-mbt-"));
      try {
        const png = path.join(root, "shot.png");
        writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        const runGh = vi.fn<GhRunner>(async () => ({
          stdout: "created\t12\t-leading-dash\tbody.md\t\n",
          stderr: "warning: second attachment failed\n",
          exitCode: 1,
        }));
        const { client } = harness(() => json({ message: "Temporary error" }, 500), runGh);
        const result = await client.execute(
          "publish_pull_request_artifact",
          { number: 9, artifactName: "-leading-dash", body: "Hello", attachments: [{ path: png }] },
          ctx({ directories: [root] }),
        ) as {
          created: boolean;
          warning?: string;
          readbackWarning?: string;
          artifact?: { number: number; commitOid?: string | null };
        };
        const ghArgs = runGh.mock.calls[0]![0];
        expect(ghArgs).toContain("--name=-leading-dash");
        expect(result.warning).toContain("second attachment failed");
        expect(result.readbackWarning).toBeDefined();
        // Omitting commitOid binds to PR head; a failed readback must not claim commitOid: null (unassociated).
        expect(result.artifact?.commitOid).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("enforces bounded file reads for artifact bodyFile at and above the 1 MiB limit", async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-artifact-size-"));
      try {
        const exactFile = path.join(root, "exact.md");
        writeFileSync(exactFile, "a".repeat(FORGE_ARTIFACT_BODY_FILE_MAX_BYTES));
        const exact = await readValidatedArtifactBodyFile(exactFile, { directories: [root], privateRoots: [] });
        expect(exact.bytes).toBe(FORGE_ARTIFACT_BODY_FILE_MAX_BYTES);

        const overFile = path.join(root, "over.md");
        writeFileSync(overFile, "a".repeat(FORGE_ARTIFACT_BODY_FILE_MAX_BYTES + 1));
        await expect(readValidatedArtifactBodyFile(overFile, { directories: [root], privateRoots: [] }))
          .rejects.toMatchObject({ code: "invalid_arguments", message: expect.stringContaining("1 MiB") });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("keeps multi-page artifact reads linear in body size via ETag 304 caching across n, 2n, and 4n workloads", async () => {
      const sizes = [40_000, 80_000, 160_000];
      const maxChars = 10_000;
      const results: Array<{ size: number; pages: number; fullTransfers: number; wireBytes: number }> = [];

      for (const size of sizes) {
        const fullBody = Array.from({ length: size }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
        const etag = `"v1-${size}"`;
        let fullTransfers = 0;
        let wireBytes = 0;
        const { client } = harness((call) => {
          if (call.ifNoneMatch === etag) {
            return new Response(null, { status: 304, headers: { etag } });
          }
          const bodyJson = JSON.stringify({
            artifact: {
              number: 5,
              name: "Scaling Report",
              type: "generic",
              commit_oid: "a".repeat(40),
              body: fullBody,
              creator: { login: "octocat" },
              created_at: "2026-12-15T20:00:00Z",
              updated_at: "2026-12-15T20:00:00Z",
            },
            versions: [],
            has_next_page: false,
          });
          fullTransfers++;
          wireBytes += Buffer.byteLength(bodyJson, "utf8");
          return new Response(bodyJson, { status: 200, headers: { etag } });
        });

        let startChar = 0;
        let reconstructed = "";
        let pages = 0;
        while (true) {
          const res = await client.execute(
            "get_pull_request_artifact",
            { number: 9, artifactNumber: 5, startChar, maxChars },
            ctx(),
          ) as { body: { text: string; next: { startChar: number } | null } };
          reconstructed += res.body.text;
          pages++;
          if (!res.body.next) break;
          startChar = res.body.next.startChar;
        }
        expect(reconstructed).toBe(fullBody);
        expect(pages).toBe(Math.ceil(size / maxChars));
        expect(fullTransfers).toBe(1);
        results.push({ size, pages, fullTransfers, wireBytes });
      }

      // Linear wire growth: 4x body size must transfer <= 4.1x bytes (not ~16x quadratic).
      expect(results[2]!.wireBytes).toBeLessThanOrEqual(results[0]!.wireBytes * 4.1);
    });

    it("agrees with a stateful GitHub PR artifacts oracle across publish, list, multi-page get, push, and delete", async () => {
      type ArtifactCmd =
        | { kind: "publish"; name: string; body: string; commitMode: "default" | "unassociated" | "explicit_upper"; type: "generic" | "embedded_html" }
        | { kind: "list"; filter: "default" | "current" | "all" | "head_upper"; includeBody: boolean }
        | { kind: "get"; name: string; maxChars: number }
        | { kind: "delete"; name: string; by: "number" | "name" }
        | { kind: "push" };

      const artifactNameArb = fc.constantFrom("Report", "Visual / Diff", "Bench #1");
      const cmdArb: fc.Arbitrary<ArtifactCmd> = fc.oneof(
        fc.record({
          kind: fc.constant("publish" as const),
          name: artifactNameArb,
          body: fc.string({ minLength: 1, maxLength: 90 }).filter((s) => s.trim().length > 0),
          commitMode: fc.constantFrom("default" as const, "unassociated" as const, "explicit_upper" as const),
          type: fc.constantFrom("generic" as const, "embedded_html" as const),
        }),
        fc.record({
          kind: fc.constant("list" as const),
          filter: fc.constantFrom("default" as const, "current" as const, "all" as const, "head_upper" as const),
          includeBody: fc.boolean(),
        }),
        fc.record({
          kind: fc.constant("get" as const),
          name: artifactNameArb,
          maxChars: fc.integer({ min: 5, max: 35 }),
        }),
        fc.record({
          kind: fc.constant("delete" as const),
          name: artifactNameArb,
          by: fc.constantFrom("number" as const, "name" as const),
        }),
        fc.constant({ kind: "push" as const }),
      );

      await fc.assert(fc.asyncProperty(
        fc.array(cmdArb, { minLength: 1, maxLength: 18, size: "max" }),
        async (commands) => {
          type StoredArtifact = {
            number: number;
            name: string;
            type: "generic" | "embedded_html";
            body: string;
            commitOid: string | null;
            version: number;
            etag: string;
          };
          let nextNumber = 1;
          let etagSeq = 1;
          let pushSeq = 1;
          let prHeadSha = "1".repeat(40);
          const byNumber = new Map<number, StoredArtifact>();
          const byName = new Map<string, StoredArtifact>();
          const listEtag = () => `"list-${etagSeq}-${prHeadSha}"`;

          const { client } = harness((call) => {
            const url = new URL(call.url);
            expect(url.pathname.startsWith("/repos/fixture/project/pulls/9")).toBe(true);
            if (call.method === "GET" && url.pathname === "/repos/fixture/project/pulls/9") {
              return json(pull(9, { head: { ref: "feat", sha: prHeadSha } }));
            }
            if (call.method === "GET" && url.pathname === "/repos/fixture/project/pulls/9/artifacts") {
              const commitFilter = url.searchParams.get("commit_oid");
              if (commitFilter && commitFilter !== "current" && commitFilter !== "all") {
                expect(commitFilter).toMatch(/^[0-9a-f]{40}$/);
              }
              const tag = `${listEtag()}-${commitFilter ?? ""}`;
              if (call.ifNoneMatch === tag) return new Response(null, { status: 304, headers: { etag: tag } });
              const rows = [...byNumber.values()]
                .filter((a) => {
                  if (commitFilter === "all") return true;
                  const target = !commitFilter || commitFilter === "current" ? prHeadSha : commitFilter;
                  return a.commitOid === target || a.commitOid === null;
                })
                .map((a) => ({
                  number: a.number,
                  name: a.name,
                  type: a.type,
                  commit_oid: a.commitOid,
                  body: a.body,
                  creator: { login: "octocat" },
                  created_at: "2026-12-15T20:00:00Z",
                  updated_at: "2026-12-15T20:00:00Z",
                }));
              return new Response(JSON.stringify(rows), { status: 200, headers: { etag: tag } });
            }
            const itemMatch = url.pathname.match(/^\/repos\/fixture\/project\/pulls\/9\/artifacts\/(.+)$/);
            expect(itemMatch).not.toBeNull();
            const rawSegment = itemMatch![1]!;
            if (call.method === "GET") {
              const found = byNumber.get(Number(rawSegment));
              if (!found) return json({ message: "Not Found" }, 404);
              if (call.ifNoneMatch === found.etag) return new Response(null, { status: 304, headers: { etag: found.etag } });
              return new Response(JSON.stringify({
                artifact: {
                  number: found.number,
                  name: found.name,
                  type: found.type,
                  commit_oid: found.commitOid,
                  body: found.body,
                  creator: { login: "octocat" },
                  created_at: "2026-12-15T20:00:00Z",
                  updated_at: "2026-12-15T20:00:00Z",
                },
                versions: [{ version: found.version, commit_oid: found.commitOid, actor: { login: "octocat" }, created_at: "2026-12-15T20:00:00Z" }],
                has_next_page: false,
              }), { status: 200, headers: { etag: found.etag } });
            }
            if (call.method === "PUT") {
              const name = decodeURIComponent(rawSegment);
              const body = call.body as { type: "generic" | "embedded_html"; body: string; commit_oid?: string };
              if (body.commit_oid !== undefined) {
                expect(body.commit_oid).toMatch(/^[0-9a-f]{40}$/);
              }
              const existing = byName.get(name);
              if (existing && existing.type !== body.type) {
                return json({ message: "Cannot change artifact type" }, 422);
              }
              etagSeq++;
              if (existing) {
                existing.body = body.body;
                existing.commitOid = body.commit_oid ?? null;
                existing.version++;
                existing.etag = `"art-${existing.number}-v${etagSeq}"`;
                return json({
                  number: existing.number, name: existing.name, type: existing.type,
                  commit_oid: existing.commitOid, body: existing.body, creator: { login: "octocat" },
                  created_at: "2026-12-15T20:00:00Z", updated_at: "2026-12-15T20:01:00Z",
                }, 200);
              }
              const created: StoredArtifact = {
                number: nextNumber++,
                name,
                type: body.type,
                body: body.body,
                commitOid: body.commit_oid ?? null,
                version: 1,
                etag: `"art-${nextNumber}-v${etagSeq}"`,
              };
              byNumber.set(created.number, created);
              byName.set(name, created);
              return json({
                number: created.number, name: created.name, type: created.type,
                commit_oid: created.commitOid, body: created.body, creator: { login: "octocat" },
                created_at: "2026-12-15T20:00:00Z", updated_at: "2026-12-15T20:00:00Z",
              }, 201);
            }
            if (call.method === "DELETE") {
              const target = /^\d+$/.test(rawSegment) ? byNumber.get(Number(rawSegment)) : byName.get(decodeURIComponent(rawSegment));
              if (!target) return json({ message: "Not Found" }, 404);
              etagSeq++;
              byNumber.delete(target.number);
              byName.delete(target.name);
              return new Response(null, { status: 204 });
            }
            return json({ message: "Unexpected route" }, 500);
          });

          for (const cmd of commands) {
            if (cmd.kind === "push") {
              pushSeq++;
              prHeadSha = pushSeq.toString(16).padStart(40, "0");
              continue;
            }
            if (cmd.kind === "publish") {
              const existing = byName.get(cmd.name);
              const commitOid = cmd.commitMode === "default"
                ? undefined
                : cmd.commitMode === "unassociated"
                  ? ""
                  : prHeadSha.toUpperCase();
              const args = {
                number: 9,
                artifactName: cmd.name,
                artifactType: cmd.type,
                body: cmd.body,
                ...(commitOid !== undefined ? { commitOid } : {}),
              };
              if (existing && existing.type !== cmd.type) {
                await expect(client.execute("publish_pull_request_artifact", args, ctx()))
                  .rejects.toMatchObject({ code: "rejected" });
              } else {
                const res = await client.execute("publish_pull_request_artifact", args, ctx()) as {
                  created: boolean;
                  artifact: { number: number; commitOid: string | null };
                };
                expect(res.created).toBe(!existing);
                expect(res.artifact.commitOid).toBe(cmd.commitMode === "unassociated" ? null : prHeadSha);
              }
              continue;
            }
            if (cmd.kind === "list") {
              const commitOid = cmd.filter === "default"
                ? undefined
                : cmd.filter === "head_upper"
                  ? prHeadSha.toUpperCase()
                  : cmd.filter;
              const res = await client.execute("list_pull_request_artifacts", {
                number: 9,
                ...(commitOid ? { commitOid } : {}),
                ...(cmd.includeBody ? { includeBody: true } : {}),
              }, ctx()) as { artifacts: Array<{ number: number; body?: { text: string } }> };
              const expectedNumbers = [...byNumber.values()]
                .filter((a) => cmd.filter === "all" || a.commitOid === prHeadSha || a.commitOid === null)
                .map((a) => a.number);
              expect(res.artifacts.map((a) => a.number)).toEqual(expectedNumbers);
              for (const item of res.artifacts) {
                if (cmd.includeBody) expect(item.body?.text).toBe(byNumber.get(item.number)!.body);
                else expect(item.body).toBeUndefined();
              }
              continue;
            }
            if (cmd.kind === "get") {
              const target = byName.get(cmd.name);
              if (!target) continue;
              let startChar = 0;
              let text = "";
              while (true) {
                const res = await client.execute("get_pull_request_artifact", {
                  number: 9, artifactNumber: target.number, startChar, maxChars: cmd.maxChars,
                }, ctx()) as { body: { text: string; next: { startChar: number } | null } };
                text += res.body.text;
                if (!res.body.next) break;
                startChar = res.body.next.startChar;
              }
              expect(text).toBe(target.body);
              continue;
            }
            if (cmd.kind === "delete") {
              const target = byName.get(cmd.name);
              if (!target) continue;
              const args = cmd.by === "number"
                ? { number: 9, artifactNumber: target.number }
                : { number: 9, artifactName: target.name };
              await expect(client.execute("delete_pull_request_artifact", args, ctx()))
                .resolves.toMatchObject({ deleted: true });
              expect(byName.has(cmd.name)).toBe(false);
            }
          }
        },
      ), { numRuns: Number(process.env.MBT_RUNS ?? 12) });
    });
  });
});
