import {
  sanitizePullRequestArtifactUrl,
  type ParsedPullRequestArtifactLink,
  type PullRequestArtifactListItem,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import type { ChipContextMenuItem } from "../chrome/ChipContextMenu";
import { formatFullTimestamp } from "../navigation/thread-time";
import { openExternalUrl } from "../../lib/open-external-url";

const artifactAbsoluteDateFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
});

export type ArtifactFormatKind = "generic" | "embedded_html" | "unknown";

export type ArtifactFormatInfo = {
  kind: ArtifactFormatKind;
  badge: string;
  spoken: string;
};

export function describeArtifactFormat(type: string | undefined): ArtifactFormatInfo | undefined {
  if (!type) return undefined;
  const trimmed = type.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.toLowerCase();
  if (normalized === "generic") {
    return { kind: "generic", badge: "Markdown", spoken: "Markdown" };
  }
  if (normalized === "embedded_html") {
    return { kind: "embedded_html", badge: "HTML", spoken: "Interactive HTML" };
  }
  return { kind: "unknown", badge: trimmed.toUpperCase(), spoken: trimmed };
}

export type ArtifactFreshness =
  | { kind: "none"; shortSha?: undefined; label: "Not tied to a commit"; accessibleLabel: "No commit" }
  | { kind: "current"; shortSha: string; label: "Current head"; accessibleLabel: "Current head" }
  | {
      kind: "stale";
      shortSha: string;
      headShortSha: string;
      label: "Older commit";
      accessibleLabel: "Older commit";
    }
  | { kind: "unknown_head"; shortSha: string; label?: undefined; accessibleLabel?: undefined };

export function describeArtifactFreshness(
  commitOid: string | null | undefined,
  headSha: string | undefined,
): ArtifactFreshness {
  const trimmedCommit = commitOid?.trim() ?? "";
  if (!trimmedCommit) {
    return {
      kind: "none",
      label: "Not tied to a commit",
      accessibleLabel: "No commit",
    };
  }
  const shortSha = trimmedCommit.slice(0, 7);
  const trimmedHead = headSha?.trim() ?? "";
  if (!trimmedHead) {
    return { kind: "unknown_head", shortSha };
  }
  const commitLower = trimmedCommit.toLowerCase();
  const headLower = trimmedHead.toLowerCase();
  if (commitLower.startsWith(headLower) || headLower.startsWith(commitLower)) {
    return {
      kind: "current",
      shortSha,
      label: "Current head",
      accessibleLabel: "Current head",
    };
  }
  return {
    kind: "stale",
    shortSha,
    headShortSha: trimmedHead.slice(0, 7),
    label: "Older commit",
    accessibleLabel: "Older commit",
  };
}

export function formatArtifactAge(
  isoTimestamp: string | undefined,
  now: number = Date.now(),
): { relative: string; title: string } | undefined {
  if (!isoTimestamp) return undefined;
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) return undefined;
  const deltaMs = Math.max(0, now - ms);
  const deltaMinutes = Math.floor(deltaMs / 60_000);
  let relative: string;
  if (deltaMinutes < 1) {
    relative = "just now";
  } else if (deltaMinutes < 60) {
    relative = `${deltaMinutes}m ago`;
  } else {
    const deltaHours = Math.floor(deltaMinutes / 60);
    if (deltaHours < 24) {
      relative = `${deltaHours}h ago`;
    } else {
      const deltaDays = Math.floor(deltaHours / 24);
      if (deltaDays < 7) {
        relative = `${deltaDays}d ago`;
      } else {
        relative = artifactAbsoluteDateFormatter.format(ms);
      }
    }
  }
  return { relative, title: formatFullTimestamp(ms) };
}

export function latestArtifactTimestamp(
  artifacts: readonly PullRequestArtifactListItem[],
): string | undefined {
  let latestIso: string | undefined;
  let latestMs = -Infinity;
  for (const item of artifacts) {
    const iso = item.updatedAt ?? item.createdAt;
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      latestIso = iso;
    }
  }
  return latestIso;
}

export function resolveArtifactOpenUrl(
  link: ParsedPullRequestArtifactLink,
  item?: PullRequestArtifactListItem,
): string {
  if (link.kind === "tab") {
    return link.artifactsTabUrl;
  }
  if (item) {
    return sanitizePullRequestArtifactUrl(item.url, link.pr, link.artifactNumber) ?? link.url;
  }
  return link.url;
}

export function buildArtifactContextMenuItems(
  link: ParsedPullRequestArtifactLink,
  openUrl: string,
  onOpen: (url: string) => void = openExternalUrl,
): ChipContextMenuItem[] {
  if (link.kind === "tab") {
    return [
      { label: "Open Artifacts Tab", action: () => onOpen(link.artifactsTabUrl) },
      { label: "Copy Artifacts Tab URL", copyValue: link.artifactsTabUrl },
      { label: `Open Pull Request #${link.pr.number}`, action: () => onOpen(link.pr.url), separated: true },
      { label: "Copy Pull Request URL", copyValue: link.pr.url },
    ];
  }
  return [
    { label: "Open Artifact in Browser", action: () => onOpen(openUrl) },
    { label: "Copy Artifact URL", copyValue: openUrl },
    { label: `Open Pull Request #${link.pr.number}`, action: () => onOpen(link.pr.url), separated: true },
    { label: "Copy Pull Request URL", copyValue: link.pr.url },
    { label: "Open Artifacts Tab", action: () => onOpen(link.artifactsTabUrl) },
  ];
}

export function buildArtifactChipAriaLabel(params: {
  link: ParsedPullRequestArtifactLink;
  label: string;
  format?: ArtifactFormatInfo;
  count?: { total: number; hasMore: boolean };
  unavailable?: boolean;
}): string {
  const { link, label, format, count, unavailable } = params;
  const repoId = `${link.pr.org}/${link.pr.repo}#${link.pr.number}`;
  const unavailablePart = unavailable ? ", details unavailable" : "";
  if (link.kind === "item") {
    const formatPrefix = format ? `${format.spoken} ` : "";
    return `${label} #${link.pr.number}, ${formatPrefix}artifact ${link.artifactNumber} on ${repoId}${unavailablePart}. Opens in browser`;
  }
  const countToken = count ? `${count.total}${count.hasMore ? "+" : ""}` : undefined;
  const visiblePrefix = countToken
    ? `${label} ${countToken} #${link.pr.number}`
    : `${label} #${link.pr.number}`;
  const countPart = count
    ? `, ${count.total}${count.hasMore ? "+" : ""} ${count.total === 1 && !count.hasMore ? "artifact" : "artifacts"}`
    : "";
  if (label.toLowerCase().includes("artifacts")) {
    return `${visiblePrefix}${countPart}${unavailablePart}, on ${repoId}. Opens in browser`;
  }
  return `${visiblePrefix}, artifacts tab${countPart}${unavailablePart}, on ${repoId}. Opens in browser`;
}
