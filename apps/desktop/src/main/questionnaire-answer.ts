import type { AppServerToolRequestUserInputAnswer } from "@pwragent/shared/contracts/normalized-app-server";

export function questionnaireAnswerStrings(answer: AppServerToolRequestUserInputAnswer | undefined): string[] {
  if (!Array.isArray(answer?.answers)) return [];
  return answer.answers.flatMap((value) => {
    const trimmed = typeof value === "string" ? value.trim() : "";
    return trimmed ? [trimmed] : [];
  });
}

/** An exclusive form field can carry a chosen option or Other text. */
export function validateExclusiveQuestionnaireAnswer(
  answer: AppServerToolRequestUserInputAnswer | undefined,
  values: readonly string[],
  isOptionLabel: (value: string) => boolean,
  hasScreenshots = false,
): void {
  if (answer?.kind === "text" || !values.some(isOptionLabel)) return;
  if (hasScreenshots) {
    throw new Error("Submit the screenshots as an Other answer, or remove them before choosing an option.");
  }
  if (values.some((value) => !isOptionLabel(value))) {
    throw new Error("Choose an option or submit an Other answer. This question accepts only one.");
  }
}
