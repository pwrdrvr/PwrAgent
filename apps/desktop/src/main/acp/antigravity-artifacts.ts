import { open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  extractArtifactTitle,
  type ThreadArtifactDocument,
} from "@pwragent/shared/artifact-review";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  readSafeRegularFileBounded,
  SAFE_READ_OPEN_FLAGS,
} from "../host-path-safety";
import { antigravityThreadBrainRoots } from "../transcript-images";

const MARKDOWN_ARTIFACT_RE = /\.(?:md|markdown)$/i;
const MAX_TITLE_SCAN_BYTES = 16 * 1024;
const MAX_METADATA_BYTES = 64 * 1024;
const MAX_ARTIFACTS_PER_THREAD = 100;

type ParsedArtifactMetadata = {
  summary?: string;
  updatedAt?: string;
  updatedAtMs?: number;
  userFacing?: boolean;
  requestFeedback?: boolean;
};

function isInsideCanonicalRoot(candidatePath: string, canonicalRoot: string): boolean {
  const relative = path.relative(canonicalRoot, candidatePath);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function readSafeFilePrefix(
  resolvedPath: string,
  maxBytes: number,
): Promise<{ text: string; sizeBytes: number; mtimeMs: number } | undefined> {
  const handle = await open(resolvedPath, SAFE_READ_OPEN_FLAGS).catch(() => undefined);
  if (!handle) {
    return undefined;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return undefined;
    }
    const readLength = Math.min(stats.size, maxBytes);
    let text = "";
    if (readLength > 0) {
      const buffer = Buffer.alloc(readLength);
      const { bytesRead } = await handle.read(buffer, 0, readLength, 0);
      text = buffer.toString("utf8", 0, bytesRead);
    }
    return {
      text,
      sizeBytes: stats.size,
      mtimeMs: Number.isFinite(stats.mtimeMs) ? stats.mtimeMs : 0,
    };
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

async function readArtifactSidecarMetadata(
  canonicalRoot: string,
  artifactFilename: string,
): Promise<ParsedArtifactMetadata> {
  const metadataPath = path.join(canonicalRoot, `${artifactFilename}.metadata.json`);
  const resolvedMeta = await realpath(metadataPath).catch(() => undefined);
  if (!resolvedMeta || !isInsideCanonicalRoot(resolvedMeta, canonicalRoot)) {
    return {};
  }
  try {
    const { bytes } = await readSafeRegularFileBounded(resolvedMeta, {
      maxBytes: MAX_METADATA_BYTES,
    });
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const record = parsed as Record<string, unknown>;
    const summary = typeof record.summary === "string" && record.summary.trim()
      ? record.summary.trim()
      : undefined;
    const rawUpdatedAt = typeof record.updatedAt === "string" && record.updatedAt.trim()
      ? record.updatedAt.trim()
      : undefined;
    const parsedTime = rawUpdatedAt ? Date.parse(rawUpdatedAt) : Number.NaN;
    const updatedAtMs = Number.isFinite(parsedTime) ? parsedTime : undefined;
    const userFacing = typeof record.userFacing === "boolean" ? record.userFacing : undefined;
    const requestFeedback = typeof record.requestFeedback === "boolean"
      ? record.requestFeedback
      : undefined;
    return {
      ...(summary ? { summary } : {}),
      ...(rawUpdatedAt && updatedAtMs !== undefined ? { updatedAt: rawUpdatedAt, updatedAtMs } : {}),
      ...(userFacing !== undefined ? { userFacing } : {}),
      ...(requestFeedback !== undefined ? { requestFeedback } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Lists Markdown artifacts stored in an Antigravity thread's own brain
 * directory (`~/.gemini/antigravity-cli/brain/<id>`). Scoped strictly to this
 * thread's session id(s) with symlink escape protection so one thread can
 * never read another thread's artifacts.
 */
export async function listAntigravityThreadArtifacts(params: {
  backend: AppServerBackendKind;
  threadId: string;
  agentSessionId?: string;
  homeDir?: string;
}): Promise<ThreadArtifactDocument[]> {
  const roots = antigravityThreadBrainRoots(params);
  if (roots.length === 0) {
    return [];
  }

  const artifactsByRealPath = new Map<string, ThreadArtifactDocument>();

  for (const root of roots) {
    const canonicalRoot = await realpath(root).catch(() => undefined);
    if (!canonicalRoot) {
      continue;
    }
    const entries = await readdir(canonicalRoot, { withFileTypes: true }).catch(() => undefined);
    if (!entries) {
      continue;
    }

    for (const entry of entries) {
      if (artifactsByRealPath.size >= MAX_ARTIFACTS_PER_THREAD) {
        break;
      }
      // Top-level visible Markdown artifacts only; skip `.system_generated`,
      // `.user_uploaded`, `scratch`, hidden dotfiles, and subdirectories.
      if (entry.name.startsWith(".") || !MARKDOWN_ARTIFACT_RE.test(entry.name)) {
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) {
        continue;
      }

      const candidatePath = path.join(canonicalRoot, entry.name);
      const resolvedPath = await realpath(candidatePath).catch(() => undefined);
      if (
        !resolvedPath
        || !isInsideCanonicalRoot(resolvedPath, canonicalRoot)
        || !MARKDOWN_ARTIFACT_RE.test(resolvedPath)
        || artifactsByRealPath.has(resolvedPath)
      ) {
        continue;
      }

      const prefix = await readSafeFilePrefix(resolvedPath, MAX_TITLE_SCAN_BYTES);
      if (!prefix) {
        continue;
      }
      const metadata = await readArtifactSidecarMetadata(canonicalRoot, entry.name);
      const updatedAtMs = metadata.updatedAtMs ?? prefix.mtimeMs;
      const updatedAt = metadata.updatedAt
        ?? (updatedAtMs > 0 ? new Date(updatedAtMs).toISOString() : undefined);

      artifactsByRealPath.set(resolvedPath, {
        id: resolvedPath,
        name: entry.name,
        title: extractArtifactTitle(prefix.text, entry.name),
        path: resolvedPath,
        provider: "antigravity",
        ...(metadata.summary ? { summary: metadata.summary } : {}),
        ...(updatedAt ? { updatedAt } : {}),
        updatedAtMs,
        modifiedAtMs: prefix.mtimeMs,
        ...(metadata.userFacing !== undefined ? { userFacing: metadata.userFacing } : {}),
        ...(metadata.requestFeedback !== undefined ? { requestFeedback: metadata.requestFeedback } : {}),
        sizeBytes: prefix.sizeBytes,
      });
    }
  }

  return [...artifactsByRealPath.values()].sort((left, right) =>
    right.updatedAtMs - left.updatedAtMs || left.name.localeCompare(right.name));
}
