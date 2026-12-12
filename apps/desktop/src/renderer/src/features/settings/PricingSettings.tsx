import type {
  DesktopSettingsSnapshot,
  DesktopSpendAlertPolicy,
  DesktopToolOutputAlertPolicy,
} from "@pwragent/shared/contracts/settings";
import {
  MAX_REPEATED_LARGE_OUTPUT_CALLS,
  MAX_REPEATED_LARGE_OUTPUT_PERCENT,
  MAX_SPEND_ALERT_THRESHOLD_USD,
  MIN_REPEATED_LARGE_OUTPUT_CALLS,
  MIN_REPEATED_LARGE_OUTPUT_PERCENT,
  MIN_SPEND_ALERT_THRESHOLD_USD,
} from "@pwragent/shared/contracts/settings";
import { useEffect, useState } from "react";
import {
  SettingsField,
  SettingsPanelHead,
  SettingsSection,
  SettingsSectionStack,
  ToggleField,
  useSettingsFieldPending,
} from "./SettingsLayout";
import { sourceBadge } from "./settings-fields";

const DEFAULT_THREAD_PRICING_SUMMARY = {
  value: true,
  source: "default" as const,
};

const DEFAULT_THREAD_PRICING_DISPLAY_USD = {
  value: true,
  source: "default" as const,
};

const DEFAULT_THREAD_PRICING_DISPLAY_CODEX_CREDITS = {
  value: false,
  source: "default" as const,
};

