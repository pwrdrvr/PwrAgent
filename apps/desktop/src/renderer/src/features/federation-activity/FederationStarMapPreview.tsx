import type { FederationActivitySeries } from "@pwragent/shared/contracts/federation";
import { useEffect, useRef, type CSSProperties, type FocusEvent, type MouseEvent } from "react";
import { AllMachinesIcon, CelestialIcon } from "../../icons";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import { InstanceGlyph } from "../federation/InstanceGlyph";
import {
  federationChipFaceLabel,
  federationChipName,
  federationChipRoute,
  federationChipTooltip,
  FederationRouteBadge,
  type FederationInstanceChipModel,
} from "./FederationInstanceChips";
import { federationTransportTone } from "./federation-transport";

/** Most bodies the sky draws; past this the last one says how many it stands for. */
const MAX_BODIES = 8;
/** The orbit's centre (px from the top) and radii (% across, px down). */
const ORBIT_TOP = 66;
const ORBIT_RX = 18;
const ORBIT_RY = 50;
/** Degrees between neighbours on one side, and the widest a side may fan. */
const SIDE_STEP = 36;
const SIDE_SPAN = 108;

/**
 * Where a body sits on the orbit. Bodies split between the right and left
 * flanks, never the top or bottom, so every label can run outward from its
 * planet without crossing the sun, the caption or another label. A flank of
 * four fans over 108 degrees, which keeps rows 25px apart: outside each
 * other's 24px target-size circle.
 */
export function federationSkyPlace(index: number, count: number): { x: number; y: number; side: "left" | "right" } {
  const right = Math.ceil(count / 2);
  const side = index < right ? "right" : "left";
  const onSide = side === "right" ? right : count - right;
  const position = side === "right" ? index : index - right;
  const step = onSide > 1 ? Math.min(SIDE_STEP, SIDE_SPAN / (onSide - 1)) : 0;
  const degrees = (position - (onSide - 1) / 2) * step;
  // The left flank runs bottom to top, so the order reads clockwise.
  const angle = ((side === "right" ? degrees : 180 - degrees) * Math.PI) / 180;
  return {
    x: Math.round((50 + ORBIT_RX * Math.cos(angle)) * 100) / 100,
    y: Math.round(ORBIT_TOP + ORBIT_RY * Math.sin(angle)),
    side,
  };
}

/**
 * A static picture of the Star Map that is also the popover's list of who is
 * online: this instance as the sun, every connected instance as a planet on
 * its orbit that opens the Star Map there. Offline instances are left out,
 * as they are from the Profiles menu; the caption counts them and the Star
 * Map itself shows them. It is a doorway, not a render of the map: the real
 * layout needs the thread feed, which the popover does not load. No motion.
 *
 * While this window does not serve Federation (it is off, or another window
 * holds the lease) nobody reads as online, but that says nothing about the
 * other machines: the sky says it is not connected and counts them as known.
 *
 * A body this instance reaches directly hangs on a solid line from the sun,
 * a relayed one on a dashed line. The route itself would crowd a body's label,
 * so it is in the body's name and tooltip, and on the machine chips below.
 * Those list who is online; one last chip counts and names everyone else.
 */
