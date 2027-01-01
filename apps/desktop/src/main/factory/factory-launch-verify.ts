import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  BUILTIN_PR_LATE_WORKFLOW_ID,
  type FactoryVerificationEvidence,
  type FactoryWorkflowCompletedStep,
} from "@pwragent/shared/factory-workflow";
import type { FactoryLaunchInput, FactoryLaunchResult } from "../factory-automatic-scheduler";
import { factoryLaunchChecks, verificationWorktree, type FactoryCheckPorts, type FactoryCheckTarget } from "./factory-launch-checks";
import { FactoryCheckError, insideDirectory } from "./factory-launch-inputs";

export interface FactoryRecoveryVerifyInput extends FactoryCheckTarget {
  claimId: string;
  projectKey: string;
  policyKey: string;
  /** The commit to check. Recovery itself never certifies an independent review. */
  reviewedHeadOid: string;
  authorize: () => Promise<void>;
  resume?: boolean;
}

interface Verification extends FactoryRecoveryVerifyInput {
  launch?: {
    backend: string;
    threadId: string;
    planDigest: string;
    receipts: Array<[string, number, string | undefined, string | undefined]>;
  };
}

interface CheckLog {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  outputDigest: string;
}

interface RecordBody {
  environment?: string;
  identity: string;
  at: number;
  logs: CheckLog[];
  failure?: string;
  diagnostic?: string;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function identity(input: Verification): string {
  return digest(JSON.stringify([
    "verify-v1", input.launch, input.projectKey, input.worktreePath, input.branch, input.baseBranch,
    input.headOid, input.baseOid, input.policyKey, input.reviewedHeadOid, input.claimId,
  ]));
}

function launchVerification(input: FactoryLaunchInput, claimId: string): Verification {
  const { item, policyKey, headOid, baseOid, threadId, backend, planDigest } = input;
  const run = item.run;
  if (item.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID || run?.workflowId !== item.workflowId
    || !planDigest || policyKey !== item.policyKey || headOid !== item.headOid || baseOid !== item.git.baseTipCommit
    || run.threadId !== threadId || run.backend !== backend || item.agentRunning
    || item.review.open || item.review.status === "running" || run.failed) {
    throw new FactoryCheckError("Wait for a settled PR Late review at the current head, base and policy.");
  }
  const required = new Set(["investigate", "review", "rebase"]);
  for (const planned of item.plan) {
    if (planned.step.kind === "prompt" && planned.status !== "skipped") required.add(planned.step.id);
  }
  const receipts: NonNullable<Verification["launch"]>["receipts"] = [];
  for (const entry of run.done) {
    if (!required.has(entry.stepId)) continue;
    if (entry.policyKey !== policyKey || entry.headOid !== headOid || entry.baseOid !== baseOid
      || (entry.stepId === "review" && (entry.reviewedHeadOid !== headOid || !entry.reviewId?.trim()))) {
      throw new FactoryCheckError(`Stale PR Late ${entry.stepId} evidence. Re-run this step.`);
    }
    required.delete(entry.stepId);
    receipts.push([entry.stepId, entry.at, entry.reviewId, entry.turnId]);
  }
  if (required.size) throw new FactoryCheckError("Missing PR Late evidence for " + [...required].join(", ") + ".");
  return {
    ...input, claimId, reviewedHeadOid: headOid, launch: { backend, threadId, planDigest, receipts },
  };
}

async function signingKey(dir: string, create: boolean) {
  const file = path.join(dir, "signing-key");
  if (create) {
    await writeFile(file, randomBytes(32), { flag: "wx", mode: 0o600 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  const key = await readFile(file);
  if (key.length !== 32) throw new FactoryCheckError("Factory verification signing key is unavailable.");
  return key;
}

function sign(body: RecordBody, key: Buffer) {
  return createHmac("sha256", key).update(JSON.stringify(body)).digest("hex");
}

function completion(input: Verification, body: RecordBody, signature: string, args: string[][]): FactoryWorkflowCompletedStep {
  if (body.failure) throw new FactoryCheckError(body.failure);
  if (body.identity !== identity(input) || !args.length || body.logs.length !== args.length
    || !body.logs.every((log, i) => log.exitCode === 0 && log.command === ["pnpm", ...args[i]!].join(" "))) {
    throw new FactoryCheckError("Stale or incomplete verification evidence. Run Verify again.");
  }
  const verification: FactoryVerificationEvidence = {
    claimId: input.claimId,
    commands: body.logs.map(({ command, exitCode, outputDigest }) => ({ command, exitCode, outputDigest })),
    signature,
  };
  return {
    stepId: "verify", headOid: input.headOid, baseOid: input.baseOid, policyKey: input.policyKey,
    ...(input.launch ? { reviewedHeadOid: input.reviewedHeadOid } : {}),
    at: body.at, verification,
  };
}

function checkCancellation(input: FactoryCheckTarget) {
  if (input.signal?.aborted) throw new FactoryCheckError("Verification was cancelled.");
}

async function prepareChecks(input: FactoryCheckTarget & { authorize: () => Promise<void> }, checks: FactoryCheckPorts) {
  checkCancellation(input);
  const { commands, confirm, setup, environment } = await checks.prepare(input);
  return {
    commands, setup, environment,
    authorize: async () => {
      await input.authorize();
      checkCancellation(input);
      // Owner validation can await review and reservation. Reconfirm every
      // mutable input afterwards, even when reopening a signed receipt.
      await confirm();
      checkCancellation(input);
    },
  };
}

/** Each subprocess requires current authority. Re-read the Git and check
 * inputs after every exit, including the last one, before issuing a proof. */
export async function runFactoryChecks(
  input: FactoryCheckTarget & { authorize: () => Promise<void> },
  checks: FactoryCheckPorts,
  record: (entry: CheckLog) => void,
  recordSetup?: (environment: string) => void,
) {
  const { commands, authorize, setup, environment } = await prepareChecks(input, checks);
  if (!commands.length) throw new FactoryCheckError("No trusted verification commands.");
  let prepared: NodeJS.ProcessEnv | undefined;
  if (Boolean(setup) !== Boolean(environment)) throw new FactoryCheckError("Incomplete Verify environment plan.");
  if (setup && environment) {
    await authorize();
    input.assertClaim?.();
    prepared = await setup();
    checkCancellation(input);
    recordSetup?.(environment);
  }
  for (const args of commands) {
    await authorize();
    input.assertClaim?.();
    const output = await checks.run(input.worktreePath, args, input.signal, input.baseOid, () => input.assertClaim?.(), prepared);
    const command = ["pnpm", ...args].join(" ");
    record({
      command, exitCode: output.exitCode, outputDigest: digest(JSON.stringify([output.stdout, output.stderr])),
      stdout: output.stdout.slice(-32768), stderr: output.stderr.slice(-32768),
    });
    checkCancellation(input);
    if (output.exitCode !== 0) throw new FactoryCheckError(command + " failed (exit " + output.exitCode + ").");
  }
  await authorize();
  input.assertClaim?.();
  return commands;
}

export function createFactoryLaunchVerify(options: { evidenceDir: string; checks?: FactoryCheckPorts }) {
  const checks = options.checks ?? factoryLaunchChecks;
  const dir = path.join(options.evidenceDir, "verify");

  async function verify(input: Verification, existing?: FactoryWorkflowCompletedStep) {
    try {
      checkCancellation(input);
      const result = await verifyClaim(input, existing);
      checkCancellation(input);
      input.assertClaim?.();
      return result;
    } catch (error) {
      if (error instanceof FactoryCheckError) throw error;
      // Subprocess and filesystem messages may contain arbitrary output.
      throw new FactoryCheckError("Cannot confirm verification. Check owner access and local evidence.", { cause: error });
    }
  }

  async function verifyClaim(input: Verification, existing?: FactoryWorkflowCompletedStep) {
    if (!input.claimId || !input.policyKey || !input.projectKey || !input.headOid || input.reviewedHeadOid !== input.headOid) {
      throw new FactoryCheckError("Missing verification identity or the checked head changed.");
    }
    await input.authorize();
    checkCancellation(input);
    const recover = Boolean(existing || input.resume);
    if (!recover) await mkdir(dir, { recursive: true, mode: 0o700 });
    if (insideDirectory(await verificationWorktree(input.worktreePath), await realpath(dir))) {
      throw new FactoryCheckError("Factory evidence must be outside the candidate checkout.");
    }
    const key = await signingKey(dir, !recover);
    const claim = path.join(dir, digest(input.claimId));
    const file = path.join(claim, "result.json");
    const created = !recover && await mkdir(claim, { mode: 0o700 }).then(() => true, (error) => {
      if (error.code === "EEXIST") return false;
      throw error;
    });
    if (!created) {
      // A stopped owner may have started a command. A claim without a final
      // signed result needs a deliberate new attempt, never a blind replay.
      const raw = await readFile(file, "utf8").catch(() => {
        throw new FactoryCheckError("Verification was interrupted or its receipt is missing. Start a new Verify attempt.");
      });
      const { body, signature } = JSON.parse(raw) as { body: RecordBody; signature: string };
      if (sign(body, key) !== signature) throw new FactoryCheckError("The local verification signature is invalid.");
      const { commands, authorize, environment } = await prepareChecks(input, checks);
      if (!body.failure && body.environment !== environment) {
        throw new FactoryCheckError("The Verify environment changed. Start a new Verify attempt.");
      }
      const result = completion(input, body, signature, commands);
      if (existing && (!isDeepStrictEqual(result.verification, existing.verification)
        || existing.headOid !== result.headOid || existing.baseOid !== result.baseOid
        || existing.policyKey !== result.policyKey || existing.reviewedHeadOid !== result.reviewedHeadOid)) {
        throw new FactoryCheckError("The verification receipt no longer matches this launch.");
      }
      await authorize();
      input.assertClaim?.();
      return result;
    }

    const body: RecordBody = { identity: identity(input), at: Date.now(), logs: [] };
    let commands: string[][] = [];
    try {
      commands = await runFactoryChecks(input, checks, (log) => body.logs.push(log), (id) => {
        body.environment = id;
      });
      input.assertClaim?.();
    } catch (error) {
      body.failure = error instanceof FactoryCheckError ? error.message : "Verification could not finish.";
      body.failure += " See verification " + path.basename(claim) + ".";
      if (error instanceof Error) body.diagnostic = error.message.slice(-32768);
    }
    body.at = Date.now();
    const signature = sign(body, key);
    const temp = path.join(claim, "pending.json");
    await writeFile(temp, JSON.stringify({ body, signature }), { flag: "wx", mode: 0o600 });
    await rename(temp, file);
    return completion(input, body, signature, commands);
  }

  return {
    async advance(input: FactoryLaunchInput): Promise<FactoryLaunchResult> {
      try {
        if (input.step.kind !== "verify") throw new FactoryCheckError("Verify is not the requested step.");
        const evidence = await verify(launchVerification(input, input.claimId));
        return { status: "completed", evidence, detail: "Passed " + evidence.verification!.commands.map((result) => result.command).join(", ") };
      } catch (error) {
        return { status: "blocked", reason: error instanceof FactoryCheckError ? error.message : "Verification failed." };
      }
    },
    async validate(input: FactoryLaunchInput): Promise<void> {
      const receipts = input.item.run?.done.filter((entry) => entry.stepId === "verify") ?? [];
      const existing = receipts[0];
      if (receipts.length !== 1 || !existing?.verification?.claimId) throw new FactoryCheckError("Missing or ambiguous verification receipt.");
      await verify(launchVerification(input, existing.verification.claimId), existing);
    },
    verifyRecovery(input: FactoryRecoveryVerifyInput) {
      return verify(input);
    },
  };
}
