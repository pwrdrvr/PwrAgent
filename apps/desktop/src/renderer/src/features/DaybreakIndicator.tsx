import { createContext, useContext } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import { cyberProgramLabel, cyberProgramStanding, isDaybreak, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";

export function DaybreakIcon({ size = 13 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <path d="M2 17h20M6 21h12M6 17a6 6 0 0 1 12 0M12 3v4M3 7l3 3M21 7l-3 3M1 13h2M21 13h2" />
    </svg>
  );
}

export const cyberLabel = cyberProgramLabel;

// Sidebar rows can belong to different owners in the same window.
export const SidebarModelCatalog = createContext<((thread: NavigationThreadSummary) =>
  readonly BackendModelOption[] | undefined) | undefined>(undefined);

export function SidebarAccessMark({ thread }: { thread: NavigationThreadSummary }) {
  const models = useContext(SidebarModelCatalog)?.(thread);
  return <DaybreakIndicator compact model={thread.model} program={thread.cyberAccessProgram} models={models} />;
}

// Owner catalog snapshots are immutable and shared across rows. Index IDs
// once per snapshot, preserving the first match and checking eligibility live.
const catalogIndexes = new WeakMap<readonly BackendModelOption[], Map<string, BackendModelOption>>();

function indicatorModel(models?: readonly BackendModelOption[], id?: string) {
  if (!models || !id) return undefined;
  let index = catalogIndexes.get(models);
  if (!index) {
    index = new Map<string, BackendModelOption>();
    for (const option of models) {
      const key = option.id;
      if (!index.has(key)) index.set(key, option);
    }
    catalogIndexes.set(models, index);
  }
  return index.get(id);
}

export function DaybreakIndicator({ program, compact, model, models }: {
  program?: CyberAccessProgram;
  compact?: boolean;
  model?: string;
  models?: readonly BackendModelOption[];
}) {
  // The thread keeps requesting its saved program while the catalog has no
  // answer, so hiding the mark then would read as Daybreak having been lost.
  if (!isDaybreak(program) || !models
    || cyberProgramStanding(program, indicatorModel(models, model)) === "denied") {
    return null;
  }
  const label = cyberLabel(program);
  return (
    <span
      aria-label={label + " on"}
      role="img"
      className={compact ? "thread-row__access" : "thread-header__access"}
      data-program={program}
    >
      <DaybreakIcon />
      {!compact && label}
    </span>
  );
}
