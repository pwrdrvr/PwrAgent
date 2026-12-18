import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { FactoryAtlassianPrdScope } from "@pwragent/shared/factory-delivery-loop";
import { JumpToIcon, PlanIcon } from "../../icons";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useDismissOnOutsidePointer } from "../../lib/useDismissOnOutsidePointer";
import { openSafeFactoryExternalUrl, parseSafeFactoryExternalUrl } from "./factory-external-url";

/**
 * One tracker source: icon, name, scope (with last sync), and one action.
 * Linear, Jira, Confluence, GitHub and To-dos all render through this row, so
 * every source has the same geometry wherever it is listed.
 */
export function FactoryTrackerRow(props: {
  as?: "li" | "div";
  source: string;
  icon: ReactNode;
  name: string;
  scope?: ReactNode;
  sync?: string;
  action?: ReactNode;
  /** Settings that belong to a watched source (scope pickers, sub-switches). */
  children?: ReactNode;
}) {
  const Tag = props.as ?? "li";
  return (
    <Tag className="factory-tracker" data-tracker-source={props.source}>
      <div className="factory-tracker__row">
        <span className="factory-tracker__icon" aria-hidden="true">{props.icon}</span>
        <span className="factory-tracker__text">
          <span className="factory-tracker__name">{props.name}</span>
          {props.scope || props.sync ? (
            <span className="factory-tracker__scope">
              {props.scope}
              {props.scope && props.sync ? " · " : null}
              {props.sync}
            </span>
          ) : null}
        </span>
        {props.action ? <span className="factory-tracker__action">{props.action}</span> : null}
      </div>
      {props.children ? <div className="factory-tracker__detail">{props.children}</div> : null}
    </Tag>
  );
}

/** "2 pages in space PRD", or nothing when the repository declares no PRD. */
export function describeAtlassianPrdScope(scope: FactoryAtlassianPrdScope | undefined): string | undefined {
  const pages = scope?.prdPages.length ?? 0;
  const space = scope?.confluenceSpace;
  if (pages === 0 && !space) return undefined;
  const count = `${pages} ${pages === 1 ? "page" : "pages"}`;
  if (pages > 0 && space) return `${count} in space ${space}`;
  return pages > 0 ? count : `Space ${space}`;
}

export interface FactoryPrdPage {
  key: string;
  title: string;
  url?: string;
}

function siteHost(site: string | null | undefined): string | undefined {
  const host = site?.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  return host && /^[a-z0-9.-]+$/i.test(host) ? host : undefined;
}

function titleFromSlug(segment: string | undefined): string | undefined {
  if (!segment || /^\d+$/.test(segment)) return undefined;
  try {
    const title = decodeURIComponent(segment.replace(/\+/g, " ")).trim();
    return title || undefined;
  } catch {
    return undefined;
  }
}

/**
 * A PRD page as FACTORY.md declares it: a page ID or a page URL. A URL's slug
 * names the page; an ID opens on the configured site.
 */
export function describePrdPage(page: string, site: string | null | undefined): FactoryPrdPage {
  const trimmed = page.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    const safeUrl = parseSafeFactoryExternalUrl(trimmed);
    if (!safeUrl) {
      return { key: trimmed, title: trimmed };
    }
    const segments = new URL(safeUrl).pathname.split("/").filter(Boolean);
    const pagesAt = segments.indexOf("pages");
    const id = pagesAt >= 0 ? segments[pagesAt + 1] : undefined;
    const title = titleFromSlug(segments[pagesAt >= 0 ? pagesAt + 2 : segments.length - 1])
      ?? (id && /^\d+$/.test(id) ? `Page ${id}` : trimmed);
    return { key: trimmed, title, url: safeUrl };
  }
  const host = siteHost(site);
  return {
    key: trimmed,
    title: `Page ${trimmed}`,
    ...(host && /^\d+$/.test(trimmed)
      ? { url: `https://${host}/wiki/pages/viewpage.action?pageId=${trimmed}` }
      : {}),
  };
}

/**
 * The Confluence PRD as a tracker source row. Details opens a non-modal
 * popover listing each page with its space and an Open action.
 */
export function FactoryConfluencePrdRow(props: {
  as?: "li" | "div";
  scope: FactoryAtlassianPrdScope | undefined;
  site?: string | null;
}) {
  const label = describeAtlassianPrdScope(props.scope);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const close = useCallback(() => setOpen(false), []);
  useDismissableLayer({ open, surfaceRef: popoverRef, triggerRef, onDismiss: close });
  useDismissOnOutsidePointer(open, popoverRef, close, triggerRef);

  // Focus returns to Details when the popover closes while it held focus.
  const heldFocusRef = useRef(false);
  const wasOpenRef = useRef(open);
  if (wasOpenRef.current && !open && typeof document !== "undefined") {
    const active = document.activeElement;
    heldFocusRef.current = Boolean(popoverRef.current && active && popoverRef.current.contains(active));
  }
  wasOpenRef.current = open;
  useEffect(() => {
    if (!open && heldFocusRef.current) {
      heldFocusRef.current = false;
      triggerRef.current?.focus();
    }
  }, [open]);

  if (!label || !props.scope) return null;
  const space = props.scope.confluenceSpace;
  const pages = props.scope.prdPages.map((page) => describePrdPage(page, props.site));
  return (
    <FactoryTrackerRow
      as={props.as}
      source="confluence"
      icon={<PlanIcon size={14} />}
      name="Confluence PRD"
      scope={label}
      action={(
        <span className="factory-tracker__popover-anchor">
          <button
            ref={triggerRef}
            type="button"
            className="button button--ghost factory-btn--sm"
            aria-expanded={open}
            aria-haspopup="dialog"
            aria-label="Confluence PRD details"
            onClick={() => setOpen((value) => !value)}
          >
            Details
          </button>
          {open ? (
            <div
              ref={popoverRef}
              className="factory-toolbar-popover factory-prd-popover"
              role="dialog"
              aria-labelledby={titleId}
              data-testid="factory-prd-popover"
            >
              <div className="factory-toolbar-popover__head" id={titleId}>Confluence PRD</div>
              {pages.length > 0 ? (
                <ul className="factory-prd-popover__pages">
                  {pages.map((page) => (
                    <li key={page.key} className="factory-prd-popover__page">
                      <span className="factory-prd-popover__text">
                        <span className="factory-prd-popover__title">{page.title}</span>
                        {space ? <span className="factory-prd-popover__meta">Space {space}</span> : null}
                      </span>
                      {page.url ? (
                        <button
                          type="button"
                          className="button button--secondary factory-btn--sm"
                          aria-label={`Open ${page.title}`}
                          onClick={() => { if (page.url) openSafeFactoryExternalUrl(page.url); }}
                        >
                          <JumpToIcon size={12} /> Open
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="factory-prd-popover__empty">Every page in space {space}.</p>
              )}
              <p className="factory-toolbar-popover__foot">Factory reads these when it plans Jira issues.</p>
            </div>
          ) : null}
        </span>
      )}
    />
  );
}
