import { INBOX_REQUEST_TOO_LONG, buildInboxRequestDetail } from "@pwragent/shared/action-inbox-request";
import type { InboxProjectGroup, InboxRequestDetail } from "@pwragent/shared/action-inbox";
import type { OperatorWait } from "@pwragent/shared/operator-waits";
import { Select } from "../../components/Select";
import type { InboxFleetGap, InboxFleetGapReason } from "./inbox-fleet";
import type { InboxArrangement, InboxProjectSelection } from "./inbox-list";

const ARRANGEMENTS: Array<{ value: InboxArrangement; label: string }> = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
  { value: "project", label: "By project" },
];

/** The order and project of All's open items. */
export function InboxControls(props: {
  arrangement: InboxArrangement;
  groups: readonly InboxProjectGroup[];
  /** The group the filter names now. Absent while nothing waits in it. */
  group?: InboxProjectGroup;
  project?: InboxProjectSelection;
  total: number;
  onArrange: (arrangement: InboxArrangement) => void;
  onProject: (project: InboxProjectSelection | undefined) => void;
}) {
  const { groups, group, project } = props;
  // A project whose last item closed stays chosen, and says that nothing waits in it.
  const chosen = project ? group?.id ?? "" : "all";
  return (
    <div className="thread-todos-panel__inbox-controls">
      <Select
        aria-label="Project"
        className="thread-todos-panel__inbox-select"
        value={chosen}
        options={[
          { value: "all", label: `All projects (${props.total})` },
          ...(project && !group ? [{ value: "", label: `${project.label} (0)` }] : []),
          ...groups.map(({ id, label, detail, count }) => ({ value: id, label: `${label} (${count})`, ...(detail ? { description: detail } : {}) })),
        ]}
        onChange={(value) => { if (value !== chosen) props.onProject(groups.find(({ id }) => id === value)); }}
      />
      <Select
        aria-label="Order"
        className="thread-todos-panel__inbox-select"
        value={props.arrangement}
        options={ARRANGEMENTS}
        onChange={(value) => props.onArrange(value as InboxArrangement)}
      />
    </div>
  );
}

const GAPS: Record<InboxFleetGapReason, string> = {
  offline: "Offline",
  failed: "Could not be read",
  update: "Needs a PwrAgent update to show its items",
  withheld: "Does not share approvals with this computer",
};

/** Every computer whose items may be missing, by name. */
export function InboxCoverage(props: { gaps: readonly InboxFleetGap[]; reading: number }) {
  const reasons = (Object.keys(GAPS) as InboxFleetGapReason[])
    .map((reason) => ({ reason, gaps: props.gaps.filter((gap) => gap.reason === reason) }))
    .filter(({ gaps }) => gaps.length > 0);
  if (!props.reading && !reasons.length) return null;
  return (
    <footer className="thread-todos-panel__footnote thread-todos-panel__coverage" aria-label="Computers not in this list">
      {props.reading ? (
        <p role="status">{`Reading ${props.reading} ${props.reading === 1 ? "computer" : "computers"}…`}</p>
      ) : null}
      {reasons.map(({ reason, gaps }) => (
        <p key={reason}>
          <span className="thread-todos-panel__coverage-reason">{GAPS[reason]}:</span>{" "}
          {gaps.map(({ label, message }) => message ? `${label} (${message})` : label).join(", ")}
        </p>
      ))}
    </footer>
  );
}

/** By request. The list asks for every drawn row on each render, and one request can hold 48,000 characters. */
const requestDetails = new WeakMap<OperatorWait, InboxRequestDetail>();

function requestDetail(wait: OperatorWait): InboxRequestDetail {
  const known = requestDetails.get(wait);
  if (known) return known;
  const detail = buildInboxRequestDetail(wait);
  requestDetails.set(wait, detail);
  return detail;
}

/** Everything a request asks for, as the phone's Inbox shows it. */
export function InboxRequestDetails(props: { wait: OperatorWait; id: string }) {
  const detail = requestDetail(props.wait);
  return (
    <div className="inbox-details" id={props.id}>
      {detail.sections.map((section, index) => section.kind === "code" || section.kind === "diff" ? (
        <figure key={index} className="inbox-details__block">
          {section.label ? <figcaption>{section.label}</figcaption> : null}
          <pre tabIndex={0} aria-label={section.label ?? "Command"}>{section.text}</pre>
        </figure>
      ) : (
        <p key={index} className={`inbox-details__${section.kind}`}>
          {section.label ? <span className="inbox-details__label">{section.label}</span> : null}
          {section.text}
        </p>
      ))}
      {detail.fields.map((field) => (
        <div key={field.id} className="inbox-details__field">
          <p className="inbox-details__text">{field.label}</p>
          {field.options?.length ? (
            <ul>{field.options.map((option) => (
              <li key={option.value}>{option.label}{option.description ? ` — ${option.description}` : ""}</li>
            ))}</ul>
          ) : null}
        </div>
      ))}
      {detail.note === INBOX_REQUEST_TOO_LONG ? (
        <p className="inbox-details__warning">This request is too long to show in full here. Open its thread to read all of it.</p>
      ) : null}
    </div>
  );
}

/** Whether a request says more than its row does. */
export function hasInboxDetails(wait: OperatorWait): boolean {
  const { sections, fields } = requestDetail(wait);
  return sections.length + fields.length > 0;
}
