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

const MAX_AVAILABLE_MODELS_PREVIEW = 20;
const MAX_AVAILABLE_MODELS_PREVIEW_CHARS = 512;
const MAX_PARSE_PREFIX_CHARS = 4_096;

function formatAvailableModelsPreview(availableModels: readonly string[] | undefined): string {
  if (!availableModels || availableModels.length === 0) {
    return "none discovered; refresh the provider catalog and retry";
  }
  const shown: string[] = [];
  let charCount = 0;
  for (const model of availableModels) {
    if (shown.length >= MAX_AVAILABLE_MODELS_PREVIEW) {
      break;
    }
    const separatorChars = shown.length > 0 ? 2 : 0;
    if (shown.length > 0 && charCount + separatorChars + model.length > MAX_AVAILABLE_MODELS_PREVIEW_CHARS) {
      break;
    }
    shown.push(model);
    charCount += separatorChars + model.length;
  }
  const omitted = availableModels.length - shown.length;
  return omitted > 0 ? `${shown.join(", ")}, ... (+${omitted} more)` : shown.join(", ");
}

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
  const available = formatAvailableModelsPreview(params.availableModels);
  return `model="${params.model}" is not available for backend="${params.backend}". Available models: ${available}.`;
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
  if (!trimmed) {
    return undefined;
  }
  const sample = trimmed.length > MAX_PARSE_PREFIX_CHARS
    ? trimmed.slice(0, MAX_PARSE_PREFIX_CHARS)
    : trimmed;
  const admissionMatch = /model="([^"]{1,256})" is not available for backend="([^"]{1,128})"/u.exec(sample);
  if (admissionMatch) {
    const model = admissionMatch[1]?.trim();
    const backend = admissionMatch[2]?.trim();
    if (model) {
      return { model, ...(backend ? { backend } : {}) };
    }
  }
  const reviewMatch = /Selected review model is not available for ([^:]{1,128}): (.{1,256}?)(?:\.\s+(?:Available models:|Model discovery)|$)/u.exec(sample);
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
