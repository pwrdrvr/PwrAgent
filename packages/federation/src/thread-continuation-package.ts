import { isAcpBackendId } from "@pwragent/shared/contracts/navigation";
import type { ThreadHandoffPackageV3 } from "@pwragent/shared/contracts/thread-instance-handoff";
import type { CausalMessagingContext } from "@pwragent/shared/messaging-causal-context";
import {
  THREAD_HANDOFF_INSTRUCTIONS_MAX_LENGTH,
  THREAD_HANDOFF_SUMMARY_MAX_LENGTH,
} from "@pwragent/shared/thread-handoff-continuation";
import { validateGitBundleMetadata } from "./git-bundle-handoff";
import { THREAD_HANDOFF_MAX_BYTES, validateHandoffRelativePath } from "./thread-handoff-package";

/**
 * PWC1: magic, uint32 manifest length, UTF-8 manifest JSON, then the raw Git
 * bundle and the raw workspace archive. Both are already compressed, so
 * nothing is compressed again and nothing is base64-encoded.
 */
const CONTINUATION_MAGIC = Buffer.from("PWC1");
/**
 * Summary and prompt (64 KiB each in UTF-16, up to 6x in JSON-escaped UTF-8)
 * plus up to 10,000 Git bundle prerequisites (~430 KiB).
 */
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const isBackend = (value: unknown): boolean =>
  typeof value === "string" && (value === "codex" || value === "claude" || isAcpBackendId(value));

export type ThreadContinuationSections = {
  bundle?: Buffer;
  archive?: Buffer;
};

export function isContinuationHandoff(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.subarray(0, 4).equals(CONTINUATION_MAGIC);
}

export function encodeContinuationHandoff(manifest: ThreadHandoffPackageV3, sections: ThreadContinuationSections): Buffer {
  validateContinuationManifest(manifest, sections);
  const bundle = sections.bundle ?? Buffer.alloc(0);
  const archive = sections.archive ?? Buffer.alloc(0);
  const json = Buffer.from(JSON.stringify({
    ...manifest,
    sections: { bundleBytes: bundle.length, archiveBytes: archive.length },
  }));
  if (json.length > MAX_MANIFEST_BYTES) throw new Error("The handoff manifest is too large.");
  const prefix = Buffer.alloc(8);
  CONTINUATION_MAGIC.copy(prefix);
  prefix.writeUInt32BE(json.length, 4);
  const bytes = Buffer.concat([prefix, json, bundle, archive]);
  if (bytes.length > THREAD_HANDOFF_MAX_BYTES) {
    throw new Error(`This thread's handoff is ${Math.ceil(bytes.length / (1024 * 1024))} MiB, over the 128 MiB limit. Push the branch, then retry.`);
  }
  return bytes;
}

export function decodeContinuationHandoff(bytes: Buffer): { manifest: ThreadHandoffPackageV3 } & ThreadContinuationSections {
  if (bytes.length > THREAD_HANDOFF_MAX_BYTES) throw new Error("The handoff exceeds 128 MiB.");
  if (!isContinuationHandoff(bytes) || bytes.length < 8) throw new Error("Not a continuation handoff.");
  const length = bytes.readUInt32BE(4);
  if (length > MAX_MANIFEST_BYTES || 8 + length > bytes.length) throw new Error("Invalid handoff manifest length.");
  const parsed = JSON.parse(bytes.subarray(8, 8 + length).toString("utf8")) as ThreadHandoffPackageV3 & {
    sections?: { bundleBytes?: unknown; archiveBytes?: unknown };
  };
  const { sections, ...manifest } = parsed;
  const bundleBytes = sections?.bundleBytes;
  const archiveBytes = sections?.archiveBytes;
  const start = 8 + length;
  if (!Number.isSafeInteger(bundleBytes) || !Number.isSafeInteger(archiveBytes)
    || (bundleBytes as number) < 0 || (archiveBytes as number) < 0
    || start + (bundleBytes as number) + (archiveBytes as number) !== bytes.length) {
    throw new Error("Invalid handoff section lengths.");
  }
  const bundle = bytes.subarray(start, start + (bundleBytes as number));
  const archive = bytes.subarray(start + (bundleBytes as number));
  const result = {
    manifest,
    ...(bundle.length ? { bundle } : {}),
    ...(archive.length ? { archive } : {}),
  };
  validateContinuationManifest(manifest, result);
  return result;
}

