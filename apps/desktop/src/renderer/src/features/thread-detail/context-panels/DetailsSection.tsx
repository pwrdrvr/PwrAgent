import { useId, type ReactNode } from "react";

/** One titled section of Details › Thread, with an optional header action. */
export function DetailsSection(props: { title: string; action?: ReactNode; children: ReactNode }) {
  const headingId = useId();
  return (
    <section className="context-panel__section details-section" aria-labelledby={headingId}>
      <div className="details-section__header">
        <h3 id={headingId} className="details-section__heading">{props.title}</h3>
        {props.action}
      </div>
      {props.children}
    </section>
  );
}
