import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import { FactoryDailyLimitReached, factoryDailyLimitReason, type FactoryWorkflowCompletedStep } from "@pwragent/shared/factory-workflow";
import { FactoryLaunchHeld, type FactoryLaunchInput, type FactoryLaunchResult } from "../factory-automatic-scheduler";
import { FactoryDispatchRefused, factoryReasoningEffort } from "../app-server/factory-turn-pin";
import { capableCodingModel } from "./factory-selection-policy";
import { investigationPrompt, investigationProof } from "./factory-launch-investigation";
import { FactoryReviewRefused } from "./factory-launch-failure";
import { launchJournal } from "./factory-launch-review-journal";
import type { LaunchAttempt, LaunchReviewPorts, LaunchRole } from "./factory-launch-review-ports";

type Journal = ReturnType<typeof launchJournal>;
type Result = FactoryLaunchResult;
const blocked = (reason: string): Result => ({ status: "blocked", reason });

function roleModel(input: FactoryLaunchInput, role: LaunchRole) {
  const model = input.automation.models[role];
  if (!capableCodingModel(model)) {
    throw new Error(`Select a capable coding model for ${role} on ${input.backend}.`);
  }
  return model;
}

function evidence(input: FactoryLaunchInput, attempt: LaunchAttempt, detail: string): FactoryWorkflowCompletedStep {
  return {
    stepId: input.step.id, headOid: input.headOid, baseOid: input.baseOid, policyKey: input.policyKey,
    ...(attempt.role !== "review" ? { auditClaimId: attempt.claimId } : {}),
    at: Date.now(), turnId: attempt.turnId, model: attempt.model,
    detail: attempt.reasoningEffort ? `${detail} · ${attempt.reasoningEffort} reasoning` : detail,
  };
}

function running(attempt: LaunchAttempt): Extract<Result, { status: "running" }> {
  const model = (attempt.provider ? attempt.provider + " / " : "") + (attempt.reasoningEffort ? `${attempt.model} (${attempt.reasoningEffort})` : attempt.model);
  return {
    status: "running", turnId: attempt.turnId,
    attempt: {
      turnId: attempt.turnId, role: attempt.role, model: attempt.model, provider: attempt.provider,
      reasoningEffort: attempt.reasoningEffort, reservedUsd: attempt.maxUsd,
      ...(attempt.unlimitedCoding ? { unlimitedCoding: true } : {}),
    },
    detail: attempt.unlimitedCoding
      ? `${attempt.role} · ${model} · ${attempt.reviewId ?? attempt.turnId} · subscription unlimited (no dollar cap)`
      : `${attempt.role} · ${model} · ${attempt.reviewId ?? attempt.turnId} · reserved up to $${attempt.maxUsd}`,
  };
}

