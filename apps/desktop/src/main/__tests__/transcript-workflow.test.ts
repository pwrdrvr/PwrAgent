import { describe, expect, it, vi } from "vitest";
import { TranscriptWorkflowReads } from "../app-server/transcript-workflow";
import type { CiRunGet } from "../app-server/thread-dependency-ci-runs";

function reader(get: CiRunGet) {
  return new TranscriptWorkflowReads({
    withCiDeploymentCredential: (work) => work((repository, request) => {
      expect(request.conditional).toBe(true);
      return get(repository, request.path);
    }),
  });
}

const url = "https://github.com/example/app/actions/runs/88";
const run = {
  id: 88, repository: { full_name: "Example/App" }, status: "waiting", run_attempt: 2,
  head_sha: "a".repeat(40), name: "Release",
};
const gate = {
  environment: { id: 301, name: "shipping" }, current_user_can_approve: true,
  reviewers: [{ type: "Team", reviewer: { slug: "release" } }],
};

describe("transcript workflow observations", () => {
  it("bounds distinct work and frees the slot after a failed lookup", async () => {
    const response = Promise.withResolvers<unknown>();
    const get = vi.fn(async () => response.promise);
    const reads = reader(get);
    const results = Promise.allSettled(Array.from({ length: 8 }, (_, i) => reads.read(url + i)));
    await expect(reads.read(url)).rejects.toThrow("Too many");
    expect(get).toHaveBeenCalledTimes(8);
    response.reject(new Error("offline"));
    expect((await results).every((row) => row.status === "rejected")).toBe(true);
    get.mockResolvedValue({ ...run, status: "completed" });
    await expect(reads.read(url)).resolves.toMatchObject({ runId: 88 });
  });

  it("coalesces concurrent links, then rechecks rather than retaining permission", async () => {
    const pending = Promise.withResolvers<unknown>();
    const get = vi.fn(async (_repository: unknown, path: string) =>
      path.endsWith("/pending_deployments") ? pending.promise : run);
    const reads = reader(get);
    const cards = Array.from({ length: 1000 }, (_, i) => reads.read(url + "#step-" + i));
    pending.resolve([gate]);
    const results = await Promise.all(cards);
    expect(get.mock.calls.map(([, path]) => path)).toEqual([
      "repos/example/app/actions/runs/88", "repos/example/app/actions/runs/88/pending_deployments",
    ]);
    expect(results[0]).toMatchObject({
      url, repository: "example/app", runId: 88, attempt: 2, headSha: run.head_sha,
      deployments: [{ id: 301, name: "shipping", canApprove: true }],
    });
    get.mockImplementation(async (_, path) => path.endsWith("/pending_deployments")
      ? [{ ...gate, current_user_can_approve: false }] : run);
    expect((await reads.read(url)).deployments[0]?.canApprove).toBe(false);
  });

  it.each([
    [gate, gate],
    [{ ...gate, reviewers: [], wait_timer: 5 }],
    [{ ...gate, reviewers: [] }],
    [{ ...gate, current_user_can_approve: "true" }],
    [{ ...gate, environment: { id: 0, name: "shipping" } }],
    [{ ...gate, environment: { id: 301, name: "shipping\n" } }],
  ])("does not offer ambiguous or unverified targets %#", async (...pending) => {
    const reads = reader(async (_, path) => path.endsWith("/pending_deployments") ? pending : run);
    expect((await reads.read(url)).deployments.some((entry) => entry.canApprove)).toBe(false);
  });

  it("never infers a fork approval from action_required or requests jobs", async () => {
    const get = vi.fn(async () => ({ ...run, status: "completed", conclusion: "action_required" }));
    expect(await reader(get).read(url)).toMatchObject({
      conclusion: "action_required", deployments: [],
    });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("refuses an old attempt, a different repository and an incomplete revision", async () => {
    for (const [suffix, changed] of [
      ["/attempts/1", { status: "completed" }],
      ["", { repository: { full_name: "example/fork" } }],
      ["", { head_sha: "abcd" }],
    ] as const) {
      const get = vi.fn(async () => ({ ...run, ...changed }));
      await expect(reader(get).read(url + suffix)).rejects.toThrow();
      expect(get).toHaveBeenCalledTimes(1);
    }
  });
});
