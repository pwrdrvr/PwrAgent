import type {
  FactoryAutopilotEngine,
  FactoryAutopilotTransitionResult,
} from "@pwragent/owner-core/factory-autopilot-engine";
import {
  buildJevTriageRequest,
  classifyIntakeTriageDecision,
  collectIntakeItems,
  createDuplicateCandidateIndex,
  DEFAULT_INTAKE_SPEC_NEEDED_THRESHOLD,
  findDuplicateCandidates,
  resolveJevTriageResponse,
  toDeliveryLoopIntakeTriageRecord,
  type DuplicateCandidateIndex,
  type FactoryIntakeIssueInput,
  type FactoryIntakeTriageDecision,
  type FactoryRedMainInput,
  type JevTriageRawAnswers,
  type JevTriageSystemOneRequest,
} from "@pwragent/owner-core/factory-autopilot-triage";
import type { FactoryPolicy, FactoryRun, FactoryTriageRoute } from "@pwragent/shared/factory-autopilot";
import {
  computeDeliveryLoopContentFingerprint,
  type FactoryDeliveryLoopIntakeTriageRecord,
  type FactoryDeliveryLoopIssueInput,
} from "@pwragent/shared/factory-delivery-loop";
import { postSystemOne, type SystemOneTarget } from "../decision/system-one";

export interface FactoryAutopilotIntakePorts {
  /** Calls System One (Jev/Clef) with the parallel triage questions. */
  askJev(request: JevTriageSystemOneRequest): Promise<JevTriageRawAnswers>;

  /** Code writes the triage label (never the model). Called only in enforce mode. */
  applyLabel?(input: {
    run: FactoryRun;
    label: FactoryTriageRoute;
    duplicateOf?: string;
  }): Promise<void>;

  onTransition?: (result: FactoryAutopilotTransitionResult) => void | Promise<void>;
  onError?: (message: string, details?: Record<string, unknown>) => void;
  now?: () => number;
}

export interface FactoryAutopilotIntake {
  ingestBatch(input: {
    projectKey: string;
    repository: string;
    policy: FactoryPolicy;
    linearIssues?: readonly FactoryIntakeIssueInput[];
    githubIssues?: readonly FactoryIntakeIssueInput[];
    redMainRuns?: readonly FactoryRedMainInput[];
  }): { created: FactoryRun[]; total: number };

  triageIssueRun(input: {
    projectKey: string;
    runId: string;
    issue: { id: string; referenceLabel: string; title: string; body: string };
    existingIssues: ReadonlyArray<{ id: string; title: string; body?: string }>;
  }): Promise<FactoryAutopilotTransitionResult>;
}

/**
 * Default System One HTTP adapter for Jev triage requests.
 */
export function createSystemOneJevTriageClient(
  resolveTarget: () => Promise<SystemOneTarget | undefined>,
  fetchImpl?: typeof globalThis.fetch,
): FactoryAutopilotIntakePorts["askJev"] {
  return async (request) => {
    const target = await resolveTarget();
    if (!target) {
      throw new Error("No Jev or local System One decision provider is configured.");
    }
    const response = await postSystemOne(
      target,
      { state: request.state, questions: request.questions },
      { signal: AbortSignal.timeout(30_000), fetch: fetchImpl },
    );
    if (!response.ok) {
      throw new Error(`Jev triage returned HTTP ${response.status}.`);
    }
    const body = await response.json() as Record<string, unknown>;
    const rawAnswers = (body.answers && typeof body.answers === "object"
      ? body.answers
      : body) as Record<string, unknown>;
    return parseSystemOneAnswers(rawAnswers);
  };
}

