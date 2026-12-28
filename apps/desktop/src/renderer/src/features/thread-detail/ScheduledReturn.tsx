import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { ClockIcon } from "../../icons";
import { useNowWhileActive } from "./context-panels/RailCardTiming";

type Schedule = NonNullable<NavigationThreadSummary["scheduledReturn"]>;

export function ScheduledReturn({ schedule }: { schedule: Schedule }) {
  const now = useNowWhileActive(schedule.at !== undefined);
  const remaining = schedule.at === undefined ? undefined : schedule.at - now;
  const label = remaining === undefined ? "Check-in scheduled"
    : remaining <= 0 ? "Check-in due"
      : remaining < 60_000 ? "Coming back in under a minute"
        : `Coming back in about ${Math.ceil(remaining / 60_000)} min`;
  return (
    <>
      <ClockIcon size={14} />
      <span>{label}{schedule.at !== undefined
        ? ` · ${new Date(schedule.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`
        : ""}</span>
    </>
  );
}