async function dispatch(
  ports: LaunchReviewPorts, journal: Journal, input: FactoryLaunchInput, role: LaunchRole,
  round = 0, repair?: ThreadReview,
): Promise<Result> {
  const selection = await ports.select?.(input, role);
  const target = selection?.effective;
  if (selection && !target) {
    if (selection.quotaOnly && input.codingBudget?.effectiveUnlimited) {
      await input.authorize();
      throw FactoryLaunchHeld.quota();
    }
    return blocked(selection.diagnostics.join(" "));
  }
  const model = target?.model ?? roleModel(input, role);
  const provider = target?.backend ?? await ports.backendForModel?.(model) ?? input.backend;
  if (target) {
    const original = input;
    const recheck = async (authorize: () => Promise<void>) => {
      const decision = await ports.select!(original, role, authorize);
      const current = decision.effective;
      if (!current) {
        if (decision.quotaOnly && original.codingBudget?.effectiveUnlimited) throw FactoryLaunchHeld.quota();
        throw new Error(decision.diagnostics.join(" ") || "Factory selection is no longer authorized.");
      }
      if (current.backend !== provider || current.model !== model || current.slot !== target.slot
        || current.reasoningEffort !== target.reasoningEffort || current.accountRef !== target.accountRef
        || current.planDigest !== target.planDigest) {
        throw new FactoryLaunchHeld("Factory selection changed. Replan before starting a provider turn.");
      }
    };
    input = {
      ...original,
      async authorize() {
        await recheck(() => original.authorize());
      },
      ...(original.authorizeReserved ? { async authorizeReserved(reservation) {
        await recheck(() => original.authorizeReserved!(reservation));
      } } : {}),
    };
  }
  if (role !== "review" && provider !== input.backend) {
    return blocked(`Select a ${role} model on the implementing thread's ${input.backend} provider.`);
  }
  const unlimitedCoding = input.codingBudget?.effectiveUnlimited === true;
  const maxUsd = unlimitedCoding ? 0 : ports.maxTurnUsd(input, role, model);
  if (!input.planDigest || (!unlimitedCoding && (maxUsd === undefined || !Number.isFinite(maxUsd) || maxUsd < 0))) {
    return blocked(`Confirm the guaranteed maximum cost for ${model} in Factory project settings.`);
  }
  const prompt = role === "review" ? undefined : investigationPrompt(
    input, await ports.listSkills(input), repair ? "" : ports.savedPrompt(input), repair,
  );
  await input.authorize();
  const id = journal.reserve(input, round);
  // A provider turn has no reliable final marginal charge on every backend.
  // Keep the full reservation unless a charge can be proven.
  let settle: Awaited<ReturnType<LaunchReviewPorts["reserveSpend"]>>;
  try {
    settle = await ports.reserveSpend({
      projectKey: input.ownerProjectKey, threadRef: input.item.threadRef,
      claimId: journal.charge(input, round), planDigest: input.planDigest, maxUsd: maxUsd!, kind: role,
      ...(unlimitedCoding ? { unlimitedCoding: true } : {}),
    });
  } catch (error) {
    if (error instanceof FactoryLaunchHeld) {
      // The authority refused before writing to the ledger. Free only the unsent round.
      journal.release(input, round);
      throw error;
    }
    if (!(error instanceof FactoryDailyLimitReached)) throw error;
    // The ledger refused inside its own transaction, so this step was never charged or sent.
    journal.release(input, round);
    return {
      status: "deferred", until: error.until,
      // Short enough that the whole reason fits a run note beside the longest limit's advice.
      reason: factoryDailyLimitReason(error, ", then resume"),
    };
  }
  const reasoningEffort = target?.reasoningEffort ?? factoryReasoningEffort(model);
  const base = {
    id, claimId: input.claimId, headOid: input.headOid, round, role, provider, model, reasoningEffort, maxUsd: maxUsd!,
    ...(unlimitedCoding ? { unlimitedCoding: true } : {}),
  };
  let submitting = false;
  try {
    await input.authorize();
    submitting = true;
    if (prompt !== undefined) {
      const { turnId } = await ports.startTurn(input, { id, prompt, model, reasoningEffort, repair, factoryAccountId: target?.factoryAccountId });
      const attempt = { ...base, turnId, reviewId: repair?.id };
      journal.accept(input, attempt);
      if (input.step.id === "investigate" && role === "investigation") await ports.mark?.(input, "👀", turnId);
      return running(attempt);
    }
    const response = await ports.startReview(input, {
      backend: input.backend, threadId: input.threadId, cwd: input.worktreePath, model, reasoningEffort,
      runMode: "pwragent-sub-agent", afterReview: "auto-fix", reviewBackend: provider,
      // Never let a moving branch name change the requested diff.
      target: { type: "baseBranch", branch: input.baseOid },
    });
    if (response.backend !== input.backend || response.threadId !== input.threadId
      || !response.reviewThreadId || response.reviewThreadId === input.threadId) {
      return blocked("Independent review did not start in a distinct managed thread.");
    }
    const attempt = { ...base, turnId: response.turnId, reviewThreadId: response.reviewThreadId, reviewBackend: provider };
    journal.accept(input, attempt);
    return running(attempt);
  } catch (error) {
    if (!submitting || error instanceof FactoryDispatchRefused) {
      const cause = error instanceof FactoryDispatchRefused ? error.cause : error;
      if (cause instanceof FactoryLaunchHeld && cause.quotaOnly && unlimitedCoding && settle.returnUnsentSlot) {
        settle.returnUnsentSlot();
      } else {
        await settle(0);
      }
      if (role === "review" && cause instanceof FactoryReviewRefused) journal.refuse(input, cause);
      // A pause can offer the same claim again. A denial stays denied.
      if (cause instanceof FactoryLaunchHeld) {
        journal.release(input, round, true);
        throw cause;
      }
    }
    throw error;
  }
}

