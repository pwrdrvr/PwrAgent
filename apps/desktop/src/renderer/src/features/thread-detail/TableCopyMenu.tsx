import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CheckIcon, CopyIcon } from "../../icons";
import { copyText, copyTextWithHtml } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { renderMarkdownToClipboardHtml } from "./markdown-clipboard-html";
import { serializeTableElementToCsv } from "./table-clipboard";

const COPIED_MS = 1400;

export type TableCopyFormat = "markdown" | "csv" | "html";

export type TableCopyOptions = {
  desktopApi?: Pick<DesktopApi, "copyText" | "copyRichText">;
  /** The table's Markdown source, or "" when it cannot be recovered. */
  resolveMarkdown: (tableElement: HTMLTableElement | null) => string;
};

const FORMAT_LABELS: Record<TableCopyFormat, { done: string; item: string }> = {
  csv: { done: "Table copied as CSV", item: "Copy as CSV" },
  html: { done: "Table copied as HTML", item: "Copy as HTML" },
  markdown: { done: "Table copied as Markdown", item: "Copy as Markdown" },
};

const FORMATS: TableCopyFormat[] = ["markdown", "csv", "html"];

type CopyStatus =
  | { kind: "idle" }
  | { kind: "copied"; format: TableCopyFormat }
  | { kind: "failed" };

/**
 * The Copy button in a Markdown table's inline toolbar and its menu of
 * formats. The menu portals to `document.body` like the formula Copy menu,
 * so the table's scroller cannot clip it.
 */
export function TableCopyMenu(props: TableCopyOptions & {
  getTable: () => HTMLTableElement | null;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>();
  const [status, setStatus] = useState<CopyStatus>({ kind: "idle" });
  const timer = useRef<number | undefined>(undefined);
  const mounted = useRef(true);
  const open = Boolean(position);
  useMenuNavigation({
    open,
    menuRef: menu,
    triggerRef: trigger,
    onClose: () => setPosition(undefined),
  });

  // The toolbar sits at the table's inline end, so the menu hangs from the
  // trigger's end edge and grows back over the table.
  useLayoutEffect(() => {
    if (!position || !menu.current) {
      return;
    }
    const rect = menu.current.getBoundingClientRect();
    const anchor = trigger.current?.getBoundingClientRect();
    const rtl = trigger.current
      ? window.getComputedStyle(trigger.current).direction === "rtl"
      : false;
    const preferredLeft = anchor
      ? rtl ? anchor.left : anchor.right - rect.width
      : position.left;
    const left = Math.max(8, Math.min(preferredLeft, window.innerWidth - rect.width - 8));
    const top = Math.max(
      8,
      Math.min(anchor ? anchor.bottom + 4 : position.top, window.innerHeight - rect.height - 8),
    );
    if (left !== position.left || top !== position.top) {
      setPosition({ left, top });
    }
  }, [position]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.clearTimeout(timer.current);
    };
  }, []);

  useEffect(() => {
    if (!position) {
      return;
    }
    const dismiss = (event: PointerEvent): void => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !trigger.current?.contains(target)) {
        setPosition(undefined);
      }
    };
    const close = (event: Event): void => {
      if (event.target instanceof Node && menu.current?.contains(event.target)) {
        return;
      }
      setPosition(undefined);
    };
    document.addEventListener("pointerdown", dismiss);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [position]);

  const settle = (next: CopyStatus): void => {
    setStatus(next);
    timer.current = window.setTimeout(() => {
      setStatus({ kind: "idle" });
      timer.current = undefined;
    }, COPIED_MS);
  };

  const copy = async (format: TableCopyFormat): Promise<void> => {
    setPosition(undefined);
    window.clearTimeout(timer.current);
    // Empty the live regions first, so a repeat copy is a change to announce.
    setStatus({ kind: "idle" });
    try {
      const table = props.getTable();
      if (format === "csv") {
        if (!table) {
          throw new Error("Table is unavailable");
        }
        await copyText(serializeTableElementToCsv(table), props.desktopApi);
      } else {
        const markdown = props.resolveMarkdown(table);
        if (!markdown) {
          throw new Error("Table source is unavailable");
        }
        if (format === "markdown") {
          await copyText(markdown, props.desktopApi);
        } else {
          await copyTextWithHtml(
            markdown,
            renderMarkdownToClipboardHtml(markdown),
            props.desktopApi,
          );
        }
      }
      if (!mounted.current) {
        return;
      }
      settle({ kind: "copied", format });
    } catch (error) {
      console.error("Failed to copy table", error);
      if (mounted.current) {
        settle({ kind: "failed" });
      }
    }
  };

  const copied = status.kind === "copied";
  const label = copied ? FORMAT_LABELS[status.format].done : "Copy table";

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="thread-markdown__table-action thread-markdown__table-action--copy tooltip-target"
        aria-label="Copy table"
        aria-haspopup="menu"
        aria-expanded={open}
        data-status={status.kind}
        data-tooltip={label}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (position) {
            setPosition(undefined);
            return;
          }
          const rect = event.currentTarget.getBoundingClientRect();
          setPosition({ left: rect.left, top: rect.bottom + 4 });
        }}
      >
        {copied
          ? <CheckIcon size={13} aria-hidden="true" />
          : <CopyIcon size={13} aria-hidden="true" />}
      </button>
      {/* Live regions announce a change to a region that already exists, so
          both stay mounted and are empty while idle. */}
      <span className="thread-markdown__table-copy-status" role="status">
        {copied ? FORMAT_LABELS[status.format].done : ""}
      </span>
      <span className="thread-markdown__table-copy-status" role="alert">
        {status.kind === "failed" ? "Could not copy table" : ""}
      </span>
      {position && typeof document !== "undefined" ? createPortal(
        <div
          ref={menu}
          className="thread-context-menu thread-markdown__table-copy-menu"
          role="menu"
          aria-label="Copy table"
          style={position}
          onClick={(event) => event.stopPropagation()}
        >
          {FORMATS.map((format) => (
            <button
              key={format}
              type="button"
              role="menuitem"
              onClick={() => {
                void copy(format);
              }}
            >
              {FORMAT_LABELS[format].item}
            </button>
          ))}
        </div>,
        document.body,
      ) : null}
    </>
  );
}
