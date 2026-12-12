import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { ChevronLeftIcon, ChevronRightIcon } from "../../icons";

/**
 * The Factory window's narrow layout (≤760px). Decision surfaces become
 * full-width sheets whose primary action is pinned in an action bar at the
 * bottom of the sheet, so the operator never scrolls to find it.
 *
 * Wide layouts are unchanged: outside a narrow window every slot renders its
 * children in place.
 */
export const FACTORY_NARROW_MAX_WIDTH = 760;

interface FactoryLayout {
  narrow: boolean;
  /** How far the pinned action bar's top edge sits above the window's bottom, or undefined when none is mounted. */
  reportActionBarInset: (inset: number | undefined) => void;
}

const FactoryLayoutContext = createContext<FactoryLayout>({
  narrow: false,
  reportActionBarInset: () => undefined,
});

const FactoryActionBarInsetContext = createContext<number | undefined>(undefined);

interface FactoryActionBarHostState {
  host: HTMLElement | null;
  setHost: (host: HTMLElement | null) => void;
  label: string;
}

const FactoryActionBarHostContext = createContext<FactoryActionBarHostState | undefined>(undefined);

/**
 * Narrow while the element is laid out at 760px or less. An element with no
 * layout (jsdom, display:none) reports 0 and counts as wide.
 */
export function useFactoryNarrowWidth(ref: RefObject<HTMLElement | null>): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const measure = () => {
      const width = element.getBoundingClientRect().width;
      setNarrow(width > 0 && width <= FACTORY_NARROW_MAX_WIDTH);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return narrow;
}

export function FactoryLayoutProvider({ narrow, children }: { narrow: boolean; children: ReactNode }) {
  const [actionBarInset, setActionBarInset] = useState<number>();
  const reportActionBarInset = useCallback((inset: number | undefined) => {
    setActionBarInset((previous) => (previous === inset ? previous : inset));
  }, []);
  const layout = useMemo(() => ({ narrow, reportActionBarInset }), [narrow, reportActionBarInset]);
  return (
    <FactoryLayoutContext.Provider value={layout}>
      <FactoryActionBarInsetContext.Provider value={narrow ? actionBarInset : undefined}>
        {children}
      </FactoryActionBarInsetContext.Provider>
    </FactoryLayoutContext.Provider>
  );
}

export function useFactoryNarrow(): boolean {
  return useContext(FactoryLayoutContext).narrow;
}

/** How far above the window's bottom edge a docked panel must stay, in pixels. */
export function useFactoryActionBarInset(): number | undefined {
  return useContext(FactoryActionBarInsetContext);
}

/**
 * Wraps one decision surface. In a narrow window every FactoryActionBarSlot
 * inside moves its children into the surface's FactoryActionBarHost, the
 * pinned bar the surface renders after its scroller.
 */
export function FactoryActionBarScope({ children, label = "Actions" }: { children: ReactNode; label?: string }) {
  const { narrow, reportActionBarInset } = useContext(FactoryLayoutContext);
  const [host, setHost] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!narrow || !host) return undefined;
    const report = () => {
      const rect = host.getBoundingClientRect();
      reportActionBarInset(rect.height > 0 ? Math.max(0, Math.ceil(window.innerHeight - rect.top)) : undefined);
    };
    report();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(report);
    observer?.observe(host);
    window.addEventListener("resize", report);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", report);
      reportActionBarInset(undefined);
    };
  }, [host, narrow, reportActionBarInset]);

  const state = useMemo(() => ({ host: narrow ? host : null, setHost, label }), [host, label, narrow]);
  return <FactoryActionBarHostContext.Provider value={state}>{children}</FactoryActionBarHostContext.Provider>;
}

/** The pinned action bar. Renders nothing outside a narrow window or a scope. */
export function FactoryActionBarHost() {
  const { narrow } = useContext(FactoryLayoutContext);
  const scope = useContext(FactoryActionBarHostContext);
  if (!narrow || !scope) return null;
  return (
    <div
      ref={scope.setHost}
      className="factory-drawer__actionbar"
      role="group"
      aria-label={scope.label}
      data-testid="factory-action-bar"
    />
  );
}

/** The surface's primary action row: pinned in the action bar when narrow, in place otherwise. */
export function FactoryActionBarSlot({ children }: { children: ReactNode }) {
  const host = useContext(FactoryActionBarHostContext)?.host;
  return host ? createPortal(children, host) : <>{children}</>;
}

/**
 * The narrow detail's way back: the Queue it came from, and where this item
 * sits in it. `position` is -1 for a detail that is not a Queue item.
 */
export function FactoryNarrowDetailBar({ queueCount, position, onBack, onStep }: {
  queueCount: number;
  position: number;
  onBack: () => void;
  onStep: (delta: 1 | -1) => void;
}) {
  return (
    <nav className="factory-narrow-detail-bar" aria-label="Queue position">
      <button
        type="button"
        className="button button--ghost factory-btn--sm"
        data-testid="factory-narrow-back"
        onClick={onBack}
      >
        <ChevronLeftIcon size={12} />
        <span>Queue · {queueCount}</span>
      </button>
      {position >= 0 ? (
        <div className="factory-narrow-detail-bar__step">
          <span className="factory-narrow-detail-bar__position">{position + 1} of {queueCount}</span>
          <button
            type="button"
            className="factory-icon-btn factory-icon-btn--compact"
            aria-label="Previous in Queue"
            disabled={position === 0}
            onClick={() => onStep(-1)}
          >
            <ChevronLeftIcon size={12} />
          </button>
          <button
            type="button"
            className="factory-icon-btn factory-icon-btn--compact"
            aria-label="Next in Queue"
            disabled={position >= queueCount - 1}
            onClick={() => onStep(1)}
          >
            <ChevronRightIcon size={12} />
          </button>
        </div>
      ) : null}
    </nav>
  );
}