async function readProof(ports: LaunchReviewPorts, journal: Journal, input: FactoryLaunchInput, attempt: LaunchAttempt) {
  const terminal = journal.terminal(input, attempt);
  if (terminal && terminal !== "completed") throw new Error(`Factory ${attempt.role} turn ${attempt.turnId} ${terminal}.`);
  // A UX or quota wait can outlive the backend's replay window. Revalidate the
  // saved proof and signatures without asking for, or buying, a new turn.
  const pending = input.item.run?.running;
  const saved = pending?.uxHold || pending?.quotaHold ? journal.proof(attempt) : undefined;
  const turn = saved ? { status: "completed", text: "FACTORY_EVIDENCE " + JSON.stringify(saved) }
    : await ports.readTurn(input, attempt);
  if (!turn || turn.status === "in_progress" || (!turn.status && !terminal)) {
    if (terminal || ports.active?.(input, attempt) === false) {
      throw new Error(`Restore turn ${attempt.turnId} to verify its investigation evidence.`);
    }
    return undefined;
  }
  if (turn.status && turn.status !== "completed") throw new Error(`Factory turn ${attempt.turnId} ${turn.status}.`);
  const proof = investigationProof(turn.text ?? "", attempt, input.headOid);
  if (proof.commits.length) await ports.verifySignedRange(input, attempt.headOid, input.headOid, proof.commits);
  journal.evidence(attempt, proof.data);
  return proof;
}

function validateReview(
  input: FactoryLaunchInput, attempt: LaunchAttempt,
  { entry, review }: NonNullable<Awaited<ReturnType<LaunchReviewPorts["readReview"]>>>,
) {
  const context = entry.context;
  if (entry.id !== `managed-review:${attempt.turnId}:result` || entry.turn?.id !== attempt.turnId
    || entry.turn.status !== "completed" || entry.couldNotRun || !entry.output
    || !entry.reviewer || entry.reviewer.backend !== attempt.reviewBackend || entry.reviewer.model !== attempt.model
    || (attempt.reasoningEffort && entry.reviewer.reasoningEffort !== attempt.reasoningEffort)
    || context?.workspacePath !== input.worktreePath || context.gitBranch !== input.branch
    || context.headCommit !== attempt.headOid || context.baseBranch !== input.baseOid
    || !context.baseCommit || !review || review.sourceKey !== entry.id || review.origin !== "automatic"
    || review.backend !== input.backend || review.threadId !== input.threadId || review.couldNotRun
    || review.status === "dismissed" || review.items.length !== entry.output.findings.length
    || (!review.items.length && entry.output.overall_correctness !== "patch is correct")) {
    throw new Error(`Review ${attempt.turnId} lacks a complete independent verdict for this worktree, model and base.`);
  }
  return { review, mergeBase: context.baseCommit };
}

async function checkUx(ports: LaunchReviewPorts, input: FactoryLaunchInput, project: boolean) {
  if (!ports.ux) return;
  let ux;
  try {
    ux = await ports.ux(input);
  } catch (error) {
    await ports.clear?.(input, ["🔭"]);
    throw error;
  }
  if (project) {
    if (ux) await ports.mark?.(input, "🔭", ux.reviewTurnId);
    // Without a receipt, a Claude thread owns the marker for its own design work.
    else if (input.backend !== "claude") await ports.clear?.(input, ["🔭"]);
  }
  return ux;
}

async function afterPaidTurn(ports: LaunchReviewPorts, input: FactoryLaunchInput) {
  try {
    return { ux: await checkUx(ports, input, true) };
  } catch (error) {
    return { uxHold: error instanceof Error ? error.message : "Confirm the latest changes with the UX child." };
  }
}

