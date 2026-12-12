import {
  Children,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  createRendererErrorReport,
  reportRendererError,
} from "../../lib/renderer-error-reporting";
import { SettingsSwitch } from "./SettingsSwitch";
import { PendingSpinner } from "../../components/PendingSpinner";
import {
  InSettingsFieldProvider,
  SettingsRevealScopeProvider,
  expandSettingsRevealScopes,
  useSettingsFieldReveal,
  useSettingsRevealScope,
  useSettingsSectionReveal,
  whenInteractive,
  type SettingsRevealScope,
} from "./settings-reveal";
import type { SettingsSearchRequirement } from "./settings-search";

/**
 * What Settings search reads from a field's or card's own props. The index
 * generator (`scripts/settings-search-index.mjs`) reads these literals from
 * the source; nothing reads them at runtime.
 */
export type SettingsSearchProps = {
  /** More words that find this setting: "dark mode" for Theme. */
  searchKeywords?: readonly string[];
  /** What has to exist before this setting shows. */
  searchRequires?: SettingsSearchRequirement;
};

/**
 * Layout primitives for settings screens. Compose `SettingsPanelHead`,
 * `SettingsSection`, `SettingsField`, and `SettingsCompOption` instead of
 * rolling per-pane markup so spacing, typography, and accessibility stay
 * consistent across panes.
 *
 * Visual contract follows the v2 design (see
 * `docs/design/pwragent-v2/project/settings.jsx` and `styles.css`):
 * - 22-px pane head (eyebrow + title + helper paragraph)
 * - cards with eyebrow + title + optional chip in head
 * - field rows in one of three layouts (see `SettingsField`)
 * - composer-options as a vertical list with custom radio bullets
 */

/**
 * Shared chip-tone vocabulary used by both `SettingsSection.chipKind`
 * and `SettingsPathRowChip.tone`. Defined once here so the two
 * primitives can never drift apart.
 *
 * - `default`: neutral chip, panel-elevated background, muted text.
 * - `muted`: same neutrality as `default` — alias kept for callers
 *   whose semantics read better as "muted" (e.g. a path-row source
 *   tag like `application` / `path`).
 * - `ok`: success-tinted (configured, healthy, currently in use).
 * - `err`: danger-tinted (failed, unavailable).
 * - `warn`: accent-tinted (env override active, attention needed).
 */
export type SettingsChipTone = "default" | "muted" | "ok" | "err" | "warn";

/**
 * A source chip that says `default` says nothing the row does not: a value
 * with no chip is the default. Rows and card headers draw a chip only for
 * a value set somewhere (`config`, `env`, `auto`, `bundled`, …).
 */
export function isDefaultSource(source: ReactNode): boolean {
  return source === "default";
}

/** A header drops an eyebrow that a label above it already says: the pane
 *  head's, or the group's around a grouped card. */
function cardEyebrow(
  eyebrow: string | undefined,
  eyebrowsAbove: readonly string[] | undefined,
): string | undefined {
  return eyebrow && !eyebrowsAbove?.includes(eyebrow.toLowerCase()) ? eyebrow : undefined;
}

export function settingsChipClassName(kind?: SettingsChipTone): string {
  return kind && kind !== "default" && kind !== "muted"
    ? `settings-card__chip settings-card__chip--${kind}`
    : "settings-card__chip";
}

type SettingsSectionRegistration = {
  /** The section's header: its focus target and keyboard-walk stop. */
  element: HTMLElement;
  /** The whole card, which a nav request scrolls to. Never the header: it is
   *  `position: sticky`, and `scrollIntoView` aligns a sticky box where it is
   *  painted right now. For a section above the viewport that is the card's
   *  bottom edge, so scrolling up stopped with only the pinned header and the
   *  last few pixels of the card showing. */
  scrollTarget: HTMLElement;
  id: string;
  title: string;
};

type SettingsSectionPaneContextValue = {
  allCollapsed: boolean;
  allExpanded: boolean;
  collapseAll: () => void;
  collapsedSections: Record<string, boolean>;
  expandAll: () => void;
  /** Open one section without moving focus or the scroll. */
  expandSection: (sectionId: string) => void;
  focusSection: (slug: string) => boolean;
  /** `focusSection` for a search result: not recorded as a nav request. */
  revealSection: (slug: string) => boolean;
  paneId: string;
  /** Lowercased eyebrows that already label this stack's cards: an
   *  enclosing stack's, the group's that owns this stack, and this pane
   *  head's. A card whose own eyebrow repeats one drops it. */
  eyebrowsAbove: readonly string[];
  setPaneEyebrow: (eyebrow: string | undefined) => void;
  registerSection: (section: SettingsSectionRegistration) => () => void;
  registeredSections: SettingsSectionRegistration[];
  rememberSectionVisit: (sectionId: string) => void;
  toggleSection: (sectionId: string) => void;
};

const SettingsSectionPaneContext =
  createContext<SettingsSectionPaneContextValue | null>(null);

export function useFocusSettingsSection() {
  return useContext(SettingsSectionPaneContext)?.focusSection;
}

const savedCollapsedSectionsByPane = new Map<string, Record<string, boolean>>();
const savedVisitedSectionByPane = new Map<string, string>();
const savedGroupCollapsed = new Map<string, boolean>();

