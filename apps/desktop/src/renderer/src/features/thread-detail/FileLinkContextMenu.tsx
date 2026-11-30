import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { DesktopApplicationsSnapshot } from "@pwragent/shared/contracts/settings";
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

export function FileLinkContextMenu(props: {
  canPreview: boolean;
  desktopApi?: Pick<
    DesktopApi,
    "copyText" | "openApplication" | "openPath" | "platform" | "revealPath"
  >;
  editorApplication?: EditorApplication;
  onClose: () => void;
  onOpenInEditor: (target: FileLinkActionTarget) => boolean;
  onPreview: (target: FileLinkActionTarget) => void;
  target: FileLinkActionTarget;
  trigger: HTMLElement | null;
  x: number;
  y: number;
}) {
  const { onClose } = props;
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(props.trigger);
  const [position, setPosition] = useState({ left: props.x, top: props.y });
  const [placed, setPlaced] = useState(false);

  useLayoutEffect(() => {
    triggerRef.current = props.trigger;
  }, [props.trigger]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const rect = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(props.x, window.innerWidth - rect.width - 8));
    const top = Math.max(8, Math.min(props.y, window.innerHeight - rect.height - 8));
    setPosition({ left, top });
    setPlaced(true);
  }, [props.x, props.y]);

  useMenuNavigation({
    open: placed,
    menuRef,
    triggerRef,
    onClose,
  });

  useDismissOnOutsidePointer(true, menuRef, onClose);

  useEffect(() => {
    const closeOnScrollOrResize = (event: Event): void => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) {
        return;
      }
      onClose();
    };
    window.addEventListener("resize", closeOnScrollOrResize);
    window.addEventListener("scroll", closeOnScrollOrResize, true);
    return () => {
      window.removeEventListener("resize", closeOnScrollOrResize);
      window.removeEventListener("scroll", closeOnScrollOrResize, true);
    };
  }, [onClose]);

  if (typeof document === "undefined") {
    return null;
  }

  const canOpenInEditor = Boolean(props.editorApplication && props.desktopApi?.openApplication);
  const canReveal = Boolean(props.desktopApi?.revealPath);
  const platform = props.desktopApi?.platform;

  return createPortal(
    <div
      ref={menuRef}
      className="thread-context-menu file-link-context-menu"
      role="menu"
      aria-label={`File actions for ${props.target.label}`}
      style={{
        left: position.left,
        top: position.top,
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
            props.onClose();
            props.onOpenInEditor(props.target);
          }}
        >
          <AppIcon application={props.editorApplication} size={14} />
          <span>{`Open in ${props.editorApplication.name}`}</span>
          <span className="thread-context-menu__shortcut">
            {editorModifierShortcut(platform)}
          </span>
        </button>
      ) : null}
      {props.canPreview ? (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            props.onClose();
            props.onPreview(props.target);
          }}
        >
          Preview in PwrAgent
        </button>
      ) : null}
      {canReveal ? (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            props.onClose();
            void props.desktopApi?.revealPath?.({ path: props.target.path })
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
          props.onClose();
          void copyText(props.target.path, props.desktopApi).catch(() => undefined);
        }}
      >
        Copy path
      </button>
    </div>,
    document.body,
  );
}
