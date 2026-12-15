import { AlertCircleIcon } from "../icons";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import { isDaybreak, isRetiredDaybreakAlias, modelCyberPrograms, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";

export function DaybreakIcon({ size = 13 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <path d="M2 17h20M6 21h12M6 17a6 6 0 0 1 12 0M12 3v4M3 7l3 3M21 7l-3 3M1 13h2M21 13h2" />
    </svg>
  );
}

export function cyberLabel(program: CyberAccessProgram): string {
  return program === "standard" ? "Standard" : program === "daybreakBlue" ? "Daybreak Blue" : "Daybreak Red";
}

export function DaybreakIndicator({ program, compact, model, models }: {
  program?: CyberAccessProgram;
  compact?: boolean;
  model?: string;
  models?: readonly BackendModelOption[];
}) {
  const alias = isRetiredDaybreakAlias(model);
  if (!alias && !isDaybreak(program)) return null;
  const unavailable = models && program && !modelCyberPrograms(models.find((candidate) => candidate.id === model)).includes(program);
  const warning = alias || unavailable;
  const label = alias ? "Replace Daybreak alias"
    : unavailable ? "Daybreak unavailable" : cyberLabel(program!);
  return (
    <span
      aria-label={warning ? label : label + " on"}
      role="img"
      className={compact ? "thread-row__access" : "thread-header__access"}
      data-program={warning ? "warning" : program}
    >
      {warning ? <AlertCircleIcon size={13} /> : <DaybreakIcon />}
      {!compact && label}
    </span>
  );
}
