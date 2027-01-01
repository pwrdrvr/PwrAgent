import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isPendingTurnId } from "@pwragent/shared/turn-placeholder";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";
import { FactoryReviewRefused } from "./factory-launch-failure";
import type { LaunchAttempt, LaunchTerminal } from "./factory-launch-review-ports";

interface Settlement {
  attempt: LaunchAttempt;
  reviewId: string;
  headOid: string;
  binding: string;
  repairs: LaunchAttempt[];
}

function digest(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// A claim owns exactly one investigation or one independent review and its
// repairs. An interrupted dispatch is ambiguous until the owner has an ID.
// Never submit again on the strength of an absent completion.
export function launchJournal(evidenceDir: string) {
  const directory = join(evidenceDir, "reviews");
  const file = (key: string) => join(directory, digest([key]) + ".json");
  const read = <T>(key: string): T | undefined => {
    try {
      return JSON.parse(readFileSync(file(key), "utf8")) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error("Factory review receipt is unreadable. Inspect the owner evidence before resuming.", { cause: error });
    }
  };
  const record = (key: string, data: unknown) => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(file(key), JSON.stringify(data), { flag: "wx", mode: 0o600, flush: true });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  };
  const key = (input: FactoryLaunchInput, round: number) => "review-" + digest([input.claimId, round]);
  const binding = (input: FactoryLaunchInput, stepId = input.step.id, models = input.automation.models) => digest([
    input.ownerProjectKey, input.backend, input.threadId, input.worktreePath,
    input.branch, input.baseBranch, input.baseOid, stepId, input.policyKey, input.planDigest, models,
  ]);
  const callback = ({ backend, threadId, turnId }: Omit<LaunchTerminal, "status">) =>
    "turn-" + digest([backend, threadId, turnId]);
  return {
    reserve(input: FactoryLaunchInput, round: number) {
      const id = key(input, round);
      if (!record(id, binding(input))) {
        throw new Error("Factory dispatch is already claimed. Check the existing turn before retrying.");
      }
      return id;
    },
    /** The ledger never admits one charge twice, so each refunded offer of a round moves on to a new one. */
    charge(input: FactoryLaunchInput, round: number) {
      const id = key(input, round);
      let refunds = 0;
      while (existsSync(file(`${id}.unsent-${refunds}`))) refunds++;
      return refunds ? `${id}/${refunds}` : id;
    },
    /** Only for the caller that just reserved, with proof that nothing was sent. */
    release(input: FactoryLaunchInput, round: number, refunded = false) {
      const id = key(input, round);
      let refunds = 0;
      while (refunded && !record(`${id}.unsent-${refunds}`, true)) refunds++;
      rmSync(file(id));
    },
    refuse(input: FactoryLaunchInput, refusal: FactoryReviewRefused) {
      record(key(input, 0) + ".refused", { headOid: input.headOid, refusal: refusal.refusal });
    },
    accept(input: FactoryLaunchInput, attempt: LaunchAttempt) {
      if (!attempt.turnId || isPendingTurnId(input.threadId, attempt.turnId)
        || (attempt.reviewThreadId && isPendingTurnId(attempt.reviewThreadId, attempt.turnId))
        || !record(attempt.id + ".start", { ...attempt, models: input.automation.models })) {
        throw new Error("Factory could not confirm a unique provider turn.");
      }
      record(callback({ ...input, turnId: attempt.turnId }), attempt.id);
    },
    attempt(input: FactoryLaunchInput, round: number) {
      const id = key(input, round);
      const claim = read<string>(id);
      if (claim === undefined) return undefined;
      const receipt = read<LaunchAttempt & { models?: FactoryLaunchInput["automation"]["models"] }>(id + ".start");
      if (!receipt && round === 0 && input.step.kind === "review" && claim === binding(input)) {
        const denied = read<{ headOid: string; refusal: unknown }>(id + ".refused");
        if (denied?.headOid === input.headOid && FactoryReviewRefused.isCode(denied.refusal)) {
          throw new FactoryReviewRefused(denied.refusal);
        }
      }
      const models = input.reconcileOnly ? receipt?.models : input.automation.models;
      if (claim !== binding(input, input.step.id, models) || receipt?.id !== id || receipt.claimId !== input.claimId
        || receipt.round !== round || !receipt.turnId) {
        throw new Error("Factory dispatch is stale or unconfirmed. Check the original turn before starting another.");
      }
      return receipt;
    },
    onTerminal(event: LaunchTerminal) {
      // For early callbacks (before acceptance) replay remains authoritative.
      if (existsSync(file(callback(event)))) record(callback(event) + ".end", event.status);
    },
    terminal(input: FactoryLaunchInput, attempt: LaunchAttempt) {
      return read<string>(callback({ ...input, turnId: attempt.turnId }) + ".end");
    },
    evidence(attempt: LaunchAttempt, data: unknown) {
      record(attempt.id + ".evidence", data);
    },
    proof(attempt: LaunchAttempt) {
      return read<unknown>(attempt.id + ".evidence");
    },
    settle(input: FactoryLaunchInput, attempt: LaunchAttempt, reviewId: string, repairs: LaunchAttempt[]) {
      record("settled-" + reviewId, { attempt, reviewId, headOid: input.headOid, binding: binding(input), repairs });
    },
    settlement(input: FactoryLaunchInput, reviewId: string) {
      const result = read<Settlement>("settled-" + reviewId);
      if (!result || result.reviewId !== reviewId || result.headOid !== input.headOid || result.binding !== binding(input, "review")) {
        throw new Error("Missing or stale owner proof for this review. Inspect the review in the implementing thread.");
      }
      return result;
    },
  };
}
