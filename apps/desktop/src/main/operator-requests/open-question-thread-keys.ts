import type { OperatorRequestService } from "./operator-request-service";

type OpenQuestionSource = Pick<OperatorRequestService, "getOpenQuestionThreadKeys">;

let source: OpenQuestionSource | undefined;
const EMPTY_OPEN_QUESTION_THREAD_KEYS: ReadonlySet<string> = new Set();

/** Set with the installed operator request service. The registry reads the
 * keys from here, because the service's runtime imports the registry. */
export function setOpenQuestionSource(current: OpenQuestionSource | undefined): void {
  source = current;
}

export function getLocalOpenQuestionThreadKeys(): ReadonlySet<string> {
  return source?.getOpenQuestionThreadKeys() ?? EMPTY_OPEN_QUESTION_THREAD_KEYS;
}
