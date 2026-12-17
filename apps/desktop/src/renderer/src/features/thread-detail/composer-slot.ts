import type {
  NavigationLaunchpadDraft,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { resolveLaunchpadComposerScope } from "../composer/launchpad-composer-handoff";
import { buildLaunchpadComposerScopeKey } from "../composer/launchpad-composer-scope";
import {
  buildThreadComposerScopeKey,
  type ComposerDraftStore,
} from "../composer/useComposerDraftStore";

/**
 * ThreadView renders its launchpad and its thread in one tree, with one
 * composer slot in the same place, so by position alone React would keep the
 * composer through every move between them. Only one move should keep it:
 * starting a thread, where a new composer would reach the operator typing in
 * the launchpad mid-sentence, with a new editor, a lost caret, and keys
 * dropped while it mounts. The slot's key decides. A launchpad slot and a
 * thread slot always hold different keys, so React mounts a fresh composer,
 * except that the thread a launchpad just became takes the launchpad's key:
 * the two keys swap. React then keeps that composer, which retargets itself
 * to the thread (see `followsMaterialization` in Composer).
 *
 * Every other move keeps its old behavior. A launchpad and a thread never
 * share a composer, and moving between threads, or between launchpads, keeps
 * the one composer each branch already had.
 */
export type ComposerSlotLineage = {
  /** The composer scope of the launchpad this view showed last, until a thread shows. */
  launchpadScope?: string;
  /** Only the uninterrupted first visit inherits the live launchpad editor. */
  adoptedThreadScope?: string;
  /** Whether the two slot keys have swapped an odd number of times. */
  swapped?: boolean;
};

const COMPOSER_SLOT_KEYS = ["composer-slot-a", "composer-slot-b"] as const;

/** The scope a launchpad Composer uses, from the props ThreadView passes it. */
export function launchpadComposerScope(
  launchpad: Pick<NavigationLaunchpadDraft, "directoryKey" | "federationTarget">,
  composerScopeKey: string | undefined,
): string {
  return composerScopeKey ?? buildLaunchpadComposerScopeKey(
    launchpad.directoryKey,
    launchpad.federationTarget ?? readRendererFederationTarget(),
  );
}

/** The scope a thread Composer uses for this thread. */
export function threadComposerScope(
  thread: Pick<NavigationThreadSummary, "id" | "source" | "federation">,
): string {
  return buildThreadComposerScopeKey(
    thread.source,
    thread.id,
    thread.federation?.ref.target
      ?? readRendererFederationTarget()
      ?? { scope: "local" },
  );
}

/**
 * Returns `current` unchanged when nothing moved, so a caller storing this
 * in state settles after one update.
 */
export function nextComposerSlotLineage(
  current: ComposerSlotLineage,
  view: { launchpadScope?: string; threadScope?: string },
  store: ComposerDraftStore | undefined,
): ComposerSlotLineage {
  if (view.launchpadScope) {
    return current.launchpadScope === view.launchpadScope
      ? current
      : { swapped: current.swapped, launchpadScope: view.launchpadScope };
  }
  if (!current.launchpadScope) {
    return current.adoptedThreadScope && current.adoptedThreadScope !== view.threadScope
      ? { swapped: current.swapped }
      : current;
  }
  // The first view after a launchpad decides. The handoff records where the
  // launchpad's draft went, and only the thread it went to adopts the
  // launchpad's composer.
  const adopted = view.threadScope !== undefined
    && store !== undefined
    && resolveLaunchpadComposerScope(store, current.launchpadScope)
      === view.threadScope;
  return adopted
    ? { swapped: !current.swapped, adoptedThreadScope: view.threadScope }
    : { swapped: current.swapped };
}

export function composerSlotKey(
  lineage: ComposerSlotLineage,
  view: { launchpadScope?: string },
): string {
  const [launchpadKey, threadKey] = lineage.swapped
    ? [COMPOSER_SLOT_KEYS[1], COMPOSER_SLOT_KEYS[0]]
    : COMPOSER_SLOT_KEYS;
  return view.launchpadScope ? launchpadKey : threadKey;
}