function slugForSettingsId(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function SettingsSectionStack(props: {
  "aria-label": string;
  children: ReactNode;
  paneId: string;
  /** The eyebrow of the container that owns this stack (a group's), which
   *  its cards should not repeat. */
  eyebrow?: string;
  /** Section slug the nav wants brought into view (see `SettingsSection`'s
   *  `sectionId`). Scrolls, expands if collapsed, and focuses its header.
   *  Re-honored whenever the value changes, so clicking the same nav child
   *  twice scrolls back to it. */
  focusSectionId?: string;
}) {
  const [registeredSections, setRegisteredSections] = useState<
    SettingsSectionRegistration[]
  >([]);
  const [collapsedSections, setCollapsedSections] = useState<
    Record<string, boolean>
  >(() => savedCollapsedSectionsByPane.get(props.paneId) ?? {});
  const [paneEyebrow, setPaneEyebrow] = useState<string | undefined>();
  const outerEyebrows = useContext(SettingsSectionPaneContext)?.eyebrowsAbove;
  const eyebrowsAbove = useMemo(
    () => [...(outerEyebrows ?? []), props.eyebrow, paneEyebrow]
      .filter((label): label is string => Boolean(label))
      .map((label) => label.toLowerCase()),
    [outerEyebrows, paneEyebrow, props.eyebrow],
  );
  const didRestoreFocusRef = useRef(false);
  const requestedFocusRef = useRef<string | undefined>(undefined);
  const stackRef = useRef<HTMLElement | null>(null);
  const paneChangedRef = useRef(false);
  const [seededPaneId, setSeededPaneId] = useState(props.paneId);
  if (seededPaneId !== props.paneId) {
    // The stack instance survives hub↔focused pane swaps (same component
    // type at the same tree position), so per-pane state must be
    // re-seeded by hand: the initializer read the saved map for the old
    // pane, and carrying that state over would restore nothing for the
    // new pane and save the old pane's map under the new id.
    setSeededPaneId(props.paneId);
    setCollapsedSections(savedCollapsedSectionsByPane.get(props.paneId) ?? {});
    setRegisteredSections([]);
    didRestoreFocusRef.current = false;
    // A focus request belongs to the pane it was made on. A sub that names
    // no section on its own pane (Feishu's) never replaces it, so a return
    // to the section asked for last would otherwise read as a repeat.
    requestedFocusRef.current = undefined;
    paneChangedRef.current = true;
  }

  const updateCollapsedSections = useCallback(
    (
      updater: (
        current: Record<string, boolean>,
      ) => Record<string, boolean>,
    ) => {
      setCollapsedSections((current) => {
        const next = updater(current);
        savedCollapsedSectionsByPane.set(props.paneId, next);
        return next;
      });
    },
    [props.paneId],
  );

  const registerSection = useCallback(
    (section: SettingsSectionRegistration) => {
      setRegisteredSections((current) => {
        const existingIndex = current.findIndex(
          (entry) => entry.id === section.id,
        );
        if (existingIndex === -1) {
          return [...current, section];
        }
        const next = [...current];
        next[existingIndex] = section;
        return next;
      });

      return () => {
        setRegisteredSections((current) =>
          current.filter((entry) => entry.id !== section.id),
        );
      };
    },
    [],
  );

  const rememberSectionVisit = useCallback(
    (sectionId: string) => {
      savedVisitedSectionByPane.set(props.paneId, sectionId);
    },
    [props.paneId],
  );

  const toggleSection = useCallback(
    (sectionId: string) => {
      updateCollapsedSections((current) => {
        const nextCollapsed = current[sectionId] !== true;
        if (!nextCollapsed) {
          savedVisitedSectionByPane.set(props.paneId, sectionId);
        }
        return {
          ...current,
          [sectionId]: nextCollapsed,
        };
      });
    },
    [props.paneId, updateCollapsedSections],
  );

  const collapseAll = useCallback(() => {
    updateCollapsedSections((current) => {
      const next = { ...current };
      for (const section of registeredSections) {
        next[section.id] = true;
      }
      return next;
    });
  }, [registeredSections, updateCollapsedSections]);

  const expandAll = useCallback(() => {
    updateCollapsedSections((current) => {
      const next = { ...current };
      for (const section of registeredSections) {
        next[section.id] = false;
      }
      return next;
    });
  }, [registeredSections, updateCollapsedSections]);

  const expandSection = useCallback((sectionId: string) => {
    updateCollapsedSections((current) =>
      current[sectionId] === true ? { ...current, [sectionId]: false } : current,
    );
  }, [updateCollapsedSections]);

  const allCollapsed =
    registeredSections.length > 0 &&
    registeredSections.every((section) => collapsedSections[section.id] === true);
  const allExpanded =
    registeredSections.length > 0 &&
    registeredSections.every((section) => collapsedSections[section.id] !== true);

  useEffect(() => {
    if (didRestoreFocusRef.current || registeredSections.length === 0) {
      return;
    }
    didRestoreFocusRef.current = true;
    const paneChanged = paneChangedRef.current;
    paneChangedRef.current = false;
    const visitedSectionId = savedVisitedSectionByPane.get(props.paneId);
    const visitedSection = visitedSectionId
      ? registeredSections.find((section) => section.id === visitedSectionId)
      : undefined;
    if (visitedSection) {
      visitedSection.element.focus();
      return;
    }
    // A pane swap unmounts the control that had focus (an index row, a
    // strip action, a breadcrumb crumb); without a programmatic target
    // the browser drops focus to <body> and Tab restarts at the top of
    // the overlay. Land on the pane itself instead.
    if (paneChanged && document.activeElement === document.body) {
      stackRef.current?.focus();
    }
  }, [props.paneId, registeredSections]);

  /**
   * Bring a section into view: expand it, align it under the pane's top, and
   * focus its header. `asNavRequest` records it as the nav's last request, so
   * the same `focusSectionId` is not honored twice. A search reveal does not
   * record one: the nav row for that card must still scroll to it later.
   */
  const showSection = useCallback((requested: string, asNavRequest: boolean) => {
    const target = registeredSections.find(
      (entry) => entry.id === `${props.paneId}-${requested}`,
    );
    if (!target) return false;
    if (asNavRequest) requestedFocusRef.current = requested;
    didRestoreFocusRef.current = true;
    rememberSectionVisit(target.id);
    // Through the helper, not setCollapsedSections: the helper is what keeps
    // `savedCollapsedSectionsByPane` in step, and without it a nav-driven
    // expand is forgotten the next time the pane re-seeds.
    updateCollapsedSections((current) =>
      current[target.id] === true ? { ...current, [target.id]: false } : current,
    );
    // Optional call: jsdom implements no `scrollIntoView`, and expanding and
    // focusing the section is the part that has to happen. Throwing here
    // would abort both, which is what it did once the Messaging nav became
    // the first live caller of this path.
    const alignCardClearOfStickyHeader = () => {
      const card = target.scrollTarget;
      let scroller: HTMLElement | null = card.parentElement;
      while (scroller) {
        const overflowY =
          typeof window !== "undefined"
            ? window.getComputedStyle?.(scroller)?.overflowY
            : "";
        if (
          (overflowY === "auto" || overflowY === "scroll")
          && scroller.scrollHeight > scroller.clientHeight
        ) {
          break;
        }
        scroller = scroller.parentElement;
      }
      if (scroller && typeof card.getBoundingClientRect === "function") {
        const scrollerRect = scroller.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        const paddingTop =
          Number.parseFloat(
            window.getComputedStyle?.(scroller)?.paddingTop ?? "0",
          ) || 0;
        const delta = cardRect.top - scrollerRect.top - paddingTop;
        const targetScrollTop = Math.max(0, scroller.scrollTop + delta);
        if (typeof scroller.scrollTo === "function") {
          scroller.scrollTo({ top: targetScrollTop, behavior: "auto" });
        } else {
          scroller.scrollTop = targetScrollTop;
        }
        return;
      }
      card.scrollIntoView?.({ block: "start", behavior: "auto" });
    };
    alignCardClearOfStickyHeader();
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => alignCardClearOfStickyHeader());
    }
    target.element.focus({ preventScroll: true });
    return true;
  }, [props.paneId, registeredSections, rememberSectionVisit, updateCollapsedSections]);
  const focusSection = useCallback(
    (requested: string) => showSection(requested, true),
    [showSection],
  );
  const revealSection = useCallback(
    (requested: string) => showSection(requested, false),
    [showSection],
  );

  // An explicit nav request wins over the remembered section.
  useEffect(() => {
    const requested = props.focusSectionId;
    if (!requested) {
      requestedFocusRef.current = undefined;
    } else if (requestedFocusRef.current !== requested) {
      focusSection(requested);
    }
  }, [focusSection, props.focusSectionId]);

  const value = useMemo<SettingsSectionPaneContextValue>(
    () => ({
      allCollapsed,
      allExpanded,
      collapseAll,
      collapsedSections,
      expandAll,
      expandSection,
      focusSection,
      paneId: props.paneId,
      eyebrowsAbove,
      setPaneEyebrow,
      revealSection,
      registerSection,
      registeredSections,
      rememberSectionVisit,
      toggleSection,
    }),
    [
      allCollapsed,
      allExpanded,
      collapseAll,
      collapsedSections,
      expandAll,
      expandSection,
      focusSection,
      eyebrowsAbove,
      props.paneId,
      revealSection,
      registerSection,
      registeredSections,
      rememberSectionVisit,
      toggleSection,
    ],
  );

  return (
    <SettingsSectionPaneContext.Provider value={value}>
      <section
        ref={stackRef}
        className="settings-stack"
        aria-label={props["aria-label"]}
        tabIndex={-1}
      >
        {props.children}
      </section>
    </SettingsSectionPaneContext.Provider>
  );
}

