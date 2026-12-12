import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { useFederationErrorText } from "../../lib/federation-display-label";
import { getDesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { formatDirectoryDisplayLabel } from "../../lib/scratch-workspace-labels";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { useModalDialog } from "../../lib/useModalDialog";
import type { ArchiveBatchReporter } from "../../lib/useThreadNavigation";
import { ArchiveSettledLedger, type ArchiveSettledRunView } from "../maintenance/archive-settled-run";
import {
  placeAnchoredMenu,
  type AnchoredMenuRequest,
} from "../chrome/anchored-menu-placement";
import {
  ARCHIVE_SETTLED_AGE_OPTIONS,
  discoverArchiveSettledPlan,
  type ArchiveSettledAgeOption,
  type ArchiveSettledSelection,
} from "./archive-settled";
import { formatRelativeTime } from "./thread-time";

export type ArchiveSettledDirectory = {
  key: string;
  kind?: string;
  label: string;
};

type ArchiveSettledMenuProps = {
  directory: ArchiveSettledDirectory;
  requestedPosition: AnchoredMenuRequest;
  triggerRef: RefObject<HTMLElement | null>;
  onSelect: (option: ArchiveSettledAgeOption) => void;
  onClose: () => void;
};

/**
 * Floating "Archive Settled ▸" menu anchored to the Settled section header.
 * Portals onto `document.body` so the sidebar's scroll container and container
 * query never clip it, and uses `useMenuNavigation` for ARIA menu keyboard
 * semantics once measured and positioned.
 */
export function ArchiveSettledMenu(props: ArchiveSettledMenuProps) {
  const { directory, requestedPosition, triggerRef, onSelect, onClose } = props;
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ x: number; y: number }>();

  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element) return;
    const menuWidth = element.offsetWidth || 196;
    const alignedRequest: AnchoredMenuRequest = requestedPosition.anchorRight !== undefined
      ? { ...requestedPosition, x: requestedPosition.anchorRight - menuWidth }
      : requestedPosition;
    const placed = placeAnchoredMenu(
      alignedRequest,
      { width: element.offsetWidth, height: element.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
      196,
    );
    setPosition((current) =>
      current && current.x === placed.x && current.y === placed.y ? current : placed,
    );
  }, [requestedPosition]);

  useEffect(() => {
    const close = (): void => onClose();
    const closeOnOutsidePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      const trigger = triggerRef.current;
      if (
        menuRef.current?.contains(target)
        || (trigger !== null
          && trigger !== document.body
          && trigger !== document.documentElement
          && trigger.contains(target))
      ) {
        return;
      }
      onClose();
    };
    document.addEventListener("pointerdown", closeOnOutsidePointerDown, true);
    window.addEventListener("click", close);
    window.addEventListener("contextmenu", close, true);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointerDown, true);
      window.removeEventListener("click", close);
      window.removeEventListener("contextmenu", close, true);
    };
  }, [onClose, triggerRef]);

  useMenuNavigation({
    open: position !== undefined,
    menuRef,
    triggerRef,
    onClose,
  });

  const ageOptions = ARCHIVE_SETTLED_AGE_OPTIONS.filter((option) => option.id !== "all");
  const allOption = ARCHIVE_SETTLED_AGE_OPTIONS.find((option) => option.id === "all")!;

  return createPortal(
    <div
      ref={menuRef}
      aria-label={`Archive settled threads in ${directory.label}`}
      className="thread-context-menu archive-settled-menu"
      role="menu"
      style={{
        left: position?.x ?? requestedPosition.x,
        top: position?.y ?? requestedPosition.y,
        visibility: position ? undefined : "hidden",
      }}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="thread-context-menu__section">
        <div className="new-thread-menu__section-label">Archive Settled</div>
        {ageOptions.map((option) => (
          <button
            key={option.id}
            role="menuitem"
            type="button"
            onClick={() => onSelect(option)}
          >
            {option.menuLabel}
          </button>
        ))}
      </div>
      <div className="thread-context-menu__separator" role="separator" />
      <div className="thread-context-menu__section">
        <button
          role="menuitem"
          type="button"
          onClick={() => onSelect(allOption)}
        >
          {allOption.menuLabel}
        </button>
      </div>
    </div>,
    document.body,
  );
}

