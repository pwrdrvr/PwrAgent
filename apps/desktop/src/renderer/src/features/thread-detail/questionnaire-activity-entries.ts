import type {
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadQuestionnaireActivity } from "@pwragent/shared/contracts/navigation";
import {
  filterSyntheticEntriesForWindow,
  insertSyntheticEntriesByTime,
  type SyntheticTranscriptWindowOptions,
} from "./synthetic-transcript-entries";

export const QUESTIONNAIRE_ACTIVITY_ENTRY_PREFIX = "questionnaire:";

export function buildQuestionnaireActivityEntries(
  activities: ThreadQuestionnaireActivity[] | undefined,
): AppServerThreadActivityEntry[] {
  if (!activities || activities.length === 0) {
    return [];
  }
  return activities.map((activity) => {
    const completed =
      activity.status === "submitted" || activity.status === "cancelled";
    return {
      type: "activity",
      id: `${QUESTIONNAIRE_ACTIVITY_ENTRY_PREFIX}${activity.requestId}`,
      summary: summarizeQuestionnaireActivity(activity),
      createdAt: activity.updatedAt || activity.createdAt,
      status: completed ? "completed" : "in_progress",
      turn: activity.turnId
        ? {
            id: activity.turnId,
            status: completed ? "completed" : "in_progress",
            completedAt: completed ? activity.updatedAt : undefined,
          }
        : undefined,
      details: [
        {
          id: `${QUESTIONNAIRE_ACTIVITY_ENTRY_PREFIX}${activity.requestId}:details`,
          kind: "read",
          label:
            activity.status === "cancelled"
              ? "Questionnaire cancelled"
              : activity.status === "submitted"
                ? "Submitted answers"
                : "Questionnaire requested",
          markdown: buildQuestionnaireMarkdown(activity),
          status: completed ? "completed" : "in_progress",
        },
      ],
    };
  });
}

export function injectQuestionnaireActivities(
  entries: AppServerThreadEntry[],
  activities: ThreadQuestionnaireActivity[] | undefined,
  options?: SyntheticTranscriptWindowOptions,
): AppServerThreadEntry[] {
  const synthetic = filterSyntheticEntriesForWindow(
    entries,
    buildQuestionnaireActivityEntries(activities),
    options,
  );
  if (synthetic.length === 0) {
    return entries;
  }
  const candidateIds = new Set(synthetic.map((entry) => entry.id));
  const presentIds = new Set<string>();
  for (const entry of entries) {
    if (candidateIds.has(entry.id)) {
      presentIds.add(entry.id);
    }
  }
  const additions = presentIds.size === 0
    ? synthetic
    : synthetic.filter((entry) => !presentIds.has(entry.id));
  if (additions.length === 0) {
    return entries;
  }
  return insertSyntheticEntriesByTime(entries, additions);
}

function summarizeQuestionnaireActivity(
  activity: ThreadQuestionnaireActivity,
): string {
  if (activity.status === "cancelled") {
    return "Questionnaire cancelled";
  }
  if (activity.status === "submitted") {
    return "Questionnaire answered";
  }
  const count = activity.questions.length;
  return `Asked ${count} ${count === 1 ? "question" : "questions"}`;
}

function buildQuestionnaireMarkdown(activity: ThreadQuestionnaireActivity): string {
  const blocks = activity.questions.map((question, index) => {
    const prompt = [
      `${index + 1}. ${question.header}: ${question.question}`,
      formatAnswerLine(activity, question.id),
    ].filter(Boolean);
    if (activity.status === "pending" && question.options?.length) {
      prompt.push(
        ...question.options.map((option) =>
          option.description
            ? `- ${option.label}: ${option.description}`
            : `- ${option.label}`,
        ),
      );
    }
    return prompt.join("\n");
  });
  return blocks.join("\n\n");
}

function formatAnswerLine(
  activity: ThreadQuestionnaireActivity,
  questionId: string,
): string | undefined {
  if (activity.status === "pending") {
    return undefined;
  }
  const answers = activity.answers?.[questionId]?.answers ?? [];
  if (answers.length === 0) {
    return activity.status === "cancelled" ? "Answer: Cancelled" : "Answer: None";
  }
  return `Answer: ${answers.join(", ")}`;
}
