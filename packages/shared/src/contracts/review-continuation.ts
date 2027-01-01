/** PWF3 review bodies are bounded in UTF-8 bytes, not JS code units. */
export const REVIEW_STEP_BYTES = 32768;
export const REVIEW_STEP_TOO_LONG = "Shorten the next step to 32,768 UTF-8 bytes or fewer.";
export const REVIEW_STEP_ON_OWNER = "This next step is too long to display here. Edit the review on its owning computer.";

export function reviewStepTooLong(value?: string): boolean {
  return !!value && (value.length > REVIEW_STEP_BYTES
    || (value.length > REVIEW_STEP_BYTES / 3 && new TextEncoder().encode(value).length > REVIEW_STEP_BYTES));
}