export function SettingsPanelHead(props: {
  eyebrow: string;
  title: ReactNode;
  help?: ReactNode;
  /** Optional right-side action (e.g. Profiles' "New profile" button). */
  action?: ReactNode;
}) {
  const pane = useContext(SettingsSectionPaneContext);
  const setPaneEyebrow = pane?.setPaneEyebrow;
  // Before paint, so a card never draws the eyebrow for a frame first.
  useLayoutEffect(() => {
    if (!setPaneEyebrow) return;
    setPaneEyebrow(props.eyebrow);
    return () => setPaneEyebrow(undefined);
  }, [props.eyebrow, setPaneEyebrow]);
  const bulkControls = pane?.registeredSections.length ? (
    <SettingsSectionBulkControls />
  ) : null;

  return (
    <header className="settings-head">
      <div className="settings-head__text">
        <p className="settings-head__eyebrow">{props.eyebrow}</p>
        <h1 className="settings-head__title">{props.title}</h1>
        {props.help ? (
          <p className="settings-head__help">{props.help}</p>
        ) : null}
      </div>
      {props.action || bulkControls ? (
        <div className="settings-head__action">
          {bulkControls}
          {props.action}
        </div>
      ) : null}
    </header>
  );
}

function SettingsSectionBulkControls() {
  const pane = useContext(SettingsSectionPaneContext);
  if (!pane || pane.registeredSections.length === 0) {
    return null;
  }

  return (
    <div className="settings-section-controls" aria-label="Section controls">
      <button
        className="button button--ghost settings-section-controls__button"
        disabled={pane.allCollapsed}
        type="button"
        onClick={pane.collapseAll}
      >
        Collapse all
      </button>
      <button
        className="button button--ghost settings-section-controls__button"
        disabled={pane.allExpanded}
        type="button"
        onClick={pane.expandAll}
      >
        Expand all
      </button>
    </div>
  );
}

