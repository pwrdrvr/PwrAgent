import { isDaybreak, isRetiredDaybreakAlias, modelCyberPrograms, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { CODEX_SPEED_LABELS, type CodexSpeed } from "@pwragent/shared/codex-speed";
import { formatModelOptionLabel } from "@pwragent/shared/codex-model-providers";
import type { BackendModelOption, BackendSummary } from "@pwragent/shared/contracts/backend";
import {
  buildModelMenu,
  findModelOption,
  isOneMillionModelId,
  modelContextBaseId,
  modelMenuOtherLabel,
} from "@pwragent/shared/model-menu";
import { AlertCircleIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, HistoryIcon, LightningIcon, SearchIcon } from "../../icons";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import {
  CODEX_SPEED_DESCRIPTIONS,
  PERSISTENT_EFFORT,
  PERSISTENT_EFFORT_DESCRIPTION,
  PERSISTENT_ONLY_EFFORT_NOTE,
  effortAfterPersistent,
  effortBar,
  effortMeterHeights,
  effortStopLabelled,
  heldPanelFoot,
  heldPanelOffset,
  modelSettingsSummary,
  placeModelSettingsPanel,
  type ModelSettingsPanelPlacement,
} from "./model-settings-picker-model";
import { providerChoiceState, providerRailTooltip } from "./provider-picker-options";
import { SteppedLevelBar } from "./SteppedLevelBar";
import { cyberLabel, DaybreakIcon } from "../DaybreakIndicator";
import { CyberAccess, cyberStatus, hasCyberChoices, type CyberPickerSettings } from "./CyberAccess";

/** One row of the provider rail or the model list. */
export type ModelSettingsChoice = {
  value: string;
  label: string;
  /** One muted line under the label. */
  description?: string;
  disabled?: boolean;
  /** Cannot run now, so drawn dimmed in its place; `tooltip` says why. */
  unavailable?: boolean;
  /** What the closed pill shows when this row is chosen. Defaults to `label`. */
  selectedLabel?: string;
  trailing?: ReactNode;
  /**
   * Picks the row through its trailing tag instead, for a click inside an
   * element marked `data-trailing-pick`, such as a Daybreak badge that turns
   * a program on. Receives the innermost marked element's attribute value.
   */
  onTrailingPick?: (pick: string) => void;
  /** Longer help, such as why the row cannot be chosen. */
  tooltip?: string;
  /** Paired 200k / 1M Claude variants rendered as one line with inline chips. */
  contextPair?: {
    standardValue: string;
    oneMillionValue: string;
    oneMillionLabel: string;
    /**
     * The variant the Default context window runs. Clicking the model name
     * on a row that is not chosen picks it.
     */
    defaultValue: string;
  };
};

export type ModelSettingsPickerProps = {
  id?: string;
  /** Names the pill and the panel. Defaults to "Model settings". */
  ariaLabel?: string;
  /**
   * `composer` is the 26px composer chip, opening above. `card` is the to-do
   * card's 22px fact chip and `setting` the 30px Settings field; both carry a
   * chevron and open below, portalled out of their clipping containers.
   */
  size?: "composer" | "card" | "setting";
  disabled?: boolean;
  /** The to-do card's "differs from the thread's own settings" rim. */
  changed?: boolean;
  /** Replaces the summary sentence as the closed pill's tooltip. */
  tooltip?: string;
  testId?: string;
  provider?: {
    /** The provider's name: the panel header, and the pill's lead when shown. */
    label: string;
    showInPill?: boolean;
    /** Why the provider is fixed, beside its name in the header. */
    note?: string;
    /** A rail of providers to choose from. Without it the provider is fixed. */
    choices?: {
      options: ModelSettingsChoice[];
      value: string;
      onChange: (value: string) => void;
    };
  };
  model: {
    value: string;
    /** The pill's model name. */
    label: string;
    kind: BackendSummary["kind"] | undefined;
    models: readonly BackendModelOption[];
    /** Set when the choice changes an existing thread; see `buildModelMenu`. */
    thread?: { model?: string };
    /** Rows before the catalog, such as Provider default. */
    leadingOptions?: ModelSettingsChoice[];
    /** Shown when the catalog is empty, so the list still names a choice. */
    emptyOptions?: ModelSettingsChoice[];
    disabled?: boolean;
    onChange: (value: string) => void;
    cyber?: CyberPickerSettings;
    /** Show catalog badges on pickers that only select the model. */
    showCyberAvailability?: boolean;
  };
  effort?: {
    /** The bar's stops in catalog order, without a `default` entry. */
    stops: string[];
    value: string | undefined;
    /** A choice that is not a level (the model's or provider's default). */
    defaultOption?: { value: string; label: string };
    disabled?: boolean;
    onChange: (value: string) => void;
  };
  speed?: {
    options: CodexSpeed[];
    value: CodexSpeed;
    /** A disabled bolt explains why Settings restrict this model to Standard. */
    lockedReason?: string;
    disabled?: boolean;
    onChange: (value: CodexSpeed) => void;
  };
  /**
   * A last row that puts the settings back, such as the profile default.
   * With `current` the settings already match it: the row states so and takes
   * no click, and keeps the panel's height while providers change.
   */
  reset?: { label: string; currentLabel?: string; detail?: string; current?: boolean; onSelect: () => void };
  /**
   * Whole settings to start from, behind a Recent tab at the top of the
   * provider rail (shown only with one). The tab shows the current setting
   * first, with its effort and speed, then these rows. A row applies its
   * setting and keeps the panel open, so its effort can be changed next.
   * `startOpen` opens the panel on the tab.
   */
  recents?: {
    /** Names the rows' listbox, such as "Recent settings". */
    label: string;
    sections: ModelSettingsQuickSection[];
    startOpen?: boolean;
    /** Muted text at the end of the Current row, such as "This thread". */
    currentDetail?: string;
    /** A line under the rows, such as why they could not be loaded. */
    status?: ReactNode;
  };
  /**
   * A search field heading a panel with a provider rail. It matches model
   * names across every provider, then the Recent rows. `entries` is read
   * only while a query is typed.
   */
  search?: {
    entries: () => ModelSettingsSearchEntry[];
    onPick: (entry: ModelSettingsSearchEntry, picker: ModelSettingsPickContext) => void;
  };
  onOpenProviderSettings?: (focus?: string) => void;
  footnote?: ReactNode;
  onOpenChange?: (open: boolean) => void;
};

/** What a pick inside the panel can ask of it. */
export type ModelSettingsPickContext = {
  /** Keeps a Daybreak program the pick turned off one click away. */
  showUndo: () => void;
};

/** A model the search field can find, on any provider. */
export type ModelSettingsSearchEntry = {
  key: string;
  /** The provider's name, as the rail shows it. */
  provider: string;
  providerValue: string;
  model: string;
  modelValue: string;
};

const PANEL_WIDTH = { single: 344, rail: 464 } as const;

/**
 * The model pill: one control for provider, model, reasoning effort and
 * speed. Closed it names the model, shows effort as a meter with its name,
 * and lights a bolt only when Fast or Ultrafast is on. Open it is one
 * non-modal panel where each choice is a single click, and effort is a
 * stepped bar to click or drag. Callers keep their own rules for what a
 * provider or model change restores or drops; the picker only reports picks.
 */
export function ModelSettingsPicker(props: ModelSettingsPickerProps) {
  const size = props.size ?? "composer";
  const portalled = size !== "composer";
  const ariaLabel = props.ariaLabel ?? "Model settings";
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<ModelSettingsPanelPlacement>();
  const [view, setView] = useState<"recent" | "editor">("editor");
  const [abovePlacement, setAbovePlacement] = useState<{ offset: number; rise: number; maxHeight: number }>();
  // The placements last set. Placing runs after every commit; a state
  // update with an equal value still re-runs this component once before
  // React bails out, so an unchanged placement sets nothing.
  const placementRef = useRef<ModelSettingsPanelPlacement>(undefined);
  const abovePlacementRef = useRef<{ offset: number; rise: number; maxHeight: number }>(undefined);
  // Where the panel opened: the pill's left edge and the panel's foot.
  // Cleared when it closes.
  const anchorRef = useRef<{ left: number; foot: number }>(undefined);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const lastEffortLevelRef = useRef<string>(undefined);
  const panelRef = useRef<HTMLDivElement>(null);
  // Set by a Tab keydown inside the panel, read by the blur it causes.
  const tabbedRef = useRef(false);
  const panelId = useId();
  const onOpenChange = props.onOpenChange;
  const rail = props.provider?.choices;
  const width = rail ? PANEL_WIDTH.rail : PANEL_WIDTH.single;
  const recents = rail ? props.recents : undefined;
  const search = rail ? props.search : undefined;
  const recentsStartOpen = Boolean(recents?.startOpen);
  const [query, setQuery] = useState("");
  const searching = Boolean(search) && query.trim() !== "";
  const showRecents = Boolean(recents) && view === "recent" && !searching;
  const [undo, setUndo] = useState<{ from: string; program: CyberAccessProgram }>();
  const clearHint = () => {
    setUndo(undefined);
  };
  // The Recent tab's Current block shows the access toggles too, so the
  // undo is offered on whichever view made the change.
  const rememberAccess = () => {
    const program = props.model.cyber?.program;
    if (!isDaybreak(program) || !cyberStatus(props.model)) return;
    setUndo({ from: props.model.value, program });
  };
  const pickContext: ModelSettingsPickContext = { showUndo: rememberAccess };
  const accessChange = {
    rememberAccess,
    undo: undo && props.model.cyber && !isDaybreak(props.model.cyber.program)
      && modelCyberPrograms(props.model.models.find((option) => option.id === undo.from)).includes(undo.program) ? {
      program: undo.program,
      restore: () => {
        setUndo(undefined);
        props.model.cyber?.onSelect(undo.program, undo.from);
      },
    } : undefined,
  };

  const setOpenState = useCallback((next: boolean) => {
    // Each opening starts where the host says: on Recent for a new thread.
    if (next) {
      setView(recentsStartOpen ? "recent" : "editor");
      setQuery("");
    } else setUndo(undefined);
    setOpen(next);
    onOpenChange?.(next);
  }, [onOpenChange, recentsStartOpen]);
  const close = useCallback(() => setOpenState(false), [setOpenState]);

  useDismissableLayer({
    open,
    onDismiss: close,
    surfaceRef: wrapperRef,
    triggerRef,
    ...(portalled ? { getPortaledSurface: () => panelRef.current } : {}),
  });

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node;
      if (wrapperRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      close();
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [close, open]);

  const place = useCallback(() => {
    const trigger = triggerRef.current?.getBoundingClientRect();
    const panel = panelRef.current;
    if (!trigger || !panel) return;
    const height = panel.scrollHeight + panel.offsetHeight - panel.clientHeight;
    if (portalled) {
      const next = placeModelSettingsPanel({
        trigger,
        width: panel.offsetWidth || width,
        height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        prefer: "below",
      });
      const current = placementRef.current;
      if (current && current.left === next.left && current.top === next.top && current.maxHeight === next.maxHeight) return;
      placementRef.current = next;
      setPlacement(next);
      return;
    }
    // Above the composer: it opens in line with the pill, over the toolbar's
    // top row, then stays put while it is open. A pick can change the chips
    // before the pill (the access mode, the work mode) and wrap the toolbar
    // onto another row; a panel hung from the pill slid sideways or dropped
    // under the pointer choosing in it, and one held over the pill covered
    // chips the toolbar moved up under it.
    const shelf = wrapperRef.current?.closest<HTMLElement>(".composer__setup")?.getBoundingClientRect().top
      ?? trigger.top;
    const foot = heldPanelFoot({ held: anchorRef.current?.foot, shelfTop: shelf });
    const anchor = anchorRef.current = { left: anchorRef.current?.left ?? trigger.left, foot };
    const offset = heldPanelOffset({
      anchor: anchor.left,
      triggerLeft: trigger.left,
      width: panel.offsetWidth || width,
      viewportWidth: window.innerWidth,
    });
    // The panel hangs from the pill's top edge; this is how far above it.
    const rise = Math.round(trigger.top - foot);
    const maxHeight = Math.max(160, Math.floor(foot - 8));
    const current = abovePlacementRef.current;
    if (current && current.offset === offset && current.rise === rise && current.maxHeight === maxHeight) return;
    abovePlacementRef.current = { offset, rise, maxHeight };
    setAbovePlacement(abovePlacementRef.current);
  }, [portalled, width]);

  useLayoutEffect(() => {
    if (open) place();
    else anchorRef.current = undefined;
  });
  useLayoutEffect(() => {
    if (!open) return undefined;
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    if (panelRef.current) observer?.observe(panelRef.current);
    // The toolbar can grow up into an open panel, which then rises.
    const shelf = portalled ? null : wrapperRef.current?.closest<HTMLElement>(".composer__setup");
    if (shelf) observer?.observe(shelf);
    window.addEventListener("resize", place);
    if (portalled) window.addEventListener("scroll", place, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, place, portalled]);

  // Focus goes to the chosen Recent row, else the first, else the chosen
  // model: where a keyboard user most often starts. A portalled panel stays
  // hidden until it is placed, and a browser will not focus into a hidden
  // element, so the move waits for the placement. Recent rows can arrive
  // after the panel opens; focus parked on a fallback (the search field)
  // moves to them then, unless the operator has moved it on or typed there.
  const recentRowCount = recents?.sections.reduce((count, section) => count + section.rows.length, 0) ?? 0;
  const focusedOpenRef = useRef<"none" | "done" | HTMLElement>("none");
  useEffect(() => {
    if (!open) {
      focusedOpenRef.current = "none";
      return;
    }
    const state = focusedOpenRef.current;
    if (state === "done" || (portalled && !placement)) return;
    if (state !== "none" && (document.activeElement !== state || query !== "")) {
      focusedOpenRef.current = "done";
      return;
    }
    const panel = panelRef.current;
    const preferred = panel?.querySelector<HTMLElement>('.model-settings__recent [aria-selected="true"]')
      ?? panel?.querySelector<HTMLElement>('.model-settings__recent [role="option"]')
      ?? panel?.querySelector<HTMLElement>('[data-model-settings-list="model"] [aria-selected="true"]')
      ?? panel?.querySelector<HTMLElement>('[data-model-settings-list="model"] [role="option"]:not(:disabled)');
    const target = preferred
      ?? panel?.querySelector<HTMLElement>(".model-settings__search-input")
      ?? panel?.querySelector<HTMLElement>("button:not(:disabled), [tabindex='0']");
    focusedOpenRef.current = preferred || !target ? "done" : target;
    if (!target || target === document.activeElement) return;
    target.focus({ preventScroll: true });
    // The model list scrolls inside a panel of fixed height; bring the chosen
    // row into it without scrolling the page under the panel.
    const list = target.closest<HTMLElement>(".model-settings__models");
    if (list && list.scrollHeight > list.clientHeight) {
      const row = target.getBoundingClientRect();
      const box = list.getBoundingClientRect();
      if (row.bottom > box.bottom) list.scrollTop += row.bottom - box.bottom + 4;
      else if (row.top < box.top) list.scrollTop -= box.top - row.top + 4;
    }
  }, [open, placement, portalled, query, recentRowCount]);

  const effortLevels = props.effort ? effortBar(props.effort.stops).levels : [];
  const effortIndex = props.effort ? effortLevels.indexOf(props.effort.value ?? "") : -1;
  const effortIsDefault = Boolean(props.effort?.defaultOption)
    && props.effort?.value === props.effort?.defaultOption?.value;
  // Persistent is not a level, so the pill names it without a meter.
  const effortIsPersistent = props.effort?.value === PERSISTENT_EFFORT;
  // Turning Persistent off returns to the level chosen before it.
  if (effortIndex >= 0) lastEffortLevelRef.current = effortLevels[effortIndex];
  const effortText = !props.effort
    ? undefined
    : effortIndex >= 0
      ? effortLevels[effortIndex]
      : effortIsDefault
        ? props.effort.defaultOption?.label.toLowerCase()
        : props.effort.value || undefined;
  // A chosen effort shows even when the catalog lists no levels to draw:
  // a to-do card proposes one for a provider this machine cannot describe.
  const showEffortInPill = Boolean(props.effort && effortText);
  const speed = props.speed?.value;
  const providerInPill = props.provider?.showInPill ? props.provider.label : undefined;
  const access = cyberStatus(props.model);
  const activeProgram = isDaybreak(props.model.cyber?.program) && access === cyberLabel(props.model.cyber.program)
    ? props.model.cyber.program : undefined;
  const summary = modelSettingsSummary({
    label: ariaLabel,
    provider: providerInPill,
    model: props.model.label,
    effort: showEffortInPill ? effortText : undefined,
    speed,
  }) + (access ? ", " + access + (activeProgram ? " on" : "") : "");

  const panelStyle = portalled
    ? placement
      ? { left: placement.left, top: placement.top, maxHeight: placement.maxHeight }
      : { left: 0, top: 0, visibility: "hidden" as const }
    : abovePlacement
      ? {
        left: abovePlacement.offset,
        bottom: `calc(100% + ${abovePlacement.rise}px)`,
        maxHeight: abovePlacement.maxHeight,
      }
      : undefined;

  const panel = open ? (
    <div
      aria-label={ariaLabel}
      className={[
        "model-settings__panel",
        rail ? "model-settings__panel--rail" : "",
        portalled ? "model-settings__panel--below" : "",
      ].filter(Boolean).join(" ")}
      data-testid={props.testId ? `${props.testId}-panel` : undefined}
      id={panelId}
      aria-busy={props.disabled || undefined}
      ref={panelRef}
      role="dialog"
      style={panelStyle}
      // While the pill is disabled (a save or a start in flight) the open
      // panel stays put but takes no picks: its handlers read the props of
      // the last render, so a second pick would undo the first.
      onClickCapture={(event) => {
        if (!props.disabled) {
          // Keep the hint mounted until its own action has received the click.
          if (!(event.target as Element).closest(".model-settings__toggle-action")) clearHint();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerDownCapture={(event) => {
        if (props.disabled) event.stopPropagation();
        else if ((event.target as Element).closest('[role="slider"]')) clearHint();
      }}
      onKeyDownCapture={(event) => {
        const sliderPick = (event.target as HTMLElement).getAttribute("role") === "slider"
          && event.key !== "Tab" && event.key !== "Escape";
        if (!props.disabled) {
          if (sliderPick) clearHint();
          return;
        }
        const picks = event.key === "Enter" || event.key === " " || sliderPick;
        if (!picks) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onBlur={(event) => {
        // Tabbing out of both the panel and its pill closes the panel. Only
        // the keyboard does: the host moving focus in code (a composer
        // sending it to the prompt after a change) must not close the panel
        // the operator is still choosing in. A click outside closes it on
        // pointerdown instead.
        const tabbed = tabbedRef.current;
        tabbedRef.current = false;
        const next = event.relatedTarget as Node | null;
        if (tabbed && next && !panelRef.current?.contains(next) && !wrapperRef.current?.contains(next)) close();
      }}
      onKeyDown={(event) => {
        tabbedRef.current = event.key === "Tab";
        if (event.key !== "Tab" || !portalled) return;
        // A portalled panel is not beside its pill in the DOM. Tab past
        // either end goes back to the pill and closes the panel, so focus
        // carries on from the pill as it would from a menu.
        const tabbables = [...(panelRef.current?.querySelectorAll<HTMLElement>(
          "button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex='-1'])",
        ) ?? [])].filter((element) => element.tabIndex >= 0);
        const first = tabbables[0];
        const last = tabbables[tabbables.length - 1];
        const active = document.activeElement;
        if (event.shiftKey ? active === first : active === last) {
          if (event.shiftKey) event.preventDefault();
          triggerRef.current?.focus();
          close();
        }
      }}
    >
      {rail && search ? <SearchField query={query} onChange={setQuery} /> : null}
      {rail ? (
        <div className="model-settings__grid">
          <ProviderRail
            choices={rail}
            searching={searching}
            {...(recents ? {
              recent: {
                active: showRecents,
                onShow: () => {
                  setQuery("");
                  setView("recent");
                },
              },
            } : {})}
            onActivate={() => {
              setQuery("");
              setView("editor");
            }}
          />
          <div className="model-settings__main">
            {searching && search ? (
              <SearchResults
                entries={search.entries()}
                pickContext={pickContext}
                providerValue={rail.value}
                query={query}
                recents={recents}
                selectedModel={props.model.value}
                onPick={(entry, chosen) => {
                  // The chosen model is already the setting: nothing to apply,
                  // but its tab is still where the operator is going.
                  if (!chosen) search.onPick(entry, pickContext);
                  // The picked model's provider tab holds its effort and speed.
                  setQuery("");
                  setView("editor");
                }}
                onPickRecent={() => {
                  // A Recent row becomes Current, with its effort under it.
                  setQuery("");
                  setView("recent");
                }}
              />
            ) : showRecents && recents ? (
              <RecentView
                accessChange={accessChange}
                lastEffortLevel={lastEffortLevelRef.current}
                pickContext={pickContext}
                props={props}
                recents={recents}
              />
            ) : (
              <PanelSections accessChange={accessChange} lastEffortLevel={lastEffortLevelRef.current} props={props} />
            )}
          </div>
        </div>
      ) : (
        <>
          {props.provider ? (
            <div className="model-settings__head">
              <span className="model-settings__head-name">{props.provider.label}</span>
              {props.provider.note ? (
                <span className="model-settings__head-note">{props.provider.note}</span>
              ) : null}
            </div>
          ) : null}
          <div className="model-settings__main">
            <PanelSections accessChange={accessChange} lastEffortLevel={lastEffortLevelRef.current} props={props} />
          </div>
        </>
      )}
      {props.reset?.current ? (
        <p className="model-settings__reset model-settings__reset--current">
          <span aria-hidden="true" className="model-settings__reset-mark">✓</span>
          <span>{props.reset.currentLabel ?? props.reset.label}</span>
          {props.reset.detail ? <span className="model-settings__reset-detail">{props.reset.detail}</span> : null}
        </p>
      ) : props.reset ? (
        <button
          className="model-settings__reset"
          type="button"
          onClick={() => {
            rememberAccess();
            props.reset?.onSelect();
          }}
        >
          <span aria-hidden="true" className="model-settings__reset-mark">↺</span>
          <span>{props.reset.label}</span>
          {props.reset.detail ? <span className="model-settings__reset-detail">{props.reset.detail}</span> : null}
        </button>
      ) : null}
      {props.onOpenProviderSettings ? (
        <div className="settings-inline-actions">
          <button type="button" className="button button--ghost" onClick={() => {
            close();
            props.onOpenProviderSettings?.("model-providers/add");
          }}>Add model provider…</button>
          <button type="button" className="button button--ghost" onClick={() => {
            close();
            props.onOpenProviderSettings?.("model-providers");
          }}>Manage model providers</button>
        </div>
      ) : null}
      {props.footnote ? <p className="model-settings__footnote">{props.footnote}</p> : null}
    </div>
  ) : null;

  return (
    <div
      className={[
        "model-settings",
        `model-settings--${size}`,
        open ? "model-settings--open" : "",
        props.changed ? "model-settings--changed" : "",
      ].filter(Boolean).join(" ")}
      ref={wrapperRef}
    >
      <button
        aria-controls={open ? panelId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={summary}
        className={`model-settings__pill${open ? "" : " tooltip-target"}`}
        data-effort={props.effort?.value || undefined}
        data-model={isRetiredDaybreakAlias(props.model.value) ? undefined : props.model.value || undefined}
        data-program={access ? activeProgram ?? "warning" : undefined}
        data-provider={props.provider?.choices?.value}
        data-speed={speed}
        data-testid={props.testId}
        data-tooltip={open ? undefined : props.tooltip ?? summary}
        disabled={props.disabled}
        id={props.id}
        ref={triggerRef}
        type="button"
        onClick={() => setOpenState(!open)}
      >
        {providerInPill ? (
          <>
            <span className="model-settings__pill-provider">{providerInPill}</span>
            {" "}
            <span aria-hidden="true" className="model-settings__pill-sep">·</span>
            {" "}
          </>
        ) : null}
        {/* The spaces are words for the text, not layout: a flex row drops
            them. Without them the text reads "Opus 5.5high", which is not
            inside the accessible name, and axe flags the mismatch. */}
        <span className="model-settings__pill-model">{props.model.label}</span>
        {" "}
        {showEffortInPill && props.effort ? (
          <span className={`model-settings__pill-effort${effortIsPersistent ? " is-persistent" : ""}`}>
            {effortIsPersistent ? null : <EffortMeter count={effortLevels.length} index={effortIndex} />}
            <span>{effortText}</span>
          </span>
        ) : null}
        {speed && speed !== "standard" ? (
          <span aria-hidden="true" className="model-settings__pill-bolt">
            <LightningIcon size={size === "card" ? 11 : 12} />
            {speed === "ultrafast" ? <LightningIcon size={size === "card" ? 11 : 12} /> : null}
          </span>
        ) : null}
        {access ? (
          <span className="model-settings__pill-access">
            {activeProgram ? <DaybreakIcon /> : <AlertCircleIcon size={13} />} {activeProgram ? access.replace("Daybreak ", "") : access}
          </span>
        ) : null}
        {size === "composer" ? null : (
          <span aria-hidden="true" className="model-settings__pill-chevron">
            <ChevronDownIcon size={size === "card" ? 11 : 12} />
          </span>
        )}
      </button>
      {portalled && panel ? createPortal(panel, document.body) : panel}
    </div>
  );
}

function EffortMeter(props: { count: number; index: number }) {
  if (props.count === 0) return null;
  const heights = effortMeterHeights(props.count);
  return (
    <span
      aria-hidden="true"
      className={`model-settings__meter${props.index < 0 ? " model-settings__meter--default" : ""}`}
    >
      {heights.map((height, index) => (
        <i
          className={index <= props.index ? "is-on" : undefined}
          // Heights are geometry, not color, so they ride inline.
          key={index}
          style={{ height }}
        />
      ))}
    </span>
  );
}

type AccessChange = {
  rememberAccess: () => void;
  undo?: { program: CyberAccessProgram; restore: () => void };
};

type SectionProps = {
  props: ModelSettingsPickerProps;
  lastEffortLevel?: string;
  accessChange: AccessChange;
};

/** Effort, with Persistent, Daybreak access and speed under it. */
function EffortAndToggles({ props, lastEffortLevel, accessChange }: SectionProps) {
  const { effort, speed, model } = props;
  const showEffort = effort && (effort.stops.length > 0 || effort.defaultOption);
  const toggles = (
    <CyberAccess
      model={model}
      undo={accessChange.undo}
      persistent={effort?.stops.includes(PERSISTENT_EFFORT)
        ? <PersistentToggle effort={effort} lastLevel={lastEffortLevel} /> : null}
      speed={speed && (speed.lockedReason || speed.options.some((option) => option !== "standard"))
        ? <SpeedBolts speed={speed} /> : null}
    />
  );
  return showEffort && effort ? (
    <EffortSection
      effort={effort}
      disabled={props.disabled}
      scope={JSON.stringify([model.kind, props.provider?.choices?.value, model.value, effort.value])}
    >
      {toggles}
    </EffortSection>
  ) : toggles;
}

function PanelSections(sectionProps: SectionProps) {
  return (
    <>
      <ModelList model={sectionProps.props.model} rememberAccess={sectionProps.accessChange.rememberAccess} />
      <EffortAndToggles {...sectionProps} />
    </>
  );
}

/**
 * The Recent tab: the current setting with its effort and speed right under
 * it, then whole settings to switch to. Picking a row makes it Current, so
 * changing a recent setting's effort is the row, then the level.
 */
function RecentView({ recents, pickContext, ...sectionProps }: SectionProps & {
  recents: NonNullable<ModelSettingsPickerProps["recents"]>;
  pickContext: ModelSettingsPickContext;
}) {
  const { provider, model, speed } = sectionProps.props;
  // Current is dimmed when its provider cannot run, as that provider's rail
  // row and Recent rows are. The row takes no focus, so its tooltip is for
  // the pointer; the section's description carries the reason to a screen
  // reader, and the focusable rail row has the same tooltip for the keyboard.
  const current = provider?.choices ? providerChoiceState(provider.choices.options, provider.choices.value) : {};
  return (
    <div className="model-settings__recent">
      <section
        aria-description={current.unavailableReason}
        aria-label="Current"
        className="model-settings__section model-settings__current"
      >
        <div aria-hidden="true" className="model-settings__label">Current</div>
        <div
          className={`model-settings__current-row${current.unavailable ? " is-unavailable" : ""}${current.unavailableReason ? " tooltip-target" : ""}`}
          data-tooltip={current.unavailableReason}
        >
          <span aria-hidden="true" className="model-settings__check"><CheckIcon size={12} /></span>
          <QuickSummary
            model={model.label}
            {...(provider ? { provider: provider.label } : {})}
            {...(speed && !speed.lockedReason ? { speed: speed.value } : {})}
          />
          {recents.currentDetail ? (
            <span className="model-settings__quick-detail">{recents.currentDetail}</span>
          ) : null}
        </div>
        <EffortAndToggles {...sectionProps} />
      </section>
      <div className="model-settings__recent-rows">
        <ModelSettingsQuickList label={recents.label} pickContext={pickContext} sections={recents.sections} />
        {recents.status}
      </div>
    </div>
  );
}

/** The search field that heads a panel with a provider rail. */
function SearchField(props: { query: string; onChange: (query: string) => void }) {
  return (
    <div className="model-settings__search">
      <SearchIcon size={13} />
      <input
        aria-label="Search models"
        className="model-settings__search-input"
        placeholder="Search models"
        spellCheck={false}
        type="text"
        value={props.query}
        onChange={(event) => props.onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown") return;
          // Down from the field walks into the results, as from a menu's top.
          const first = event.currentTarget.closest(".model-settings__panel")
            ?.querySelector<HTMLElement>('.model-settings__main [role="option"]:not(:disabled)');
          if (!first) return;
          event.preventDefault();
          first.focus();
        }}
      />
    </div>
  );
}

/** The most model matches the search lists; a query narrows the rest. */
export const MODEL_SETTINGS_SEARCH_LIMIT = 40;

/**
 * The search's matches: models whose name (or provider's name) holds every
 * word of the query, in catalog order, then the quick rows that do.
 */
export function searchModelSettings(
  query: string,
  entries: readonly ModelSettingsSearchEntry[],
  sections: readonly ModelSettingsQuickSection[],
): { models: ModelSettingsSearchEntry[]; modelCount: number; sections: ModelSettingsQuickSection[] } {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (text: string) => {
    const haystack = text.toLowerCase();
    return words.every((word) => haystack.includes(word));
  };
  const found = words.length === 0 ? [] : entries.filter((entry) => matches(`${entry.provider} ${entry.model}`));
  return {
    models: found.slice(0, MODEL_SETTINGS_SEARCH_LIMIT),
    modelCount: found.length,
    sections: words.length === 0 ? [] : sections
      .map((section) => ({
        ...section,
        rows: section.rows.filter((row) => matches(`${row.provider ?? ""} ${row.model}`)),
      }))
      .filter((section) => section.rows.length > 0),
  };
}

function SearchResults(props: {
  query: string;
  entries: ModelSettingsSearchEntry[];
  recents: ModelSettingsPickerProps["recents"];
  providerValue: string;
  selectedModel: string;
  pickContext: ModelSettingsPickContext;
  /** `chosen` when the match is the current model. */
  onPick: (entry: ModelSettingsSearchEntry, chosen: boolean) => void;
  /** After a Recent row's own pick (none for the chosen row). */
  onPickRecent: () => void;
}) {
  const result = searchModelSettings(props.query, props.entries, props.recents?.sections ?? []);
  // A Recent match applies as it does on its tab, then that tab shows it
  // as Current. The chosen one is already the setting: it only navigates.
  const recentSections = result.sections.map((section) => ({
    ...section,
    rows: section.rows.map((row) => ({
      ...row,
      onPick: (picker: ModelSettingsPickContext) => {
        if (!row.selected) row.onPick(picker);
        props.onPickRecent();
      },
    })),
  }));
  const sections: ModelSettingsQuickSection[] = [
    {
      heading: {
        title: "Models",
        detail: result.modelCount > result.models.length
          ? `${result.models.length} of ${result.modelCount}`
          : `${result.modelCount} ${result.modelCount === 1 ? "match" : "matches"}`,
      },
      rows: result.models.map((entry) => {
        const chosen = entry.providerValue === props.providerValue && entry.modelValue === props.selectedModel;
        return {
          key: `search-${entry.key}`,
          provider: entry.provider,
          model: entry.model,
          selected: chosen,
          onPick: () => props.onPick(entry, chosen),
        };
      }),
    },
    ...recentSections,
  ];
  return (
    <div className="model-settings__recent">
      {result.models.length === 0 && result.sections.length === 0 ? (
        <p className="model-settings__empty" role="status">No models match</p>
      ) : (
        <ModelSettingsQuickList label="Search results" pickContext={props.pickContext} pickChosen sections={sections} />
      )}
      {/* Search covers the Recent rows too, so why they are missing shows here. */}
      {props.recents?.status}
    </div>
  );
}

/** Arrow keys walk a list's options; Tab leaves it. */
function handleListKeyDown(event: ReactKeyboardEvent<HTMLElement>): void {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)')];
  if (options.length === 0) return;
  const at = options.indexOf(document.activeElement as HTMLButtonElement);
  const next = event.key === "Home" ? options[0]
    : event.key === "End" ? options[options.length - 1]
    : event.key === "ArrowDown" ? options[Math.min(options.length - 1, at + 1)]
    : options[Math.max(0, at - 1)];
  event.preventDefault();
  event.stopPropagation();
  next?.focus();
}

function ChoiceOption(props: {
  choice: ModelSettingsChoice;
  selectedValue: string;
  tabbableValue: string | undefined;
  onPick: (value: string) => void;
  /** Called for every click, the chosen row's included. */
  onActivate?: () => void;
  /** One line, cut with an ellipsis; a cut name leads the tooltip. */
  clip?: boolean;
}) {
  const descriptionId = useId();
  const labelRef = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  const clip = Boolean(props.clip);
  useLayoutEffect(() => {
    const label = labelRef.current;
    if (!clip || !label) {
      setClipped(false);
      return;
    }
    let live = true;
    const measure = () => {
      if (live) setClipped(label.scrollWidth > label.clientWidth);
    };
    measure();
    // A name measured in the fallback font can be cut in the real one.
    void document.fonts?.ready?.then(measure);
    return () => {
      live = false;
    };
  }, [clip, props.choice.label]);
  const pair = props.choice.contextPair;
  if (pair) {
    const isSelected = props.selectedValue === pair.standardValue || props.selectedValue === pair.oneMillionValue;
    // The name picks the lit chip's window: the thread's own on the chosen
    // row, the Default context window's on the others.
    const litValue = isSelected ? props.selectedValue : pair.defaultValue;
    const pick = (value: string) => {
      if (props.choice.disabled) return;
      props.onActivate?.();
      if (value === props.selectedValue) return;
      props.onPick(value);
    };
    const chip = (value: string, text: string, label: string) => {
      const active = value === props.selectedValue;
      const lit = !isSelected && value === litValue;
      return (
        <button
          aria-disabled={props.choice.disabled ? true : undefined}
          aria-label={label}
          aria-selected={active}
          className={`model-settings__context-chip${active ? " is-active" : ""}${lit ? " is-lit" : ""}`}
          role="option"
          tabIndex={-1}
          type="button"
          onClick={() => pick(value)}
        >
          {text}
        </button>
      );
    };
    return (
      <div
        className={`model-settings__option-pair${isSelected ? " is-selected" : ""}`}
        role="presentation"
      >
        <button
          aria-description={`Uses ${isOneMillionModelId(litValue) ? "1M" : "200k"} context`}
          aria-disabled={props.choice.disabled ? true : undefined}
          aria-label={props.choice.label}
          aria-selected={isSelected}
          className="model-settings__option model-settings__option--paired-main"
          role="option"
          tabIndex={isSelected || pair.standardValue === props.tabbableValue ? 0 : -1}
          type="button"
          onClick={() => pick(litValue)}
        >
          <span aria-hidden="true" className="model-settings__check">
            {isSelected ? <CheckIcon size={12} /> : null}
          </span>
          <span className="model-settings__option-body">
            <span className="model-settings__option-label">{props.choice.label}</span>
          </span>
        </button>
        {chip(pair.standardValue, "200k", `${props.choice.label} (200k context)`)}
        {chip(pair.oneMillionValue, "1M", `${pair.oneMillionLabel} (1M context)`)}
      </div>
    );
  }
  const selected = props.choice.value === props.selectedValue;
  const tooltip = clipped
    ? [props.choice.label, props.choice.tooltip].filter(Boolean).join(" — ")
    : props.choice.tooltip;
  return (
    <button
      aria-describedby={props.choice.description ? descriptionId : undefined}
      aria-description={props.choice.tooltip}
      aria-disabled={props.choice.disabled ? true : undefined}
      aria-selected={selected}
      className={`model-settings__option${props.choice.unavailable ? " is-unavailable" : ""}${tooltip ? " tooltip-target" : ""}`}
      data-tooltip={tooltip}
      role="option"
      tabIndex={props.choice.value === props.tabbableValue ? 0 : -1}
      type="button"
      onClick={(event) => {
        if (props.choice.disabled) return;
        props.onActivate?.();
        const trailingPick = (event.target as Element).closest("[data-trailing-pick]");
        if (props.choice.onTrailingPick && trailingPick) {
          props.choice.onTrailingPick(trailingPick.getAttribute("data-trailing-pick") ?? "");
          return;
        }
        if (selected) return;
        props.onPick(props.choice.value);
      }}
    >
      <span aria-hidden="true" className="model-settings__check">
        {selected ? <CheckIcon size={12} /> : null}
      </span>
      <span className="model-settings__option-body">
        <span className="model-settings__option-label" ref={labelRef}>{props.choice.label}</span>
        {props.choice.description ? (
          <span aria-hidden="true" className="model-settings__option-description" id={descriptionId}>
            {props.choice.description}
          </span>
        ) : null}
      </span>
      {props.choice.trailing}
    </button>
  );
}

function choiceMatchesValue(choice: ModelSettingsChoice, value: string): boolean {
  return choice.value === value || choice.contextPair?.oneMillionValue === value;
}

function ChoiceListbox(props: {
  label: string;
  list?: string;
  groups: { label?: string; choices: ModelSettingsChoice[] }[];
  value: string;
  onPick: (value: string) => void;
  onActivate?: () => void;
  /** Each row is one line, cut with an ellipsis. */
  clip?: boolean;
}) {
  const all = props.groups.flatMap((group) => group.choices);
  const tabbableValue = all.some((choice) => choiceMatchesValue(choice, props.value))
    ? props.value
    : all.find((choice) => !choice.disabled)?.value;
  const render = (choices: ModelSettingsChoice[]) => choices.map((choice) => (
    <ChoiceOption
      choice={choice}
      key={choice.value}
      selectedValue={props.value}
      tabbableValue={tabbableValue}
      onPick={props.onPick}
      {...(props.onActivate ? { onActivate: props.onActivate } : {})}
      {...(props.clip ? { clip: true } : {})}
    />
  ));
  return (
    <div
      aria-label={props.label}
      className="model-settings__listbox"
      data-model-settings-list={props.list}
      role="listbox"
      onKeyDown={handleListKeyDown}
    >
      {props.groups.map((group, index) => group.label ? (
        <div aria-label={group.label} className="model-settings__group" key={group.label} role="group">
          <div aria-hidden="true" className="model-settings__label">{group.label}</div>
          {render(group.choices)}
        </div>
      ) : (
        <div className="model-settings__group-plain" key={`plain-${index}`} role="presentation">
          {render(group.choices)}
        </div>
      ))}
    </div>
  );
}

/** A row that shows more rows in place, such as Other models. */
function Disclosure(props: { label: string; hint?: ReactNode; children: ReactNode; startOpen?: boolean }) {
  const [expanded, setExpanded] = useState(Boolean(props.startOpen));
  useEffect(() => {
    if (props.startOpen) setExpanded(true);
  }, [props.startOpen]);
  return (
    <>
      <button
        aria-expanded={expanded}
        className="model-settings__disclosure"
        type="button"
        onClick={() => setExpanded(!expanded)}
      >
        <span aria-hidden="true" className="model-settings__check" />
        <span className="model-settings__option-label">{props.label}</span>
        {props.hint}
        <span aria-hidden="true" className={`model-settings__disclosure-mark${expanded ? " is-open" : ""}`}>
          <ChevronRightIcon size={11} />
        </span>
      </button>
      {expanded ? props.children : null}
    </>
  );
}

function ProviderRail({ choices, recent, searching, onActivate }: {
  choices: NonNullable<NonNullable<ModelSettingsPickerProps["provider"]>["choices"]>;
  /** The Recent tab above the providers, and whether its rows are shown. */
  recent?: { active: boolean; onShow: () => void };
  /** Search results fill the panel: no tab is shown, so none is marked. */
  searching?: boolean;
  /** A click on any provider row, the chosen one's included, shows its editor. */
  onActivate: () => void;
}) {
  // The rail is narrow: a provider's details ("Runs on Codex · 9 models",
  // or why it cannot run) are its tooltip, not a second line.
  const toRailChoice = (choice: ModelSettingsChoice): ModelSettingsChoice => choice.description ? {
    ...choice,
    description: undefined,
    tooltip: providerRailTooltip(choice),
  } : choice;
  const options = choices.options.map(toRailChoice);
  return (
    <div className={`model-settings__rail${recent?.active || searching ? " model-settings__rail--recent" : ""}`}>
      {recent ? (
        <>
          <button
            aria-pressed={recent.active}
            className={`model-settings__option model-settings__rail-recent${recent.active ? " is-on" : ""}`}
            type="button"
            onClick={recent.onShow}
          >
            <span aria-hidden="true" className="model-settings__check">
              <HistoryIcon size={12} />
            </span>
            <span className="model-settings__option-label">Recent</span>
          </button>
          <div aria-hidden="true" className="model-settings__separator" />
        </>
      ) : null}
      {recent ? null : <div aria-hidden="true" className="model-settings__label">Provider</div>}
      <ChoiceListbox
        clip
        groups={[{ choices: options }]}
        label="Provider"
        list="provider"
        value={choices.value}
        onActivate={onActivate}
        onPick={choices.onChange}
      />
    </div>
  );
}

/**
 * Pair a Claude model's standard row (`X[200k]`, or a bare `X` from a peer
 * that predates it) with its `X[1m]` row as one line with inline chips.
 */
function toModelChoices(
  options: readonly BackendModelOption[],
  toChoice: (option: BackendModelOption) => ModelSettingsChoice,
): ModelSettingsChoice[] {
  const standardByBase = new Map<string, BackendModelOption>();
  const oneMillionByBase = new Map<string, BackendModelOption>();
  for (const option of options) {
    const base = modelContextBaseId(option.id).toLowerCase();
    const byBase = isOneMillionModelId(option.id) ? oneMillionByBase : standardByBase;
    if (!byBase.has(base)) byBase.set(base, option);
  }
  const choices: ModelSettingsChoice[] = [];
  for (const option of options) {
    const base = modelContextBaseId(option.id).toLowerCase();
    const paired1m = oneMillionByBase.get(base);
    const pairedStandard = standardByBase.get(base);
    if (!paired1m || !pairedStandard) {
      choices.push(toChoice(option));
      continue;
    }
    if (option === paired1m) continue;
    if (option !== pairedStandard) {
      choices.push(toChoice(option));
      continue;
    }
    choices.push({
      ...toChoice(option),
      contextPair: {
        standardValue: option.id,
        oneMillionValue: paired1m.id,
        oneMillionLabel: paired1m.label ?? `${option.label ?? option.id} 1M`,
        // A catalog that marks neither row, such as an older peer's, runs 200k.
        defaultValue: paired1m.defaultContextVariant ? paired1m.id : option.id,
      },
    });
  }
  return choices;
}

function ModelList({ model, rememberAccess }: { model: ModelSettingsPickerProps["model"]; rememberAccess: () => void }) {
  const program = model.cyber?.program;
  const showAccess = hasCyberChoices(model);
  const menu = buildModelMenu({ kind: model.kind, models: model.models, thread: model.thread });
  const otherEligible = showAccess ? menu.other.filter((option) => modelCyberPrograms(option).some(isDaybreak)) : [];
  const otherPrograms = new Set(otherEligible.flatMap(modelCyberPrograms).filter(isDaybreak));
  const otherProgramLabel = otherPrograms.size === 1 ? cyberLabel([...otherPrograms][0]!) : "Daybreak";
  const onSelect = (value: string) => {
    if (model.disabled) return;
    const programs = modelCyberPrograms(model.models.find((option) => option.id === value));
    if (model.cyber && isDaybreak(program) && !programs.includes(program) && programs.includes("standard")) {
      rememberAccess();
      model.cyber.onSelect("standard", value);
    } else {
      model.onChange(value);
    }
  };
  const tag = (option: BackendModelOption) => {
    if (!showAccess) return undefined;
    if (isRetiredDaybreakAlias(option.id)) {
      return (
        <span className="model-settings__access-tag" data-program="warning">
          <AlertCircleIcon size={11} /> Retires Dec 18
        </span>
      );
    }
    const available = modelCyberPrograms(option).filter(isDaybreak);
    if (!available.length) return undefined;
    // Each program's name picks the model with that program on; the icon
    // picks it with the program pickWithProgram chooses.
    const pickable = Boolean(model.cyber) && !model.disabled;
    return (
      <span className="model-settings__access-tag" data-program={available[0]}
        data-trailing-pick={pickable ? "" : undefined}
        role="img" aria-label={available.map(cyberLabel).join(" or ")}>
        <DaybreakIcon size={11} />
        {available.map((value, index) => (
          <Fragment key={value}>
            {index > 0 ? " / " : null}
            {pickable ? (
              <span className="model-settings__access-pick tooltip-target" data-trailing-pick={value}
                data-tooltip={`Use ${option.label ?? option.id} with ${cyberLabel(value)}`}>
                {cyberLabel(value).replace("Daybreak ", "")}
              </span>
            ) : cyberLabel(value).replace("Daybreak ", "")}
          </Fragment>
        ))}
      </span>
    );
  };
  // A menu scoped to one provider names the model alone; an unscoped one
  // qualifies a Codex model provider's models with that provider.
  // Clicking a row's Daybreak badge picks that model with the program on:
  // the clicked program's name, else the thread's own program when the
  // model runs it, else the badge's first.
  const pickWithProgram = (option: BackendModelOption) => {
    const available = modelCyberPrograms(option).filter(isDaybreak);
    if (!model.cyber || model.disabled || !available.length || isRetiredDaybreakAlias(option.id)) return undefined;
    return (pick: string) => {
      const clicked = available.find((value) => value === pick);
      const next = clicked ?? (isDaybreak(program) && available.includes(program) ? program : available[0]!);
      if (next === program && option.id === model.value) return;
      model.cyber?.onSelect(next, option.id);
    };
  };
  const toChoice = (option: BackendModelOption): ModelSettingsChoice => {
    const onTrailingPick = pickWithProgram(option);
    return {
      value: option.id,
      label: option.label ?? option.id,
      trailing: tag(option),
      ...(onTrailingPick ? { onTrailingPick } : {}),
      ...(!model.thread && option.providerLabel ? { selectedLabel: formatModelOptionLabel(option) } : {}),
    };
  };
  const leading = (model.leadingOptions ?? []).map((choice) => showAccess && isRetiredDaybreakAlias(choice.value)
    ? { ...choice, description: undefined, trailing: tag({ id: choice.value }) }
    : choice);
  const primary = model.models.length === 0 && model.emptyOptions
    ? [...leading, ...model.emptyOptions.map((choice) => model.disabled ? { ...choice, disabled: true } : choice)]
    : [...leading, ...toModelChoices(menu.primary, toChoice)];
  const other = toModelChoices(menu.other, toChoice);
  const groups = menu.providerGroups.map((group) => ({ label: group.label, choices: toModelChoices(group.models, toChoice) }));
  const otherLabel = modelMenuOtherLabel(model.kind);
  // A saved bare Claude id runs the Default context window, so it selects
  // that window's chip of its 200k / 1M pair, unless a leading row names it.
  const value = leading.some((choice) => choice.value === model.value)
    ? model.value
    : findModelOption(model.models, model.value)?.id ?? model.value;
  return (
    <section aria-label="Model" className="model-settings__section model-settings__models">
      <div aria-hidden="true" className="model-settings__label">Model</div>
      <ChoiceListbox
        groups={[{ choices: primary }, ...groups]}
        label="Model"
        list="model"
        value={value}
        onPick={onSelect}
      />
      {other.length > 0 ? (
        <Disclosure
          label={otherLabel}
          hint={otherEligible.length ? (
            <span className="model-settings__disclosure-hint">
              <DaybreakIcon size={11} /> {otherEligible.length} {otherEligible.length === 1 ? "runs" : "run"} {otherProgramLabel}
            </span>
          ) : null}
          startOpen={other.some((choice) => choiceMatchesValue(choice, value))}
        >
          <ChoiceListbox
            groups={[{ choices: other }]}
            label={`Model: ${otherLabel}`}
            list="model"
            value={value}
            onPick={onSelect}
          />
        </Disclosure>
      ) : null}
    </section>
  );
}

function EffortSection({ effort, disabled, scope, children }: {
  effort: NonNullable<ModelSettingsPickerProps["effort"]>;
  disabled?: boolean;
  scope: string;
  children: ReactNode;
}) {
  const { levels } = effortBar(effort.stops);
  const count = levels.length;
  const index = levels.indexOf(effort.value ?? "");
  const [preview, setPreview] = useState<number>();
  // With only Default or Persistent left, the track unmounts before it
  // can report a cancelled drag. Its heading survives that refresh.
  useLayoutEffect(() => {
    if (count === 0) setPreview(undefined);
  }, [count]);
  const shown = preview ?? index;
  const isDefault = Boolean(effort.defaultOption) && effort.value === effort.defaultOption?.value;
  const isPersistent = effort.value === PERSISTENT_EFFORT;
  const heading = shown >= 0
    ? levels[shown]
    : isDefault
      ? effort.defaultOption?.label
      : isPersistent
        ? "Persistent"
        : effort.value;

  return (
    <section aria-label="Effort" className="model-settings__section model-settings__effort">
      <div aria-hidden="true" className="model-settings__label">
        <span>Effort</span>
        {heading ? (
          <span className={`model-settings__label-value${shown >= 0 ? " is-level" : ""}`}>{heading}</span>
        ) : null}
      </div>
      <div className="model-settings__effort-row">
        {effort.defaultOption ? (
          <button
            aria-pressed={isDefault}
            className={`model-settings__effort-default${isDefault ? " is-on" : ""}`}
            disabled={disabled || effort.disabled}
            type="button"
            onClick={() => {
              if (!isDefault && effort.defaultOption) effort.onChange(effort.defaultOption.value);
            }}
          >
            {effort.defaultOption.label}
          </button>
        ) : null}
        {count > 0 ? (
          <SteppedLevelBar
            ariaLabel="Effort"
            className="model-settings__effort-bar"
            dataAttribute="effort"
            disabled={disabled || effort.disabled}
            scope={scope}
            labelled={(stop, chosen) => effortStopLabelled(stop, count, chosen)}
            stops={levels.map((stop) => ({ key: stop, tick: stop }))}
            ticksOnTrack
            value={index}
            valueText={index >= 0 ? levels[index]!
              : isDefault ? effort.defaultOption?.label ?? ""
              : isPersistent ? "Persistent"
              : effort.value || "Not set"}
            onCommit={(stop) => {
              const value = levels[stop];
              if (value !== undefined && value !== effort.value) effort.onChange(value);
            }}
            onPreviewChange={setPreview}
          />
        ) : null}
      </div>
      {children}
    </section>
  );
}

function PersistentToggle({ effort, lastLevel }: {
  effort: NonNullable<ModelSettingsPickerProps["effort"]>;
  lastLevel?: string;
}) {
  const on = effort.value === PERSISTENT_EFFORT;
  const next = on
    ? effortAfterPersistent(effortBar(effort.stops).levels, lastLevel, effort.defaultOption?.value)
    : PERSISTENT_EFFORT;
  const description = next === undefined
    ? `${PERSISTENT_EFFORT_DESCRIPTION} ${PERSISTENT_ONLY_EFFORT_NOTE}`
    : PERSISTENT_EFFORT_DESCRIPTION;
  return (
    <button
      aria-description={description}
      aria-pressed={on}
      className={`model-settings__persistent-toggle tooltip-target${on ? " is-on" : ""}`}
      data-tooltip={description}
      disabled={effort.disabled || next === undefined}
      type="button"
      onClick={() => {
        if (next !== undefined) effort.onChange(next);
      }}
    >
      <span aria-hidden="true" className="model-settings__persistent-switch" />
      Persistent
    </button>
  );
}

const SPEED_BOLTS: Record<CodexSpeed, number> = { standard: 0, fast: 1, ultrafast: 2 };

function SpeedBolts({ speed }: { speed: NonNullable<ModelSettingsPickerProps["speed"]> }) {
  const tiers = speed.lockedReason ? ["fast"] as const : speed.options.filter((tier) => tier !== "standard");
  return (
    <div className="model-settings__bolts" role="group" aria-label="Speed">
      {tiers.map((tier) => {
        const on = !speed.lockedReason && speed.value === tier;
        const label = CODEX_SPEED_LABELS[tier];
        const description = speed.lockedReason ?? CODEX_SPEED_DESCRIPTIONS[tier];
        return (
          <button
            key={tier}
            type="button"
            className="model-settings__bolt tooltip-target"
            aria-label={label}
            aria-description={description}
            aria-pressed={on}
            aria-disabled={Boolean(speed.lockedReason) || undefined}
            disabled={speed.disabled}
            data-tooltip={speed.lockedReason ?? `${label}: ${description}`}
            onClick={() => {
              if (!speed.lockedReason) speed.onChange(on ? "standard" : tier);
            }}
          >
            <LightningIcon size={11} />
            {tier === "ultrafast" ? <LightningIcon size={11} /> : null}
          </button>
        );
      })}
    </div>
  );
}

/** One ready-made setting in a quick-pick list: provider, model and effort. */
export type ModelSettingsQuickRow = {
  key: string;
  provider?: string;
  model: string;
  effort?: string;
  /** The effort scale the meter draws `effort` on; no meter without it. */
  effortStops?: string[];
  /** A bolt for Fast, two for Ultrafast; nothing for Standard. */
  speed?: CodexSpeed;
  /** Muted text at the row's end, such as "This thread". */
  detail?: string;
  /**
   * Its provider cannot run now, so the row is dimmed as the provider's rail
   * row is; it can still be picked. `unavailableReason` is its tooltip.
   */
  unavailable?: boolean;
  unavailableReason?: string;
  selected: boolean;
  onPick: (picker: ModelSettingsPickContext) => void;
};

/** A run of quick rows, under a heading or none. */
export type ModelSettingsQuickSection = {
  heading?: { title: string; detail?: string };
  rows: ModelSettingsQuickRow[];
};

/** Provider · model, the effort meter and name, and speed bolts: a setting in one line. */
function QuickSummary(props: {
  provider?: string;
  model: string;
  effort?: string;
  effortStops?: string[];
  speed?: CodexSpeed;
  /** Hidden from assistive technology when the row carries its own label. */
  hidden?: boolean;
}) {
  const stops = props.effort === PERSISTENT_EFFORT ? [] : effortBar(props.effortStops ?? []).levels;
  return (
    <span aria-hidden={props.hidden || undefined} className="model-settings__quick-summary">
      {props.provider ? (
        <>
          <span className="model-settings__pill-provider">{props.provider}</span>
          {" "}
          <span aria-hidden="true" className="model-settings__pill-sep">·</span>
          {" "}
        </>
      ) : null}
      <span className="model-settings__quick-model">{props.model}</span>
      {props.effort ? (
        <span className={`model-settings__pill-effort${props.effort === PERSISTENT_EFFORT ? " is-persistent" : ""}`}>
          {stops.length > 0 ? <EffortMeter count={stops.length} index={stops.indexOf(props.effort)} /> : null}
          <span>{props.effort}</span>
        </span>
      ) : null}
      {props.speed && props.speed !== "standard" ? (
        <span className="model-settings__pill-bolt">
          {Array.from({ length: SPEED_BOLTS[props.speed] }, (_, index) => (
            <LightningIcon key={index} size={11} />
          ))}
        </span>
      ) : null}
    </span>
  );
}

/**
 * A short list of whole settings, each one click: the Recent tab's rows,
 * and search matches. One listbox, so the arrow keys walk every row; a
 * titled section is an ARIA group inside it.
 */
function ModelSettingsQuickList(props: {
  label: string;
  sections: readonly ModelSettingsQuickSection[];
  pickContext: ModelSettingsPickContext;
  /** Pass a click on the chosen row on too, for rows that also navigate. */
  pickChosen?: boolean;
}) {
  const sections = props.sections.filter((section) => section.rows.length > 0);
  const rows = sections.flatMap((section) => section.rows);
  if (rows.length === 0) return null;
  const tabbable = rows.find((row) => row.selected)?.key ?? rows[0]?.key;
  const renderRow = (row: ModelSettingsQuickRow) => {
    return (
      <button
        aria-description={[row.detail, row.unavailable ? row.unavailableReason : undefined]
          .filter(Boolean).join(". ") || undefined}
        aria-label={[
          row.provider,
          row.model,
          row.effort ? `${row.effort} effort` : undefined,
          row.speed && row.speed !== "standard" ? CODEX_SPEED_LABELS[row.speed] : undefined,
        ].filter(Boolean).join(", ")}
        aria-selected={row.selected}
        className={`model-settings__option model-settings__quick-row${row.unavailable ? " is-unavailable" : ""}${row.unavailable && row.unavailableReason ? " tooltip-target" : ""}`}
        data-tooltip={row.unavailable ? row.unavailableReason : undefined}
        key={row.key}
        role="option"
        tabIndex={row.key === tabbable ? 0 : -1}
        type="button"
        onClick={() => {
          // The chosen row is already the setting: nothing to apply.
          if (!row.selected || props.pickChosen) row.onPick(props.pickContext);
        }}
      >
        <span aria-hidden="true" className="model-settings__check">
          {row.selected ? <CheckIcon size={12} /> : null}
        </span>
        <QuickSummary
          hidden
          model={row.model}
          {...(row.provider ? { provider: row.provider } : {})}
          {...(row.effort ? { effort: row.effort } : {})}
          {...(row.effortStops ? { effortStops: row.effortStops } : {})}
          {...(row.speed ? { speed: row.speed } : {})}
        />
        {row.detail ? <span aria-hidden="true" className="model-settings__quick-detail">{row.detail}</span> : null}
      </button>
    );
  };
  return (
    <div aria-label={props.label} className="model-settings__listbox" role="listbox" onKeyDown={handleListKeyDown}>
      {sections.map((section, index) => section.heading ? (
        <div aria-label={section.heading.title} key={section.heading.title} role="group">
          <div aria-hidden="true" className="model-settings__label">
            <span>{section.heading.title}</span>
            {section.heading.detail ? (
              <span className="model-settings__label-value model-settings__label-value--muted">
                {section.heading.detail}
              </span>
            ) : null}
          </div>
          {section.rows.map(renderRow)}
        </div>
      ) : (
        <div key={`rows-${index}`} role="presentation">{section.rows.map(renderRow)}</div>
      ))}
    </div>
  );
}
