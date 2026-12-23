import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import { ForgeReadService } from "../pr-status/forge-read-service";
import { FORGE_READ_OPERATIONS, type ForgeReadArgs, type ForgeReadOperation, type ForgeReadRequest } from "../pr-status/forge-tool-contract";
import { network } from "./helpers/pwf3-desktop-network";

it.each([false, true])("returns the owner forge result for every read and enforces revocation (routed %s)", async routed => {
  const { backend, owner, legacy } = await network(routed);
  const repository = { provider: "github", host: "github.com", owner: "a", repo: "b" } as const;
  const pr = { provider: "github.com", org: "a", repo: "b", number: 1, url: "https://github.com/a/b/pull/1", state: "passing" } as const;
  const run = { id: 1, name: "check", status: "completed", conclusion: "failure" };
  const job = { ...run, id: 2, run_id: 1, steps: [{ status: run.status, conclusion: run.conclusion, number: 3 }] };
  const artifact = { id: 3, name: "output", workflow_run: { id: 1 } };
  const bytes = new Uint8Array([80, 75, 3, 4, 0, 255]);
  const ci = new ForgeCiClient({
    enabled: () => true, githubToken: async () => "fixture", gitlab: { readApi: vi.fn() }, takeToken: () => true,
    fetch: async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/logs")) return new Response("error: unit failed");
      if (path.endsWith("/zip")) return new Response(bytes);
      return Response.json(path.endsWith("/runs") ? { workflow_runs: [run] } : path.endsWith("/runs/1") ? run
        : path.endsWith("/jobs") ? { jobs: [job] } : path.endsWith("/jobs/2") ? job
        : path.endsWith("/check-runs") ? { check_runs: [run] } : path.endsWith("/status") ? { statuses: [] }
        : path.endsWith("/artifacts") ? { artifacts: [artifact] } : artifact);
    },
  });
  let enabled = true;
  const service = new ForgeReadService({ enabled: () => enabled, ci, refresh: async () => [pr] });
  const thread = { backend: "codex", threadId: "t" } as const;
  const requests: Record<ForgeReadOperation, ForgeReadArgs> = {
    get_forge_status: {}, list_ci_runs: { page: 2 }, get_ci_run: { runId: 1 }, get_ci_job: { jobId: 2 },
    read_ci_job_log: { jobId: 2 }, get_commit_checks: { headSha: "a".repeat(40) },
    list_ci_artifacts: { runId: 1 }, download_ci_artifact: { runId: 1, artifactId: 3 },
  };
  const artifactDirectory = await mkdtemp(join(tmpdir(), "pwf3-forge-"));
  try {
    let result: unknown;
    const readForge = vi.fn(async (request: ForgeReadRequest, options: { signal: AbortSignal }) => {
      expect(request.args).toMatchObject(thread);
      result = await service.execute(request.operation, request.args, {
        remotes: [repository], attached: [pr], observations: [], artifactDirectory,
      }, options.signal);
      return result;
    });
    Object.assign(owner.desktop.backend, { readForge });
    for (const operation of FORGE_READ_OPERATIONS) {
      const args = { ...requests[operation], ...thread, repository };
      const reply = await backend.readForge({ operation, ...thread, args });
      expect(readForge).toHaveBeenLastCalledWith({ operation, ...thread, args }, expect.objectContaining({ signal: expect.anything() }));
      expect(reply, operation).toEqual(result);
    }
    expect(new Uint8Array(await readFile(join(artifactDirectory, "1-3.zip")))).toEqual(bytes);
    enabled = false;
    const query = { ...thread, operation: "list_ci_runs", args: thread } as const;
    await expect(backend.readForge(query)).rejects.toMatchObject({ code: "provider_disabled" });
    owner.caps.splice(owner.caps.indexOf("thread_detail"), 1);
    await expect(backend.readForge(query)).rejects.toThrow();
    expect(readForge).toHaveBeenCalledTimes(FORGE_READ_OPERATIONS.length + 1);
    expect(legacy).not.toHaveBeenCalled();
  } finally {
    await rm(artifactDirectory, { recursive: true, force: true });
  }
});

it.each([false, true])("cancels an in-flight forge read at the owner and rejects stale ingress (routed %s)", async routed => {
  const { backend, client, first, owner, legacy } = await network(routed);
  const entered = Promise.withResolvers<AbortSignal>();
  const readForge = vi.fn(async (_request: ForgeReadRequest, { signal }: { signal: AbortSignal }) => {
    entered.resolve(signal);
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    signal.throwIfAborted();
  });
  Object.assign(owner.desktop.backend, { readForge });
  const abort = new AbortController();
  const request = { backend: "codex", threadId: "t", operation: "get_ci_job", args: { jobId: 2 } } as const;
  const pending = expect(backend.readForge(request, { signal: abort.signal })).rejects.toThrow();
  const signal = await entered.promise;
  expect(signal.aborted).toBe(false);
  abort.abort();
  await pending;
  await vi.waitFor(() => expect(signal.aborted).toBe(true));
  first.revoke();
  first.client.close();
  await expect(client.read({ tag: "git.forge", selector: { projectKey: "t", forgeRead: request } })).rejects.toThrow();
  expect(readForge).toHaveBeenCalledTimes(1);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("refuses forge selectors on an older Threads profile without listing PRs (routed %s)", async routed => {
  const { backend, owner, legacy } = await network(routed, false, undefined, undefined, 2);
  const readForge = vi.fn();
  Object.assign(owner.desktop.backend, { readForge });
  await expect(backend.readForge({ backend: "codex", threadId: "t", operation: "list_ci_runs", args: {} })).rejects.toThrow();
  expect(readForge).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});
