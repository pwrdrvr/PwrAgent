import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { formatDirectoryDisplayLabel } from "../../lib/scratch-workspace-labels";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import {
  placeAnchoredMenu,
  type AnchoredMenuRequest,
} from "../chrome/anchored-menu-placement";
import {
  ARCHIVE_SETTLED_AGE_OPTIONS,
  type ArchiveSettledAgeOption,
} from "./archive-settled";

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

export type SidebarArchiveSettledState = {
  menu: {
    directory: ArchiveSettledDirectory;
    requestedPosition: AnchoredMenuRequest;
  } | undefined;
  openerRef: RefObject<HTMLElement | null>;
  openMenu: (
    directory: ArchiveSettledDirectory,
    requestedPosition: AnchoredMenuRequest,
    options?: { toggle?: boolean },
  ) => void;
  closeMenu: () => void;
  selectOption: (option: ArchiveSettledAgeOption) => void;
};

/**
 * The sidebar's Archive Settled ▸ menu. A choice goes to `openInSession`,
 * the app's Archive Settled session, which runs it in its compact form and
 * can minimize to a notice, in local and remote windows alike. The sidebar
 * offers no menu without it.
 */
export function useSidebarArchiveSettled(
  onBeforeOpen: () => void,
  openInSession?: (directory: ArchiveSettledDirectory, option: ArchiveSettledAgeOption) => void,
): SidebarArchiveSettledState {
  const openerRef = useRef<HTMLElement | null>(null);
  const [menu, setMenu] = useState<SidebarArchiveSettledState["menu"]>();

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
    openInSession?.(directory, option);
  };

  return {
    menu,
    openerRef,
    openMenu,
    closeMenu: () => setMenu(undefined),
    selectOption,
  };
}

export function SidebarArchiveSettledOverlays(props: { controller: SidebarArchiveSettledState }) {
  const { controller } = props;
  return controller.menu ? (
    <ArchiveSettledMenu
      directory={controller.menu.directory}
      requestedPosition={controller.menu.requestedPosition}
      triggerRef={controller.openerRef}
      onSelect={controller.selectOption}
      onClose={controller.closeMenu}
    />
  ) : null;
}
