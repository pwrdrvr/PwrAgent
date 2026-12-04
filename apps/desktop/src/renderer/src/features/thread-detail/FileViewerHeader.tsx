import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { filePreviewKindLabel, type FileViewerKind } from "@pwragent/shared/file-preview";
import { CheckIcon, CopyIcon } from "../../icons";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { tildifyPath } from "../../lib/tildify-path";

const COPIED_MS = 1200;

/**
 * One row naming a previewed file: its kind, its name, and its folder, which
 * copies the full path. The name comes from the path, never from the link
 * text that opened the file: agents usually write the path as the link text,
 * and the row would then say it twice.
 */
export function FileViewerHeader(props: {
  actions: ReactNode;
  /** Where the preview puts its own controls, such as an HTML page's permissions. */
  controlsRef?: Ref<HTMLDivElement>;
  desktopApi?: Pick<DesktopApi, "copyText">;
  /** h2 inside a dialog, h1 when the file fills its own window. */
  headingLevel: 1 | 2;
  kind?: FileViewerKind;
  path?: string;
  /** Shown in place of the name when no file is selected. */
  placeholder?: string;
}) {
  const Heading = props.headingLevel === 1 ? "h1" : "h2";
  const path = props.path;
  // Keyed by path: another file shown in the same header was never copied.
  const [copiedPath, setCopiedPath] = useState<string>();
  const copied = path !== undefined && copiedPath === path;
  useEffect(() => {
    if (copiedPath === undefined) return undefined;
    const timer = window.setTimeout(() => setCopiedPath(undefined), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copiedPath]);

  const { folder, name } = path ? splitFilePath(path) : { folder: "", name: "" };
  const folderText = folder ? tildifyPath(folder) : "";
  const kindBadge = path ? fileKindBadge(name, props.kind) : undefined;

  // The folder gives way to the name, down to its icon. Once less than one
  // character of folder text is left, the icon shows at rest, as it does with
  // no folder; below that width the text paints at most a clipped ellipsis.
  const folderTextRef = useRef<HTMLSpanElement>(null);
  const [folderCollapsed, setFolderCollapsed] = useState(false);
  useLayoutEffect(() => {
    const text = folderTextRef.current;
    if (!text || typeof ResizeObserver === "undefined") {
      setFolderCollapsed(false);
      return undefined;
    }
    const measure = () => setFolderCollapsed(
      // Fractional width: clientWidth rounds 10.6px up to a whole glyph.
      text.getBoundingClientRect().width < Number.parseFloat(getComputedStyle(text).fontSize),
    );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    return () => observer.disconnect();
  }, [folderText]);

  return (
    <header className="file-viewer-header">
      {kindBadge ? (
        <span className="file-viewer-header__kind" aria-hidden="true">{kindBadge}</span>
      ) : null}
      <Heading
        className={name ? "file-viewer-header__name tooltip-target" : "file-viewer-header__name"}
        data-tooltip={name || undefined}
      >
        {name || props.placeholder}
      </Heading>
      {path ? (
        <button
          type="button"
          className={folderText
            ? "file-viewer-header__folder tooltip-target"
            : "file-viewer-header__folder file-viewer-header__folder--bare tooltip-target"}
          // The name starts with the folder it shows (WCAG 2.5.3), so a
          // speech user can say what they see.
          aria-label={folderText ? `${folderText}, copy path` : "Copy path"}
          data-collapsed={folderText && folderCollapsed ? "true" : undefined}
          data-copied={copied ? "true" : undefined}
          data-tooltip={copied ? "Copied path" : tildifyPath(path)}
          onClick={() => {
            void copyText(path, props.desktopApi).then(() => setCopiedPath(path), () => undefined);
          }}
        >
          {folderText ? (
            <span ref={folderTextRef} className="file-viewer-header__folder-text">{folderText}</span>
          ) : null}
          {copied
            ? <CheckIcon size={12} aria-hidden="true" />
            : <CopyIcon size={12} aria-hidden="true" />}
        </button>
      ) : null}
      <span className="file-viewer-header__spring" />
      <div ref={props.controlsRef} className="file-viewer-header__controls" />
      <div className="file-viewer-header__actions">{props.actions}</div>
    </header>
  );
}

/** Splits at the last separator, so a Windows path splits as well as a POSIX one. */
export function splitFilePath(filePath: string): { folder: string; name: string } {
  const trimmed = filePath.replace(/[\\/]+$/, "");
  const at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (at < 0) return { folder: "", name: trimmed };
  // Keep the root itself ("/" or "C:\") as the folder of a file at the top.
  const folder = at === 0 || /^[a-z]:$/i.test(trimmed.slice(0, at))
    ? trimmed.slice(0, at + 1)
    : trimmed.slice(0, at);
  return { folder, name: trimmed.slice(at + 1) };
}

/** "HTML", "MD", "JSON": the extension, which is how a file names its kind. */
function fileKindBadge(name: string, kind: FileViewerKind | undefined): string | undefined {
  const extension = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1];
  if (extension) return extension.toUpperCase();
  return kind ? filePreviewKindLabel(kind).toUpperCase() : undefined;
}