export function PricingSettings(props: {
  saving: boolean;
  snapshot: DesktopSettingsSnapshot;
  onThreadPricingSummaryChange: (enabled: boolean) => Promise<void>;
  onThreadPricingDisplayUsdChange: (enabled: boolean) => Promise<void>;
  onThreadPricingDisplayCodexCreditsChange: (enabled: boolean) => Promise<void>;
  onSpendAlertsChange: (
    patch: Partial<DesktopSpendAlertPolicy>,
  ) => Promise<void>;
  onToolOutputAlertsChange: (
    patch: Partial<DesktopToolOutputAlertPolicy>,
  ) => Promise<void>;
}) {
  const threadPricingSummary =
    props.snapshot.experimental.threadPricingSummary ??
    DEFAULT_THREAD_PRICING_SUMMARY;
  const threadPricingDisplayUsd =
    props.snapshot.experimental.threadPricingDisplayUsd ??
    DEFAULT_THREAD_PRICING_DISPLAY_USD;
  const threadPricingDisplayCodexCredits =
    props.snapshot.experimental.threadPricingDisplayCodexCredits ??
    DEFAULT_THREAD_PRICING_DISPLAY_CODEX_CREDITS;
  const toolOutputAlerts = props.snapshot.general.toolOutputAlerts;
  const spendAlerts = props.snapshot.general.spendAlerts;
  const alertsEnabled =
    spendAlerts.activeTurnSpendEnabled.value
    || spendAlerts.threadSpendEnabled.value
    || toolOutputAlerts.outputCapHitsEnabled.value
    || toolOutputAlerts.repeatedLargeOutputsEnabled.value
    || toolOutputAlerts.repeatedQueuedChecksEnabled.value;
  const displayControlsDisabled = props.saving || !threadPricingSummary.value;
  // "Price displays" is a multi-select pair, not a radio group, so it cannot
  // use `SegmentedField` — but it sits directly under a `ToggleField` and
  // writes the same config, and a silent neighbour reads as the pending
  // affordance being broken. One tracker per button so the ring lands on the
  // one the operator pressed.
  const usdDisplayPending = useSettingsFieldPending();
  const creditsDisplayPending = useSettingsFieldPending();
  const repeatedLargeOutputDescription =
    `Alert after ${toolOutputAlerts.repeatedLargeOutputMinimumCalls.value.toLocaleString()} tool calls in one turn each produce at least ${toolOutputAlerts.repeatedLargeOutputMinimumPercent.value.toLocaleString()}% of the model-visible output cap.`;

  return (
    <SettingsSectionStack paneId="pricing" aria-label="Usage and pricing settings">
      <SettingsPanelHead
        eyebrow="Pricing"
        title="Usage & pricing"
        help="Control how thread usage costs are shown and which usage patterns raise alerts."
      />

      <SettingsSection
        eyebrow="Pricing"
        title="Thread pricing"
        description="Show estimated usage totals and per-turn details in the thread context rail."
        chip={threadPricingSummary.value ? "On" : "Off"}
        chipKind={threadPricingSummary.value ? "ok" : "default"}
      >
        <div className="settings-fields">
          <ToggleField
            checked={threadPricingSummary.value}
            disabled={props.saving}
            label="Show thread pricing"
            sub="Show the Pricing tab in the thread context rail."
            help="Pricing is estimated from published provider rates and may differ from billed usage."
            source={sourceBadge(threadPricingSummary)}
            onChange={(enabled) => {
              return props.onThreadPricingSummaryChange(enabled);
            }}
          />
          <SettingsField
            layout="trailing"
            label="Price displays"
            sub="Choose one or both estimates to show with thread usage."
            help="List Price uses each provider's published rates. Codex Credits use Codex's token-based credit rate card."
            pending={usdDisplayPending.pending || creditsDisplayPending.pending}
            control={
              <div
                className="settings-segmented"
                role="group"
                aria-label="Price displays"
              >
                <button
                  aria-busy={usdDisplayPending.pending || undefined}
                  aria-pressed={threadPricingDisplayUsd.value}
                  className={`settings-segmented__button${
                    threadPricingDisplayUsd.value ? " is-active" : ""
                  }`}
                  disabled={displayControlsDisabled}
                  type="button"
                  onClick={() => {
                    usdDisplayPending.track(
                      props.onThreadPricingDisplayUsdChange(
                        !threadPricingDisplayUsd.value,
                      ),
                    );
                  }}
                >
                  List Price
                </button>
                <button
                  aria-busy={creditsDisplayPending.pending || undefined}
                  aria-pressed={threadPricingDisplayCodexCredits.value}
                  className={`settings-segmented__button${
                    threadPricingDisplayCodexCredits.value ? " is-active" : ""
                  }`}
                  disabled={displayControlsDisabled}
                  type="button"
                  onClick={() => {
                    creditsDisplayPending.track(
                      props.onThreadPricingDisplayCodexCreditsChange(
                        !threadPricingDisplayCodexCredits.value,
                      ),
                    );
                  }}
                >
                  Codex Credits
                </button>
              </div>
            }
          />
        </div>
      </SettingsSection>

      <SettingsSection
        eyebrow="Usage"
        title="Monitor jobs"
        description="Help the agent delegate repeated status checks."
      >
        <div className="settings-fields">
          <ToggleField
            checked={toolOutputAlerts.monitorJobSuggestionsEnabled?.value ?? true}
            disabled={props.saving}
            label="Monitor job suggestions"
            sub="Suggest a monitor job at most once per Codex turn when repeated polling is detected. Threads can override this default in their options menu."
            source={toolOutputAlerts.monitorJobSuggestionsEnabled
              ? sourceBadge(toolOutputAlerts.monitorJobSuggestionsEnabled) : "default"}
            onChange={(next) => props.onToolOutputAlertsChange({ monitorJobSuggestionsEnabled: next })}
          />
        </div>
      </SettingsSection>

      <SettingsSection
        eyebrow="Usage"
        title="Alerts"
        description="Choose which costly or lossy tool-use patterns should interrupt you."
        chip={alertsEnabled ? "On" : "Off"}
        chipKind={alertsEnabled ? "ok" : "default"}
      >
        <div className="settings-fields">
          <ToggleField
            checked={spendAlerts.activeTurnSpendEnabled.value}
            disabled={props.saving}
            label="Active turn spend"
            sub={`Alert when one active turn reaches $${spendAlerts.activeTurnSpendThresholdUsd.value.toFixed(2)} in estimated list-price spend.`}
            source={sourceBadge(spendAlerts.activeTurnSpendEnabled)}
            onChange={(next) => {
              return props.onSpendAlertsChange({
                activeTurnSpendEnabled: next,
              });
            }}
          />
          <div className="settings-subfield">
            <AlertNumberField
              decimals={2}
              disabled={
                props.saving || !spendAlerts.activeTurnSpendEnabled.value
              }
              label="Active turn spend threshold"
              max={MAX_SPEND_ALERT_THRESHOLD_USD}
              min={MIN_SPEND_ALERT_THRESHOLD_USD}
              source={sourceBadge(spendAlerts.activeTurnSpendThresholdUsd)}
              step={0.01}
              sub="Estimated list-price spend allowed for one active turn before the alert is raised."
              suffix="USD"
              value={spendAlerts.activeTurnSpendThresholdUsd.value}
              onSave={(next) => {
                void props.onSpendAlertsChange({
                  activeTurnSpendThresholdUsd: next,
                });
              }}
            />
          </div>
          <ToggleField
            checked={spendAlerts.threadSpendEnabled.value}
            disabled={props.saving}
            label="Total thread spend"
            sub={`Show a warning when a thread reaches $${spendAlerts.threadSpendThresholdUsd.value.toFixed(2)} in estimated spend at model list prices. Your bill may differ.`}
            source={sourceBadge(spendAlerts.threadSpendEnabled)}
            onChange={(next) => {
              return props.onSpendAlertsChange({
                threadSpendEnabled: next,
              });
            }}
          />
          <div className="settings-subfield">
            <AlertNumberField
              decimals={2}
              disabled={props.saving || !spendAlerts.threadSpendEnabled.value}
              label="Total thread spend threshold"
              max={MAX_SPEND_ALERT_THRESHOLD_USD}
              min={MIN_SPEND_ALERT_THRESHOLD_USD}
              source={sourceBadge(spendAlerts.threadSpendThresholdUsd)}
              step={0.01}
              sub="Estimated list-price total that triggers the warning. The warning does not stop the thread."
              suffix="USD"
              value={spendAlerts.threadSpendThresholdUsd.value}
              onSave={(next) => {
                void props.onSpendAlertsChange({
                  threadSpendThresholdUsd: next,
                });
              }}
            />
          </div>
          <ToggleField
            checked={toolOutputAlerts.outputCapHitsEnabled.value}
            disabled={props.saving}
            label="Tool output reaches the cap"
            sub="Alert immediately when one tool call reaches the model-visible output cap and is truncated. This trigger does not use the calls-per-turn setting."
            source={sourceBadge(toolOutputAlerts.outputCapHitsEnabled)}
            onChange={(next) => {
              return props.onToolOutputAlertsChange({
                outputCapHitsEnabled: next,
              });
            }}
          />
          <ToggleField
            checked={toolOutputAlerts.repeatedLargeOutputsEnabled.value}
            disabled={props.saving}
            label="Repeated large tool outputs"
            sub={repeatedLargeOutputDescription}
            source={sourceBadge(toolOutputAlerts.repeatedLargeOutputsEnabled)}
            onChange={(next) => {
              return props.onToolOutputAlertsChange({
                repeatedLargeOutputsEnabled: next,
              });
            }}
          />
          <div className="settings-subfield">
            <AlertNumberField
              disabled={
                props.saving
                || !toolOutputAlerts.repeatedLargeOutputsEnabled.value
              }
              label="Calls per turn"
              max={MAX_REPEATED_LARGE_OUTPUT_CALLS}
              min={MIN_REPEATED_LARGE_OUTPUT_CALLS}
              source={sourceBadge(
                toolOutputAlerts.repeatedLargeOutputMinimumCalls,
              )}
              sub="Number of qualifying calls required for Repeated large tool outputs. Cap-hit alerts remain immediate."
              suffix="calls"
              value={toolOutputAlerts.repeatedLargeOutputMinimumCalls.value}
              onSave={(next) => {
                void props.onToolOutputAlertsChange({
                  repeatedLargeOutputMinimumCalls: next,
                });
              }}
            />
            <AlertNumberField
              disabled={
                props.saving
                || !toolOutputAlerts.repeatedLargeOutputsEnabled.value
              }
              label="Output size threshold"
              max={MAX_REPEATED_LARGE_OUTPUT_PERCENT}
              min={MIN_REPEATED_LARGE_OUTPUT_PERCENT}
              source={sourceBadge(
                toolOutputAlerts.repeatedLargeOutputMinimumPercent,
              )}
              sub="Each qualifying call must produce at least this share of the model-visible output cap."
              suffix="% of cap"
              value={toolOutputAlerts.repeatedLargeOutputMinimumPercent.value}
              onSave={(next) => {
                void props.onToolOutputAlertsChange({
                  repeatedLargeOutputMinimumPercent: next,
                });
              }}
            />
          </div>
          <ToggleField
            checked={toolOutputAlerts.repeatedQueuedChecksEnabled.value}
            disabled={props.saving}
            label="Repeated queued checks"
            sub="Alert when repeated wait or polling calls keep waking the model and replaying the turn context."
            source={sourceBadge(toolOutputAlerts.repeatedQueuedChecksEnabled)}
            onChange={(next) => {
              return props.onToolOutputAlertsChange({
                repeatedQueuedChecksEnabled: next,
              });
            }}
          />
        </div>
      </SettingsSection>
    </SettingsSectionStack>
  );
}

