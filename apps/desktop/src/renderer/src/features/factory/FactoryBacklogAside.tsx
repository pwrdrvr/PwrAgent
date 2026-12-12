import { useId, useState, type ReactNode } from "react";
import type { FactoryConnectTracker } from "@pwragent/shared/factory-settings-return";
import {
  FACTORY_TRACKER_KINDS,
  type FactoryDeliveryLoopCommand,
  type FactoryDeliveryLoopSnapshot,
  type FactoryDeliveryLoopTrackerAvailability,
  type FactoryTrackerKind,
} from "@pwragent/shared/factory-delivery-loop";
import { GitHubIcon, LightningIcon, PlanIcon, TodoIcon } from "../../icons";
import { FactoryDeliveryLoopSafeguards } from "./FactoryDeliveryLoopSafeguards";
import { FactorySlideover } from "./FactorySlideover";
import { FactoryConfluencePrdRow, FactoryTrackerRow } from "./FactoryTrackerRows";
import { isAtlassianConfigured } from "./FactoryAtlassianScope";
import type { FactoryDeliveryLoopCommandOutcome } from "./useFactoryDeliveryLoops";

type DeliveryLoopCommandRunner = (
  command: FactoryDeliveryLoopCommand,
) => Promise<FactoryDeliveryLoopCommandOutcome | boolean | void>;

export const FACTORY_TRACKER_NAMES: Readonly<Record<FactoryTrackerKind, string>> = {
  local: "To-dos",
  github: "GitHub Issues",
  linear: "Linear",
  atlassian: "Jira",
};

/** Linear first, then Jira and its PRD, GitHub, and local To-dos last. */
const TRACKER_ORDER: readonly FactoryTrackerKind[] = ["linear", "atlassian", "github", "local"];

function trackerIcon(kind: FactoryTrackerKind): ReactNode {
  if (kind === "local") return <TodoIcon size={14} />;
  if (kind === "linear") return <LightningIcon size={14} />;
  if (kind === "atlassian") return <PlanIcon size={14} />;
  return <GitHubIcon size={14} />;
}

function connectTrackerFor(kind: FactoryTrackerKind): FactoryConnectTracker | undefined {
  return kind === "linear" || kind === "github" || kind === "atlassian" ? kind : undefined;
}

/** The safeguards in one line, e.g. "Pre-flight on · WIP 2 · 3 attempts per issue". */
export function describeFactorySafeguards(snapshot: FactoryDeliveryLoopSnapshot, wipCap: number): string {
  const attempts = snapshot.config.caps.totalAttempts;
  return [
    `Pre-flight ${snapshot.config.preflightEnabled ? "on" : "off"}`,
    `WIP ${wipCap}`,
    `${attempts} ${attempts === 1 ? "attempt" : "attempts"} per issue`,
  ].join(" · ");
}

/**
 * The Backlog's safeguards: one summary line. Edit opens the full controls in
 * a slideover, so they never push the intake list down.
 */
export function FactorySafeguardsSummary(props: {
  snapshot: FactoryDeliveryLoopSnapshot;
  wipCap: number;
  busy: boolean;
  onCommand?: DeliveryLoopCommandRunner;
}) {
  const [open, setOpen] = useState(false);
  const headingId = useId();
  const titleId = useId();
  return (
    <section className="factory-aside-card" aria-labelledby={headingId} data-testid="factory-safeguards-summary">
      <div className="factory-aside-card__head">
        <h2 id={headingId}>Delivery loop safeguards</h2>
      </div>
      <p className="factory-aside-card__line">{describeFactorySafeguards(props.snapshot, props.wipCap)}</p>
      <button
        type="button"
        className="button button--secondary factory-btn--sm"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        Edit safeguards
      </button>
      {open ? (
        <FactorySlideover
          title="Delivery loop safeguards"
          titleId={titleId}
          testId="factory-safeguards-slideover"
          onClose={() => setOpen(false)}
        >
          <FactoryDeliveryLoopSafeguards
            snapshot={props.snapshot}
            busy={props.busy}
            expanded
            onToggle={() => setOpen(false)}
            onCommand={props.onCommand}
            presentation="panel"
          />
        </FactorySlideover>
      ) : null}
    </section>
  );
}

/**
 * Every tracker in one card, each row the same shape: source, scope, last
 * sync, one action. A connected (or explicitly selected) source gets a Watch
 * switch; a source that is not connected gets Connect, which deep-links to the
 * Settings section that connects it.
 */
