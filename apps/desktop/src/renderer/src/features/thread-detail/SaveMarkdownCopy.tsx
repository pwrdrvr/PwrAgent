import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SavedMarkdownCopy } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import { splitFilePath } from "./FileViewerHeader";

export function revealFileLabel(platform: string | undefined, savedCopy = false): string {
  const manager = platform === "win32" ? "File Explorer" : platform === "darwin" ? "Finder" : "Files";
  return savedCopy ? `Reveal saved copy in ${manager}` : `Reveal in ${manager}`;
}

type Props = {
  platform?: string;
  reveal?: DesktopApi["revealSavedMarkdownCopy"];
  path: string;
  save: NonNullable<DesktopApi["saveMarkdownCopy"]>;
} & (
  | { surface: "window" | "modal"; content: string }
  | { surface: "menu"; read: () => Promise<string>; close: () => void }
);

export function SaveMarkdownCopy(props: Props) {
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState<SavedMarkdownCopy>();
  const [error, setError] = useState("");
  const active = useRef(false);
  const name = splitFilePath(props.path).name;

  useLayoutEffect(() => () => { active.current = false; }, []);

  const closeMenu = props.surface === "menu" ? props.close : undefined;
  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => {
      setSaved(undefined);
      closeMenu?.();
    }, 10_000);
    return () => window.clearTimeout(timer);
  }, [saved, closeMenu]);

  async function save() {
    if (active.current) return;
    active.current = true;
    setSaved(undefined);
    setPending(true);
    setError("");
    let reading = props.surface === "menu";
    try {
      const content = props.surface === "menu" ? await props.read() : props.content;
      // Closing the menu while a pull is pending cancels the picker too.
      if (!active.current) return;
      reading = false;
      const written = await props.save({ name, content });
      if (!active.current) return;
      if (written) setSaved(written);
      else if (props.surface === "menu") props.close();
    } catch (cause) {
      if (active.current) setError(reading && cause instanceof Error ? cause.message : "Could not save Markdown.");
    } finally {
      active.current = false;
      setPending(false);
    }
  }

  useEffect(() => {
    if (props.surface !== "window") return;
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.altKey
        || event.shiftKey || event.key.toLowerCase() !== "s") return;
      if (document.querySelector('[aria-modal="true"], [role="menu"]')
        || (event.target instanceof HTMLElement && (event.target.isContentEditable
          || event.target.closest("input, textarea, [role=textbox]")))) return;
      event.preventDefault();
      if (!event.repeat) void save();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  async function revealCopy() {
    if (!saved || !props.reveal || active.current) return;
    active.current = true;
    try {
      const opened = await props.reveal(saved.id).catch(() => false);
      if (!active.current) return;
      setSaved(undefined);
      if (opened) closeMenu?.();
      else setError("Could not reveal the saved copy.");
    } finally {
      active.current = false;
    }
  }

  const menu = props.surface === "menu";
  return (
    <>
      <button
        type="button"
        role={menu ? "menuitem" : undefined}
        className={menu ? undefined : props.surface === "window"
          ? "markdown-files-window__icon-button tooltip-target"
          : "markdown-document-modal__icon-button tooltip-target"}
        aria-label={menu ? undefined : `Save As…: ${name}`}
        data-tooltip={menu ? undefined : "Save As…"}
        aria-disabled={pending}
        onClick={() => void save()}
      >
        {menu ? (pending ? "Saving…" : "Save As…") : (
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5" />
          </svg>
        )}
      </button>
      {saved ? (
        <span className={menu ? "markdown-save-result" : "markdown-save-result markdown-save-result--header"}>
          <span role="status" dir="auto">Saved {saved.name}</span>
          {props.reveal ? (
            <button type="button" role={menu ? "menuitem" : undefined} onClick={() => void revealCopy()}>
              {revealFileLabel(props.platform, menu)}
            </button>
          ) : null}
        </span>
      ) : null}
      {error ? <span role="alert" className="file-link-context-menu__notice">{error}</span> : null}
    </>
  );
}