export function SettingsSection(props: {
  title: string;
  eyebrow?: string;
  description?: ReactNode;
  children: ReactNode;
  /** Optional right-side chip in the card header. */
  chip?: ReactNode;
  chipKind?: SettingsChipTone;
  "aria-label"?: string;
  sectionId?: string;
  /** Extra class on the card, for a pane that restyles its section chrome. */
  className?: string;
} & SettingsSearchProps) {
  const generatedId = useId();
  const pane = useContext(SettingsSectionPaneContext);
  const sectionRef = useRef<HTMLElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const slug = slugForSettingsId(props.sectionId ?? props.title);
  const sectionId = `${pane?.paneId ?? "global"}-${slug || generatedId}`;
  const registerSection = pane?.registerSection;
  const headingId = `settings-section-${sectionId}-heading`;
  const bodyId = `settings-section-${sectionId}-body`;
  const collapsed = pane?.collapsedSections[sectionId] === true;

  const chipClass = settingsChipClassName(props.chipKind);
  // "Git" over a Git card on the Git pane repeats the pane head. The same
  // card on another pane (Applications) keeps it: there it says where the
  // card comes from.
  const eyebrow = cardEyebrow(props.eyebrow, pane?.eyebrowsAbove);
  const chip = isDefaultSource(props.chip) ? undefined : props.chip;

  const parentScope = useSettingsRevealScope();
  const expandSection = pane?.expandSection;
  const revealScope = useMemo<SettingsRevealScope>(() => ({
    slug: slug || undefined,
    expand: () => expandSection?.(sectionId),
    parent: parentScope,
  }), [expandSection, parentScope, sectionId, slug]);
  const revealSection = pane?.revealSection;
  useSettingsSectionReveal(
    { slug: slug || undefined, title: props.title, group: false },
    sectionRef,
    () => {
      // `revealSection`, not `focusSection`: that one records the slug as the
      // nav's last request, and the nav row for this card would then read as
      // a repeat and stop scrolling to it.
      expandSettingsRevealScopes(parentScope);
      const card = sectionRef.current;
      if (!card) return;
      // A card inside a collapsed group is inert until the group opens.
      whenInteractive(card, () => {
        if (!revealSection?.(slug)) {
          expandSection?.(sectionId);
          card.scrollIntoView?.({ block: "start" });
          headerRef.current?.focus({ preventScroll: true });
        }
      });
    },
  );

  useLayoutEffect(() => {
    const element = headerRef.current;
    const scrollTarget = sectionRef.current;
    if (!registerSection || !element || !scrollTarget) {
      return;
    }
    return registerSection({
      element,
      scrollTarget,
      id: sectionId,
      title: props.title,
    });
  }, [props.title, registerSection, sectionId]);

  const focusSiblingHeader = (direction: "next" | "previous" | "first" | "last") => {
    if (!pane) return;
    const sections = pane.registeredSections;
    const currentIndex = sections.findIndex((section) => section.id === sectionId);
    if (currentIndex === -1) return;

    let nextIndex: number;
    if (direction === "next") {
      nextIndex = Math.min(sections.length - 1, currentIndex + 1);
    } else if (direction === "previous") {
      nextIndex = Math.max(0, currentIndex - 1);
    } else if (direction === "first") {
      nextIndex = 0;
    } else {
      nextIndex = sections.length - 1;
    }

    const nextSection = sections[nextIndex];
    nextSection?.element.focus();
    if (nextSection) {
      pane.rememberSectionVisit(nextSection.id);
    }
  };

  const handleHeaderKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!pane) return;

    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      pane.toggleSection(sectionId);
      pane.rememberSectionVisit(sectionId);
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusSiblingHeader("next");
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusSiblingHeader("previous");
    } else if (event.key === "Home") {
      event.preventDefault();
      focusSiblingHeader("first");
    } else if (event.key === "End") {
      event.preventDefault();
      focusSiblingHeader("last");
    }
  };

  const handleHeaderClick = () => {
    pane?.toggleSection(sectionId);
    pane?.rememberSectionVisit(sectionId);
  };

  return (
    <section
      ref={sectionRef}
      aria-labelledby={headingId}
      aria-label={props["aria-label"]}
      className={`settings-panel settings-panel--has-body settings-panel--collapsible${
        collapsed ? " settings-panel--is-collapsed" : ""
      }${props.className ? ` ${props.className}` : ""}`}
    >
      <div
        ref={headerRef}
        aria-controls={bodyId}
        aria-expanded={!collapsed}
        className="settings-panel__header settings-section__header-button"
        role="button"
        tabIndex={0}
        onClick={handleHeaderClick}
        onKeyDown={handleHeaderKeyDown}
      >
        <span className="settings-section__chevron" aria-hidden="true" />
        <div className="settings-section__header-main">
          {eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
          <h2 id={headingId}>{props.title}</h2>
          {props.description ? (
            <p className="settings-section__description">{props.description}</p>
          ) : null}
        </div>
        <span className="settings-section__header-actions">
          {chip ? <span className={chipClass}>{chip}</span> : null}
        </span>
      </div>
      <div
        id={bodyId}
        aria-hidden={collapsed}
        className="settings-section__body-clip"
        inert={collapsed ? true : undefined}
      >
        <div className="settings-section__body">
          <SettingsRevealScopeProvider scope={revealScope}>
            {props.children}
          </SettingsRevealScopeProvider>
        </div>
      </div>
    </section>
  );
}

/**
 * Collapsible drawer that wraps a set of `SettingsSection` cards under a
 * single section-style header. Unlike `SettingsSection`, the group owns its
 * own collapse state (so it can start collapsed without a first-paint flash
 * or a special case in the pane reducer), and it renders its children inside
 * a fresh `SettingsSectionStack`. That nested stack gives the child sections
 * their own pane so they keep full collapsible headers without registering
 * into — and polluting the "Collapse all / Expand all" controls and arrow-key
 * navigation of — the parent pane.
 * An empty group is hidden until it has sections.
 *
 * Header chrome reuses the same class hierarchy as `SettingsSection` so the
 * eyebrow / title / chevron / chip read identically (see the chrome-reuse
 * rule in CLAUDE.md).
 */