function parseSystemOneAnswers(raw: Record<string, unknown>): JevTriageRawAnswers {
  const result: JevTriageRawAnswers = {};
  for (const key of ["route", "kind", "sensitive", "spec_needed", "answer_only", "duplicate_of"] as const) {
    const entry = raw[key];
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const probabilities = rec.probabilities && typeof rec.probabilities === "object" && !Array.isArray(rec.probabilities)
      ? Object.fromEntries(
        Object.entries(rec.probabilities as Record<string, unknown>)
          .filter(([, v]) => typeof v === "number" && Number.isFinite(v)) as Array<[string, number]>,
      )
      : undefined;
    result[key] = {
      choice: typeof rec.choice === "string"
        ? rec.choice
        : typeof rec.answer === "string"
          ? rec.answer
          : undefined,
      value: typeof rec.value === "number"
        ? rec.value
        : typeof rec.score === "number"
          ? rec.score
          : typeof rec.probability === "number"
            ? rec.probability
            : undefined,
      probabilities,
    };
  }
  return result;
}

/**
 * Connects Slice 4 intake collection (Linear/GitHub labeled issues + red main)
 * and parallel Jev triage (Choice/Noul questions with deterministic duplicate
 * candidates and code-written labels) to `FactoryAutopilotEngine`.
 */
