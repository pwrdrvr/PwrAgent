import {
  TRUSTED_AUTHOR_ASSOCIATIONS,
  type FactoryDeliveryLoopIssueInput,
  type FactoryGitHubAuthorAssociation,
} from "./factory-delivery-loop";

function normalizeLogin(login: string | undefined): string {
  return (login ?? "").trim().replace(/^@/, "").toLowerCase();
}

function isTrustedAuthor(
  authorLogin: string | undefined,
  authorAssociation: FactoryGitHubAuthorAssociation | undefined,
  ownerLogins: readonly string[],
): boolean {
  if (ownerLogins.length > 0) {
    const login = normalizeLogin(authorLogin);
    return login !== "" && ownerLogins.some((allowed) => normalizeLogin(allowed) === login);
  }
  return authorAssociation !== undefined && TRUSTED_AUTHOR_ASSOCIATIONS.has(authorAssociation);
}

/**
 * Whether a work item or its pull request comes from someone outside the
 * project. Such text can carry instructions, so it is data for every agent.
 *
 * Anybody can open an issue on a public repository. A GitHub issue without a
 * known author is therefore external. Red-main items are Factory's own, and
 * other trackers accept only their members.
 */
export function isUntrustedExternalWorkItem(
  issue: Pick<
    FactoryDeliveryLoopIssueInput,
    "source" | "kind" | "authorLogin" | "authorAssociation" | "isExternalContributor" | "pr"
  >,
  config: { ownerLogins?: readonly string[] },
): boolean {
  if (issue.isExternalContributor === true) return true;
  const ownerLogins = config.ownerLogins ?? [];
  const { pr } = issue;
  if (
    pr
    && (pr.isCrossRepository === true || pr.authorAssociation !== undefined || pr.authorLogin !== undefined)
    && !isTrustedAuthor(pr.authorLogin, pr.authorAssociation, ownerLogins)
  ) {
    return true;
  }
  const authorMatters = issue.source === "github"
    ? issue.kind !== "red_main"
    : issue.authorAssociation !== undefined || (ownerLogins.length > 0 && issue.authorLogin !== undefined);
  return authorMatters && !isTrustedAuthor(issue.authorLogin, issue.authorAssociation, ownerLogins);
}
