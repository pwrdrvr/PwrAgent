import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { type FactoryLaunchInput } from "../factory-automatic-scheduler";
import { inspectLaunchReview, verifyLaunchSignatures } from "../factory/factory-launch-review-runtime";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { getReviewAutoFixArming } from "../thread-reviews/review-auto-fix";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { MockBackendClient } from "./helpers/backend-registry-fixture";
import { runIsolatedGitSync } from "./helpers/isolated-git";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

function checkout(directory: string) {
  const cwd = join(realpathSync(directory), "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) => runIsolatedGitSync(cwd, args).trim();
  git("init", "-b", "topic");
  git("config", "user.name", "Factory Test");
  git("config", "user.email", "fixture@example.invalid");
  git("commit", "--allow-empty", "-m", "base");
  const baseOid = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "test.txt"), "topic");
  git("add", "test.txt");
  git("commit", "-m", "topic");
  return { cwd, git, baseOid, headOid: git("rev-parse", "HEAD") };
}

it("runs a real managed child on the pinned branch and charges only the existing owner admission budget", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("factory-launch-review-");
  const db = StateDb.open(dbPath);
  const overlayStore = new SqliteOverlayStore(db);
  const { cwd, headOid, baseOid } = checkout(tempDir);
  const thread = { backend: "codex" as const, threadId: "implementer" };
  const model = "gpt-5.5";
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["thread/start", "turn/start", "review/start", "thread/resume"] },
    models: [{ id: model, label: "GPT-5.5", current: true, supportsReasoning: true }],
    threads: [{ id: thread.threadId, source: thread.backend, title: "Test", titleSource: "explicit",
      linkedDirectories: [{ id: cwd, kind: "local", label: "Repo", path: cwd }] }],
    startThreadResult: { threadId: "independent" },
  });
  const registry = createDesktopBackendRegistry({
    codexClient, overlayStore, pdfToolMcpServer: null, threadTitleGenerationService: null,
  });
  const launch = { headOid, baseOid, investigationTurnId: "investigation", authorize: vi.fn(async () => {}) };
  const request = {
    ...thread, cwd, model, runMode: "pwragent-sub-agent" as const, afterReview: "auto-fix" as const,
    target: { type: "baseBranch" as const, branch: baseOid },
  };
  try {
    const { result, writes } = await measureSqliteWrites(async () => registry.startFactoryLaunchReview(request, launch));
    expect(result).toMatchObject({ ...thread, reviewThreadId: "independent" });
    expect(codexClient.lastStartThreadParams).toMatchObject({ cwd, model, ephemeral: true });
    expect(codexClient.lastStartTurnParams).toMatchObject({ threadId: "independent", cwd, model });
    expect(JSON.stringify(codexClient.lastStartTurnParams?.input)).toContain(baseOid);
    expect(getReviewAutoFixArming().armedTurnIds(thread)).toEqual([]);
    expect(launch.authorize).toHaveBeenCalledOnce();
    expect(overlayStore.readAgentReviewBudget(thread)?.attempts).toHaveLength(1);
    expectSqliteWriteBudget({
      scenario: "factory-launch-managed-review",
      note: "Start one independent managed review, including the owner admission claim. No callback polling writes.",
      writes,
    });
    await codexClient.emit({
      method: "turn/completed",
      params: { threadId: "independent", turnId: result.turnId, turn: {
        id: result.turnId, status: "completed", output: [{ type: "text", text: JSON.stringify({
          findings: [], overall_correctness: "patch is correct", overall_explanation: "No blocking issues.",
        }) }],
      } },
    });
    overlayStore.recordAgentReviewRepair(thread, "repair");
    await expect(registry.startFactoryLaunchReview(request, { ...launch, investigationTurnId: "next" }))
      .rejects.toThrow(/after a review-fix/);
    expect(codexClient.startTurnCallCount).toBe(1);
  } finally {
    await registry.close();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it("checks the whole signed range and rejects in-tree signer trust or an unsigned predecessor", async () => {
  const { tempDir } = createTempStateDb("factory-review-signed-");
  try {
    const { cwd, git, headOid, baseOid } = checkout(tempDir);
    const key = join(tempDir, "disposable");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    const signers = join(tempDir, "allowed");
    const trust = "fixture@example.invalid " + readFileSync(key + ".pub", "utf8");
    writeFileSync(signers, trust);
    git("config", "gpg.format", "ssh");
    git("config", "gpg.ssh.allowedSignersFile", signers);
    git("config", "user.signingKey", key);
    git("commit", "--allow-empty", "-S", "-m", "fix");
    const signed = git("rev-parse", "HEAD");
    const input = { worktreePath: cwd, headOid: signed, baseOid, branch: "topic" } as FactoryLaunchInput;
    expect(await inspectLaunchReview(input)).toBe(baseOid);
    await verifyLaunchSignatures(input, headOid, signed, [signed]);
    await expect(verifyLaunchSignatures(input, baseOid, signed, [headOid, signed])).rejects.toThrow(/trusted Git/);
    writeFileSync(join(cwd, "allowed"), trust);
    git("config", "gpg.ssh.allowedSignersFile", join(cwd, "allowed"));
    await expect(verifyLaunchSignatures(input, headOid, signed, [signed])).rejects.toThrow(/outside/);
  } finally {
    removeTempStateDbDir(tempDir);
  }
});
