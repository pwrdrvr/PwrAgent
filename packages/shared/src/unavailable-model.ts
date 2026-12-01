/**
 * Shared formatting and parsing for unavailable/retired thread models across
 * owner admission, ACP runtime recovery, Desktop Composer, and Messaging.
 */

export const UNAVAILABLE_MODEL_SWITCH_COST_NOTE =
  "Switching models will likely pay the uncached cost of processing the context on the new model.";

export type ParsedUnavailableModelError = {
  model: string;
  backend?: string;
};

/**
 * Canonical error message thrown when an explicit model is absent from a
 * provider's catalog. Keep this shape stable so IPC, Federation, Desktop, and
 * Messaging can recognize it after Error serialization.
 */
export function formatUnavailableModelMessage(params: {
  backend: string;
  model: string;
  availableModels?: readonly string[];
}): string {
  const available = (params.availableModels ?? []).join(", ");
  return `model="${params.model}" is not available for backend="${params.backend}". Available models: ${available || "none discovered; refresh the provider catalog and retry"}.`;
}

/**
 * Recognizes PwrAgent's unavailable-model admission and runtime rejection
 * errors after serialization across IPC or Federation.
 */
export function parseUnavailableModelError(
  message: string | undefined,
): ParsedUnavailableModelError | undefined {
  if (!message) {
    return undefined;
  }
  const trimmed = message.trim();
  if (!trimmed || trimmed.length > 4_096) {
    return undefined;
  }
  const admissionMatch = /model="([^"]{1,256})" is not available for backend="([^"]{1,128})"/u.exec(trimmed);
  if (admissionMatch) {
    const model = admissionMatch[1]?.trim();
    const backend = admissionMatch[2]?.trim();
    if (model) {
      return { model, ...(backend ? { backend } : {}) };
    }
  }
  const reviewMatch = /Selected review model is not available for ([^:]{1,128}): (.{1,256}?)(?:\.\s+(?:Available models:|Model discovery)|$)/u.exec(trimmed);
  if (reviewMatch) {
    const backend = reviewMatch[1]?.trim();
    const model = reviewMatch[2]?.trim();
    if (model) {
      return { model, ...(backend ? { backend } : {}) };
    }
  }
  return undefined;
}

/**
 * Operator-facing recovery prompt when a thread's model is no longer offered.
 */
export function formatUnavailableModelRecoveryPrompt(params: {
  model: string;
  providerLabel: string;
  hasContext?: boolean;
}): string {
  const headline = `Model "${params.model}" is not available for ${params.providerLabel}.`;
  if (params.hasContext === false) {
    return `${headline} Choose an available model to continue.`;
  }
  return `${headline} Choose a new model to continue. ${UNAVAILABLE_MODEL_SWITCH_COST_NOTE}`;
}