async function finishReview(
  ports: LaunchReviewPorts, journal: Journal, input: FactoryLaunchInput, initial: LaunchAttempt, mergeBase: string,
): Promise<Result> {
  const terminal = journal.terminal(input, initial);
  if (terminal && terminal !== "completed") return blocked(`Managed review ${initial.turnId} ${terminal}.`);
  const result = await ports.readReview(input, initial);
  if (!result) return terminal || ports.active?.(input, initial) === false
    ? blocked(`Missing managed review result for ${initial.turnId}. Inspect the original child before retrying.`)
    : running(initial);
  const { review, mergeBase: reviewedBase } = validateReview(input, initial, result);
  if (reviewedBase !== mergeBase) return blocked("The review merge base changed. Inspect the branch before continuing.");
  if (input.step.resolveFindings !== false && !input.item.disposition?.pausedAfter) {
    await input.authorize();
    await ports.mark?.(input, "🚀", initial.turnId);
  }
  const limit = input.step.fixRounds ?? 2;
  if (!Number.isInteger(limit) || limit < 1 || limit > 3) return blocked("Choose one to three review repair rounds.");
  const repairs: LaunchAttempt[] = [];
  for (let round = 1; round <= limit; round++) {
    const next = journal.attempt(input, round);
    if (!next) break;
    if (next.reviewId !== review.id || next.role !== "repair") return blocked("Repair receipt belongs to another review.");
    repairs.push(next);
  }
  const last = repairs.at(-1);
  if (!last && input.headOid !== initial.headOid) return blocked("The branch advanced outside the managed review.");
  const proof = last ? await readProof(ports, journal, input, last) : undefined;
  if (last && !proof) return running(last);
  const open = review.items.filter((item) => item.status === "open");
  if (review.items.some((item) => item.status !== "open"
    && (item.status !== "addressed" || !item.resolution?.note.trim() || item.resolution.actor === "system"))) {
    return blocked(`Review ${review.id} needs an explicit verified resolution for every finding.`);
  }
  const round = last?.round ?? 0;
  if (open.length) {
    if (round >= limit || input.step.resolveFindings === false) {
      return blocked(`Review ${review.id} stopped after ${round}/${limit} repairs. Resolve ${open.length} open findings starting with ${open[0]!.id}.`);
    }
    if (input.item.disposition?.pausedAfter) {
      return blocked(`Review ${review.id} stopped at a new workflow pause with ${open.length} open findings.`);
    }
    return dispatch(ports, journal, input, "repair", round + 1, review);
  }
  if (review.status !== "handled" || (review.items.length && (!proof || input.headOid === initial.headOid
    || review.items.some((item) => !proof.verified.has(item.id))))) {
    return blocked(`Review ${review.id} needs signed repairs and verified settlement through ${input.headOid}.`);
  }
  await input.authorize();
  const clearance = await afterPaidTurn(ports, input);
  if ("uxHold" in clearance) return { ...running(last ?? initial), uxHold: clearance.uxHold };
  if (review.items.length) {
    const current = ports.recordFixedThrough ? ports.recordFixedThrough(review, input.headOid) : review;
    if (current?.fixedThroughCommit !== input.headOid || current.status !== "handled"
      || current.fixedThroughAt !== current.resolution?.at || current.updatedAt !== review.updatedAt) {
      return blocked(`Review ${review.id} changed during settlement. Check its latest findings.`);
    }
  }
  const { ux } = clearance;
  journal.settle(input, initial, review.id, repairs);
  const detail = `Reviewed ${initial.headOid} · ${review.id} · ${round}/${limit} repairs · verified through ${input.headOid}`;
  const investigation = last && proof ? { ...evidence(input, last, proof.detail), ...(ux ? { ux } : {}), stepId: "investigate" } : undefined;
  return {
    status: "completed", detail, investigation,
    evidence: { ...evidence(input, initial, detail), reviewId: review.id, reviewedHeadOid: input.headOid },
  };
}

