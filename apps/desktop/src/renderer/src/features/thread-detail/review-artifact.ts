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

// Reviewers also quote filenames in prose, code spans and link destinations.
// Preserve repository-relative references and web URLs. Never use the
// clipboard's absolute-path fallback for a file outside the reviewed roots.
function publicText(text: string, roots: string[]): string {
  // A quoted filename can contain spaces, including in the checkout itself.
  const unquoted = text.replace(
    /([`"'])((?:file:\/\/|[a-z]:[\\/]|\\\\|~?\/)[^`"'\r\n]+?)\1/giu,
    (_, quote: string, path: string) => quote + (publicLocation(path, roots) || "[local path]") + quote,
  );
  return unquoted.replace(
    /(^|[\s`"'(<[=*,;|—{]|:(?!\/\/))((?:file:\/\/|[a-z]:[\\/]|\\\\|~?\/)[^\s`"'<>)\]*,;|—{}]+)/giu,
    (_, prefix: string, path: string) => prefix + (publicLocation(path, roots) || "[local path]"),
  );
}

function field(value: string | undefined): string {
  const text = value?.trim().replace(/[\s`]+/gu, " ");
  return text && publicText(text, []) === text ? text : "Not recorded";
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
    summary: "Code review",
    body: publicText(model.body, roots),
    findings: model.findings.map((finding) => ({
      ...finding,
      title: publicText(finding.title, roots),
      body: publicText(finding.body, roots),
      code_location: {
        ...finding.code_location,
        absolute_file_path: publicLocation(finding.code_location.absolute_file_path, roots),
      },
    })),
  }, rows);
  return { markdownBody, ...(commitOid ? { commitOid } : {}) };
}
