import {
  FORGE_KINDS,
  FORGE_PRODUCTS,
  forgeKindForRemoteHost,
  type ForgeKind,
} from "@pwragent/shared/forge-product";
import { normalizePullRequestProvider } from "@pwragent/shared/contracts/navigation";

/** Attachment identities can describe hosts whose status transport is not
 * supported (such as GHE). Parsing a link does not enable network access. */
export type PullRequestRepositoryRef = {
  kind?: ForgeKind;
  provider: string;
  org: string;
  repo: string;
  urlBase?: string;
};

export type PullRequestReferenceIdentity = PullRequestRepositoryRef & {
  number: number;
  url: string;
};

export function parsePullRequestReferenceUrl(
  value: string | undefined,
): PullRequestReferenceIdentity | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  const markerIndex = segments.findIndex((segment) =>
    FORGE_KINDS.some((entry) => FORGE_PRODUCTS[entry].changeRequestPath.split("/").at(-1) === segment),
  );
  const kind = FORGE_KINDS.find((entry) =>
    FORGE_PRODUCTS[entry].changeRequestPath.split("/").at(-1) === segments[markerIndex],
  );
  if (!kind) return undefined;
  if (markerIndex <= 0 || markerIndex >= segments.length - 1) {
    return undefined;
  }
  const number = Number.parseInt(segments[markerIndex + 1] ?? "", 10);
  if (!Number.isInteger(number) || number <= 0) {
    return undefined;
  }
  const repoIndex = segments[markerIndex - 1] === "-"
    ? markerIndex - 2
    : markerIndex - 1;
  if (repoIndex <= 0) {
    return undefined;
  }
  const org = segments.slice(0, repoIndex).join("/");
  const repo = segments[repoIndex];
  if (!org || !repo) {
    return undefined;
  }
  return {
    kind,
    provider: normalizePullRequestProvider(parsed.hostname),
    org,
    repo,
    number,
    url: trimmed,
    urlBase: `${parsed.protocol}//${parsed.host}`,
  };
}

export function buildPullRequestReferenceUrl(ref: PullRequestRepositoryRef & { number: number }): string {
  const provider = normalizePullRequestProvider(ref.provider);
  const base = ref.urlBase?.replace(/\/+$/, "") || `https://${provider}`;
  const encodedPath = [...ref.org.split("/"), ref.repo]
    .map((part) => encodeURIComponent(part))
    .join("/");
  // URL-less unknown hosts retain the historical GitHub/GHE attachment
  // convention. This builds a link only; it never authorizes a transport.
  const kind = ref.kind ?? forgeKindForRemoteHost(provider) ?? "github";
  const marker = FORGE_PRODUCTS[kind].changeRequestPath;
  return `${base}/${encodedPath}/${marker}/${ref.number}`;
}


/**
 * Whether two PR URLs name the same number on the same forge under different
 * repositories. That is what a renamed repository leaves behind: a URL saved
 * under the old name beside the PR stored under the new one. Only the forge
 * can say whether they are one PR.
 */
export function isSameNumberInAnotherRepository(
  left: string | undefined,
  right: string | undefined,
): boolean {
  const a = parsePullRequestReferenceUrl(left);
  const b = parsePullRequestReferenceUrl(right);
  return a !== undefined
    && b !== undefined
    && a.provider === b.provider
    && a.number === b.number
    && `${a.org}/${a.repo}`.toLowerCase() !== `${b.org}/${b.repo}`.toLowerCase();
}

/** Batch equivalent of testing every observed URL with isSameNumberInAnotherRepository. */
export function indexPossiblePrRenames(urls: Iterable<string>): (url: string) => boolean {
  const repositories = new Map<string, Set<string>>();
  const key = (ref: PullRequestReferenceIdentity) => `${ref.provider}#${ref.number}`;
  const repository = (ref: PullRequestReferenceIdentity) => `${ref.org}/${ref.repo}`.toLowerCase();
  for (const url of urls) {
    const ref = parsePullRequestReferenceUrl(url);
    if (!ref) continue;
    const id = key(ref);
    const names = repositories.get(id);
    if (names) names.add(repository(ref));
    else repositories.set(id, new Set([repository(ref)]));
  }
  return (url) => {
    const ref = parsePullRequestReferenceUrl(url);
    if (!ref) return false;
    const names = repositories.get(key(ref));
    return !!names && (names.size > 1 || !names.has(repository(ref)));
  };
}