// A stale claim cannot authorize any work. Only positive evidence that its last
// provider turn ended, or never started, lets the scheduler retire it and plan a
// new investigation. Without either, and with nothing active, a person decides.
async function reconcileOnly(ports: LaunchReviewPorts, journal: Journal, input: FactoryLaunchInput): Promise<Result> {
  const uncertain: Result = { status: "running", detail: "Confirm the previous Factory turn before changing the review range." };
  const run = input.item.run;
  const claim = run?.running?.claim;
  if (!input.resume || !claim || claim.claimId !== input.claimId || run?.running?.stepId !== input.step.id
    || run.backend !== input.backend || run.threadId !== input.threadId || claim.projectKey !== input.ownerProjectKey) return uncertain;
  const original = { ...input, ...claim };
  const unconfirmed: Result = {
    status: "blocked", askPerson: true,
    reason: "Factory can't confirm how its last turn ended, and the branch, base or settings changed since. Check the thread, then retry.",
  };
  let last: LaunchAttempt | undefined;
  try {
    last = journal.attempt(original, 0);
    if (!last) return blocked("Factory never started this step.");
    // Check even a reserved but unacknowledged repair. Its predecessor's
    // terminal callback cannot establish that the new turn has finished.
    for (let round = 1; round <= 3; round++) {
      const repair = journal.attempt(original, round);
      if (!repair) break;
      last = repair;
    }
  } catch (error) {
    // A bound refusal proves the old review never started, even if the owner
    // stopped before the scheduler could settle it.
    if (error instanceof FactoryReviewRefused) return blocked(error.message);
    // The dispatch was claimed, but its turn was never recorded.
    return unconfirmed;
  }
  try {
    const terminal = journal.terminal(original, last);
    const ended = terminal || (last.role === "review"
      ? await ports.reviewEnded?.(original, last) && "completed"
      : (await ports.readTurn(original, last))?.status);
    if (ended && ["completed", "interrupted", "failed", "cancelled", "canceled"].includes(ended)) {
      return blocked(`Factory turn ${last.turnId} ended on a superseded range. Investigate the current branch and base.`);
    }
    if (ports.active?.(original, last) === false) return unconfirmed;
  } catch {
    // An unreadable receipt or transport failure is not a terminal event.
  }
  return uncertain;
}

