import { FACTORY_DELIVERY_LOOP_CHECKS, type FactoryDeliveryLoopBlocker } from "@pwragent/shared/factory-delivery-loop";

const FIX_LABELS: Record<FactoryDeliveryLoopBlocker["fix"], string> = {
  go_live: "Resume",
  take_over: "Make this Mac the owner",
  retry_sync: "Retry sync",
  reconnect: "Reconnect",
  configure_harness: "Configure harness",
  add_work: "Add work",
  raise_cap: "Raise the cap",
  review_capacity: "Review capacity limits",
};

export function FactoryDispatchBlocker({ blocker, busy, onFix, actionLabel }: {
  blocker: FactoryDeliveryLoopBlocker;
  busy?: boolean;
  actionLabel?: string;
  onFix: (fix: FactoryDeliveryLoopBlocker["fix"]) => void;
}) {
  const failure = FACTORY_DELIVERY_LOOP_CHECKS.findIndex((check) => check.id === blocker.check);
  return (
    <section className="factory-dispatch-blocker" aria-label="Delivery loop checks">
      <div className="factory-banner" role="status" data-testid="factory-dispatch-blocker">
        <div>
          <strong>Not starting · {blocker.check === "paused" ? "Paused" : FACTORY_DELIVERY_LOOP_CHECKS[failure]?.label}</strong>
          <p>{blocker.detail}</p>
        </div>
        <button type="button" className="button button--primary factory-btn--sm" disabled={busy} onClick={() => onFix(blocker.fix)}>
          {actionLabel ?? FIX_LABELS[blocker.fix]}
        </button>
      </div>
      <ol>
        {FACTORY_DELIVERY_LOOP_CHECKS.map((check, index) => (
          <li key={check.id}>
            <span>{check.label}</span>
            <span>{index === failure ? "Failed" : index < failure ? "Passed" : "Not checked yet"}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