export function SettingsSectionGroup(props: {
  /** Stable id used both to persist collapse state and to seed the nested
   *  pane id. Must be globally unique — collapse state is keyed by this id in
   *  a module-level map shared across every group in the app. */
  groupId: string;
  title: string;
  eyebrow?: string;
  description?: ReactNode;
  children?: ReactNode;
  /** Optional right-side chip in the group header. */
  chip?: ReactNode;
  chipKind?: SettingsChipTone;
  /** Initial collapse state on first mount (before any user toggle). */
  defaultCollapsed?: boolean;
  "aria-label"?: string;
} & SettingsSearchProps) {
  const [collapsed, setCollapsed] = useState<boolean>(
    () => savedGroupCollapsed.get(props.groupId) ?? props.defaultCollapsed ?? false,
  );
  const groupRef = useRef<HTMLElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const parentScope = useSettingsRevealScope();
  const eyebrow = cardEyebrow(props.eyebrow, useContext(SettingsSectionPaneContext)?.eyebrowsAbove);
  const chip = isDefaultSource(props.chip) ? undefined : props.chip;
  const groupId = props.groupId;
  const revealScope = useMemo<SettingsRevealScope>(() => ({
    expand: () => {
      savedGroupCollapsed.set(groupId, false);
      setCollapsed(false);
    },
    parent: parentScope,
  }), [groupId, parentScope]);
  useSettingsSectionReveal({ title: props.title, group: true }, groupRef, () => {
    expandSettingsRevealScopes(revealScope);
    const group = groupRef.current;
    if (!group) return;
    whenInteractive(group, () => {
      group.scrollIntoView?.({ block: "start" });
      headerRef.current?.focus({ preventScroll: true });
    });
  });
  if (Children.toArray(props.children).length === 0) return null;
  const headingId = `settings-group-${props.groupId}-heading`;
  const bodyId = `settings-group-${props.groupId}-body`;

  const chipClass = settingsChipClassName(props.chipKind);

  const toggle = () => {
    setCollapsed((current) => {
      const next = !current;
      savedGroupCollapsed.set(props.groupId, next);
      return next;
    });
  };

  // Disclosure-style: Enter/Space toggle. Unlike `SettingsSection`, the group
  // is not registered in a pane, so it intentionally omits the Arrow/Home/End
  // roving navigation — it is a standalone control reached via Tab, and its
  // children get their own arrow-key ring inside the nested stack.
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggle();
    }
  };

  return (
    // The outer region is named by its heading (`aria-labelledby`); the
    // `aria-label` prop instead names the nested stack below so we don't end up
    // with two identically-named region landmarks.
    <section
      ref={groupRef}
      aria-labelledby={headingId}
      className={`settings-panel settings-panel--has-body settings-panel--collapsible settings-section-group${
        collapsed ? " settings-panel--is-collapsed" : ""
      }`}
    >
      <div
        ref={headerRef}
        aria-controls={bodyId}
        aria-expanded={!collapsed}
        className="settings-panel__header settings-section__header-button"
        role="button"
        tabIndex={0}
        onClick={toggle}
        onKeyDown={handleKeyDown}
      >
        <span className="settings-section__chevron" aria-hidden="true" />
        <div className="settings-section__header-main">
          {eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
          <h2 id={headingId}>{props.title}</h2>
          {props.description ? (
            <p className="settings-section__description">{props.description}</p>
          ) : null}
        </div>
        <span className="settings-section__header-actions">
          {chip ? <span className={chipClass}>{chip}</span> : null}
        </span>
      </div>
      <div
        id={bodyId}
        aria-hidden={collapsed}
        className="settings-section__body-clip"
        inert={collapsed ? true : undefined}
      >
        <div className="settings-section__body settings-section-group__body">
          <SettingsRevealScopeProvider scope={revealScope}>
            <SettingsSectionStack
              aria-label={props["aria-label"] ?? props.title}
              eyebrow={props.eyebrow}
              paneId={`${props.groupId}-nested`}
            >
              {props.children}
            </SettingsSectionStack>
          </SettingsRevealScopeProvider>
        </div>
      </div>
    </section>
  );
}

/** Uppercase labeled divider that groups related fields within a section. */
export function SettingsGroupLabel(props: { children: ReactNode }) {
  return <div className="settings-group-label">{props.children}</div>;
}

/**
 * A settings row. Every row is one of three layouts, chosen by its control;
 * none puts the control in a label column, where a select, a number or a
 * value started 238px in and left the rest of the row empty.
 *
 * - `"trailing"`: label and description fill the row and a compact control
 *   ends it: a switch, a segmented group, a select or text input (280px), a
 *   number, a button or two. A control too wide to sit beside the label wraps
 *   under it.
 * - `"value"`: a read-only value ends the row, right-aligned in mono, the way
 *   a property sheet reads.
 * - `"stacked"`: a control wider than the end of a row (a path list, a slot
 *   grid, a text area, an editor) goes under the text at the row's width.
 *
 * Help, actions and errors take a line under the row in every layout. A
 * value that tunes the row above it sits in a `.settings-subfield`.
 */
