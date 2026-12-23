import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import type { ServiceUiRequest } from "@pwragent/shared/contracts/federation-services";
import type { DesktopApi } from "../../lib/desktop-api";
import { isLoopbackHost } from "../../lib/loopback-host";
import { openExternalUrl } from "../../lib/open-external-url";
import { ipcErrorMessage } from "../../lib/open-path-failure";
import { useEventCallback } from "../../lib/useEventCallback";
import "./thread-services.css";

/** Opens a link the thread shows; without a provider, in this machine's browser. */
const OpenThreadLink = createContext<(url: string) => void>(openExternalUrl);
export const OpenThreadLinkProvider = OpenThreadLink.Provider;
export function useOpenThreadLink(): (url: string) => void {
  return useContext(OpenThreadLink);
}

/** A forward usually opens within this, so a faster one shows no status. */
const PENDING_NOTICE_MS = 400;

function loopbackLink(href: string): URL | undefined {
  try {
    const url = new URL(href);
    return /^https?:$/.test(url.protocol) && isLoopbackHost(url.hostname) ? url : undefined;
  } catch {
    return undefined;
  }
}

function linkFailure(cause: unknown): string {
  return ipcErrorMessage(cause).replace(/^handler_failed: (?:Error: )?/, "") || "The port could not be forwarded.";
}

type LinkState = { url: string; error?: string };

/**
 * A loopback link in a thread names a port on the machine that runs the
 * thread. When that is another machine, open the link through a forward
 * instead of handing this machine's browser an address nothing answers.
 */
export function useThreadLinks({ api, backend, threadId, instanceId, ownerLabel }: {
  api?: DesktopApi["threadServices"];
  backend?: ServiceUiRequest["backend"];
  threadId?: string;
  instanceId?: string;
  ownerLabel?: string;
}): {
  open: (url: string) => void;
  onLinkClick: (event: ReactMouseEvent) => void;
  notice: ReactNode;
} {
  const [state, setState] = useState<LinkState>();
  const [slow, setSlow] = useState(false);
  const attempt = useRef(0);
  const opening = useRef(new Set<string>());
  const viewKey = JSON.stringify([instanceId, backend, threadId]);

  // A notice belongs to the thread whose link was clicked.
  useEffect(() => () => {
    attempt.current += 1;
    setState(undefined);
  }, [viewKey]);

  const pending = Boolean(state && !state.error);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setSlow(true), PENDING_NOTICE_MS);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [pending]);

  const forwards = (url: string): boolean =>
    Boolean(instanceId && backend && threadId && api && loopbackLink(url));

  const open = useEventCallback((url: string): void => {
    if (!api || !backend || !threadId || !forwards(url)) {
      openExternalUrl(url);
      return;
    }
    // A second click while the first is opening would open a second tab.
    const key = `${viewKey} ${url}`;
    if (opening.current.has(key)) return;
    opening.current.add(key);
    const current = ++attempt.current;
    setState({ url });
    void api({ action: "open_link", viewId: "thread-link", backend, threadId, instanceId, url })
      .then(
        () => { if (attempt.current === current) setState(undefined); },
        (cause: unknown) => { if (attempt.current === current) setState({ url, error: linkFailure(cause) }); },
      )
      .finally(() => opening.current.delete(key));
  });

  /** Capture handler for primary and middle clicks on any anchor in the thread. */
  const onLinkClick = useEventCallback((event: ReactMouseEvent): void => {
    if (event.button > 1 || !(event.target instanceof Element)) return;
    const href = event.target.closest("a[href]")?.getAttribute("href");
    if (!href || !forwards(href)) return;
    event.preventDefault();
    open(href);
  });

  const port = state ? loopbackLink(state.url)?.port : undefined;
  const owner = ownerLabel ?? "the owning machine";
  let notice: ReactNode = null;
  if (state?.error) {
    notice = (
      <div className="thread-services thread-link-notice" role="alert">
        <span className="thread-link-notice__text">
          <b>Could not open {port ? `port ${port}` : "this link"} on {owner}.</b> {state.error}
        </span>
        <button
          type="button"
          className="thread-services__link tooltip-target"
          data-tooltip="Open the link as written, on this machine."
          onClick={() => {
            openExternalUrl(state.url);
            setState(undefined);
          }}
        >
          Open Here Anyway
        </button>
        <button type="button" className="thread-services__link" onClick={() => setState(undefined)}>
          Dismiss
        </button>
      </div>
    );
  } else if (state && slow) {
    notice = (
      <div className="thread-services thread-link-notice" role="status">
        <span className="thread-link-notice__text">
          Forwarding {port ? `port ${port}` : "this link"} from {owner}…
        </span>
      </div>
    );
  }

  return { open, onLinkClick, notice };
}