type ArchiveSettledDialogProps = {
  directory: ArchiveSettledDirectory;
  option: ArchiveSettledAgeOption;
  loadedThreads: readonly NavigationThreadSummary[];
  canArchive: (thread: NavigationThreadSummary) => boolean;
  /** Runs the existing PwrAgent archive on the confirmed descendant-first list.
   * The reporter takes each thread's result in place of a notice. */
  archive: (
    threads: NavigationThreadSummary[],
    prerequisiteKeysByThreadKey: ReadonlyMap<string, readonly string[]>,
    reporter: ArchiveBatchReporter,
  ) => Promise<number>;
  onClose: () => void;
  returnFocus?: RefObject<HTMLElement | null>;
  now?: number;
};

type DialogState =
  | { kind: "loading" }
  | { kind: "ready"; plan: ArchiveSettledSelection }
  | { kind: "archiving"; plan: ArchiveSettledSelection; run: ArchiveSettledRunView }
  | { kind: "failed"; message: string; plan?: ArchiveSettledSelection }
  | { kind: "partial"; archived: number; remaining: number; unconfirmed: number };

function formatThreads(count: number): string {
  return count === 1 ? "1 thread" : `${count} threads`;
}

function partialSummary({ archived, remaining, unconfirmed }: Extract<DialogState, { kind: "partial" }>): string {
  const parts = [];
  if (archived && unconfirmed) parts.push(`Archived ${formatThreads(archived)}.`);
  if (unconfirmed) parts.push(`Archive unconfirmed for ${formatThreads(unconfirmed)}.`);
  if (remaining) parts.push(`${formatThreads(remaining)} could not be archived and ${remaining === 1 ? "remains" : "remain"} in Settled.`);
  return parts.join(" ");
}

function formatSubthreads(count: number): string {
  return count === 1 ? "1 sub-thread" : `${count} sub-threads`;
}

/**
 * Confirmation dialog for Archive Settled: discovers the complete set of
 * settled threads in the project matching the chosen age filter, displays
 * their exact count and titles, and runs the existing PwrAgent archive on
 * that exact confirmed identity snapshot.
 */
