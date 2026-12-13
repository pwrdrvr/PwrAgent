import {
  forgeReferenceWebUrl,
  type ForgeIssueState,
  type ForgeIssueSummary,
  type ForgeReferenceIdentity,
  type ForgeStackLayerSummary,
  type ForgeStackSummary,
} from "@pwragent/shared/contracts/forge-references";
import { ForgeReadError, type ForgeRepository } from "./forge-tool-contract";
import type { ForgeReferenceFetchers, GithubNumberAnswer } from "./transcript-forge-references";

type GithubRequester = (repository: ForgeRepository, request: {
  path: string;
  graphql?: boolean;
  method?: "POST";
  body?: unknown;
  allowMissingPullRequestAliases?: readonly string[];
}) => Promise<unknown>;

type GitlabReader = (repository: ForgeRepository, endpoint: string) => Promise<unknown>;

/**
 * Each alias resolves one number. `issueOrPullRequest` is what tells the kinds
 * apart in GitHub's shared sequence; a stack is neither and answers NOT_FOUND.
 * `labels` is a connection, but ten labels on 25 aliases still costs one
 * rate-limit point. Owner, name and numbers are variables, never query text.
 */
export function buildGithubNumberKindQuery(numbers: readonly number[]): {
  query: string;
  variables: Record<string, string | number>;
  aliases: string[];
} {
  const aliases = numbers.map((_, index) => `n${index}`);
  const declarations = numbers.map((_, index) => `$v${index}: Int!`).join(", ");
  const selections = aliases.map((alias, index) =>
    `    ${alias}: issueOrPullRequest(number: $v${index}) { __typename`
    + " ... on Issue { number title url state stateReason createdAt closedAt labels(first: 10) { nodes { name } } }"
    + " ... on PullRequest { number } }").join("\n");
  const query = `query ForgeReferenceKinds($owner: String!, $name: String!, ${declarations}) {
  repository(owner: $owner, name: $name) {
${selections}
  }
}`;
  const variables: Record<string, string | number> = {};
  numbers.forEach((number, index) => {
    variables[`v${index}`] = number;
  });
  return { query, variables, aliases };
}

type GraphqlIssueNode = {
  __typename?: unknown;
  number?: unknown;
  title?: unknown;
  url?: unknown;
  state?: unknown;
  stateReason?: unknown;
  createdAt?: unknown;
  closedAt?: unknown;
  labels?: { nodes?: Array<{ name?: unknown } | null> | null } | null;
};

function epochMs(value: unknown): number | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > 0 ? at : undefined;
}

function text(value: unknown, max = 512): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

function labelsOf(names: unknown[]): string[] | undefined {
  const labels = names.map((name) => text(name, 100)).filter((name): name is string => Boolean(name)).slice(0, 20);
  return labels.length ? labels : undefined;
}

export function githubIssueState(state: unknown, reason: unknown): ForgeIssueState {
  if (state !== "CLOSED") return "open";
  return reason === "NOT_PLANNED" || reason === "DUPLICATE" ? "not_planned" : "completed";
}

/** Read the aliases of one `buildGithubNumberKindQuery` answer. */
export function readGithubNumberKindAnswer(
  repository: Pick<ForgeReferenceIdentity, "host" | "owner" | "repo">,
  numbers: readonly number[],
  response: unknown,
): Map<number, GithubNumberAnswer> | undefined {
  const data = (response as { data?: { repository?: Record<string, GraphqlIssueNode | null> | null } } | null)?.data;
  if (!data) return undefined;
  const answers = new Map<number, GithubNumberAnswer>();
  if (!data.repository) {
    for (const number of numbers) answers.set(number, { kind: "missing" });
    return answers;
  }
  numbers.forEach((number, index) => {
    const node = data.repository![`n${index}`];
    if (node === null) {
      answers.set(number, { kind: "absent" });
      return;
    }
    if (!node || typeof node !== "object") return;
    if (node.__typename === "PullRequest") {
      answers.set(number, { kind: "pull_request" });
      return;
    }
    if (node.__typename !== "Issue") return;
    const identity: ForgeReferenceIdentity = { forge: "github", host: repository.host, owner: repository.owner, repo: repository.repo, number };
    const createdAt = epochMs(node.createdAt);
    const closedAt = epochMs(node.closedAt);
    const title = text(node.title);
    const labels = labelsOf((node.labels?.nodes ?? []).map((label) => label?.name));
    answers.set(number, {
      kind: "issue",
      issue: {
        ...identity,
        kind: "issue",
        url: forgeReferenceWebUrl(identity, "issue"),
        state: githubIssueState(node.state, node.stateReason),
        ...(title ? { title } : {}),
        ...(createdAt ? { createdAt } : {}),
        ...(closedAt ? { closedAt } : {}),
        ...(labels ? { labels } : {}),
      },
    });
  });
  return answers;
}

type RawStackLayer = {
  number?: unknown;
  title?: unknown;
  state?: unknown;
  draft?: unknown;
  merged_at?: unknown;
  html_url?: unknown;
};