export function FactoryTrackersCard(props: {
  snapshot: FactoryDeliveryLoopSnapshot;
  availability: FactoryDeliveryLoopTrackerAvailability | undefined;
  selectedTrackers: readonly FactoryTrackerKind[];
  watchedTrackers: readonly FactoryTrackerKind[];
  disabled: boolean;
  scopeLabels: Partial<Record<FactoryTrackerKind, string>>;
  /** Each source's own read status; a source without one shows no sync time. */
  syncLabels: Partial<Record<FactoryTrackerKind, string>>;
  redMainOn: boolean;
  onToggleTracker: (kind: FactoryTrackerKind) => void;
  onToggleRedMain: () => void;
  onConnectTracker?: (tracker: FactoryConnectTracker) => void;
  linearDetail?: ReactNode;
  atlassianDetail?: ReactNode;
  footer?: ReactNode;
}) {
  const { snapshot, availability, selectedTrackers, watchedTrackers, disabled } = props;
  const headingId = useId();
  const atlassianConfigured = isAtlassianConfigured(snapshot);
  const rows = TRACKER_ORDER.filter((kind) => FACTORY_TRACKER_KINDS.includes(kind)
    // A machine without an Atlassian connection shows no Jira row at all.
    && (kind !== "atlassian" || atlassianConfigured));

  return (
    <section className="factory-aside-card" aria-labelledby={headingId} data-testid="factory-trackers">
      <div className="factory-aside-card__head">
        <h2 id={headingId}>Trackers</h2>
      </div>
      <ul className="factory-trackers">
        {rows.flatMap((kind) => {
          const name = FACTORY_TRACKER_NAMES[kind];
          const connected = Boolean(availability?.[kind]);
          // A disconnected tracker keeps a switch only while its config explicitly selects it, so it can be turned off.
          const switchable = kind === "local" || connected || Boolean(snapshot.config.enabledTrackers?.includes(kind));
          const on = kind === "linear" ? selectedTrackers.includes(kind) : watchedTrackers.includes(kind);
          const lastWatched = watchedTrackers.length === 1 && watchedTrackers.includes(kind);
          const connectAs = connectTrackerFor(kind);
          const action = switchable ? (
            <button
              type="button"
              className="factory-switch"
              role="switch"
              aria-checked={on}
              aria-label={`Watch ${name}`}
              disabled={disabled || lastWatched}
              title={lastWatched ? "The loop needs at least one source." : undefined}
              onClick={() => props.onToggleTracker(kind)}
            />
          ) : connectAs && props.onConnectTracker ? (
            <button
              type="button"
              className="button button--secondary factory-btn--sm"
              data-testid={`factory-connect-${connectAs}`}
              onClick={() => props.onConnectTracker?.(connectAs)}
            >
              Connect
              <span className="factory-sr"> {name}</span>
            </button>
          ) : undefined;
          const scope = !switchable
            ? "Not connected"
            : on
              ? props.scopeLabels[kind]
              : "Not watched";
          const detail = on
            ? kind === "github" ? (
              <span className="factory-tracker__sub">
                <button
                  type="button"
                  className="factory-switch"
                  role="switch"
                  aria-checked={props.redMainOn}
                  aria-label="Red main CI"
                  disabled={disabled}
                  title="Failed GitHub Actions runs on the default branch become fix work."
                  onClick={props.onToggleRedMain}
                />
                <span>Red main CI</span>
              </span>
            ) : kind === "linear" ? props.linearDetail
              : kind === "atlassian" ? props.atlassianDetail
                : undefined
            : undefined;
          const row = (
            <FactoryTrackerRow
              key={kind}
              source={kind}
              icon={trackerIcon(kind)}
              name={name}
              scope={scope}
              sync={on && switchable ? props.syncLabels[kind] : undefined}
              action={action}
            >
              {detail}
            </FactoryTrackerRow>
          );
          if (kind !== "atlassian" || !on) return [row];
          return [
            row,
            <FactoryConfluencePrdRow
              key="confluence"
              scope={snapshot.atlassianPrdScope}
              site={snapshot.config.atlassianSite}
            />,
          ];
        })}
      </ul>
      {props.footer ? <div className="factory-aside-card__foot">{props.footer}</div> : null}
    </section>
  );
}
