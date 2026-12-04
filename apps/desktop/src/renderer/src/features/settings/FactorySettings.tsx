import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import { SettingsPanelHead, SettingsSection, SettingsSectionStack, ToggleField } from "./SettingsLayout";
import { sourceBadge } from "./settings-fields";

/** Settings → Factory: how strictly a settled review must match a PR's head. */
export function FactorySettings(props: {
  saving: boolean;
  snapshot: DesktopSettingsSnapshot;
  onRequireExactHeadReviewChange: (enabled: boolean) => Promise<unknown>;
}) {
  const requireExactHead = props.snapshot.factory?.requireExactHeadReview
    ?? { value: false, source: "default" as const };

  return (
    <SettingsSectionStack paneId="factory" aria-label="Factory settings">
      <SettingsPanelHead
        eyebrow="Factory"
        title="Factory"
        help="How Factory and pull request chips decide a PR is reviewed and ready to land."
      />

      <SettingsSection
        eyebrow="Factory"
        title="Review coverage"
        description="A settled review keeps covering a PR when the change since the review is a rebase, tests, docs, or follow-up fixes inside the reviewed files. Anything else needs another review."
        chip={requireExactHead.value ? "Exact commit" : "Substantial"}
        chipKind={requireExactHead.value ? "default" : "ok"}
      >
        <div className="settings-fields">
          <ToggleField
            checked={requireExactHead.value}
            disabled={props.saving}
            label="Require review strictly on the exact final commit"
            help={'Only a review of the PR\'s current head commit counts. A repository\'s .pwragent/factory.toml [review] coverage = "exact_head" requires this whatever this setting says.'}
            source={sourceBadge(requireExactHead)}
            onChange={props.onRequireExactHeadReviewChange}
          />
        </div>
      </SettingsSection>
    </SettingsSectionStack>
  );
}