export function AlertNumberField(props: {
  decimals?: number;
  disabled?: boolean;
  label: string;
  max: number;
  min: number;
  source: string;
  step?: number;
  sub: string;
  suffix: string;
  value: number;
  onSave: (value: number) => void;
}) {
  const [value, setValue] = useState(String(props.value));

  useEffect(() => {
    setValue(String(props.value));
  }, [props.value]);

  return (
    <SettingsField
      layout="trailing"
      label={props.label}
      sub={props.sub}
      source={props.source}
      control={
        <span className="settings-number">
          <input
            aria-label={props.label}
            className="settings-input settings-input--inline"
            disabled={props.disabled}
            max={props.max}
            min={props.min}
            step={props.step}
            type="number"
            value={value}
            onBlur={() => {
              const parsed = Number(value);
              if (!Number.isFinite(parsed)) {
                setValue(String(props.value));
                return;
              }
              const normalized = props.decimals === undefined
                ? Math.trunc(parsed)
                : Number(parsed.toFixed(props.decimals));
              const clamped = Math.min(
                Math.max(normalized, props.min),
                props.max,
              );
              setValue(String(clamped));
              if (clamped !== props.value) {
                props.onSave(clamped);
              }
            }}
            onChange={(event) => setValue(event.currentTarget.value)}
          />
          <span className="settings-number__unit">{props.suffix}</span>
        </span>
      }
    />
  );
}