export function createFactoryAutopilotIntake(
  engine: FactoryAutopilotEngine,
  ports: FactoryAutopilotIntakePorts,
): FactoryAutopilotIntake {
  const now = ports.now ?? Date.now;

  function ingestBatch(input: {
    projectKey: string;
    repository: string;
    policy: FactoryPolicy;
    linearIssues?: readonly FactoryIntakeIssueInput[];
    githubIssues?: readonly FactoryIntakeIssueInput[];
    redMainRuns?: readonly FactoryRedMainInput[];
  }): { created: FactoryRun[]; total: number } {
    const items = collectIntakeItems({
      policy: input.policy,
      repository: input.repository,
      linearIssues: input.linearIssues,
      githubIssues: input.githubIssues,
      redMainRuns: input.redMainRuns,
    });
    const created: FactoryRun[] = [];
    for (const item of items) {
      const started = engine.startIssueRun({
        projectKey: input.projectKey,
        repository: input.repository,
        source: item.source,
        title: item.title,
        policy: input.policy,
      });
      if (started.created) created.push(started.run);
    }
    return { created, total: items.length };
  }

  async function triageIssueRun(input: {
    projectKey: string;
    runId: string;
    issue: { id: string; referenceLabel: string; title: string; body: string };
    existingIssues: ReadonlyArray<{ id: string; title: string; body?: string }>;
  }): Promise<FactoryAutopilotTransitionResult> {
    const run = engine.readRun(input.projectKey, input.runId);
    if (!run) throw new Error(`Factory run ${input.runId} was not found.`);

    const candidates = findDuplicateCandidates(input.issue, input.existingIssues);
    const request = buildJevTriageRequest({
      reference: input.issue.referenceLabel,
      title: input.issue.title,
      body: input.issue.body,
      candidates,
    });

    const rawAnswers = await ports.askJev(request);
    const resolved = resolveJevTriageResponse({
      answers: rawAnswers,
      candidateIds: request.candidateIds,
      policy: run.policy,
      now: now(),
    });

    let labelWritten: string | undefined;
    // Code writes the label — never the model — and ONLY in enforce mode.
    if (run.policy.autopilot.mode === "enforce" && ports.applyLabel) {
      try {
        await ports.applyLabel({
          run,
          label: resolved.route,
          duplicateOf: resolved.duplicateOf !== "none" ? resolved.duplicateOf : undefined,
        });
        labelWritten = resolved.route;
      } catch (error) {
        ports.onError?.("Factory Autopilot failed to write triage label", {
          runId: run.id,
          label: resolved.route,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const transition = engine.applyEvent(input.projectKey, input.runId, {
      kind: "triage_completed",
      result: { ...resolved, ...(labelWritten ? { labelWritten } : {}) },
      at: now(),
    });

    if (transition.changed) {
      await ports.onTransition?.(transition);
    }
    return transition;
  }

  return {
    ingestBatch,
    triageIssueRun,
  };
}

export interface DeliveryLoopIntakeTriageResult {
  decision: FactoryIntakeTriageDecision;
  record: FactoryDeliveryLoopIntakeTriageRecord;
}

export interface DeliveryLoopIntakeTriager {
  triageIssue(input: {
    issue: Pick<FactoryDeliveryLoopIssueInput, "id" | "key" | "title" | "description">;
    existingIssues: ReadonlyArray<Pick<FactoryDeliveryLoopIssueInput, "id" | "key" | "title" | "description">>;
    specNeededThreshold?: number;
    sensitiveForcesHuman?: boolean;
  }): Promise<DeliveryLoopIntakeTriageResult>;
}

/**
 * Runs Jev / System One intake triage for a delivery-loop work item before
 * spinning up a builder worktree. Returns owner-validated routing decisions;
 * caller code writes labels and workflow states (never the model).
 */
export async function triageDeliveryLoopIssue(input: {
  askJev: FactoryAutopilotIntakePorts["askJev"];
  issue: Pick<FactoryDeliveryLoopIssueInput, "id" | "key" | "title" | "description">;
  existingIssues: ReadonlyArray<Pick<FactoryDeliveryLoopIssueInput, "id" | "key" | "title" | "description">>;
  duplicateIndex?: DuplicateCandidateIndex;
  specNeededThreshold?: number;
  sensitiveForcesHuman?: boolean;
  now?: number;
}): Promise<DeliveryLoopIntakeTriageResult> {
  const evaluatedAt = input.now ?? Date.now();
  const specNeededThreshold = input.specNeededThreshold ?? DEFAULT_INTAKE_SPEC_NEEDED_THRESHOLD;
  const sensitiveForcesHuman = input.sensitiveForcesHuman ?? true;

  const target = {
    id: input.issue.key,
    title: input.issue.title,
    body: input.issue.description ?? "",
  };
  const candidates = input.duplicateIndex
    ? input.duplicateIndex.findCandidates(target)
    : findDuplicateCandidates(
      target,
      input.existingIssues
        .filter((entry) => entry.id !== input.issue.id && entry.key !== input.issue.key)
        .map((entry) => ({
          id: entry.key,
          title: entry.title,
          body: entry.description ?? "",
        })),
    );

  const request = buildJevTriageRequest({
    reference: input.issue.key,
    title: input.issue.title,
    body: input.issue.description ?? "",
    candidates,
  });

  const rawAnswers = await input.askJev(request);
  const minimalPolicy = {
    triage: {
      specNeededThreshold,
      sensitiveForcesHuman,
    },
  } as FactoryPolicy;
  const resolved = resolveJevTriageResponse({
    answers: rawAnswers,
    candidateIds: request.candidateIds,
    policy: minimalPolicy,
    now: evaluatedAt,
  });
  const decision = classifyIntakeTriageDecision(resolved, { specNeededThreshold });
  const contentFingerprint = computeDeliveryLoopContentFingerprint(
    input.issue.title,
    input.issue.description,
  );
  const record = toDeliveryLoopIntakeTriageRecord(decision, { contentFingerprint });
  return { decision, record };
}

export function createDeliveryLoopIntakeTriager(options: {
  askJev: FactoryAutopilotIntakePorts["askJev"];
  now?: () => number;
}): DeliveryLoopIntakeTriager {
  const now = options.now ?? Date.now;
  // Cache pre-tokenized duplicate indices by `existingIssues` array identity so
  // triaging K issues against N existing issues in one tick runs in O(N + K)
  // tokenizations instead of O(K × N).
  const indexCache = new WeakMap<readonly object[], DuplicateCandidateIndex>();
  return {
    triageIssue: async (input) => {
      let duplicateIndex = indexCache.get(input.existingIssues);
      if (!duplicateIndex) {
        duplicateIndex = createDuplicateCandidateIndex(
          input.existingIssues.map((entry) => ({
            id: entry.key,
            title: entry.title,
            body: entry.description ?? "",
          })),
        );
        indexCache.set(input.existingIssues, duplicateIndex);
      }
      return await triageDeliveryLoopIssue({
        askJev: options.askJev,
        issue: input.issue,
        existingIssues: input.existingIssues,
        duplicateIndex,
        specNeededThreshold: input.specNeededThreshold,
        sensitiveForcesHuman: input.sensitiveForcesHuman,
        now: now(),
      });
    },
  };
}