function isCausalContext(value: CausalMessagingContext): boolean {
  if (!value || typeof value !== "object") return false;
  const source = value.causalMessagingSource;
  if (value.causalMessagingAmbiguous !== undefined) return value.causalMessagingAmbiguous === true && source === undefined;
  return Boolean(source) && typeof source === "object"
    && [source.ownerId, source.requestId].every((id) => typeof id === "string" && id.length > 0 && id.length <= 1024)
    && [source.instanceId, source.connectionId, source.surfaceSelector]
      .every((id) => id === undefined || (typeof id === "string" && id.length <= 1024));
}

/** Checks everything a peer sent before any of it is used. */
export function validateContinuationManifest(value: ThreadHandoffPackageV3, sections: ThreadContinuationSections): void {
  const continuation = value?.continuation;
  if (!value || value.version !== 3
    || typeof value.handoffId !== "string" || !/^[0-9a-f-]{36}$/.test(value.handoffId)
    || typeof value.sourceThreadId !== "string" || !value.sourceThreadId || value.sourceThreadId.length > 512
    || !isBackend(value.sourceBackend)
    || typeof value.sourceMachine !== "string" || !value.sourceMachine || value.sourceMachine.length > 256
    || (value.title !== undefined && (typeof value.title !== "string" || value.title.length > 1000))
    || !continuation || typeof continuation !== "object"
    || !isBackend(continuation.backend)
    || (continuation.model !== undefined && (typeof continuation.model !== "string" || continuation.model.length > 256))
    || (continuation.reasoningEffort !== undefined && (typeof continuation.reasoningEffort !== "string" || continuation.reasoningEffort.length > 64))
    || (continuation.executionMode !== undefined && !["default", "auto", "full-access"].includes(continuation.executionMode))
    || (continuation.requestedBy !== undefined && !isCausalContext(continuation.requestedBy))
    || !["agent", "digest"].includes(continuation.summarySource)
    || typeof continuation.summary !== "string" || !continuation.summary.trim()
    || continuation.summary.length > THREAD_HANDOFF_SUMMARY_MAX_LENGTH
    || typeof continuation.prompt !== "string" || !continuation.prompt.trim()
    || continuation.prompt.length > THREAD_HANDOFF_SUMMARY_MAX_LENGTH + THREAD_HANDOFF_INSTRUCTIONS_MAX_LENGTH + 4_000) {
    throw new Error("Unsupported or invalid thread handoff package. Update PwrAgent on both machines and retry.");
  }
  if (Boolean(value.git) !== Boolean(sections.bundle?.length)) throw new Error("The handoff's Git bundle is missing or unexpected.");
  if (value.git) {
    validateGitBundleMetadata(value.git);
    if (value.git.cwdRelative !== undefined) validateHandoffRelativePath(value.git.cwdRelative);
  }
  if (Boolean(value.workspace) !== Boolean(sections.archive?.length)) throw new Error("The handoff's workspace archive is missing or unexpected.");
  if (value.workspace !== undefined) {
    if (value.git || !["tar.gz", "zip"].includes(value.workspace.format)
      || !Array.isArray(value.workspace.warnings) || value.workspace.warnings.length > 100
      || value.workspace.warnings.some((warning) => typeof warning !== "string" || warning.length > 2000)) {
      throw new Error("Invalid non-Git handoff workspace.");
    }
  }
}
