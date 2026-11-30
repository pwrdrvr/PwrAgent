import { createContext, useContext, useMemo, useRef, type ReactNode } from "react";
import {
  DEFAULT_EFFECTIVE_AUTO_COMPACTION_RULES,
  effectiveAutoCompactionRules,
  sameAutoCompactionRules,
  type DesktopAutoCompactionRule,
  type EffectiveAutoCompactionRule,
} from "@pwragent/shared/auto-compaction";
import {
  DESKTOP_CONTEXT_MOON_STYLE_DEFAULT,
  type DesktopContextMoonStyle,
} from "@pwragent/shared/contracts/settings";

type ContextMoonPreferences = {
  style: DesktopContextMoonStyle;
  /** Saved auto-compaction rules; the moon measures against their budget. */
  autoCompactionRules: readonly DesktopAutoCompactionRule[];
  /** Pre-normalized rules so live token updates avoid per-event normalization. */
  effectiveAutoCompactionRules: readonly EffectiveAutoCompactionRule[];
};

const NO_RULES: readonly DesktopAutoCompactionRule[] = [];

/** Settings → Appearance → Context moon. Waxes to full where no provider is
 *  mounted. */
const ContextMoonPreferencesContext = createContext<ContextMoonPreferences>({
  style: DESKTOP_CONTEXT_MOON_STYLE_DEFAULT,
  autoCompactionRules: NO_RULES,
  effectiveAutoCompactionRules: DEFAULT_EFFECTIVE_AUTO_COMPACTION_RULES,
});

export function ContextMoonPreferencesProvider(props: {
  children: ReactNode;
  style: DesktopContextMoonStyle;
  autoCompactionRules?: readonly DesktopAutoCompactionRule[];
}) {
  const incomingRules = props.autoCompactionRules && props.autoCompactionRules.length > 0
    ? props.autoCompactionRules
    : NO_RULES;
  // Keep the previous array reference across structurally identical settings
  // refreshes so unrelated settings writes do not invalidate consumers or
  // re-normalize auto-compaction rules.
  const stableRulesRef = useRef<readonly DesktopAutoCompactionRule[]>(incomingRules);
  if (!sameAutoCompactionRules(stableRulesRef.current, incomingRules)) {
    stableRulesRef.current = incomingRules;
  }
  const stableRules = stableRulesRef.current;
  const effectiveRules = useMemo(
    () => stableRules.length > 0
      ? effectiveAutoCompactionRules(stableRules)
      : DEFAULT_EFFECTIVE_AUTO_COMPACTION_RULES,
    [stableRules],
  );
  const value = useMemo(
    () => ({
      style: props.style,
      autoCompactionRules: stableRules,
      effectiveAutoCompactionRules: effectiveRules,
    }),
    [effectiveRules, props.style, stableRules],
  );
  return (
    <ContextMoonPreferencesContext.Provider value={value}>
      {props.children}
    </ContextMoonPreferencesContext.Provider>
  );
}

export function useContextMoonStyle(): DesktopContextMoonStyle {
  return useContext(ContextMoonPreferencesContext).style;
}

export function useAutoCompactionRules(): readonly DesktopAutoCompactionRule[] {
  return useContext(ContextMoonPreferencesContext).autoCompactionRules;
}

export function useEffectiveAutoCompactionRules(): readonly EffectiveAutoCompactionRule[] {
  return useContext(ContextMoonPreferencesContext).effectiveAutoCompactionRules;
}
