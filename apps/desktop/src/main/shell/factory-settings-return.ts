import type { FactoryReturnState } from "@pwragent/shared/factory-settings-return";

/**
 * The Factory → Settings → Factory round trip, held in main for one profile.
 *
 * - `begin` (Factory's Connect): remember where Factory was. A later Connect
 *   replaces an earlier one; only the newest detour has a way back.
 * - `pending` (the main window's Settings overlay): the place its "Back to
 *   Factory" bar returns to, while a detour is open.
 * - `complete` (the bar's button): close the detour and hand the place to the
 *   Factory window, which may be closed and reopened in between.
 * - `takeRestore` (the Factory window, on mount and on focus): the place to
 *   restore, exactly once.
 * - `dismiss` (the bar's close): forget the detour without returning.
 *
 * Memory only: a restart forgets an open detour, which is the same as never
 * offering the way back.
 */
export interface FactorySettingsReturnStore {
  begin(state: FactoryReturnState): void;
  pending(): FactoryReturnState | undefined;
  complete(): FactoryReturnState | undefined;
  takeRestore(): FactoryReturnState | undefined;
  dismiss(): void;
}

export function createFactorySettingsReturnStore(): FactorySettingsReturnStore {
  let pendingState: FactoryReturnState | undefined;
  let restoreState: FactoryReturnState | undefined;
  return {
    begin(state) {
      pendingState = { ...state };
      // A new detour supersedes a return Factory has not picked up yet.
      restoreState = undefined;
    },
    pending() {
      return pendingState ? { ...pendingState } : undefined;
    },
    complete() {
      const state = pendingState;
      pendingState = undefined;
      if (state) restoreState = state;
      return state ? { ...state } : undefined;
    },
    takeRestore() {
      const state = restoreState;
      restoreState = undefined;
      return state ? { ...state } : undefined;
    },
    dismiss() {
      pendingState = undefined;
    },
  };
}
