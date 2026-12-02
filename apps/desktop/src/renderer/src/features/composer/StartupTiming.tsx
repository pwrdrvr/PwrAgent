import { useEffect, useState } from "react";
import { formatRunningDurationMs } from "../../lib/format-duration";

export function StartupTiming(props: { submittedAt: number; startedAt?: number; compact?: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const submitted = new Date(props.submittedAt);
  const started = props.startedAt === undefined ? undefined : new Date(props.startedAt);
  const elapsed = formatRunningDurationMs(Math.max(0, now - props.submittedAt));
  const title = `Submitted ${submitted.toISOString()}${started ? ` · Owner started ${started.toISOString()}` : " · Waiting for owner"}`;
  if (props.compact) {
    return <span className="tooltip-target" data-tooltip={title}>{`Starting · ${elapsed}`}</span>;
  }
  // The ticking clock has a line of its own, so it never moves where the
  // times above it wrap. Each time segment wraps whole while it fits, and a
  // time never splits from its AM/PM.
  return <span className="startup-timing tooltip-target" data-tooltip={title}>
    <span className="startup-timing__times">
      <span className="startup-timing__segment">
        Submitted <time dateTime={submitted.toISOString()}>{submitted.toLocaleTimeString()}</time>
      </span>
      <span className="startup-timing__segment">
        {started
          ? <>· Owner started <time dateTime={started.toISOString()}>{started.toLocaleTimeString()}</time></>
          : "· Waiting for owner"}
      </span>
    </span>
    <span className="startup-timing__elapsed">{`${elapsed} elapsed`}</span>
  </span>;
}
