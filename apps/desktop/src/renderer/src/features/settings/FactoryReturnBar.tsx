import { useCallback, useEffect, useState } from "react";
import {
  describeFactoryReturn,
  FACTORY_CONNECT_TRACKER_LABELS,
  type FactoryReturnState,
} from "@pwragent/shared/factory-settings-return";
import { ChevronLeftIcon, CloseIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";

type FactoryReturnApi = Pick<
  DesktopApi,
  "readFactorySettingsReturn" | "completeFactorySettingsReturn" | "onOpenSettingsRequested"
>;

/**
 * The way back from a Settings detour that Factory's Connect started (I5).
 * Shown above the Settings pane while main holds Factory's place; going back
 * raises the Factory window, which restores its project, view and setup step.
 */
export function FactoryReturnBar(props: { desktopApi?: FactoryReturnApi }) {
  const api = props.desktopApi;
  const readReturn = api?.readFactorySettingsReturn;
  const onOpenSettingsRequested = api?.onOpenSettingsRequested;
  const [place, setPlace] = useState<FactoryReturnState>();

  const refresh = useCallback(() => {
    if (!readReturn) return;
    void readReturn().then((next) => setPlace(next ?? undefined)).catch(() => setPlace(undefined));
  }, [readReturn]);

  useEffect(() => {
    refresh();
    // A Connect while Settings is already open re-routes it without a remount.
    const dispose = onOpenSettingsRequested?.(() => refresh());
    window.addEventListener("focus", refresh);
    return () => {
      dispose?.();
      window.removeEventListener("focus", refresh);
    };
  }, [onOpenSettingsRequested, refresh]);

  if (!place || !api?.completeFactorySettingsReturn) return null;
  const complete = api.completeFactorySettingsReturn;
  const destination = place.step ? "Back to Factory setup" : "Back to Factory";
  const tracker = place.tracker ? FACTORY_CONNECT_TRACKER_LABELS[place.tracker] : undefined;
  return (
    <div className="settings-factory-return" data-testid="settings-factory-return">
      <button
        type="button"
        className="button button--ghost settings-factory-return__back"
        onClick={() => {
          setPlace(undefined);
          void complete(true);
        }}
      >
        <ChevronLeftIcon size={14} />
        {destination}
      </button>
      <span className="settings-factory-return__place">
        {tracker ? `Connecting ${tracker} · ` : null}
        {describeFactoryReturn(place)}
      </span>
      <button
        type="button"
        className="button button--ghost settings-factory-return__dismiss"
        aria-label="Stay in Settings"
        onClick={() => {
          setPlace(undefined);
          void complete(false);
        }}
      >
        <CloseIcon size={14} />
      </button>
    </div>
  );
}
