import { FACTORY_STAGES, STAGE_STATE, type FactoryTrack } from "./factory-board";

/** Triage › Spec › Build › Verify › Review › Land, each marked by its own observation. */
export function FactoryTrackView({ track }: { track: FactoryTrack }) {
  return (
    <span className="factory-track">
      {FACTORY_STAGES.map((stage) => (
        <span key={stage} className="factory-stage" data-state={track[stage]}>
          <span aria-hidden="true" className="factory-stage-mark">{MARKS[track[stage]]}</span>
          {stage}{" "}
          <span className="factory-sr">{STAGE_STATE[track[stage]]}, </span>
        </span>
      ))}
    </span>
  );
}

const MARKS: Record<FactoryTrack[keyof FactoryTrack], string> = {
  done: "✓", active: "", blocked: "!", waiting: "",
};