export function SettingsField(props: {
  layout: "trailing" | "value" | "stacked";
  /** Visible label adjacent to the control. Narrowed to `string` so
   *  the accessibility contract is explicit — empty/null/array would
   *  render a malformed label. */
  label: string;
  labelId?: string;
  /** Element id for the field, so another control can bring it into view
   *  (a Setup step's Change). */
  fieldId?: string;
  /** 12-px description below the label. Single sentence framing. */
  sub?: ReactNode;
  /** Short facts under the description (a command's Path and Version), so
   *  a status row's control stays one pill and one action. */
  facts?: ReactNode;
  /** 11.5-px hint below the control. */
  help?: ReactNode;
  /** Where the value comes from (`.settings-source` chip), on the label's
   *  line. `default` draws nothing: an unmarked value is the default. */
  source?: ReactNode;
  control: ReactNode;
  /** Optional inline error message rendered under the control. */
  error?: ReactNode;
  /** Follow-on controls for the field (a reset button row), rendered under
   *  the control rather than beside it. */
  actions?: ReactNode;
  /** Opt into the shared pending affordance: pass a boolean (not
   *  `undefined`) and the control is laid out on a row with a spinner and
   *  "Saving…" to its right, driven by `useSettingsFieldPending`.
   *
   *  Only opt in when the control is narrow enough to leave room — a switch
   *  or a segmented group. A full-width input has none, and the indicator
   *  would wrap under it. */
  pending?: boolean;
  /** Overrides the indicator's "Saving…" wording, for a wait that is not a
   *  config write — a probe or a count the row is holding open. */
  pendingLabel?: string;
} & SettingsSearchProps) {
  const fieldRef = useRef<HTMLDivElement | null>(null);
  useSettingsFieldReveal(props.label, fieldRef);
  const control = props.pending === undefined ? (
    props.control
  ) : (
    // A div, not a span: `SegmentedField`'s control is a `role="radiogroup"`
    // div, and flow content inside phrasing content is invalid markup that an
    // HTML parser reparents out of the flex row.
    <div className="settings-control-row settings-control-row--pending">
      {props.control}
      <SettingsPendingIndicator
        label={props.pendingLabel}
        pending={props.pending}
      />
    </div>
  );
  const source = isDefaultSource(props.source) ? undefined : props.source;
  const hasDetails = Boolean(props.actions || props.help || props.error);

  return (
    <div
      ref={fieldRef}
      className={`settings-field settings-field--${props.layout}`}
      id={props.fieldId}
    >
      <div className="settings-field__label">
        <span className="settings-field__title">
          <span id={props.labelId}>{props.label}</span>
          {source ? (
            <span className="settings-source">{source}</span>
          ) : null}
        </span>
        {props.sub ? (
          <span className="settings-field__sub">{props.sub}</span>
        ) : null}
        {props.facts ? (
          <span className="settings-field__facts">{props.facts}</span>
        ) : null}
      </div>
      <div className="settings-field__control">
        <InSettingsFieldProvider value={true}>
          {control}
        </InSettingsFieldProvider>
      </div>
      {hasDetails ? (
        <div className="settings-field__details">
          {props.actions}
          {props.help ? (
            <span className="settings-field__help">{props.help}</span>
          ) : null}
          {props.error ? (
            <p className="settings-row__error" role="alert">
              {props.error}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Per-control pending latch for a settings write.
 *
 * `useDesktopSettings` exposes a single `saving` boolean for the whole pane,
 * so a control cannot learn from it whether *it* was the one the operator
 * actuated — reading it directly would light up every control on the panel
 * at once. Each control instead awaits the promise its own handler returns,
 * which scopes the affordance to the actuated control and clears it on
 * failure as well as success.
 *
 * Field handlers are typed to return a promise for exactly this reason: a
 * fire-and-forget `void save(...)` body is a type error here instead of a
 * control that silently never shows pending.
 */
export type SettingsFieldPending = {
  pending: boolean;
  /** Hold the pending state until `result` settles. Overlapping writes are
   *  counted, so an early one returning does not clear a later one. */
  track: (result: Promise<unknown>) => void;
};

export function useSettingsFieldPending(): SettingsFieldPending {
  const [inFlight, setInFlight] = useState(0);

  const track = useCallback((result: Promise<unknown>): void => {
    setInFlight((current) => current + 1);
    const settle = () => {
      setInFlight((current) => Math.max(0, current - 1));
    };
    // `Promise.resolve` rather than `result.then`: `track` is exported, and a
    // caller handing it a non-thenable would otherwise throw out of the click
    // handler with `inFlight` already incremented — a row stuck at "Saving…"
    // with no write outstanding.
    //
    // Settling on rejection is what clears the row, but the handler must not
    // be where the error stops. `void save(...)` used to let a rejection reach
    // the `unhandledrejection` reporter in lib/renderer-error-reporting.ts;
    // most writes go through `writeConfig`, which catches and owns the error
    // copy, but not all of them do (`onMessagingEnabledChange` calls
    // `setMessagingEnabled` directly), so re-report rather than swallow.
    Promise.resolve(result).then(settle, (error: unknown) => {
      settle();
      // "unhandled-rejection" is the honest source: this is the report the
      // global handler would have filed before `track` attached a handler.
      reportRendererError(
        createRendererErrorReport("unhandled-rejection", error),
      );
    });
  }, []);

  return { pending: inFlight > 0, track };
}

/**
 * The shared "write in flight" affordance: the renderer's one spinner plus
 * the word, announced through a `role="status"` region.
 *
 * The region mounts only while the write is in flight, matching how the rest
 * of the settings panes announce transient state. Keeping an empty region
 * mounted per field would read marginally better to a screen reader — a live
 * region present before its text lands — but a pane carries dozens of these
 * fields, and dozens of standing announcer regions is the worse trade. Saves
 * here run for seconds, so the region is present long enough to be picked up.
 */
export function SettingsPendingIndicator(props: {
  pending: boolean;
  /** Overrides the default "Saving…" wording. */
  label?: string;
}) {
  if (!props.pending) {
    return null;
  }

  return (
    <span className="settings-pending" role="status">
      <PendingSpinner pairing="paired" size="sm" />
      {props.label ?? "Saving…"}
    </span>
  );
}

/**
 * Switch row. `onChange` returns the write's promise so the row can show
 * pending for its own save only — see `useSettingsFieldPending`.
 */
export function ToggleField(props: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  /** Disambiguates the switch when the row's label only reads correctly in
   *  place — an "Enabled" row inside a named agent's card needs the switch to
   *  say which agent. Appended to `label` rather than replacing it: WCAG 2.5.3
   *  Label in Name requires the visible text to appear in the accessible name,
   *  or a Voice Control user saying "click Enabled" matches nothing. */
  switchQualifier?: string;
  sub?: ReactNode;
  help?: ReactNode;
  source?: ReactNode;
  /** Follow-on controls for the row (a confirmation prompt, an apply button),
   *  rendered under the switch rather than beside it. */
  actions?: ReactNode;
  /** Overrides the pending indicator's "Saving…" wording. */
  pendingLabel?: string;
  /** Holds the switch where it is and says why, printed under it. Not
   *  `disabled`: a disabled control takes no focus, so its reason would be
   *  unreachable from the keyboard. */
  lockedReason?: ReactNode;
  /** A way to the thing holding the lock, beside the reason. */
  lockedAction?: ReactNode;
  onChange: (value: boolean) => Promise<unknown>;
} & SettingsSearchProps) {
  const { pending, track } = useSettingsFieldPending();
  const lockReasonId = useId();
  const locked = props.lockedReason !== undefined;

  return (
    <SettingsField
      layout="trailing"
      label={props.label}
      sub={props.sub}
      help={props.help}
      source={props.source}
      actions={
        locked || props.actions ? (
          <>
            {locked ? (
              <p className="settings-lock" id={lockReasonId}>
                <span aria-hidden="true" className="settings-lock__mark">
                  Locked
                </span>
                <span>{props.lockedReason}</span>
              </p>
            ) : null}
            {locked ? props.lockedAction : null}
            {props.actions}
          </>
        ) : undefined
      }
      pending={pending}
      pendingLabel={props.pendingLabel}
      control={
        <SettingsSwitch
          checked={props.checked}
          describedBy={locked ? lockReasonId : undefined}
          disabled={props.disabled}
          locked={locked}
          label={
            props.switchQualifier
              ? `${props.label} — ${props.switchQualifier}`
              : props.label
          }
          pending={pending}
          onChange={(value) => track(props.onChange(value))}
        />
      }
    />
  );
}

/**
 * The segmented radio group itself, without a field row around it.
 *
 * Split out of `SegmentedField` because the group also appears inside
 * composite controls that supply their own surrounding layout (the update
 * channel's row of buttons and version text). Those sites used to hand-roll
 * the markup, which is how they drifted: same class names, but no same-value
 * guard and no busy state. The caller owns the pending tracker so it can place
 * the indicator to suit its layout; this component owns which segment is busy.
 */
export type SegmentedControlProps<TValue extends string | number> = {
  disabled?: boolean;
  rovingFocus?: boolean;
  /** Names the group for assistive tech. */
  label: string;
  /** An option carrying `meta` renders stacked, with the secondary line under
   *  its label — release versions, delays, thresholds. The two always went
   *  together in the hand-rolled groups this replaced, so presence of `meta`
   *  is what selects the variant rather than a separate flag to keep in sync. */
  options: Array<{ label: string; meta?: ReactNode; tooltip?: string; value: TValue }>;
  value: TValue;
} & (
  | {
      /** A tracker from `useSettingsFieldPending`. Supplying one obliges
       *  `onChange` to return the write's promise, so a fire-and-forget
       *  handler is a type error rather than a control that never shows
       *  pending. */
      pending: SettingsFieldPending;
      onChange: (value: TValue) => Promise<unknown>;
    }
  | {
      /** No tracker: the change lands immediately and needs no affordance.
       *  Appearance axes apply optimistically — the window re-themes or
       *  re-sizes on the click — and some groups only move local state. Say
       *  so explicitly rather than passing a tracker nothing would drive. */
      pending?: undefined;
      onChange: (value: TValue) => void;
    }
);

export function SegmentedControl<TValue extends string | number>(
  props: SegmentedControlProps<TValue>,
) {
  // Which segments have a write outstanding, counted per value. A single
  // "last picked" would mark the wrong segment busy as soon as two writes
  // overlap: pick A, pick B before A returns, B settles first, and the ring
  // sits on B while A is still going.
  const [busyValues, setBusyValues] = useState<ReadonlyArray<TValue>>([]);

  return (
    <div
      className="settings-segmented"
      role="radiogroup"
      aria-label={props.label}
      onKeyDown={props.rovingFocus ? (event) => {
        const delta = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1
          : event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : 0;
        if (delta === 0) return;
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="radio"]:enabled')];
        const index = buttons.findIndex((button) => button === event.target);
        if (index < 0) return;
        event.preventDefault();
        const next = buttons[(index + delta + buttons.length) % buttons.length];
        next.focus();
        next.click();
      } : undefined}
    >
      {props.options.map((option) => (
        <button
          key={option.value}
          aria-busy={busyValues.includes(option.value) ? true : undefined}
          aria-checked={props.value === option.value}
          className={`settings-segmented__button${
            option.meta === undefined
              ? ""
              : " settings-segmented__button--stacked"
          }${props.value === option.value ? " is-active" : ""}${option.tooltip ? " tooltip-target" : ""}`}
          disabled={props.disabled}
          tabIndex={props.rovingFocus && option.value !== props.value ? -1 : undefined}
          data-tooltip={option.tooltip}
          role="radio"
          type="button"
          onClick={() => {
            // Re-clicking the selected segment is not a change. Several panes
            // route through a delta builder that bails when nothing moved, so
            // tracking it would announce "Saving…" for a write that never
            // happens.
            if (option.value === props.value) {
              return;
            }
            if (props.pending === undefined) {
              props.onChange(option.value);
              return;
            }
            setBusyValues((current) => [...current, option.value]);
            const clear = () => {
              setBusyValues((current) => {
                const at = current.indexOf(option.value);
                if (at < 0) {
                  return current;
                }
                return [...current.slice(0, at), ...current.slice(at + 1)];
              });
            };
            const result = Promise.resolve(props.onChange(option.value));
            result.then(clear, clear);
            props.pending.track(result);
          }}
        >
          {option.meta === undefined ? (
            option.label
          ) : (
            <>
              <span>{option.label}</span>
              <span className="settings-segmented__meta">{option.meta}</span>
            </>
          )}
        </button>
      ))}
    </div>
  );
}

/**
 * Segmented (radio group) row. Like `ToggleField`, pending is scoped to this
 * field's own write; the option the operator picked also carries `aria-busy`
 * so the busy state is attached to the chosen segment, not the whole group.
 */
export function SegmentedField<TValue extends string | number>(props: {
  actions?: ReactNode;
  disabled?: boolean;
  label: string;
  sub?: ReactNode;
  help?: ReactNode;
  /** Inline error rendered under the group. */
  error?: ReactNode;
  options: Array<{ label: string; meta?: ReactNode; value: TValue }>;
  source?: ReactNode;
  value: TValue;
  /** Overrides the pending indicator's "Saving…" wording. */
  pendingLabel?: string;
  onChange: (value: TValue) => Promise<unknown>;
} & SettingsSearchProps) {
  const fieldPending = useSettingsFieldPending();

  return (
    <SettingsField
      layout="trailing"
      label={props.label}
      sub={props.sub}
      help={props.help}
      error={props.error}
      source={props.source}
      actions={props.actions}
      pending={fieldPending.pending}
      pendingLabel={props.pendingLabel}
      control={
        <SegmentedControl
          disabled={props.disabled}
          label={props.label}
          options={props.options}
          pending={fieldPending}
          value={props.value}
          onChange={props.onChange}
        />
      }
    />
  );
}

/**
 * Compact cross-link strip shown at the top of a focused sub-screen
 * (per-provider, per-platform). Summarizes the parent hub's key state
 * — "New thread defaults" on a provider screen, "Messaging general"
 * on a platform screen — with one action back to the hub, so editing
 * a provider never strands the operator away from the defaults.
 */
export function SettingsContextStrip(props: {
  /** Tiny uppercase kicker, e.g. "Defaults" / "General". */
  eyebrow: string;
  /** Name of the summarized hub surface, e.g. "New thread defaults". */
  label: string;
  /** Summary chips (current model, effort, master switch state, …). */
  items: ReactNode[];
  actionLabel: string;
  onAction: () => void;
}) {
  return (
    <div aria-label={`${props.label} summary`} className="settings-strip" role="note">
      <span className="settings-strip__eyebrow">{props.eyebrow}</span>
      <span className="settings-strip__label">{props.label}</span>
      <span className="settings-strip__meta">
        {props.items.map((item, index) => (
          <span key={index} className="settings-strip__chip">
            {item}
          </span>
        ))}
      </span>
      <button
        className="button button--ghost settings-strip__action"
        type="button"
        onClick={props.onAction}
      >
        {props.actionLabel}
      </button>
    </div>
  );
}

/**
 * One row of a hub index (AI Providers → provider list, Messaging →
 * platform list). The whole row is the button that opens the entry's
 * focused screen.
 */
export function SettingsIndexRow(props: {
  name: string;
  /** Optional leading mark (platform icon). */
  glyph?: ReactNode;
  /** Mono detail under the name (active path, version, adapter state). */
  meta?: ReactNode;
  chip?: ReactNode;
  chipKind?: SettingsChipTone;
  /** Renders the name muted — the entry is switched off. */
  off?: boolean;
  onOpen: () => void;
}) {
  // The aria-label wins the accname computation, which silences the
  // meta and chip text inside the button — re-expose them as the
  // button's description instead of stuffing them into the label.
  const descriptionId = useId();
  const metaId = props.meta ? `${descriptionId}-meta` : undefined;
  const chipId = props.chip ? `${descriptionId}-chip` : undefined;
  const describedBy =
    [metaId, chipId].filter(Boolean).join(" ") || undefined;
  return (
    <button
      aria-describedby={describedBy}
      aria-label={`Open ${props.name} settings`}
      className={`settings-index__row${props.off ? " is-off" : ""}`}
      type="button"
      onClick={props.onOpen}
    >
      {props.glyph ? (
        <span aria-hidden="true" className="settings-index__glyph">
          {props.glyph}
        </span>
      ) : null}
      <span className="settings-index__main">
        <span className="settings-index__name">{props.name}</span>
        {props.meta ? (
          <span id={metaId} className="settings-index__meta">
            {props.meta}
          </span>
        ) : null}
      </span>
      {props.chip ? (
        <span id={chipId} className={settingsChipClassName(props.chipKind)}>
          {props.chip}
        </span>
      ) : null}
      <span aria-hidden="true" className="settings-index__open">
        Configure ›
      </span>
    </button>
  );
}

/**
 * Composer-style radio card — used by Experimental → Reply Composer.
 * Renders as `<button role="radio">` so the existing test contract
 * (`getByRole("radio", { name: ... })`) continues to work.
 */
export function SettingsCompOption<TValue extends string>(props: {
  value: TValue;
  title: string;
  sub: string;
  isDefault?: boolean;
  active: boolean;
  disabled?: boolean;
  onSelect: (value: TValue) => void;
}) {
  return (
    <button
      aria-checked={props.active}
      aria-label={props.title}
      className={`settings-comp-opt${props.active ? " is-active" : ""}`}
      disabled={props.disabled}
      role="radio"
      type="button"
      onClick={() => props.onSelect(props.value)}
    >
      <span
        aria-hidden="true"
        className={`settings-comp-opt__radio${
          props.active ? " is-on" : ""
        }`}
      >
        {props.active ? <span className="settings-comp-opt__radio-dot" /> : null}
      </span>
      <span className="settings-comp-opt__text">
        <span className="settings-comp-opt__title">
          {props.title}
          {props.isDefault ? (
            <span aria-hidden="true" className="settings-comp-opt__defbadge">
              Default
            </span>
          ) : null}
        </span>
        <span className="settings-comp-opt__sub">{props.sub}</span>
      </span>
    </button>
  );
}
