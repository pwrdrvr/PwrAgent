import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_REVIEW_ARTIFACT_NAME,
  MAX_REVIEW_ARTIFACT_BODY_BYTES,
  isValidArtifactCommitOid,
  parseGithubPullRequestArtifactTarget,
  sanitizePullRequestArtifactUrl,
  type ListPullRequestArtifactsRequest,
  type ListPullRequestArtifactsResponse,
  type PublishReviewArtifactRequest,
  type PublishReviewArtifactResponse,
  type PullRequestArtifactErrorCode,
  type PullRequestArtifactListItem,
  type PullRequestArtifactTarget,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import { isSafeExternalOpenUrl } from "../external-url-policy";
import { ForgeReadError, type ForgeRepository } from "./forge-tool-contract";
import type { ForgePrToolContext } from "./forge-pr-tool-shared";
import type { GithubPrToolClient } from "./github-pr-tool-client";

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export type PullRequestArtifactsServiceDeps = {
  isGithubEnabled: () => boolean;
  isHostAllowed: (host: string) => boolean;
  getGithubPrToolClient: () => Pick<GithubPrToolClient, "execute">;
  defaultMergeMethod?: () => "merge" | "squash" | "rebase";
  tempRoot?: string;
};

type RawArtifactRecord = {
  number?: unknown;
  name?: unknown;
  type?: unknown;
  commitOid?: unknown;
  creator?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  url?: unknown;
};

function mapForgeErrorCode(code: ForgeReadError["code"]): PullRequestArtifactErrorCode {
  switch (code) {
    case "unsupported_provider":
      return "unsupported_provider";
    case "provider_disabled":
      return "provider_disabled";
    case "unauthenticated":
      return "unauthenticated";
    case "not_found":
      return "not_found";
    case "forbidden":
      return "forbidden";
    case "rate_limited":
      return "rate_limited";
    case "invalid_arguments":
      return "invalid_arguments";
    case "unavailable":
      return "unavailable";
    default:
      return "failed";
  }
}

function toSafeArtifactListItem(
  raw: RawArtifactRecord | undefined,
  pr: PullRequestArtifactTarget,
): PullRequestArtifactListItem | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const number = typeof raw.number === "number" && Number.isSafeInteger(raw.number) && raw.number >= 1
    ? raw.number
    : undefined;
  if (number === undefined) return undefined;
  const url = sanitizePullRequestArtifactUrl(raw.url, pr, number);
  if (!url || !isSafeExternalOpenUrl(url)) return undefined;
  const name = typeof raw.name === "string" && raw.name.trim()
    ? raw.name.trim().slice(0, 256)
    : `Artifact #${number}`;
  return {
    number,
    name,
    ...(typeof raw.type === "string" && raw.type.trim() ? { type: raw.type.trim().slice(0, 40) } : {}),
    ...(raw.commitOid === null
      ? { commitOid: null }
      : typeof raw.commitOid === "string" && raw.commitOid.trim()
        ? { commitOid: raw.commitOid.trim().slice(0, 64) }
        : {}),
    ...(typeof raw.creator === "string" && raw.creator.trim() ? { creator: raw.creator.trim().slice(0, 120) } : {}),
    ...(typeof raw.createdAt === "string" && raw.createdAt.trim() ? { createdAt: raw.createdAt.trim().slice(0, 40) } : {}),
    ...(typeof raw.updatedAt === "string" && raw.updatedAt.trim() ? { updatedAt: raw.updatedAt.trim().slice(0, 40) } : {}),
    url,
  };
}

function validateArtifactName(raw: unknown): string | undefined {
  if (raw === undefined) {
    return DEFAULT_REVIEW_ARTIFACT_NAME;
  }
  if (typeof raw !== "string" || hasControlChar(raw)) {
    return undefined;
  }
  const candidate = raw.trim();
  if (
    candidate.length === 0
    || candidate.length > 255
    || candidate === "."
    || candidate === ".."
  ) {
    return undefined;
  }
  return candidate;
}

/**
 * On-demand main-process service for GitHub Pull Request Artifacts UI actions.
 *
 * - Never schedules background polling or writes to SQLite.
 * - Reuses `GithubPrToolClient` / `ForgeCiClient` (ETag 304 caching, shared rate
 *   limit & cooldown admission, bounded conditional cache).
 * - Never forwards artifact `body` or raw `embedded_html` to the Electron renderer.
 */
export class PullRequestArtifactsService {
  constructor(private readonly deps: PullRequestArtifactsServiceDeps) {}

  private buildContext(repository: ForgeRepository, directories: string[]): ForgePrToolContext {
    return {
      repository,
      directories,
      attached: [],
      privateRoots: [],
      defaultMergeMethod: this.deps.defaultMergeMethod ?? (() => "squash"),
    };
  }

