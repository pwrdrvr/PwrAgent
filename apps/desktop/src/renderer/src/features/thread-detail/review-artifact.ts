import type { AppServerReviewPullRequest } from "@pwragent/shared/contracts/normalized-app-server";
import {
  isValidArtifactCommitOid,
  parseGithubPullRequestArtifactTarget,
  type PublishReviewArtifactRequest,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import { formatPathRelativeToDirectories, isAbsolutePath } from "@pwragent/shared/path-display";
import { shortReviewSha } from "../../../../shared/review-command";
import { formatBackendLabel } from "../../lib/backend-label";
import { formatReviewedAt, formatReviewMarkdown, type ReviewClipboardModel } from "./review-clipboard";

// Both live and replayed PwrAgent results carry the managed-review id assigned
// by ManagedReviewService. A Codex reviewer can run through either path.
function reviewMethod(id: string, reviewer: ReviewClipboardModel["reviewer"]): string {
  if (id.startsWith("managed-review:") || reviewer?.backend.startsWith("acp:")) {
    return "PwrAgent review prompt";
  }
  if (reviewer?.backend === "claude") return "Claude Code built-in `/code-review`";
  if (reviewer?.backend === "codex") return "Codex built-in review";
  return "Not recorded";
}

function publicLocation(path: string, roots: string[]): string {
  const relative = formatPathRelativeToDirectories(path, roots).replaceAll("\\", "/");
  if (isAbsolutePath(relative) || /^(?:~\/|file:)/i.test(relative) || relative.split("/").includes("..")) {
    return "";
  }
  return relative;
}

// Outside the checkout, require a filesystem indicator. Case matters here
// because /users/123 can be an API route while /Users/ is a macOS home root.
const localPrefix = /(?:[Ff][Ii][Ll][Ee]:\/\/|[a-zA-Z]:[\\/]|\\\\|~\/|\/(?:Users|home|private|tmp|var|Volumes|opt|etc|mnt)\/)/u;
const quotedPath = new RegExp(/([`"'])/.source + localPrefix.source + /[^`"'\r\n]+/.source + "\\1", "gu");
const barePath = new RegExp(
  /(^|[\s`"'(<[=*,;|—{_]|:(?!\/\/))/.source + localPrefix.source + /[^\s`"'<>)\]*,;|—{}]+/.source,
  "gu",
);

// Match the complete checkout before tokenizing prose. A root may contain
// spaces or regex punctuation and may directly follow Markdown emphasis.
function reviewTextSanitizer(roots: string[]): (text: string) => string {
  const patterns = roots
    .map((root) => root.trim().replace(/[\\/]+$/u, ""))
    .filter((root) => isAbsolutePath(root))
    .sort((a, b) => b.length - a.length)
    .map((root) => root.split(/[\\/]/u).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\\\/]"));
  const webLink = /https?:\/\/[^\s<>"'`)?]+/iu;
  const known = patterns.length
    ? new RegExp(`${webLink.source}|(?:file://)?(${patterns.join("|")})([\\\\/]|(?![\\p{L}\\p{N}-]))`, "giu")
    : undefined;

  return (text) => {
    const relative = known
      ? text.replace(known, (match, root, separator) => {
          if (!root) return match; // Web link containing a checkout-like path.
          return separator ? "" : "[local path]";
        })
      : text;
    return relative.replace(quotedPath, "$1[local path]$1").replace(barePath, "$1[local path]");
  };
}

export function buildReviewArtifact(
  model: ReviewClipboardModel,
  pr: AppServerReviewPullRequest,
  entryId: string,
  machineName?: string,
): Pick<PublishReviewArtifactRequest, "markdownBody" | "commitOid"> {
  const target = parseGithubPullRequestArtifactTarget(pr);
  if (!target) throw new Error("Invalid GitHub pull request.");
  const { context, reviewer } = model;
  const roots = [context?.workspacePath, context?.repositoryPath].filter((root): root is string => Boolean(root));
  const publicText = reviewTextSanitizer(roots);
  function field(value: string | undefined): string {
    const text = value?.trim().replace(/[\s`]+/gu, " ");
    return text && !isAbsolutePath(text) && publicText(text) === text ? text : "Not recorded";
  }
  const repo = `https://${target.host}/${encodeURIComponent(target.org)}/${encodeURIComponent(target.repo)}`;
  const snapshot = context?.pullRequestSnapshot;
  const head = snapshot?.headCommit ?? context?.headCommit;
  const base = snapshot?.mergeBaseCommit ?? context?.baseCommit;
  const commitOid = head && isValidArtifactCommitOid(head) ? head : undefined;
  const rows = [
    `- **Pull request:** [${target.org}/${target.repo}#${target.number}](${repo}/pull/${target.number})`,
  ];
  if (commitOid && base && isValidArtifactCommitOid(base) && !context?.reviewedTree) {
    const range = `${shortReviewSha(base)}...${shortReviewSha(commitOid)}`;
    rows.push(`- **Reviewed diff:** [${range}](${repo}/compare/${base}...${commitOid})`);
  } else if (commitOid) {
    const label = context?.reviewedTree ? "Working tree based on" : "Commit";
    rows.push(`- **${label}:** [${shortReviewSha(commitOid)}](${repo}/commit/${commitOid})`);
  }
  const provider = field(reviewer && formatBackendLabel(reviewer.backend));
  rows.push(
    `- **Reviewer:** ${provider} · ${reviewMethod(entryId, reviewer)}`,
    `- **Model:** ${field(reviewer?.model)} · **Effort:** ${field(reviewer?.reasoningEffort)}`,
  );
  if (machineName?.trim()) rows.push(`- **Machine:** \`${field(machineName)}\``);
  const date = formatReviewedAt(model.createdAt);
  if (date) rows.push(`- **Reviewed at:** ${date}`);

  const markdownBody = formatReviewMarkdown({
    ...model,
    context: undefined,
    summary: model.partialTitle ?? "Code review",
    body: publicText(model.body),
    findings: model.findings.map((finding) => ({
      ...finding,
      title: publicText(finding.title),
      body: publicText(finding.body),
      code_location: {
        ...finding.code_location,
        absolute_file_path: publicLocation(finding.code_location.absolute_file_path, roots),
      },
    })),
  }, rows);
  return { markdownBody, ...(commitOid ? { commitOid } : {}) };
}
