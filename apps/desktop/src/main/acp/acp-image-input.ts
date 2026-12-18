// What an ACP prompt tells the model about an attached image.
//
// PwrAgent sends an image as an ACP image block next to a short text line
// naming it. A model that can view images reads the name beside the picture.
// A model that cannot gets only the line, so the line itself has to say that
// the picture is out of reach: `[Local image: shot.png]` reads like a file on
// disk, and a text-only model went looking for it with `find /`.
//
// OpenCode 1.19.6 advertises `promptCapabilities.image: true` whatever model
// a session runs. For a model whose `modalities.input` lacks `image`, and for
// one with no `modalities` at all, it replaces the image block with the text
// `ERROR: Cannot read "image" (this model does not support image input).
// Inform the user.` and still forwards PwrAgent's text line (captured in
// apps/desktop/docs/protocol-captures.md, "OpenCode image blocks for a
// text-only model"). The per-model answer therefore comes from the config
// PwrAgent stages for OpenCode, not from the agent's capabilities.

import type { BackendAcpRuntimeCapabilities, BackendModelOption } from "@pwragent/shared/contracts/backend";
import type { OpenCodeConfigDocument } from "./opencode-provider-config.js";

/**
 * `viewable`: the model receives the image. `unviewable`: the agent takes the
 * image block but the model never sees it, and must be told so. `refused`:
 * the agent declared `promptCapabilities.image: false`, so the block itself
 * must not be sent and the model is told the same. `unknown`: PwrAgent has
 * no metadata either way and keeps the plain name line.
 */
export type AcpImageInput = "viewable" | "unviewable" | "refused" | "unknown";

/** Whether the model behind `input` never sees the image. */
export function acpImageInputUnviewable(input: AcpImageInput | undefined): boolean {
  return input === "unviewable" || input === "refused";
}

export function resolveAcpImageInput(params: {
  runtimeCapabilities?: BackendAcpRuntimeCapabilities;
  /** The model the turn runs on, as the agent names it. */
  model?: string;
  /** That model's picker option, when the agent lists one. */
  modelOption?: Pick<BackendModelOption, "supportsImage">;
  /** The config document OpenCode was (or will be) launched with. */
  openCodeConfig?: OpenCodeConfigDocument;
}): AcpImageInput {
  if (params.runtimeCapabilities?.agentCapabilities?.prompt?.image === false) {
    return "refused";
  }
  if (params.modelOption?.supportsImage === false) {
    return "unviewable";
  }
  const openCodeImage = openCodeModelSupportsImage(params.openCodeConfig, params.model);
  if (openCodeImage !== undefined) {
    return openCodeImage ? "viewable" : "unviewable";
  }
  if (params.modelOption?.supportsImage === true) {
    return "viewable";
  }
  return "unknown";
}

function findOpenCodeModelEntry(
  config: OpenCodeConfigDocument | undefined,
  model: string | undefined,
) {
  const trimmed = model?.trim();
  if (!config || !trimmed) return undefined;
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return undefined;
  const providerId = trimmed.slice(0, slash);
  const modelId = trimmed.slice(slash + 1);
  const provider = Object.hasOwn(config.provider, providerId) ? config.provider[providerId] : undefined;
  return provider && Object.hasOwn(provider.models, modelId) ? provider.models[modelId] : undefined;
}

/**
 * Whether OpenCode gives `<provider>/<model>` image input under `config`, or
 * undefined when the config does not define that model.
 */
function openCodeModelSupportsImage(
  config: OpenCodeConfigDocument | undefined,
  model: string | undefined,
): boolean | undefined {
  const entry = findOpenCodeModelEntry(config, model);
  // No `modalities` is text-only to OpenCode, the same as `["text"]`.
  return entry ? entry.modalities?.input.includes("image") === true : undefined;
}

/**
 * Context window (`limit.context`) configured for `<provider>/<model>` in
 * OpenCode's staged config, or undefined when the config does not specify one.
 */
export function openCodeModelContextWindow(
  config: OpenCodeConfigDocument | undefined,
  model: string | undefined,
): number | undefined {
  const context = findOpenCodeModelEntry(config, model)?.limit?.context;
  return typeof context === "number" && Number.isFinite(context) && context > 0 ? context : undefined;
}

/**
 * Marks each OpenCode model the config defines with whether it takes images
 * and its configured context window, so the composer and remote viewers see
 * accurate capabilities and limits. Models the config does not define are left
 * as they are.
 */
export function withOpenCodeModelImageSupport<
  T extends Pick<BackendModelOption, "id" | "supportsImage" | "contextWindow">,
>(
  models: readonly T[],
  config: OpenCodeConfigDocument | undefined,
): T[] {
  return models.map((model) => {
    const supportsImage = openCodeModelSupportsImage(config, model.id);
    const contextWindow = model.contextWindow === undefined
      ? openCodeModelContextWindow(config, model.id)
      : undefined;
    const needsImage = supportsImage !== undefined && model.supportsImage !== supportsImage;
    const needsContext = contextWindow !== undefined;
    if (!needsImage && !needsContext) return model;
    return {
      ...model,
      ...(needsImage ? { supportsImage } : {}),
      ...(needsContext ? { contextWindow } : {}),
    };
  });
}

/**
 * The line standing in for an image PwrAgent could not send inline, such as
 * a remote URL, when the model can view images.
 */
export const ACP_UNSENT_IMAGE_PLACEHOLDER = "[Image attachment]";

/** The line naming an attached local image for a model that can view it. */
export function formatAcpLocalImageLine(fileName: string): string {
  return `[Local image: ${fileName}]`;
}

/** The line standing in for an image the model cannot view. */
export function formatAcpUnviewableImageNotice(fileName: string): string {
  return `[Image attached: ${fileName}. ${UNVIEWABLE_IMAGE_INSTRUCTION}]`;
}

const UNVIEWABLE_IMAGE_INSTRUCTION =
  "This model cannot view images; ask the operator to describe it.";

const UNVIEWABLE_IMAGE_NOTICE_PATTERN =
  /^\[Image attached:\s*(.+)\. This model cannot view images; ask the operator to describe it\.\]$/u;

const LOCAL_IMAGE_LINE_PATTERN = /^\[Local image:\s*(.+)\]$/u;

/**
 * The file name in a line PwrAgent added for an attached image, in either
 * the current form or `[Local image: <name>]` from older transcripts.
 */
export function parseAcpImageLine(line: string): string | undefined {
  const trimmed = line.trim();
  const notice = UNVIEWABLE_IMAGE_NOTICE_PATTERN.exec(trimmed);
  if (notice) {
    return notice[1]?.trim() || undefined;
  }
  return LOCAL_IMAGE_LINE_PATTERN.exec(trimmed)?.[1]?.trim() || undefined;
}