  async listPullRequestArtifacts(
    request: ListPullRequestArtifactsRequest,
  ): Promise<ListPullRequestArtifactsResponse> {
    const target = parseGithubPullRequestArtifactTarget(request?.pr);
    if (!target || !isSafeExternalOpenUrl(target.artifactsTabUrl)) {
      return {
        ok: false,
        code: "unsupported_provider",
        message: "Pull request artifacts are only available on GitHub.",
      };
    }
    if (!this.deps.isGithubEnabled()) {
      return {
        ok: false,
        code: "provider_disabled",
        message: "GitHub is disabled in Settings → Git.",
        artifactsTabUrl: target.artifactsTabUrl,
      };
    }
    if (!this.deps.isHostAllowed(target.host)) {
      return {
        ok: false,
        code: "forbidden",
        message: `GitHub host ${target.host} is not enabled in Settings → Git.`,
        artifactsTabUrl: target.artifactsTabUrl,
      };
    }

    const repository: ForgeRepository = {
      provider: "github",
      host: target.host,
      owner: target.org,
      repo: target.repo,
    };
    const commitOid = request.commitOid === "current" ? "current" : "all";

    try {
      const response = await this.deps.getGithubPrToolClient().execute(
        "list_pull_request_artifacts",
        {
          number: target.number,
          commitOid,
          includeBody: false,
          page: 1,
          perPage: 100,
        },
        this.buildContext(repository, []),
      ) as { artifacts?: RawArtifactRecord[]; nextPage?: number | null };

      const artifacts = Array.isArray(response?.artifacts)
        ? response.artifacts
          .map((item) => toSafeArtifactListItem(item, request.pr))
          .filter((item): item is PullRequestArtifactListItem => item !== undefined)
        : [];
      return {
        ok: true,
        artifacts,
        hasMore: typeof response?.nextPage === "number",
        artifactsTabUrl: target.artifactsTabUrl,
      };
    } catch (error) {
      if (error instanceof ForgeReadError) {
        return {
          ok: false,
          code: mapForgeErrorCode(error.code),
          message: error.message,
          artifactsTabUrl: target.artifactsTabUrl,
        };
      }
      return {
        ok: false,
        code: "failed",
        message: error instanceof Error ? error.message : "Could not load pull request artifacts.",
        artifactsTabUrl: target.artifactsTabUrl,
      };
    }
  }

  async publishPullRequestReviewArtifact(
    request: PublishReviewArtifactRequest,
  ): Promise<PublishReviewArtifactResponse> {
    const target = parseGithubPullRequestArtifactTarget(request?.pr);
    if (!target || !isSafeExternalOpenUrl(target.artifactsTabUrl)) {
      return {
        ok: false,
        code: "unsupported_provider",
        message: "Pull request artifacts are only available on GitHub.",
      };
    }
    if (!this.deps.isGithubEnabled()) {
      return {
        ok: false,
        code: "provider_disabled",
        message: "GitHub is disabled in Settings → Git.",
      };
    }
    if (!this.deps.isHostAllowed(target.host)) {
      return {
        ok: false,
        code: "forbidden",
        message: `GitHub host ${target.host} is not enabled in Settings → Git.`,
      };
    }

    const artifactName = validateArtifactName(request.artifactName);
    if (!artifactName) {
      return {
        ok: false,
        code: "invalid_arguments",
        message: "Artifact name must be 1–255 characters without control characters or dot segments.",
      };
    }
    if (typeof request.markdownBody !== "string" || !request.markdownBody.trim()) {
      return {
        ok: false,
        code: "invalid_arguments",
        message: "Review summary body cannot be empty.",
      };
    }
    if (request.markdownBody.includes("\0")) {
      return {
        ok: false,
        code: "invalid_arguments",
        message: "Review summary body must be valid UTF-8 text.",
      };
    }
    if (Buffer.byteLength(request.markdownBody, "utf8") > MAX_REVIEW_ARTIFACT_BODY_BYTES) {
      return {
        ok: false,
        code: "invalid_arguments",
        message: "Review summary exceeds the 1 MiB pull request artifact limit.",
      };
    }
    if (request.commitOid !== undefined && !isValidArtifactCommitOid(request.commitOid)) {
      return {
        ok: false,
        code: "invalid_arguments",
        message: "commitOid must be a full 40- or 64-character hex commit SHA or empty string.",
      };
    }

    const repository: ForgeRepository = {
      provider: "github",
      host: target.host,
      owner: target.org,
      repo: target.repo,
    };

    const tempBase = this.deps.tempRoot ?? os.tmpdir();
    let stageDir: string | undefined;
    let staged = false;
    try {
      stageDir = await fs.mkdtemp(path.join(tempBase, "pwragent-review-artifact-"));
      const bodyFile = path.join(stageDir, "review-summary.md");
      await fs.writeFile(bodyFile, request.markdownBody, "utf8");
      staged = true;
      const response = await this.deps.getGithubPrToolClient().execute(
        "publish_pull_request_artifact",
        {
          number: target.number,
          artifactName,
          artifactType: "generic",
          bodyFile,
          ...(request.commitOid !== undefined ? { commitOid: request.commitOid } : {}),
        },
        this.buildContext(repository, [stageDir]),
      ) as { created?: boolean; artifact?: RawArtifactRecord };

      const artifact = toSafeArtifactListItem(response?.artifact, request.pr);
      if (!artifact) {
        return {
          ok: false,
          code: "failed",
          message: "GitHub returned an incomplete pull request artifact response.",
        };
      }
      return {
        ok: true,
        created: response?.created !== false,
        artifact,
        artifactsTabUrl: target.artifactsTabUrl,
      };
    } catch (error) {
      if (error instanceof ForgeReadError) {
        return {
          ok: false,
          code: mapForgeErrorCode(error.code),
          message: error.message,
        };
      }
      return {
        ok: false,
        code: "failed",
        message: !staged
          ? "Could not stage review artifact for upload."
          : error instanceof Error
            ? error.message
            : "Could not publish review artifact.",
      };
    } finally {
      if (stageDir) {
        await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}
