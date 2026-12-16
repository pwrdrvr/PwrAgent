import { useCallback, useEffect, useRef, useState } from "react";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import {
  githubPullRequestArtifactsUrl,
  sanitizePullRequestArtifactUrl,
  type PullRequestArtifactListItem,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import {
  ArtifactPageIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  PopoutIcon,
  RefreshIcon,
} from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { openExternalUrl } from "../../lib/open-external-url";

type PullRequestArtifactsSectionProps = {
  pr: PrSummary;
  listArtifacts?: DesktopApi["listPullRequestArtifacts"];
  /** In federation viewer windows, keep the direct GitHub browser link without local IPC listing. */
  remoteViewer?: boolean;
  onOpenUrl?: (url: string) => void;
};

type ArtifactsLoadState =
  | { status: "idle" }
  | { status: "loading"; items?: readonly PullRequestArtifactListItem[]; hasMore?: boolean }
  | { status: "loaded"; items: readonly PullRequestArtifactListItem[]; hasMore: boolean }
  | { status: "error"; message: string; items?: readonly PullRequestArtifactListItem[]; hasMore?: boolean };

function formatArtifactTypeLabel(type: string | undefined): string | undefined {
  if (!type) return undefined;
  const normalized = type.trim().toLowerCase();
  if (normalized === "embedded_html") return "HTML";
  if (normalized === "generic") return "Markdown";
  return type.trim();
}

/**
 * On-demand GitHub Pull Request Artifacts section inside a PR inspector card.
 *
 * Never polls in the background and never renders raw `embedded_html` inside
 * Electron: lists metadata only when expanded by the operator and opens
 * validated HTTPS GitHub URLs directly in the system browser.
 */
export function PullRequestArtifactsSection(props: PullRequestArtifactsSectionProps) {
  const { pr, listArtifacts, remoteViewer } = props;
  const openUrl = props.onOpenUrl ?? openExternalUrl;
  const artifactsTabUrl = githubPullRequestArtifactsUrl(pr);
  const canLoad = !remoteViewer && Boolean(listArtifacts);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<ArtifactsLoadState>({ status: "idle" });
  const seqRef = useRef(0);

  // Reset cached state when the card switches to a different PR identity.
  useEffect(() => {
    seqRef.current += 1;
    setOpen(false);
    setState({ status: "idle" });
  }, [artifactsTabUrl]);

  const load = useCallback(async (): Promise<void> => {
    if (!listArtifacts || !artifactsTabUrl) return;
    const seq = ++seqRef.current;
    setState((current) => ({
      status: "loading",
      ...(current.status === "loaded" || current.status === "error" || current.status === "loading"
        ? { items: current.items, hasMore: current.hasMore }
        : {}),
    }));
    try {
      const response = await listArtifacts({
        pr: {
          provider: pr.provider,
          org: pr.org,
          repo: pr.repo,
          number: pr.number,
          url: pr.url,
        },
        commitOid: "all",
      });
      if (seq !== seqRef.current) return;
      if (response.ok) {
        setState({
          status: "loaded",
          items: response.artifacts,
          hasMore: response.hasMore,
        });
      } else {
        setState((current) => ({
          status: "error",
          message: response.message,
          ...(current.status === "loading" && current.items
            ? { items: current.items, hasMore: current.hasMore }
            : {}),
        }));
      }
    } catch (error) {
      if (seq !== seqRef.current) return;
      setState((current) => ({
        status: "error",
        message: error instanceof Error ? error.message : "Could not load pull request artifacts.",
        ...(current.status === "loading" && current.items
          ? { items: current.items, hasMore: current.hasMore }
          : {}),
      }));
    }
  }, [artifactsTabUrl, listArtifacts, pr.number, pr.org, pr.provider, pr.repo, pr.url]);

  if (!artifactsTabUrl) return null;

  const items = state.status === "idle" ? undefined : state.items;
  const hasMore = state.status === "idle" ? false : state.hasMore === true;
  const countLabel = items !== undefined
    ? `Artifacts (${items.length}${hasMore ? "+" : ""})`
    : "Artifacts";

  const handleToggle = (): void => {
    const nextOpen = !open;
    setOpen(nextOpen);
    if (nextOpen && (state.status === "idle" || state.status === "error")) {
      void load();
    }
  };

  return (
    <div className="pr-artifacts-section" data-pr-artifacts-section="">
      <div className="pr-artifacts-section__header">
        {canLoad ? (
          <button
            type="button"
            className="pr-artifacts-section__toggle"
            aria-expanded={open}
            onClick={handleToggle}
          >
            <span className="pr-artifacts-section__chevron" aria-hidden="true">
              {open ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
            </span>
            <ArtifactPageIcon aria-hidden="true" size={12} />
            <span>{countLabel}</span>
          </button>
        ) : (
          <span className="pr-artifacts-section__label">
            <ArtifactPageIcon aria-hidden="true" size={12} />
            <span>Artifacts</span>
          </span>
        )}
        <div className="pr-artifacts-section__header-actions">
          {open && canLoad ? (
            <button
              type="button"
              className="pr-artifacts-section__icon-button"
              aria-label={`Refresh artifacts for #${pr.number}`}
              disabled={state.status === "loading"}
              onClick={() => void load()}
            >
              <RefreshIcon aria-hidden="true" size={11} />
            </button>
          ) : null}
          <button
            type="button"
            className="pr-artifacts-section__tab-link"
            aria-label={`Open tab on GitHub for #${pr.number} artifacts`}
            onClick={() => openUrl(artifactsTabUrl)}
          >
            <span>Open tab</span>
            <PopoutIcon aria-hidden="true" size={11} />
          </button>
        </div>
      </div>

      {open && canLoad ? (
        <div className="pr-artifacts-section__body">
          {state.status === "loading" && items === undefined ? (
            <p className="pr-artifacts-section__status" role="status">
              Loading artifacts…
            </p>
          ) : null}
          {state.status === "error" ? (
            <div className="pr-artifacts-section__error-box">
              <p className="pr-artifacts-section__error" role="alert">
                {state.message}
              </p>
              <button
                type="button"
                className="pr-artifacts-section__retry"
                onClick={() => void load()}
              >
                Retry
              </button>
            </div>
          ) : null}
          {items !== undefined && items.length === 0 && state.status !== "error" ? (
            <p className="pr-artifacts-section__empty">
              No artifacts published for this PR yet.
            </p>
          ) : null}
          {items !== undefined && items.length > 0 ? (
            <ul className="pr-artifacts-section__list" aria-label={`Artifacts on #${pr.number}`}>
              {items.map((item) => {
                const safeUrl = sanitizePullRequestArtifactUrl(item.url, pr, item.number) ?? artifactsTabUrl;
                const typeLabel = formatArtifactTypeLabel(item.type);
                const metaParts = [
                  item.creator ? `@${item.creator}` : undefined,
                  `#${item.number}`,
                ].filter(Boolean);
                return (
                  <li key={item.number} className="pr-artifacts-section__item">
                    <button
                      type="button"
                      className="pr-artifacts-section__item-button"
                      title={`Open ${item.name} in browser`}
                      onClick={() => openUrl(safeUrl)}
                    >
                      <span className="pr-artifacts-section__item-main">
                        <span className="pr-artifacts-section__item-name">{item.name}</span>
                        {metaParts.length > 0 ? (
                          <span className="pr-artifacts-section__item-meta">
                            {metaParts.join(" · ")}
                          </span>
                        ) : null}
                      </span>
                      <span className="pr-artifacts-section__item-aside">
                        {typeLabel ? (
                          <span className="pr-artifacts-section__item-type">{typeLabel}</span>
                        ) : null}
                        <PopoutIcon
                          aria-hidden="true"
                          className="pr-artifacts-section__item-icon"
                          size={11}
                        />
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
