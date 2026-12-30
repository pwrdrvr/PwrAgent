import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ResolvedThreadLink } from "../../lib/thread-links";
import { AppNoticeToast, type AppNoticeToastNotice } from "./AppNoticeToast";
import { useToastStackPlacement } from "./toast-stack-placement";
import { useToastStackLift, type ToastStackFloor } from "./useToastStackLift";

export function AppNoticeStack(props: {
  children?: ReactNode;
  desktopApi?: Pick<DesktopApi, "copyText">;
  durableNotices: readonly AppNoticeToastNotice[];
  /** The sidebar's Updates tray, which the stack sits above. */
  floor?: ToastStackFloor;
  /** A layer covers the sidebar, and the tray with it. */
  floorCovered?: boolean;
  onDismissDurable: (id: string) => void;
  onOpenThread?: (link: ResolvedThreadLink) => void;
  onSuppressSkillQuestionsWarning?: () => Promise<boolean>;
  onSuppressCodexWarning?: (id: string) => Promise<boolean>;
  transientNotices?: readonly {
    notice?: AppNoticeToastNotice;
    onDismiss: () => void;
  }[];
}) {
  const [activeId, setActiveId] = useState<string>();
  const lastActiveIndexRef = useRef(0);
  const previousRevealIds = useRef(new Set<string>());
  const pendingRevealId = useRef<string | undefined>(undefined);
  const durableToastRef = useRef<HTMLElement>(null);
  const stackRef = useRef<HTMLDivElement>(null);
  const placement = useToastStackPlacement(stackRef);
  useToastStackLift(stackRef, props.floor, props.floorCovered === true);
  const durableNotices = props.durableNotices;
  const activeIndex = Math.max(
    0,
    durableNotices.findIndex((notice) => notice.id === activeId),
  );
  const activeNotice = durableNotices[activeIndex];
  const activeNoticeDismiss = activeNotice?.onDismiss;
  const activeDismissGroup = activeNotice?.dismissGroup;
  const groupedNotices = activeDismissGroup
    ? durableNotices.filter(
        (notice) => notice.dismissGroup?.key === activeDismissGroup.key,
      )
    : [];

  const revealPendingNotice = useCallback((): boolean => {
    const nextId = pendingRevealId.current;
    if (!nextId) return false;
    pendingRevealId.current = undefined;
    const index = durableNotices.findIndex((notice) => notice.id === nextId);
    if (index < 0) return false;
    lastActiveIndexRef.current = index;
    setActiveId(nextId);
    return true;
  }, [durableNotices]);

  useEffect(() => {
    const revealIds = new Set(durableNotices.filter((notice) => notice.revealOnArrival).map((notice) => notice.id));
    const arrival = durableNotices.findLast(
      (notice) => revealIds.has(notice.id) && !previousRevealIds.current.has(notice.id),
    );
    previousRevealIds.current = revealIds;
    if (arrival) pendingRevealId.current = arrival.id;
    const toast = durableToastRef.current;
    if (!toast?.contains(toast.ownerDocument.activeElement) && revealPendingNotice()) return;
    if (durableNotices.length === 0) {
      setActiveId(undefined);
      lastActiveIndexRef.current = 0;
      return;
    }
    if (activeId && durableNotices.some((notice) => notice.id === activeId)) {
      return;
    }
    const nextIndex = Math.min(
      lastActiveIndexRef.current,
      durableNotices.length - 1,
    );
    setActiveId(durableNotices[nextIndex]?.id);
  }, [activeId, durableNotices, revealPendingNotice]);

  const selectIndex = (index: number): void => {
    const next = durableNotices[index];
    if (!next) return;
    pendingRevealId.current = undefined;
    lastActiveIndexRef.current = index;
    setActiveId(next.id);
  };

  const dismissActiveNotice = (dismiss?: () => void): void => {
    if (!activeNotice) return;
    lastActiveIndexRef.current = activeIndex;
    if (dismiss) dismiss();
    else props.onDismissDurable(activeNotice.id);
  };

  return (
    <div
      ref={stackRef}
      className="app-toast-stack"
      data-placement={placement}
      aria-live="polite"
    >
      {props.transientNotices?.map(({ notice, onDismiss }) =>
        notice ? (
          <AppNoticeToast
            // A slot's card keeps its DOM, and so its focus, as the slot
            // moves from one notice to the next.
            key={notice.transientSlot ?? notice.id}
            desktopApi={props.desktopApi}
            notice={notice}
            onDismiss={onDismiss}
            onOpenThread={props.onOpenThread}
            onSuppressSkillQuestionsWarning={props.onSuppressSkillQuestionsWarning}
            onSuppressCodexWarning={props.onSuppressCodexWarning}
          />
        ) : null
      )}
      <AppNoticeToast
        desktopApi={props.desktopApi}
        notice={activeNotice && activeNoticeDismiss
          ? { ...activeNotice, onDismiss: () => dismissActiveNotice(activeNoticeDismiss) }
          : activeNotice}
        noticeRef={durableToastRef}
        onFocusLeave={revealPendingNotice}
        onOpenThread={props.onOpenThread}
        onSuppressSkillQuestionsWarning={props.onSuppressSkillQuestionsWarning}
        onSuppressCodexWarning={props.onSuppressCodexWarning}
        navigation={activeNotice
          ? {
              current: activeIndex + 1,
              total: durableNotices.length,
              ...(activeDismissGroup && groupedNotices.length > 1
                ? {
                    dismissAll: {
                      label: activeDismissGroup.label,
                      actionLabel: activeDismissGroup.actionLabel,
                      onDismiss: () => {
                        if (activeDismissGroup.onDismissAll) {
                          activeDismissGroup.onDismissAll(groupedNotices);
                          return;
                        }
                        for (const notice of groupedNotices) {
                          if (notice.onDismiss) {
                            notice.onDismiss();
                          } else {
                            props.onDismissDurable(notice.id);
                          }
                        }
                      },
                    },
                  }
                : {}),
              onPrevious: activeIndex > 0
                ? () => selectIndex(activeIndex - 1)
                : undefined,
              onNext: activeIndex < durableNotices.length - 1
                ? () => selectIndex(activeIndex + 1)
                : undefined,
            }
          : undefined}
        onDismiss={dismissActiveNotice}
      />
      {props.children}
    </div>
  );
}
