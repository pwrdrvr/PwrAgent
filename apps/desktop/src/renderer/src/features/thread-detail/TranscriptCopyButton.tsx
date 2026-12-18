import { useEffect, useRef, useState, type ReactNode } from "react";
import { copyText, copyTextWithHtml } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";

type TranscriptCopyButtonProps = {
  as?: "button" | "span";
  children?: ReactNode;
  className?: string;
  copiedLabel?: string;
  desktopApi?: Pick<DesktopApi, "copyText" | "copyRichText">;
  dir?: "ltr" | "rtl" | "auto";
  // When provided, the copy also carries a text/html clipboard flavor so
  // rich-text targets paste formatted content. Lazy so per-message HTML is
  // only rendered on click.
  html?: () => string;
  label: string;
  // Accepts a lazy getter so large command outputs only strip/sanitize on click.
  text: string | (() => string);
  description?: string;
  onContextMenu?: React.MouseEventHandler<HTMLElement>;
  tooltip?: { label: string; copiedLabel: string };
};

export function TranscriptCopyButton(props: TranscriptCopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);
  const pointerDownRef = useRef(false);
  const pointerResetTimerRef = useRef<number | undefined>(undefined);
  const resetTimerRef = useRef<number | undefined>(undefined);

  const clearPointerDown = (): void => {
    pointerDownRef.current = false;
    if (pointerResetTimerRef.current !== undefined) {
      window.clearTimeout(pointerResetTimerRef.current);
      pointerResetTimerRef.current = undefined;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (resetTimerRef.current !== undefined) {
        window.clearTimeout(resetTimerRef.current);
      }
      if (pointerResetTimerRef.current !== undefined) {
        window.clearTimeout(pointerResetTimerRef.current);
      }
    };
  }, []);

  const label = copied ? props.copiedLabel ?? "Copied" : props.label;
  const tooltip = copied ? props.tooltip?.copiedLabel : props.tooltip?.label;
  const className = ["transcript-copy-button", props.className, tooltip && "tooltip-target"].filter(Boolean).join(" ");
  const title = tooltip ? undefined : label;
  const activate = (event: {
    preventDefault: () => void;
    stopPropagation: () => void;
  }): void => {
    event.preventDefault();
    event.stopPropagation();
    void copyWithOptionalHtml(props)
      .then(() => {
        if (!mountedRef.current) {
          return;
        }
        if (resetTimerRef.current !== undefined) {
          window.clearTimeout(resetTimerRef.current);
        }
        setCopied(true);
        resetTimerRef.current = window.setTimeout(() => {
          if (!mountedRef.current) {
            return;
          }
          setCopied(false);
          resetTimerRef.current = undefined;
        }, 1400);
      })
      .catch((error: unknown) => {
        console.error("Failed to copy transcript text", error);
      });
  };

  const handlePointerDown = (event: {
    button: number;
    currentTarget: HTMLElement;
  }): void => {
    // Ignore non-primary mouse buttons (right/middle click), which do not move
    // focus and must not clear an existing keyboard ring or taint the next Tab.
    if (event.button !== 0) {
      return;
    }
    pointerDownRef.current = true;
    if (document.activeElement === event.currentTarget) {
      event.currentTarget.dataset.focusOrigin = "pointer";
    }
    if (pointerResetTimerRef.current !== undefined) {
      window.clearTimeout(pointerResetTimerRef.current);
    }
    // Focus from a primary pointerdown fires synchronously; clear the flag on
    // the next turn so cancelled touches or drag-offs never stick across Tab.
    pointerResetTimerRef.current = window.setTimeout(() => {
      pointerDownRef.current = false;
      pointerResetTimerRef.current = undefined;
    }, 0);
  };

  const handleFocus = (event: { currentTarget: HTMLElement }): void => {
    event.currentTarget.dataset.focusOrigin = pointerDownRef.current
      ? "pointer"
      : "keyboard";
    clearPointerDown();
  };

  const handleBlur = (event: { currentTarget: HTMLElement }): void => {
    delete event.currentTarget.dataset.focusOrigin;
    clearPointerDown();
  };

  if (props.as === "span") {
    return (
      <span
        role="button"
        tabIndex={0}
        className={className}
        data-copied={copied ? "true" : undefined}
        data-tooltip={tooltip}
        dir={props.dir}
        aria-label={label}
        aria-description={props.description}
        onContextMenu={props.onContextMenu}
        title={title}
        onPointerDown={handlePointerDown}
        onPointerUp={clearPointerDown}
        onPointerCancel={clearPointerDown}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onClick={(event) => {
          const selection = window.getSelection();
          if (selection && !selection.isCollapsed) {
            return;
          }
          activate(event);
          if (event.detail > 0) {
            event.currentTarget.blur();
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            activate(event);
          }
        }}
      >
        {props.children}
      </span>
    );
  }

  return (
    <button
      type="button"
      className={className}
      data-copied={copied ? "true" : undefined}
      data-tooltip={tooltip}
      dir={props.dir}
      aria-label={label}
      title={title}
      onPointerDown={handlePointerDown}
      onPointerUp={clearPointerDown}
      onPointerCancel={clearPointerDown}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onClick={activate}
    >
      {props.children}
    </button>
  );
}

async function copyWithOptionalHtml(
  props: Pick<TranscriptCopyButtonProps, "desktopApi" | "html" | "text">,
): Promise<void> {
  const text = typeof props.text === "function" ? props.text() : props.text;
  if (props.html) {
    let html: string | undefined;
    try {
      html = props.html();
    } catch {
      // Fall back to the plain-text copy path below.
    }
    if (html !== undefined) {
      await copyTextWithHtml(text, html, props.desktopApi);
      return;
    }
  }

  await copyText(text, props.desktopApi);
}