/** Read a `GET /repos/{owner}/{repo}/stacks/{number}` answer. Undefined unless every layer is whole. */
export function readGithubStackAnswer(identity: ForgeReferenceIdentity, value: unknown): ForgeStackSummary | undefined {
  const body = value && typeof value === "object"
    ? value as { open?: unknown; base?: { ref?: unknown } | null; pull_requests?: unknown }
    : undefined;
  if (!body || !Array.isArray(body.pull_requests) || !body.pull_requests.length) return undefined;
  const layers: ForgeStackLayerSummary[] = [];
  for (const raw of body.pull_requests as RawStackLayer[]) {
    const number = raw?.number;
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) return undefined;
    const mergedAt = epochMs(raw.merged_at);
    const title = text(raw.title);
    const layerIdentity = { ...identity, number };
    const url = typeof raw.html_url === "string" && raw.html_url.startsWith(`https://${identity.host}/`)
      ? raw.html_url
      : forgeReferenceWebUrl(layerIdentity, "pull_request");
    layers.push({
      number,
      state: mergedAt ? "merged" : raw.state === "open" ? "open" : "closed",
      url,
      ...(title ? { title } : {}),
      ...(raw.draft === true ? { draft: true } : {}),
      ...(mergedAt ? { mergedAt } : {}),
    });
  }
  const trunk = text(body.base?.ref, 255);
  return {
    forge: identity.forge,
    host: identity.host,
    owner: identity.owner,
    repo: identity.repo,
    number: identity.number,
    kind: "stack",
    url: forgeReferenceWebUrl(identity, "stack"),
    open: typeof body.open === "boolean" ? body.open : layers.some((layer) => layer.state === "open"),
    layers,
    ...(trunk ? { trunk } : {}),
  };
}

/** Read a GitLab `projects/:id/issues/:iid` answer. */
export function readGitlabIssueAnswer(identity: ForgeReferenceIdentity, value: unknown): ForgeIssueSummary | undefined {
  const body = value && typeof value === "object"
    ? value as { iid?: unknown; title?: unknown; state?: unknown; created_at?: unknown; closed_at?: unknown; labels?: unknown }
    : undefined;
  if (!body || body.iid !== identity.number) return undefined;
  const title = text(body.title);
  const createdAt = epochMs(body.created_at);
  const closedAt = epochMs(body.closed_at);
  const labels = Array.isArray(body.labels) ? labelsOf(body.labels) : undefined;
  return {
    ...identity,
    kind: "issue",
    url: forgeReferenceWebUrl(identity, "issue"),
    state: body.state === "closed" ? "closed" : "open",
    ...(title ? { title } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(closedAt ? { closedAt } : {}),
    ...(labels ? { labels } : {}),
  };
}

/** A not-found or no-access answer is final for now; anything else is retried. */
function isMissing(error: unknown): boolean {
  return error instanceof ForgeReadError && (error.code === "not_found" || error.code === "forbidden");
}

/**
 * Reads through the forge client's admission: provider switches, cooldowns,
 * three requests per host at a time, and the shared PR request budget.
 */
export function createForgeReferenceFetchers(options: {
  requestGithub: GithubRequester;
  readGitlab: GitlabReader;
  isAllowed: ForgeReferenceFetchers["isAllowed"];
  /** The raw stack read, for the status poll's stack cache: a stack read here is not read again there. */
  onGithubStack?: (identity: ForgeReferenceIdentity, raw: unknown) => void;
}): ForgeReferenceFetchers {
  return {
    isAllowed: options.isAllowed,
    async resolveGithubNumbers(repository, numbers) {
      const { query, variables, aliases } = buildGithubNumberKindQuery(numbers);
      const target: ForgeRepository = { provider: "github", host: repository.host, owner: repository.owner, repo: repository.repo };
      try {
        const response = await options.requestGithub(target, {
          path: "",
          graphql: true,
          method: "POST",
          body: { query, variables: { owner: repository.owner, name: repository.repo, ...variables } },
          allowMissingPullRequestAliases: aliases,
        });
        return readGithubNumberKindAnswer(repository, numbers, response);
      } catch (error) {
        // GraphQL refuses the whole document when the repository itself
        // does not resolve for this viewer.
        if (error instanceof ForgeReadError && error.code === "rejected" && /Could not resolve to a Repository/i.test(error.message)) {
          return new Map(numbers.map((number) => [number, { kind: "missing" } as const]));
        }
        if (isMissing(error)) return new Map(numbers.map((number) => [number, { kind: "missing" } as const]));
        return undefined;
      }
    },
    async readGithubStack(identity) {
      const target: ForgeRepository = { provider: "github", host: identity.host, owner: identity.owner, repo: identity.repo };
      const path = `repos/${encodeURIComponent(identity.owner)}/${encodeURIComponent(identity.repo)}/stacks/${identity.number}`;
      try {
        const raw = await options.requestGithub(target, { path });
        const stack = readGithubStackAnswer(identity, raw);
        if (stack) options.onGithubStack?.(identity, raw);
        return stack;
      } catch (error) {
        return isMissing(error) ? "missing" : undefined;
      }
    },
    async readGitlabIssue(identity) {
      const target: ForgeRepository = { provider: "gitlab", host: identity.host, owner: identity.owner, repo: identity.repo };
      const endpoint = `projects/${encodeURIComponent(`${identity.owner}/${identity.repo}`)}/issues/${identity.number}`;
      try {
        return readGitlabIssueAnswer(identity, await options.readGitlab(target, endpoint));
      } catch (error) {
        return isMissing(error) ? "missing" : undefined;
      }
    },
  };
}
