import {
  buildJevTriageRequest,
  classifyIntakeTriageDecision,
  createDuplicateCandidateIndex,
  DEFAULT_INTAKE_SPEC_NEEDED_THRESHOLD,
  findDuplicateCandidates,
  resolveJevTriageResponse,
  toDeliveryLoopIntakeTriageRecord,
  type DuplicateCandidateIndex,
  type FactoryIntakeTriageDecision,
  type JevTriageRawAnswers,
  type JevTriageSystemOneRequest,
} from "@pwragent/owner-core/factory-autopilot-triage";
import type { FactoryPolicy } from "@pwragent/shared/factory-autopilot";
import {
  computeDeliveryLoopContentFingerprint,
  type FactoryDeliveryLoopIntakeTriageRecord,
  type FactoryDeliveryLoopIssueInput,
} from "@pwragent/shared/factory-delivery-loop";
import { postSystemOne, type SystemOneTarget } from "../decision/system-one";

export type JevTriageRequester = (request: JevTriageSystemOneRequest) => Promise<JevTriageRawAnswers>;

/**
 * Default System One HTTP adapter for Jev intake triage requests.
 */
export function createSystemOneJevTriageClient(
  resolveTarget: () => Promise<SystemOneTarget | undefined>,
  fetchImpl?: typeof globalThis.fetch,
): JevTriageRequester {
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
    /** Sanitized reference material, such as Confluence PRD excerpts, for the request only. */
    context?: string;
  }): Promise<DeliveryLoopIntakeTriageResult>;
}

/**
 * Runs Jev / System One intake triage for a unified delivery-loop work item
 * (local to-do/brief, GitHub issue/red-main, or Linear issue) before spinning
 * up a builder worktree. Returns owner-validated routing decisions; caller code
 * writes labels and workflow states (never the model).
 */
export async function triageDeliveryLoopIssue(input: {
  askJev: JevTriageRequester;
  issue: Pick<FactoryDeliveryLoopIssueInput, "id" | "key" | "title" | "description">;
  existingIssues: ReadonlyArray<Pick<FactoryDeliveryLoopIssueInput, "id" | "key" | "title" | "description">>;
  duplicateIndex?: DuplicateCandidateIndex;
  specNeededThreshold?: number;
  sensitiveForcesHuman?: boolean;
  /** Reference material for the request; it never changes duplicates or the content fingerprint. */
  context?: string;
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
    // The request keeps 8 KiB of body; with PRD context, the description keeps half.
    body: input.context?.trim()
      ? `${(input.issue.description ?? "").slice(0, 4_000)}\n\n${input.context.trim()}`.trim()
      : input.issue.description ?? "",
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
  askJev: JevTriageRequester;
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
        ...(input.context ? { context: input.context } : {}),
        now: now(),
      });
    },
  };
}
