import { useState, type ReactNode } from "react";
import type { ReceiptStep } from "./receipt-links";

// Keep collapsed pages cheap. A single foreach step can have 256 separate
// tasks, prompt selections and routing traces.
export function ReceiptDisclosure({ summary, step, children, timeline }: {
  summary: ReactNode; step: ReceiptStep; children: ReactNode; timeline?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  return <details className={timeline ? "wf-step" : undefined} data-step={step.seq} onToggle={event => {
    if (event.target === event.currentTarget) setExpanded(event.currentTarget.open);
  }}>
    <summary>{summary}</summary>
    {expanded && children}
  </details>;
}