export function createFactoryLaunchReview(ports: LaunchReviewPorts, journal = launchJournal(ports.evidenceDir)) {
  const active = new Set<string>();
  async function advance(input: FactoryLaunchInput): Promise<Result> {
    if (active.has(input.claimId)) return { status: "running" };
    active.add(input.claimId);
    try {
      if (input.reconcileOnly) return await reconcileOnly(ports, journal, input);
      if (!input.claimId || !input.policyKey || !input.planDigest || input.item.peer
        || input.automation.mode !== "live" || input.automation.paused || !(input.automation.spendUsd > 0)
        || input.automation.excludedThreadRefs.includes(input.item.threadRef)
        || (input.step.kind !== "review" && input.step.kind !== "prompt")) {
        return blocked("Factory needs an authorized local investigation or review with a daily budget.");
      }
      const initial = journal.attempt(input, 0);
      if (input.item.agentRunning) return initial ? running(initial) : blocked("Wait for the implementing turn to finish.");
      const mergeBase = await ports.inspect(input);
      const audit = input.step.id === "investigate";
      if (!initial && audit && ports.clear) {
        await input.authorize();
        await ports.clear(input, ["👀", "🚀"]);
      }
      if (!initial && (audit || input.step.kind === "review") && ports.ux) {
        await input.authorize();
        await checkUx(ports, input, true);
      }
      if (audit && initial?.role === "investigation" && ports.mark) {
        await input.authorize();
        await ports.mark(input, "👀", initial.turnId);
      }
      // The journal records a dispatch before it is paid for or sent. A claim without
      // one never started, and the ledger refuses the same charge if the file was lost.
      if (!initial) return await dispatch(ports, journal, input, input.step.kind === "review" ? "review" : "investigation");
      if (input.step.kind === "review") return await finishReview(ports, journal, input, initial, mergeBase);
      const proof = await readProof(ports, journal, input, initial);
      if (!proof) return running(initial);
      await input.authorize();
      const clearance = audit ? await afterPaidTurn(ports, input) : { ux: undefined };
      if ("uxHold" in clearance) return { ...running(initial), uxHold: clearance.uxHold };
      const { ux } = clearance;
      return { status: "completed", evidence: { ...evidence(input, initial, proof.detail), ...(ux ? { ux } : {}) }, detail: proof.detail };
    } catch (error) {
      // A pause or a saved setting never discards a finished turn. Record it on a later pass.
      if (error instanceof FactoryLaunchHeld) {
        return { status: "deferred", reason: error.message, ...(error.quotaOnly ? { quotaOnly: true } : {}) };
      }
      return blocked(error instanceof Error ? error.message : "Factory could not verify the owner turn.");
    } finally {
      active.delete(input.claimId);
    }
  }
  async function validate(input: FactoryLaunchInput) {
    await checkUx(ports, input, false);
    const row = input.item.run?.done.find((step) => step.stepId === "review");
    if (!row?.reviewId || row.headOid !== input.headOid || row.reviewedHeadOid !== input.headOid
      || row.policyKey !== input.policyKey || row.baseOid !== input.baseOid) {
      throw new Error("The current branch and base require verified independent review.");
    }
    const currentFork = await ports.inspect(input);
    if (row.sourceRange) {
      if (!await ports.equivalent?.(input, row.sourceRange)) throw new Error("The reviewed change is no longer equivalent.");
      input = { ...input, ...row.sourceRange };
    }
    const { attempt, repairs } = journal.settlement(input, row.reviewId);
    const result = await ports.readReview(input, attempt);
    if (!result || attempt.turnId !== row.turnId) throw new Error("Restore the original managed review.");
    const { review, mergeBase } = validateReview(input, attempt, result);
    const expectedFork = row.sourceRange ? await ports.mergeBase?.(input) : currentFork;
    if (mergeBase !== expectedFork || review.id !== row.reviewId || review.status !== "handled"
      || review.items.some((item) => item.status !== "addressed" || !item.resolution?.note.trim() || item.resolution.actor === "system")
      || (review.items.length && (!repairs.length || review.fixedThroughCommit !== input.headOid
        || review.fixedThroughAt !== review.resolution?.at))) {
      throw new Error("The managed review no longer covers this branch. Check every finding before publication.");
    }
    let head = attempt.headOid;
    for (const [index, repair] of repairs.entries()) {
      const to = repairs[index + 1]?.headOid ?? input.headOid;
      const proof = investigationProof("FACTORY_EVIDENCE " + JSON.stringify(journal.proof(repair)), repair, to);
      if (repair.headOid !== head || repair.reviewId !== review.id
        || (index === repairs.length - 1 && review.items.some((item) => !proof.verified.has(item.id)))) {
        throw new Error("Repair verification does not cover the current findings.");
      }
      if (to !== head) await ports.verifySignedRange(input, head, to, proof.commits);
      head = to;
    }
    if (head !== input.headOid) throw new Error("The branch advanced after review.");
  }
  async function reuse(input: FactoryLaunchInput, source: { headOid: string; baseOid: string }) {
    const audit = input.item.run?.done.find(row => row.stepId === "investigate");
    if (!audit?.auditClaimId || !await ports.equivalent?.(input, source)) return false;
    const original = { ...input, ...source, claimId: audit.auditClaimId };
    const reviewed = input.item.run?.done.find(row => row.stepId === "review");
    const reviewSource = reviewed?.sourceRange ?? (reviewed?.baseOid ? { headOid: reviewed.headOid, baseOid: reviewed.baseOid } : undefined);
    const repair = reviewed?.reviewId && reviewSource
      && journal.settlement({ ...input, ...reviewSource }, reviewed.reviewId).repairs.at(-1);
    const attempt = repair || journal.attempt(original, 0);
    if (!attempt || attempt.turnId !== audit.turnId || attempt.claimId !== audit.auditClaimId) return false;
    const proof = investigationProof("FACTORY_EVIDENCE " + JSON.stringify(journal.proof(attempt)), attempt, source.headOid);
    if (proof.commits.length) await ports.verifySignedRange(original, attempt.headOid, source.headOid, proof.commits);
    if (reviewed && reviewSource) {
      const row = { ...reviewed, headOid: input.headOid, baseOid: input.baseOid, reviewedHeadOid: input.headOid, sourceRange: reviewSource };
      await validate({ ...input, item: { ...input.item, run: { ...input.item.run!, done: [row] } } });
    }
    return true;
  }
  return { advance, validate, reuse, onTerminal: (event: Parameters<Journal["onTerminal"]>[0]) => journal.onTerminal(event) };
}
