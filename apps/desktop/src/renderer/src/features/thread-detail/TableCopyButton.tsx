import { useEffect, useRef, useState } from "react";
import { CheckIcon, CopyIcon } from "../../icons";
import { copyTextWithHtml } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { renderMarkdownToClipboardHtml } from "./markdown-clipboard-html";

const COPIED_MS = 1400;

export type TableCopyOptions = {
  desktopApi?: Pick<DesktopApi, "copyText" | "copyRichText">;
  /** The table's Markdown source, or "" when it cannot be recovered. */
  resolveMarkdown: (tableElement: HTMLTableElement | null) => string;
};

type CopyStatus = "idle" | "copied" | "failed";

/**
 * The Copy button in a Markdown table's inline toolbar. One click writes the
 * table's Markdown as text/plain and a styled table as text/html, so the
 * paste target picks: Gmail, Docs, and Word take the formatted table, and a
 * terminal, the composer, or a code editor takes the Markdown.
 */
export function TableCopyButton(props: TableCopyOptions & {
  getTable: () => HTMLTableElement | null;
}) {
  const [status, setStatus] = useState<CopyStatus>("idle");
  const timer = useRef<number | undefined>(undefined);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.clearTimeout(timer.current);
    };
  }, []);

  const settle = (next: CopyStatus): void => {
    // An earlier copy can settle after a later one started; only the latest
    // reset timer may return the button to idle.
    window.clearTimeout(timer.current);
    setStatus(next);
    timer.current = window.setTimeout(() => {
      setStatus("idle");
      timer.current = undefined;
    }, COPIED_MS);
  };

  const copy = async (): Promise<void> => {
    window.clearTimeout(timer.current);
    // Empty the live regions first, so a repeat copy is a change to announce.
    setStatus("idle");
    try {
      const markdown = props.resolveMarkdown(props.getTable());
      if (!markdown) {
        throw new Error("Table source is unavailable");
      }
      await copyTextWithHtml(
        markdown,
        renderMarkdownToClipboardHtml(markdown),
        props.desktopApi,
      );
      if (mounted.current) {
        settle("copied");
      }
    } catch (error) {
      console.error("Failed to copy table", error);
      if (mounted.current) {
        settle("failed");
      }
    }
  };

  const copied = status === "copied";

  return (
    <>
      <button
        type="button"
        className="thread-markdown__table-action thread-markdown__table-action--copy tooltip-target"
        aria-label="Copy table"
        data-status={status}
        data-tooltip={copied ? "Copied table" : "Copy table"}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void copy();
        }}
      >
        {copied
          ? <CheckIcon size={13} aria-hidden="true" />
          : <CopyIcon size={13} aria-hidden="true" />}
      </button>
      {/* Live regions announce a change to a region that already exists, so
          both stay mounted and are empty while idle. */}
      <span className="thread-markdown__table-copy-status" role="status">
        {copied ? "Table copied" : ""}
      </span>
      <span className="thread-markdown__table-copy-status" role="alert">
        {status === "failed" ? "Could not copy table" : ""}
      </span>
    </>
  );
}
