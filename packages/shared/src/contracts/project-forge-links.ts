import type { ForgeKind } from "../forge-product";

/**
 * What a link is to the project's checkout.
 *
 * - `repository`: the checkout's own repository, not known to be a fork.
 * - `fork`: the checkout's repository, which the forge says is a fork.
 * - `upstream`: the repository that fork came from, where its pull requests go.
 */
export type ProjectForgeLinkRole = "repository" | "fork" | "upstream";

/** One repository page a project card can open. */
export type ProjectForgeLink = {
  provider: ForgeKind;
  /** Lowercased web host, such as `github.com` or a GitLab server. */
  host: string;
  /** `owner/repo` (GitLab: `group/subgroup/repo`), as the forge names it when known. */
  nameWithOwner: string;
  /** The repository's https page. */
  url: string;
  role: ProjectForgeLinkRole;
  /** Whether the signed-in account can push there; absent when the forge did not say. */
  canPush?: boolean;
};

export type ReadProjectForgeLinksRequest = {
  /** A navigation directory key; main resolves its path from its own record. */
  directoryKey: string;
};

export type ReadProjectForgeLinksResponse =
  | { status: "ready"; links: ProjectForgeLink[] }
  | { status: "unavailable" };