export function FederationStarMapPreview(props: {
  chips: FederationInstanceChipModel[];
  /** False while this window does not serve Federation; every chip then reads offline. */
  serving?: boolean;
  /** Per-peer physical series, for each body's minute of traffic. */
  peerSeries?: Array<{ peerId: string; series: FederationActivitySeries }>;
  /** Local machine short label for the machine chip strip. */
  localLabel?: string;
  onOpen: () => void;
  onOpenAllMachines?: () => void;
  onOpenInstance: (instanceId: string) => void;
}) {
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });
  const online = props.chips.filter((chip) => chip.online);
  const serving = props.serving ?? true;
  const offline = props.chips.length - online.length;
  const awayWord = serving ? "offline" : "known";
  const totalMachines = props.chips.length + 1;
  const onlineMachines = (serving ? online.length : 0) + 1;
  const canOpenAllMachines = Boolean(props.onOpenAllMachines && serving && online.length > 0);
  const bodies = online.length > MAX_BODIES ? online.slice(0, MAX_BODIES - 1) : online;
  const hidden = online.slice(bodies.length);
  const count = bodies.length + (hidden.length ? 1 : 0);
  const places = Array.from({ length: count }, (_, index) => federationSkyPlace(index, count));
  const direct = (index: number) => {
    const transport = bodies[index]?.transport;
    return Boolean(transport && federationTransportTone(transport) !== "relay");
  };
  const away = props.chips.filter((chip) => !chip.online);
  const minuteOf = (chip: FederationInstanceChipModel) =>
    props.peerSeries?.find((peer) => peer.peerId === chip.instanceId)?.series.windows["1m"];
  const placeStyle = (index: number): CSSProperties => ({ left: `${places[index].x}%`, top: `${places[index].y}px` });
  // The popover polls while a tooltip is open, and a link can change carrier
  // under it. `texts` is what each trigger says now; `shown` is what one showed.
  const texts = new Map<string, string>();
  const shown = useRef<{ key: string; text: string } | undefined>(undefined);
  const { update, visible } = tooltip;
  useEffect(() => {
    const text = shown.current && texts.get(shown.current.key);
    if (!visible || !shown.current || text === undefined || text === shown.current.text) return;
    shown.current.text = text;
    update(text);
  });
  const show = (key: string, text: string) => {
    texts.set(key, text);
    return (event: MouseEvent<HTMLElement> | FocusEvent<HTMLElement>) => {
      shown.current = { key, text };
      tooltip.show(event.currentTarget, text);
    };
  };
  const describe = (key: string, text: string) => ({
    "aria-describedby": tooltip.visible ? tooltip.tooltipId : undefined,
    onMouseEnter: show(key, text),
    onFocus: show(key, text),
    onMouseLeave: tooltip.hide,
    onBlur: tooltip.hide,
  });
  const hasFooter = props.chips.length > 0 || Boolean(props.onOpenAllMachines);
  // The tooltip renders beside the group, not in it: a portal's events
  // bubble through the React tree, and the group opens the map on a click.
  return <>
    <div className="federation-sky-card">
      <div role="group" aria-label="Star Map" className="federation-sky"
        onClick={(event) => {
          // Empty sky opens the map for a pointer. The keyboard has the button.
          if (!(event.target as Element).closest("button")) props.onOpen();
        }}>
        <svg aria-hidden="true" className="federation-sky__links">
          {places.map((place, index) => <line key={index}
            className={direct(index) ? "federation-sky__link federation-sky__link--direct" : "federation-sky__link"} x1="50%" y1={ORBIT_TOP} x2={`${place.x}%`} y2={place.y} />)}
        </svg>
        <span aria-hidden="true" className="federation-sky__orbit federation-sky__orbit--inner" />
        <span aria-hidden="true" className="federation-sky__orbit federation-sky__orbit--outer" />
        <span aria-hidden="true" className="federation-sky__sun" />
        {bodies.map((chip, index) => {
          return <button type="button" key={chip.instanceId}
            className={`federation-sky__body federation-sky__body--${places[index].side}`}
            style={placeStyle(index)}
            aria-label={`Open ${federationChipName(chip)} on the Star Map`}
            {...describe(`body:${chip.instanceId}`, federationChipTooltip(chip, minuteOf(chip), "Click to open on the Star Map"))}
            onClick={() => { tooltip.hide(); props.onOpenInstance(chip.instanceId); }}>
            <span aria-hidden="true" className="federation-sky__planet">
              {chip.icon ? <CelestialIcon icon={chip.icon} size={10} /> : <InstanceGlyph instanceId={chip.instanceId} size={10} />}
            </span>
            <span className="federation-sky__name">
              <span className="federation-sky__host">{chip.host}</span>{" "}
              {chip.profileName ? <><span className="federation-sky__profile">{chip.profileName}</span>{" "}</> : null}
            </span>
          </button>;
        })}
        {hidden.length ? <button type="button"
          className={`federation-sky__body federation-sky__body--more federation-sky__body--${places[bodies.length].side}`}
          style={placeStyle(bodies.length)}
          aria-label={`${hidden.length} more instances; open the Star Map`}
          {...describe("hidden", hidden.map((chip) => chip.label).join("\n"))}
          onClick={() => { tooltip.hide(); props.onOpen(); }}>
          <span aria-hidden="true" className="federation-sky__planet" />
          <span className="federation-sky__name">+{hidden.length} more</span>
        </button> : null}
        {online.length ? null : <span className="federation-sky__alone">
          {!serving ? "Not connected" : props.chips.length ? "No other instances online" : "No other instances yet"}</span>}
        <span className="federation-sky__caption">
          <span className="federation-sky__label">
            <strong>{totalMachines} {totalMachines === 1 ? "machine" : "machines"}</strong>
            {` · ${onlineMachines} online`}
            {offline ? ` · ${offline} ${awayWord}` : null}
          </span>
          {/* Not "Open Star Map": that is the header trigger's name, and a
              spoken or substring match on it must not land here instead. */}
          <button type="button" className="federation-sky__cta" onClick={props.onOpen}>
            Open the Star Map <span aria-hidden="true">↗</span>
          </button>
        </span>
      </div>
      {hasFooter ? (
        <div className="federation-sky__footer">
          {props.chips.length > 0 ? (
            <div className="federation-sky__chips" role="group" aria-label="Machines">
              {props.localLabel ? (
                <span className="federation-sky__chip is-online">
                  {props.localLabel}
                </span>
              ) : null}
              {bodies.map((chip) => {
                const route = federationChipRoute(chip);
                // The body above has the same tooltip for the keyboard.
                return <span key={chip.instanceId} className="federation-sky__chip is-online"
                  onMouseEnter={show(`chip:${chip.instanceId}`, federationChipTooltip(chip, minuteOf(chip)))}
                  onMouseLeave={tooltip.hide}>
                  <span aria-hidden="true" className="federation-sky__chip-icon">
                    {chip.icon ? <CelestialIcon icon={chip.icon} size={10} /> : <InstanceGlyph instanceId={chip.instanceId} size={10} />}
                  </span>
                  <span className="federation-sky__chip-label">{federationChipFaceLabel(chip)}</span>
                  {chip.transport ? <FederationRouteBadge transport={chip.transport} label={route} /> : null}
                </span>;
              })}
              {hidden.length ? <span className="federation-sky__chip is-online">+{hidden.length} online</span> : null}
              {away.length ? (
                <button type="button" className="federation-sky__chip is-offline"
                  aria-label={`+${away.length} ${awayWord}; open the Star Map`}
                  {...describe("away", away.map(federationChipFaceLabel).join("\n"))}
                  onClick={() => { tooltip.hide(); props.onOpen(); }}>
                  +{away.length} {awayWord}
                </button>
              ) : null}
            </div>
          ) : null}
          {props.onOpenAllMachines ? (
            <button
              type="button"
              className="federation-sky__cta federation-sky__cta--primary"
              disabled={!canOpenAllMachines}
              title={canOpenAllMachines ? "Open consolidated All Machines window (⇧⌘M)" : "No machines connected"}
              onClick={props.onOpenAllMachines}
            >
              <AllMachinesIcon size={12} />
              <span>Open All Machines</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
    {tooltip.tooltipNode}
  </>;
}
