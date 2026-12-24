import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { effortStopAtPointer, steppedStopForKey } from "./model-settings-picker-model";

/** One stop on a stepped level bar. */
export type SteppedLevelStop = {
  /** Unique among the stops; also the `data-<dataAttribute>` value. */
  key: string;
  /** The tick label under the stop. */
  tick: string;
  /** Drawn but never chosen; `reason` says why on hover and focus. */
  disabled?: boolean;
  reason?: string;
};

/**
 * The stepped bar behind the model pill's Effort and the composer's Access
 * level: one `role="slider"` track of equal segments, filled up to the shown
 * stop, with tick labels under it. Click or drag (with pointer capture) and
 * the arrow keys, Page keys, Home and End choose a stop; a disabled stop is
 * drawn but skipped, and its tick is a focusable button that carries the
 * reason, so the reason is reachable from the keyboard too.
 */
export function SteppedLevelBar(props: {
  ariaLabel: string;
  /** The setting this bar edits, even when two settings offer identical stops. */
  scope?: string;
  /** The id of text that describes the chosen stop. */
  ariaDescribedBy?: string;
  stops: readonly SteppedLevelStop[];
  /** The chosen stop, or -1 when the value is not a stop. */
  value: number;
  /** Draw this stop as chosen instead, such as one awaiting confirmation. */
  shown?: number;
  valueText: string;
  disabled?: boolean;
  /** Lays out the bar in its host, such as `model-settings__effort-bar`. */
  className?: string;
  /** Names the per-stop data attribute, such as `effort` for `data-effort`. */
  dataAttribute: string;
  /** Fills the chosen segments with the accent's warning weight. */
  hot?: boolean;
  /** Include labels in the slider hit area. Access keeps its help buttons outside. */
  ticksOnTrack?: boolean;
  /** Whether stop `index` gets a tick label. Every stop by default. */
  labelled?: (index: number, shown: number) => boolean;
  onCommit: (index: number) => void;
  /** The stop under a drag, or undefined when the drag ends. */
  onPreviewChange?: (index: number | undefined) => void;
}) {
  const { stops, value, disabled } = props;
  const count = stops.length;
  const enabled = stops.map((stop) => !stop.disabled);
  const [preview, setPreviewState] = useState<number>();
  const [hover, setHover] = useState<number>();
  const drag = useRef<{
    pointerId: number;
    stop: number | undefined;
    stops: readonly SteppedLevelStop[];
    scope: string | undefined;
    base: number;
    value: number;
  }>(undefined);
  const trackRef = useRef<HTMLDivElement>(null);
  // Where the bar stands: a stop shown in place of the value (one awaiting
  // confirmation) is where keys step from and what a press measures against,
  // so choosing the committed stop again reaches the host and backs out.
  const base = props.shown ?? value;
  const shown = preview ?? base;
  const setDrag = (nextDrag: typeof drag.current): void => {
    drag.current = nextDrag;
    const next = nextDrag?.stop;
    setPreviewState(next);
    props.onPreviewChange?.(next);
  };
  const cancelDrag = (event: ReactPointerEvent<HTMLElement>): void => {
    if (drag.current?.pointerId === event.pointerId) setDrag(undefined);
  };

  // A catalog or owner update can land between press and release. Never
  // reinterpret an index on a new scale or overwrite a newer selection.
  // Hosts rebuild equivalent stops even when just rendering the preview.
  useLayoutEffect(() => {
    const held = drag.current;
    if (!held) return;
    const changed = disabled
      || held.scope !== props.scope
      || held.base !== base
      || held.value !== value
      || held.stops.length !== count
      || held.stops.some((stop, i) => stop.key !== stops[i]!.key || Boolean(stop.disabled) !== Boolean(stops[i]!.disabled));
    if (changed) setDrag(undefined);
  });

  // The segment under the pointer when the event names one; while the track
  // holds pointer capture every event targets the track, so the position
  // along it decides.
  const stopAt = (event: ReactPointerEvent<HTMLElement>): number => {
    const segment = (event.target as HTMLElement).closest<HTMLElement>("[data-stepped-stop]");
    if (segment?.dataset.steppedStop !== undefined) {
      return Number(segment.dataset.steppedStop);
    }
    const rect = trackRef.current?.getBoundingClientRect();
    return effortStopAtPointer(event.clientX, rect?.left ?? 0, rect?.width ?? 0, count);
  };
  const usable = (stop: number | undefined): stop is number =>
    stop !== undefined && stop >= 0 && stop < count && enabled[stop] === true;
  const commit = (stop: number | undefined): void => {
    if (!usable(stop) || stop === base) return;
    props.onCommit(stop);
  };
  const columns = { gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` };

  const ticks = (
    <div className="stepped-bar__ticks" style={columns}>
      {stops.map((stop, index) => {
        const text = props.labelled && !props.labelled(index, shown) ? "" : stop.tick;
        if (stop.disabled && stop.reason) {
          return (
            <button
              aria-description={stop.reason}
              aria-disabled="true"
              aria-label={`${stop.tick}, unavailable`}
              className="stepped-bar__tick stepped-bar__tick--disabled tooltip-target"
              data-tooltip={stop.reason}
              key={stop.key}
              type="button"
            >
              {text}
            </button>
          );
        }
        return (
          <span
            aria-hidden="true"
            data-stepped-stop={props.ticksOnTrack ? index : undefined}
            className={[
              "stepped-bar__tick",
              index === shown ? "is-on" : "",
              stop.disabled ? "stepped-bar__tick--disabled" : "",
            ].filter(Boolean).join(" ")}
            key={stop.key}
          >
            {text}
          </span>
        );
      })}
    </div>
  );

  return (
    <div className={["stepped-bar", props.className].filter(Boolean).join(" ")}>
      <div
        aria-describedby={props.ariaDescribedBy}
        aria-disabled={disabled || undefined}
        aria-label={props.ariaLabel}
        aria-valuemax={count - 1}
        aria-valuemin={0}
        aria-valuenow={value >= 0 ? value : undefined}
        aria-valuetext={props.valueText}
        className={[
          "stepped-bar__track",
          props.ticksOnTrack ? "stepped-bar__track--with-ticks" : "",
          value < 0 && preview === undefined && props.shown === undefined ? "is-unset" : "",
          props.hot ? "is-hot" : "",
        ].filter(Boolean).join(" ")}
        ref={trackRef}
        role="slider"
        style={columns}
        tabIndex={disabled ? -1 : 0}
        onKeyDown={(event) => {
          if (disabled) return;
          const next = steppedStopForKey(event.key, base, enabled);
          if (next === undefined) return;
          event.preventDefault();
          event.stopPropagation();
          // A key takes over even if the owner has not echoed its selection
          // by the time the older pointer is released.
          if (drag.current) setDrag(undefined);
          commit(next);
        }}
        onLostPointerCapture={cancelDrag}
        onPointerCancel={cancelDrag}
        onPointerDown={(event) => {
          if (disabled || event.button !== 0 || drag.current) return;
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus({ preventScroll: true });
          event.currentTarget.setPointerCapture?.(event.pointerId);
          const stop = stopAt(event);
          // A press on a disabled stop starts the drag where the value is.
          setDrag({
            pointerId: event.pointerId,
            stop: usable(stop) ? stop : base >= 0 ? base : undefined,
            stops, scope: props.scope, base, value,
          });
        }}
        onPointerLeave={() => setHover(undefined)}
        onPointerMove={(event) => {
          const held = drag.current;
          if (disabled || (held && held.pointerId !== event.pointerId)) return;
          const stop = stopAt(event);
          if (held) {
            // Passing over a disabled stop holds the last stop that can be
            // chosen, so the bar never shows a level it would not commit.
            if (usable(stop) && stop !== held.stop) setDrag({ ...held, stop });
          } else {
            setHover(usable(stop) ? stop : undefined);
          }
        }}
        onPointerUp={(event) => {
          const held = drag.current;
          if (!held || held.pointerId !== event.pointerId) return;
          // Only a press or drag changes the preview. A remote release can
          // carry a fallback position, and the track can move under capture.
          // Read the last move even if React has not rendered it yet.
          setDrag(undefined);
          event.currentTarget.releasePointerCapture?.(event.pointerId);
          if (!disabled) commit(held.stop);
        }}
      >
        {stops.map((stop, index) => (
          <i
            className={[
              "stepped-bar__stop",
              index <= shown ? "is-on" : "",
              preview === undefined && hover !== undefined && index > shown && index <= hover
                ? "is-hover"
                : "",
              stop.disabled ? "is-disabled" : "",
              stop.disabled && stop.reason ? "tooltip-target" : "",
            ].filter(Boolean).join(" ")}
            data-stepped-stop={index}
            data-tooltip={stop.disabled ? stop.reason : undefined}
            key={stop.key}
            {...{ [`data-${props.dataAttribute}`]: stop.key }}
          />
        ))}
        {props.ticksOnTrack ? ticks : null}
      </div>
      {props.ticksOnTrack ? null : ticks}
    </div>
  );
}
