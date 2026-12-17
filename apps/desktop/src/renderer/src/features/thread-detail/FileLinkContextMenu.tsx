import { memo, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { filePreviewKind } from "@pwragent/shared/file-preview";
import { SaveMarkdownCopy } from "./SaveMarkdownCopy";
import type { DesktopApplicationsSnapshot, MarkdownFileViewerContext } from "@pwragent/shared/contracts/settings";
import { AppIcon } from "../../components/AppIcon";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { useDismissOnOutsidePointer } from "../../lib/useDismissOnOutsidePointer";
import { useMenuNavigation } from "../../lib/useMenuNavigation";

export type FileLinkActionTarget = {
  path: string;
  label: string;
  line?: number;
  endLine?: number;
  column?: number;
};

export type FileLinkMenuRequest = {
  target: FileLinkActionTarget;
  canPreview: boolean;
  unavailable?: string;
  x: number;
  y: number;
  trigger: HTMLElement | null;
};

type EditorApplication = DesktopApplicationsSnapshot["editors"][number];

export function editorModifierLabel(platform: string | undefined): string {
  return platform === "darwin" ? "Option" : "Alt";
}

export function editorModifierShortcut(platform: string | undefined): string {
  return platform === "darwin" ? "⌥Click" : "Alt+Click";
}

export function revealFileLabel(platform: string | undefined): string {
  if (platform === "win32") return "Reveal in File Explorer";
  if (platform === "darwin") return "Reveal in Finder";
  return "Reveal in Files";
}

export const FileLinkContextMenu = memo(function FileLinkContextMenu(props: {
  desktopApi?: Pick<
    DesktopApi,
    "saveMarkdownCopy" | "readMarkdownFile" | "copyText" | "openApplication" | "openPath" | "platform" | "revealPath"
  >;
  editorApplication?: EditorApplication;
  menu?: FileLinkMenuRequest;
  context?: MarkdownFileViewerContext;
  onClose: () => void;
  onRetry?: (reference: string) => void;
  onOpenInEditor: (target: FileLinkActionTarget) => boolean;
  onPreview: (target: FileLinkActionTarget, returnFocus: HTMLElement | null) => void;
}) {
  const { menu, onClose } = props;
  const noticeId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const [placement, setPlacement] = useState<{
    menu: FileLinkMenuRequest;
    left: number;
    top: number;
  }>();

  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });

  if (menu) {
    triggerRef.current = menu.trigger;
  }

  const placed = Boolean(menu && placement?.menu === menu);

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const left = Math.max(8, Math.min(menu.x, window.innerWidth - rect.width - 8));
    const top = Math.max(8, Math.min(menu.y, window.innerHeight - rect.height - 8));
    setPlacement({ menu, left, top });
  }, [menu]);

  useMenuNavigation({
    open: placed,
    menuRef,
    triggerRef,
    onClose,
  });

  useDismissOnOutsidePointer(Boolean(menu), menuRef, onClose);

  useEffect(() => {
    if (!menu) return;
    const closeOnScrollOrResize = (event: Event): void => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) {
        return;
      }
      onCloseRef.current();
    };
    window.addEventListener("resize", closeOnScrollOrResize);
    window.addEventListener("scroll", closeOnScrollOrResize, true);
    return () => {
      window.removeEventListener("resize", closeOnScrollOrResize);
      window.removeEventListener("scroll", closeOnScrollOrResize, true);
    };
  }, [menu]);

  if (!menu || typeof document === "undefined") {
    return null;
  }

  const canOpenInEditor = !menu.unavailable && Boolean(props.editorApplication && props.desktopApi?.openApplication);
  const { readMarkdownFile, saveMarkdownCopy } = props.desktopApi ?? {};
  const { thread, federationTarget } = props.context ?? {};
  const canReveal = !menu.unavailable && Boolean(props.desktopApi?.revealPath);
  const platform = props.desktopApi?.platform;
  const left = placement?.menu === menu ? placement.left : menu.x;
  const top = placement?.menu === menu ? placement.top : menu.y;

  return createPortal(
    <div
      ref={menuRef}
      className="thread-context-menu file-link-context-menu"
      role="menu"
      aria-describedby={menu.unavailable ? noticeId : undefined}
      aria-label={`File actions for ${menu.target.label}`}
      style={{
        left,
        top,
        visibility: placed ? "visible" : "hidden",
      }}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      {canOpenInEditor && props.editorApplication ? (
        <button
          type="button"
          role="menuitem"
          className="thread-context-menu__open-in"
          onClick={() => {
            onClose();
            props.onOpenInEditor(menu.target);
          }}
        >
          <AppIcon application={props.editorApplication} size={14} />
          <span>{`Open in ${props.editorApplication.name}`}</span>
          <span className="thread-context-menu__shortcut">
            {editorModifierShortcut(platform)}
          </span>
        </button>
      ) : null}
      {menu.canPreview ? (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            props.onPreview(menu.target, menu.trigger);
          }}
        >
          Preview in PwrAgent
        </button>
      ) : null}
      {menu.canPreview && federationTarget?.scope === "remote" && thread && readMarkdownFile
        && saveMarkdownCopy && filePreviewKind(menu.target.path) === "markdown" ? (
        <SaveMarkdownCopy
          key={JSON.stringify([federationTarget.instanceId, thread.backend, thread.threadId, menu.target.path])}
          surface="menu"
          path={menu.target.path}
          close={onClose}
          save={saveMarkdownCopy}
          read={async () => {
            const response = await readMarkdownFile({ path: menu.target.path, thread, federationTarget });
            if (response.error || response.content === undefined) {
              throw new Error(response.error || "Could not read Markdown.");
            }
            return response.content;
          }}
        />
      ) : null}
      {canReveal ? (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            void props.desktopApi?.revealPath?.({ path: menu.target.path })
              .then((response) => {
                if (!response.opened) {
                  console.error("Failed to reveal transcript file", response.error);
                }
              })
              .catch((error: unknown) => {
                console.error("Failed to reveal transcript file", error);
              });
          }}
        >
          {revealFileLabel(platform)}
        </button>
      ) : null}
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose();
          void copyText(menu.target.path, props.desktopApi).catch(() => undefined);
        }}
      >
        Copy path
      </button>
      {menu.unavailable && props.onRetry ? (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            props.onRetry?.(menu.target.path);
          }}
        >
          Try again
        </button>
      ) : null}
      {menu.unavailable ? <div id={noticeId} className="file-link-context-menu__notice" role="none">{menu.unavailable}</div> : null}
    </div>,
    document.body,
  );
});
