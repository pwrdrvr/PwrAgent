import { useEffect, useRef, useState, type ReactNode } from "react";
import { copyText, copyTextWithHtml } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";

type TranscriptCopyButtonProps = {
  as?: "button" | "span";
  children?: ReactNode;
  className?: string;
  copiedLabel?: string;
  desktopApi?: Pick<DesktopApi, "copyText" | "copyRichText">;
  // When provided, the copy also carries a text/html clipboard flavor so
  // rich-text targets paste formatted content. Lazy so per-message HTML is
  // only rendered on click.
  html?: () => string;
  label: string;
  // Accepts a lazy getter so large command outputs only strip/sanitize on click.
  text: string | (() => string);
};

export function TranscriptCopyButton(props: TranscriptCopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);
  const pointerDownRef = useRef(false);
  const resetTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (resetTimerRef.current) {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const label = copied ? props.copiedLabel ?? "Copied" : props.label;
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
        if (resetTimerRef.current) {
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

  const handlePointerDown = (event: { currentTarget: HTMLElement }): void => {
    pointerDownRef.current = true;
    event.currentTarget.dataset.focusOrigin = "pointer";
  };

  const handleFocus = (event: { currentTarget: HTMLElement }): void => {
    event.currentTarget.dataset.focusOrigin = pointerDownRef.current
      ? "pointer"
      : "keyboard";
    pointerDownRef.current = false;
  };

  const handleBlur = (event: { currentTarget: HTMLElement }): void => {
    delete event.currentTarget.dataset.focusOrigin;
    pointerDownRef.current = false;
  };

  if (props.as === "span") {
    return (
      <span
        role="button"
        tabIndex={0}
        className={["transcript-copy-button", props.className].filter(Boolean).join(" ")}
        data-copied={copied ? "true" : undefined}
        aria-label={label}
        title={label}
        onPointerDown={handlePointerDown}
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
      className={["transcript-copy-button", props.className].filter(Boolean).join(" ")}
      data-copied={copied ? "true" : undefined}
      aria-label={label}
      title={label}
      onPointerDown={handlePointerDown}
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
