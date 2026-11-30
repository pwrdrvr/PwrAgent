import { FACTORY_STAGES, STAGE_STATE, type FactoryTrack } from "./factory-board";

/** Triage › Spec › Build › Verify › Review › Land, each marked by its own observation. */
export function FactoryTrackView({ track, compact = false }: { track: FactoryTrack; compact?: boolean }) {
  return (
    <span className={compact ? "factory-track factory-track--compact" : "factory-track"}>
      {FACTORY_STAGES.map((stage) => (
        <span key={stage} className="factory-stage" data-state={track[stage]} title={`${stage}: ${STAGE_STATE[track[stage]]}`}>
          {compact ? (
            <span className="factory-sr">{stage} {STAGE_STATE[track[stage]]}, </span>
          ) : (
            <>
              <span aria-hidden="true" className="factory-stage-mark">{MARKS[track[stage]]}</span>
              {stage}{" "}
              <span className="factory-sr">{STAGE_STATE[track[stage]]}, </span>
            </>
          )}
        </span>
      ))}
    </span>
  );
}

const MARKS: Record<FactoryTrack[keyof FactoryTrack], string> = {
  done: "✓", active: "", blocked: "!", waiting: "",
};
