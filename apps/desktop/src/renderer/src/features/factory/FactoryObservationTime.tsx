import { useEffect, useState } from "react";

const MINUTE_MS = 60_000;
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "always", style: "short" });

export function FactoryObservationTime({ label, value }: { label: string; value: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  const date = new Date(value);
  const minutes = Math.floor(Math.max(0, now - value) / MINUTE_MS);
  const age = minutes === 0 ? "just now" : minutes < 60 ? relative.format(-minutes, "minute")
    : minutes < 1_440 ? relative.format(-Math.floor(minutes / 60), "hour") : relative.format(-Math.floor(minutes / 1_440), "day");
  return (
    <span className="factory-context">
      {label} <time dateTime={date.toISOString()} tabIndex={0} className="tooltip-target"
        data-tooltip={date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}>{age}</time>
    </span>
  );
}