export function ArchiveSettledDialog(props: ArchiveSettledDialogProps) {
  const { directory, option, loadedThreads, canArchive, archive, onClose } = props;
  const errorText = useFederationErrorText();
  const [state, setState] = useState<DialogState>({ kind: "loading" });
  const cancelRef = useRef<HTMLButtonElement>(null);
  const busy = state.kind === "archiving";
  // Closing never stops an archive: it keeps going and reports nothing per
  // thread, so the operator is never held here while hundreds run.
  const dialogRef = useModalDialog({
    onClose,
    initialFocus: cancelRef,
    ...(props.returnFocus === undefined ? {} : { returnFocus: props.returnFocus }),
  });

  // Freeze inputs for this dialog instance: confirmation always acts on the
  // exact discovered snapshot rather than re-querying behind the operator.
  const loadedThreadsRef = useRef(loadedThreads);
  // Closing no longer waits for the archive, so its result can land after
  // this dialog is gone, or while another one is open: it must touch neither.
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  const canArchiveRef = useRef(canArchive);
  const discoveryNowRef = useRef(props.now ?? Date.now());

  useEffect(() => {
    let current = true;
    discoverArchiveSettledPlan({
      api: getDesktopApi(),
      directoryKey: directory.key,
      option,
      now: discoveryNowRef.current,
      windowTarget: readRendererFederationTarget(),
      loadedThreads: loadedThreadsRef.current,
      canArchive: canArchiveRef.current,
    }).then(
      (plan) => {
        if (current) setState({ kind: "ready", plan });
      },
      (error: unknown) => {
        if (current) {
          setState({
            kind: "failed",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      },
    );
    return () => { current = false; };
  }, [directory.key, option]);

  const plan = state.kind === "loading" || state.kind === "partial" ? undefined : state.plan;
  const totalCount = plan?.totalCount ?? 0;

  const confirm = (): void => {
    if (!plan || plan.archiveOrder.length === 0 || busy) return;
    const ledger = new ArchiveSettledLedger(plan.archiveOrder.length);
    const publish = (): void => setState((current) => current.kind === "archiving" ? { ...current, run: ledger.view() } : current);
    const reporter: ArchiveBatchReporter = {
      archived: (thread, result) => { ledger.archived(thread, result); publish(); },
      cleanupCompleted: (key, completion) => { ledger.cleanupCompleted(key, completion); publish(); },
      cleanupAbandoned: (key) => { ledger.cleanupAbandoned(key); publish(); },
      failed: (thread, message) => {
        ledger.failed(threadSummaryIdentityKey(thread), thread, message);
        publish();
      },
    };
    setState({ kind: "archiving", plan, run: ledger.view() });
    archive(plan.archiveOrder, plan.prerequisiteKeysByThreadKey, reporter).then(
      (archived) => {
        if (!mountedRef.current) return;
        if (archived >= plan.archiveOrder.length) {
          onClose();
        } else {
          const { unconfirmed } = ledger.view();
          setState({ kind: "partial", archived, unconfirmed, remaining: plan.archiveOrder.length - archived - unconfirmed });
        }
      },
      (error: unknown) => {
        if (!mountedRef.current) return;
        setState({
          kind: "failed",
          plan,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );
  };

  const ageDescription = option.minAgeMs !== undefined
    ? `Settled ${option.label}. `
    : "";

  return createPortal(
    <div
      className="pr-detach-warning-modal"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        aria-describedby="archive-settled-summary"
        aria-labelledby="archive-settled-title"
        aria-modal="true"
        className="pr-detach-warning-dialog settle-unpinned-dialog archive-settled-dialog"
        role="dialog"
      >
        <h2 id="archive-settled-title">
          {state.kind === "partial"
            ? state.unconfirmed ? `Archive results for ${directory.label}` : `Archived ${formatThreads(state.archived)} in ${directory.label}`
            : totalCount > 0
              ? `Archive ${formatThreads(totalCount)} in ${directory.label}?`
              : `Archive settled threads in ${directory.label}`}
        </h2>
        <p id="archive-settled-summary">
          {state.kind === "partial"
            ? partialSummary(state)
            : state.kind === "loading"
              ? option.minAgeMs !== undefined
                ? `Finding settled threads ${option.label}…`
                : "Finding settled threads…"
              : state.kind === "failed" && !plan
                ? "Could not read settled threads. No threads were archived."
                : totalCount > 0
                  ? `${ageDescription}Archiving moves these threads out of the sidebar and archives them with their provider.`
                  : `No settled threads to archive in ${directory.label}.`}
          {plan && plan.descendantCount > 0
            ? ` Includes ${formatSubthreads(plan.descendantCount)} inside settled trays.`
            : ""}
          {plan && plan.skippedCount > 0
            ? ` ${formatThreads(plan.skippedCount)} cannot be archived right now and ${
                plan.skippedCount === 1 ? "stays" : "stay"
              } in Settled.`
            : ""}
        </p>
        {plan && plan.matchedRoots.length > 0 ? (
          <ul
            aria-label="Settled threads to archive"
            className="pr-detach-warning-dialog__list settle-unpinned-dialog__list archive-settled-dialog__list"
          >
            {plan.matchedRoots.map(({ root, descendantCount }) => {
              const settledAgo = root.settledAt !== undefined
                ? formatRelativeTime(root.settledAt)
                : undefined;
              return (
                <li key={threadSummaryIdentityKey(root)} className="archive-settled-dialog__item">
                  <span className="archive-settled-dialog__item-title">{root.title}</span>
                  <span className="archive-settled-dialog__item-meta">
                    {descendantCount > 0 ? `+${descendantCount}` : ""}
                    {descendantCount > 0 && settledAgo ? " · " : ""}
                    {settledAgo ? `settled ${settledAgo}` : ""}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : null}
        {state.kind === "failed" ? (
          <p className="settle-unpinned-dialog__error" role="alert">{errorText(state.message)}</p>
        ) : null}
        <div className="pr-detach-warning-dialog__actions">
          <button
            ref={cancelRef}
            type="button"
            onClick={onClose}
          >
            {state.kind === "partial" || busy ? "Close" : "Cancel"}
          </button>
          {totalCount > 0 ? (
            <button
              className="settle-unpinned-dialog__confirm"
              disabled={busy}
              type="button"
              onClick={confirm}
            >
              {state.kind === "archiving"
                ? `Archiving ${state.run.processed} of ${state.run.total}…`
                : `Archive ${formatThreads(totalCount)}`}
            </button>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export type SidebarArchiveSettledState = {
  menu: {
    directory: ArchiveSettledDirectory;
    requestedPosition: AnchoredMenuRequest;
  } | undefined;
  dialog: {
    directory: ArchiveSettledDirectory;
    option: ArchiveSettledAgeOption;
  } | undefined;
  openerRef: RefObject<HTMLElement | null>;
  openMenu: (
    directory: ArchiveSettledDirectory,
    requestedPosition: AnchoredMenuRequest,
    options?: { toggle?: boolean },
  ) => void;
  closeMenu: () => void;
  selectOption: (option: ArchiveSettledAgeOption) => void;
  closeDialog: () => void;
};

/**
 * `openInMaintenance` hands the choice to the app's Archive Settled session,
 * which runs it in its compact form and can minimize to a notice, in local
 * and remote windows alike. Without it (a host with no app shell, such as a
 * test) the confirmation dialog here runs it.
 */
export function useSidebarArchiveSettled(
  onBeforeOpen: () => void,
  openInMaintenance?: (directory: ArchiveSettledDirectory, option: ArchiveSettledAgeOption) => void,
): SidebarArchiveSettledState {
  const openerRef = useRef<HTMLElement | null>(null);
  const [menu, setMenu] = useState<SidebarArchiveSettledState["menu"]>();
  const [dialog, setDialog] = useState<SidebarArchiveSettledState["dialog"]>();

  const openMenu = (
    directory: ArchiveSettledDirectory,
    requestedPosition: AnchoredMenuRequest,
    options?: { toggle?: boolean },
  ): void => {
    if (options?.toggle && menu?.directory.key === directory.key) {
      setMenu(undefined);
      return;
    }
    onBeforeOpen();
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement
      && active !== document.body
      && active !== document.documentElement
      ? active
      : null;
    setMenu({
      directory: {
        key: directory.key,
        ...(directory.kind !== undefined ? { kind: directory.kind } : {}),
        label: formatDirectoryDisplayLabel(directory) ?? directory.label,
      },
      requestedPosition,
    });
  };

  const selectOption = (option: ArchiveSettledAgeOption): void => {
    if (!menu) return;
    const { directory } = menu;
    setMenu(undefined);
    if (openInMaintenance) openInMaintenance(directory, option);
    else setDialog({ directory, option });
  };

  return {
    menu,
    dialog,
    openerRef,
    openMenu,
    closeMenu: () => setMenu(undefined),
    selectOption,
    closeDialog: () => setDialog(undefined),
  };
}

export function SidebarArchiveSettledOverlays(props: {
  controller: SidebarArchiveSettledState;
  loadedThreads: readonly NavigationThreadSummary[];
  canArchive: (thread: NavigationThreadSummary) => boolean;
  archive: (
    threads: NavigationThreadSummary[],
    prerequisiteKeysByThreadKey: ReadonlyMap<string, readonly string[]>,
    reporter: ArchiveBatchReporter,
  ) => Promise<number>;
}) {
  const { controller, loadedThreads, canArchive, archive } = props;
  return (
    <>
      {controller.menu ? (
        <ArchiveSettledMenu
          directory={controller.menu.directory}
          requestedPosition={controller.menu.requestedPosition}
          triggerRef={controller.openerRef}
          onSelect={controller.selectOption}
          onClose={controller.closeMenu}
        />
      ) : null}
      {controller.dialog ? (
        <ArchiveSettledDialog
          directory={controller.dialog.directory}
          option={controller.dialog.option}
          loadedThreads={loadedThreads}
          canArchive={canArchive}
          archive={archive}
          returnFocus={controller.openerRef}
          onClose={controller.closeDialog}
        />
      ) : null}
    </>
  );
}
