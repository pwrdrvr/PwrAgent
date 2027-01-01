import { useState } from "react";
import {
  DESKTOP_CONTEXT_MOON_STYLE_DEFAULT,
  DESKTOP_FOLLOW_UP_BEHAVIOR_DEFAULT,
  DESKTOP_TERMINAL_DOCK_DEFAULT,
  MAX_AGENT_NOTIFICATION_BOUND,
  type DesktopAgentNotificationPolicy,
  type DesktopColorTheme,
  type DesktopContextMoonStyle,
  type DesktopSettingsSnapshot,
  type DesktopFollowUpBehavior,
  type DesktopTerminalDock,
} from "@pwragent/shared/contracts/settings";
import {
  DEFAULT_RATE_LIMIT_AUTO_CONTINUE,
  DEFAULT_TRANSIENT_ERROR_AUTO_RETRY,
  type DesktopTurnRecoverySettings,
} from "@pwragent/shared/turn-recovery";
import { Select, type SelectOption } from "../../components/Select";
import type { DesktopApi } from "../../lib/desktop-api";
import { xrayKeyLabel } from "../../lib/xray-mode";
import type {
  AppearanceController,
  DarkThemePreference,
  LightThemePreference,
  ThemePreference,
} from "../../lib/useAppearance";
import {
  SegmentedControl,
  SegmentedField,
  SettingsField,
  SettingsGroupLabel,
  SettingsPanelHead,
  SettingsSection,
  SettingsSectionStack,
  ToggleField,
} from "./SettingsLayout";
import { DensityPicker } from "./DensityPicker";
import { AlertNumberField } from "./PricingSettings";
import { formatPrimaryAccel } from "../../lib/keyboard-accel";
import { TypeSettingsGroups } from "./FontSettings";
import { sourceBadge } from "./settings-fields";

const CONTEXT_MOON_OPTIONS: Array<{
  label: string;
  meta: string;
  value: DesktopContextMoonStyle;
}> = [
  { label: "Wax to full", meta: "Full at 100%", value: "wax" },
  { label: "Lunar cycle", meta: "Full at 50%, then wanes", value: "lunar-cycle" },
];

const FOLLOW_UP_BEHAVIOR_OPTIONS: Array<{
  label: string;
  meta: string;
  value: DesktopFollowUpBehavior;
}> = [
  { label: "Queue", meta: "Sends when the turn ends", value: "queue" },
  { label: "Steer", meta: "Joins the running turn", value: "steer" },
];

const TERMINAL_DOCK_OPTIONS: Array<{
  label: string;
  meta: string;
  value: DesktopTerminalDock;
}> = [
  { label: "Bottom", meta: "Under the composer", value: "bottom" },
  { label: "Right", meta: "Beside the chat", value: "right" },
];

const THEME_OPTIONS: Array<{
  label: string;
  meta: string;
  value: ThemePreference;
}> = [
  { label: "System", meta: "Follow OS", value: "system" },
  { label: "Dark", meta: "Always dark", value: "dark" },
  { label: "Light", meta: "Always light", value: "light" },
];

/** A theme's canvas, sidebar, accent, and primary text, from the
 *  `--theme-swatch-*` tokens on `:root`, so it shows true while any other
 *  theme renders. */
function ThemeSwatch(props: { theme: DesktopColorTheme }) {
  return (
    <span className="theme-swatch">
      {(["app", "sidebar", "accent", "text"] as const).map((part) => (
        <i
          key={part}
          style={{ background: `var(--theme-swatch-${props.theme}-${part})` }}
        />
      ))}
    </span>
  );
}

const PWRAGENT_THEMES = "PwrAgent";
const COMMUNITY_THEMES = "Community palettes";

/* The theme each scheme renders in. Picked independently, so "System"
   above flips between the two choices with the OS. PwrAgent's own pairs
   come first; the community group is what explains the borrowed names. */
function themeOption<T extends DesktopColorTheme>(
  value: T,
  label: string,
  group: string,
  description?: string,
): SelectOption<T> {
  return {
    value,
    label,
    group,
    description,
    leading: <ThemeSwatch theme={value} />,
  };
}

const DARK_THEME_OPTIONS: readonly SelectOption<DarkThemePreference>[] = [
  themeOption("tangerine-dark", "Tangerine", PWRAGENT_THEMES, "PwrAgent default"),
  themeOption("gray-dark", "Gray", PWRAGENT_THEMES, "Charcoal surfaces"),
  themeOption("blue-dark", "Blue", PWRAGENT_THEMES, "Navy surfaces"),
  themeOption("phosphor-dark", "Phosphor", PWRAGENT_THEMES, "Green CRT on black"),
  themeOption("catppuccin-mocha", "Catppuccin Mocha", COMMUNITY_THEMES),
  themeOption("solarized-dark", "Solarized Dark", COMMUNITY_THEMES),
];

const LIGHT_THEME_OPTIONS: readonly SelectOption<LightThemePreference>[] = [
  themeOption("tangerine-light", "Tangerine", PWRAGENT_THEMES, "PwrAgent default"),
  themeOption("gray-light", "Gray", PWRAGENT_THEMES, "Light gray surfaces"),
  themeOption("blue-light", "Blue", PWRAGENT_THEMES, "Pale blue surfaces"),
  themeOption("catppuccin-latte", "Catppuccin Latte", COMMUNITY_THEMES),
  themeOption("solarized-light", "Solarized Light", COMMUNITY_THEMES),
];

/** Each theme's other half: picking one offers it for the other scheme. A
 *  dark-only theme (Phosphor) has no light half, so picking it offers none. */
const LIGHT_PAIR: Partial<Record<DarkThemePreference, LightThemePreference>> = {
  "tangerine-dark": "tangerine-light",
  "gray-dark": "gray-light",
  "blue-dark": "blue-light",
  "catppuccin-mocha": "catppuccin-latte",
  "solarized-dark": "solarized-light",
};
const DARK_PAIR = Object.fromEntries(
  Object.entries(LIGHT_PAIR).map(([dark, light]) => [light, dark]),
) as Record<LightThemePreference, DarkThemePreference>;

/** Credit for a community palette, linked from its field. Their licenses
 *  are in THIRD_PARTY_LICENSES. */
const PALETTE_CREDITS: Partial<
  Record<DesktopColorTheme, { name: string; url: string }>
> = {
  "catppuccin-mocha": { name: "Catppuccin", url: "https://catppuccin.com/licensing/" },
  "catppuccin-latte": { name: "Catppuccin", url: "https://catppuccin.com/licensing/" },
  "solarized-dark": { name: "Ethan Schoonover", url: "https://ethanschoonover.com/solarized/" },
  "solarized-light": { name: "Ethan Schoonover", url: "https://ethanschoonover.com/solarized/" },
};

type ThemePairOffer =
  | { scheme: "dark"; theme: DarkThemePreference; pairedWith: string }
  | { scheme: "light"; theme: LightThemePreference; pairedWith: string };

function themeLabel(theme: DesktopColorTheme): string {
  return (
    [...DARK_THEME_OPTIONS, ...LIGHT_THEME_OPTIONS].find(
      (option) => option.value === theme,
    )?.label ?? theme
  );
}

/** The scheme row's sub-line: what it is for, whether Theme can reach it,
 *  and the palette credit. */
function themeFieldSub(
  scheme: "dark" | "light",
  themePreference: ThemePreference,
  colorTheme: DesktopColorTheme,
) {
  const credit = PALETTE_CREDITS[colorTheme];
  const unreachable =
    themePreference !== "system" && themePreference !== scheme;
  return (
    <>
      Colors used whenever the app is {scheme}.
      {unreachable
        ? ` Not used while Theme is ${themePreference === "dark" ? "Dark" : "Light"}.`
        : null}
      {credit ? (
        <>
          {" "}Palette by{" "}
          <a href={credit.url} target="_blank" rel="noreferrer">
            {credit.name}
          </a>
          {" "}(MIT).
        </>
      ) : null}
    </>
  );
}

const THEME_PICKER_CLASS = "settings-select settings-select--chip";

const PASTED_IMAGE_PATCH_OPTIONS: Array<{
  description: string;
  label: string;
  value: number;
}> = [
  {
    description:
      "Default. Resizes large still images to about 4096 patches (2048 x 2048 pixels for a square image).",
    label: "4096 patches",
    value: 4096,
  },
  {
    description: "Preserves pasted image dimensions before upload.",
    label: "Actual size",
    value: 0,
  },
];

function ThemePairOfferPrompt(props: {
  offer: ThemePairOffer;
  onAccept: () => void;
  onDismiss: () => void;
}) {
  const label = themeLabel(props.offer.theme);
  return (
    <div aria-live="polite" className="settings-action-confirmation">
      <div className="settings-action-confirmation__copy">
        <strong>Use {label} for the {props.offer.scheme} theme too?</strong>
        <span>It is {props.offer.pairedWith}&apos;s {props.offer.scheme} pair.</span>
      </div>
      <div className="settings-inline-actions">
        <button className="button button--primary" type="button" onClick={props.onAccept}>
          Use {label}
        </button>
        <button className="button button--ghost" type="button" onClick={props.onDismiss}>
          Not now
        </button>
      </div>
    </div>
  );
}

export function GeneralSettings(props: {
  appearanceController?: AppearanceController;
  desktopApi?: DesktopApi;
  saving: boolean;
  snapshot: DesktopSettingsSnapshot;
  onConfirmQuitWithInProgressThreadsChange: (value: boolean) => Promise<void>;
  onAttentionPromoteOnTurnEndChange: (value: boolean) => Promise<void>;
  onOperatorRequestNoticesChange: (value: boolean) => Promise<void>;
  onAutoFixReviewsChange: (value: boolean) => Promise<void>;
  onPinnedThreadsOnTopChange: (value: boolean) => Promise<void>;
  onFollowUpBehaviorChange: (value: DesktopFollowUpBehavior) => Promise<void>;
  onInteractiveSvgChange: (patch: {
    interactiveSvgSkipNotice?: boolean;
    interactiveSvgAutoOpen?: boolean;
  }) => Promise<void>;
  onHtmlPreviewRunScriptsChange: (value: boolean) => Promise<void>;
  onMarkdownMathRenderingChange: (value: boolean) => Promise<void>;
  onIncrementalMarkdownRenderingChange: (value: boolean) => Promise<void>;
  onPdfAnalysisEnabledChange: (value: boolean) => Promise<void>;
  onTurnRecoveryChange?: (patch: Partial<DesktopTurnRecoverySettings>) => Promise<void>;
  onPastedImageMaxPatchesChange: (value: number) => Promise<void>;
  onNotificationsEnabledChange: (value: boolean) => Promise<void>;
  onAgentNotificationsChange?: (value: Partial<DesktopAgentNotificationPolicy>) => Promise<void>;
  onThemedDockIconChange: (value: boolean) => Promise<void>;
  onTerminalMinimumContrastChange: (value: boolean) => Promise<void>;
  onContextMoonChange: (value: DesktopContextMoonStyle) => Promise<void>;
  onTerminalDockChange: (value: DesktopTerminalDock) => Promise<void>;
  onClearMessagingAcknowledgment: () => Promise<void>;
}) {
  const pastedImageMaxPatches =
    props.snapshot.imageUploads.pastedImageMaxPatches;
  const confirmQuitWithInProgressThreads =
    props.snapshot.general.confirmQuitWithInProgressThreads;
  const operatorRequestNotices = props.snapshot.general.operatorRequestNotices;
  const attentionPromoteOnTurnEnd =
    props.snapshot.general.attentionPromoteOnTurnEnd;
  const autoFixReviews = props.snapshot.general.autoFixReviews;
  const pinnedThreadsOnTop = props.snapshot.general.pinnedThreadsOnTop;
  const followUpBehavior = props.snapshot.general.followUpBehavior ?? {
    value: DESKTOP_FOLLOW_UP_BEHAVIOR_DEFAULT,
    source: "default" as const,
  };
  const interactiveSvgSkipNotice =
    props.snapshot.general.interactiveSvgSkipNotice;
  const interactiveSvgAutoOpen = props.snapshot.general.interactiveSvgAutoOpen;
  // An older profile can hold auto-open without skip-notice; auto-open has
  // always implied it, as the lightbox reads it.
  const trustsSvgScripts =
    interactiveSvgSkipNotice.value || interactiveSvgAutoOpen.value;
  // The badge names whichever key turned trust on.
  const svgTrustSource =
    interactiveSvgSkipNotice.value || !interactiveSvgAutoOpen.value
      ? interactiveSvgSkipNotice
      : interactiveSvgAutoOpen;
  const htmlPreviewRunScripts = props.snapshot.general.htmlPreviewRunScripts;
  const markdownMathRendering =
    props.snapshot.general.markdown?.mathRendering
    ?? { value: true, source: "default" as const };
  const incrementalMarkdownRendering =
    props.snapshot.general.markdown?.incrementalRendering
    ?? { value: true, source: "default" as const };
  const pdfAnalysisEnabled = props.snapshot.general.pdfAnalysisEnabled;
  const turnRecoveryRateLimitAutoContinue =
    props.snapshot.general.turnRecovery?.rateLimitAutoContinue
    ?? { value: DEFAULT_RATE_LIMIT_AUTO_CONTINUE, source: "default" as const };
  const turnRecoveryTransientAutoRetry =
    props.snapshot.general.turnRecovery?.transientErrorAutoRetry
    ?? { value: DEFAULT_TRANSIENT_ERROR_AUTO_RETRY, source: "default" as const };
  const notificationsEnabled = props.snapshot.general.notificationsEnabled;
  const agentNotifications = props.snapshot.general.agentNotifications;
  const themedDockIcon = props.snapshot.general.appearance.themedDockIcon;
  const terminalMinimumContrast =
    props.snapshot.general.appearance.terminalMinimumContrast;
  const calmMotion = props.snapshot.general.appearance.calmMotion;
  const contextMoon = props.snapshot.general.appearance.contextMoon ?? {
    value: DESKTOP_CONTEXT_MOON_STYLE_DEFAULT,
    source: "default" as const,
  };
  const terminalDock = props.snapshot.general.appearance.terminalDock ?? {
    value: DESKTOP_TERMINAL_DOCK_DEFAULT,
    source: "default" as const,
  };
  const messagingAcknowledgment =
    props.snapshot.general.messagingAcknowledgment;
  const activeOption = PASTED_IMAGE_PATCH_OPTIONS.find(
    (option) => option.value === pastedImageMaxPatches.value,
  );

  const appearance = props.appearanceController?.appearance;
  // Offered once, right after a pick, when the other scheme's theme is not
  // the picked theme's pair. Never applied without a click: choosing the
  // two independently is the point of the two rows.
  const [pairOffer, setPairOffer] = useState<ThemePairOffer | null>(null);

  return (
    <SettingsSectionStack paneId="general" aria-label="General settings">
      <SettingsPanelHead
        eyebrow="General"
        title="General settings"
        help="Defaults that apply across PwrAgent surfaces."
      />

      {props.appearanceController && appearance ? (
        <SettingsSection title="Appearance">
          <div className="settings-fields">
            <SettingsField
              layout="trailing"
              label="Theme"
              searchKeywords={["dark mode", "light mode", "appearance"]}
              sub="System follows your OS appearance and flips live when you change it."
              help={
                appearance.theme === "system"
                  ? `Currently following the OS (${appearance.resolvedTheme}).`
                  : `Locked to ${appearance.theme}.`
              }
              control={
                // No pending tracker: the whole window re-themes on the click,
                // which is louder feedback than a spinner could be.
                <SegmentedControl
                  label="Theme"
                  options={THEME_OPTIONS}
                  value={appearance.theme}
                  onChange={(value) => {
                    props.appearanceController?.setTheme(value);
                  }}
                />
              }
            />
            <SettingsField
              layout="trailing"
              label="Dark theme"
              sub={themeFieldSub("dark", appearance.theme, appearance.darkTheme)}
              source={appearance.resolvedTheme === "dark" ? "Showing" : undefined}
              control={
                <Select
                  aria-label="Dark theme"
                  className={THEME_PICKER_CLASS}
                  options={DARK_THEME_OPTIONS}
                  value={appearance.darkTheme}
                  onChange={(value) => {
                    props.appearanceController?.setDarkTheme(value);
                    const pair = LIGHT_PAIR[value];
                    setPairOffer(
                      pair === undefined || appearance.lightTheme === pair
                        ? null
                        : { scheme: "light", theme: pair, pairedWith: themeLabel(value) },
                    );
                  }}
                />
              }
              actions={
                pairOffer?.scheme === "light" ? (
                  <ThemePairOfferPrompt
                    offer={pairOffer}
                    onAccept={() => {
                      props.appearanceController?.setLightTheme(pairOffer.theme);
                      setPairOffer(null);
                    }}
                    onDismiss={() => setPairOffer(null)}
                  />
                ) : null
              }
            />
            <SettingsField
              layout="trailing"
              label="Light theme"
              sub={themeFieldSub("light", appearance.theme, appearance.lightTheme)}
              source={appearance.resolvedTheme === "light" ? "Showing" : undefined}
              control={
                <Select
                  aria-label="Light theme"
                  className={THEME_PICKER_CLASS}
                  options={LIGHT_THEME_OPTIONS}
                  value={appearance.lightTheme}
                  onChange={(value) => {
                    props.appearanceController?.setLightTheme(value);
                    const pair = DARK_PAIR[value];
                    setPairOffer(
                      appearance.darkTheme === pair
                        ? null
                        : { scheme: "dark", theme: pair, pairedWith: themeLabel(value) },
                    );
                  }}
                />
              }
              actions={
                pairOffer?.scheme === "dark" ? (
                  <ThemePairOfferPrompt
                    offer={pairOffer}
                    onAccept={() => {
                      props.appearanceController?.setDarkTheme(pairOffer.theme);
                      setPairOffer(null);
                    }}
                    onDismiss={() => setPairOffer(null)}
                  />
                ) : null
              }
            />
            <ToggleField
              checked={terminalMinimumContrast.value}
              disabled={props.saving}
              label="Raise low-contrast terminal text"
              sub="Lightens or darkens terminal text that falls below 4.5:1 on its background. Off shows each theme's ANSI colors as published, faint ones included."
              source={sourceBadge(terminalMinimumContrast)}
              onChange={(next) => {
                return props.onTerminalMinimumContrastChange(next);
              }}
            />
            {props.desktopApi?.platform === "darwin" ? (
              <ToggleField
                checked={themedDockIcon.value}
                disabled={props.saving}
                label="Match Dock icon to theme"
                sub="While PwrAgent runs, its Dock icon wears the theme on screen, light or dark, so instances on different profiles are easy to tell apart."
                source={sourceBadge(themedDockIcon)}
                onChange={(next) => {
                  return props.onThemedDockIconChange(next);
                }}
              />
            ) : null}
            <ToggleField
              checked={appearance.calmMotion}
              disabled={props.saving}
              label="Calm motion"
              searchKeywords={["animation", "reduce motion"]}
              sub="Spinners, the thinking scanner and status pulses move twice when they start, then hold still. Saves GPU work. Your system's Reduce Motion setting stops them entirely."
              source={sourceBadge(calmMotion)}
              onChange={async (next) => {
                props.appearanceController?.setCalmMotion(next);
              }}
            />
            <SettingsField
              layout="stacked"
              label="Info density"
              searchKeywords={["compact", "thread rows"]}
              sub="How much rides on each thread row. Each preview is the same four threads."
              help={`In Compact and Minimal, hold ${xrayKeyLabel(props.desktopApi?.platform)} to x-ray every chip of the thread under the pointer, or of the selected thread. Press it twice to keep X-ray on.`}
              control={
                // No pending tracker: the thread rows recompose on the click.
                <DensityPicker
                  platform={props.desktopApi?.platform}
                  value={appearance.density}
                  variant="settings"
                  onChange={(value) => {
                    props.appearanceController?.setDensity(value);
                  }}
                />
              }
            />
            <SegmentedField
              label="Context moon"
              sub="How the moon beside the composer tracks the context window. Wax to full lights the share of the window in use. Lunar cycle runs a whole month across the window, so the moon wanes as the window runs out."
              help="From 85% full, both styles show a red eclipsed moon."
              source={sourceBadge(contextMoon)}
              disabled={props.saving}
              options={CONTEXT_MOON_OPTIONS}
              value={contextMoon.value}
              onChange={(value) => {
                return props.onContextMoonChange(value);
              }}
            />
            <SegmentedField
              label="Terminal position"
              searchKeywords={["dock", "split", "side", "integrated terminal"]}
              sub="Where a thread's terminal opens. Right keeps it beside the chat, left of the context rail."
              help="When the window is too narrow to keep the chat at least 400px wide beside it, the terminal opens at the bottom."
              source={sourceBadge(terminalDock)}
              disabled={props.saving}
              options={TERMINAL_DOCK_OPTIONS}
              value={terminalDock.value}
              onChange={(value) => {
                return props.onTerminalDockChange(value);
              }}
            />
            {/* Type by surface: the interface's font, weight and text sizes,
                then the editor's, with its preview under all three. */}
            <TypeSettingsGroups appearanceController={props.appearanceController} />
          </div>
        </SettingsSection>
      ) : null}

      {/* One card per subject, not per setting: twelve one-setting cards
          stacked a card header over every switch. Each old card's name is
          a group label inside its card. */}
      <SettingsSection title="Threads">
        <div className="settings-fields">
          <SettingsGroupLabel>Messages</SettingsGroupLabel>
          <SegmentedField
            label="Follow-up behavior"
            searchKeywords={["steer", "queue", "enter key", "send", "composer", "interrupt"]}
            sub={`What a message does when you send it while a turn runs. ${formatPrimaryAccel("Enter")} does the opposite for one message.`}
            source={sourceBadge(followUpBehavior)}
            disabled={props.saving}
            options={FOLLOW_UP_BEHAVIOR_OPTIONS}
            value={followUpBehavior.value}
            onChange={(value) => {
              return props.onFollowUpBehaviorChange(value);
            }}
          />
          <SettingsGroupLabel>Attention lens</SettingsGroupLabel>
          <ToggleField
            checked={attentionPromoteOnTurnEnd.value}
            disabled={props.saving}
            label="Move a thread to the top when its turn finishes"
            searchKeywords={["attention lens"]}
            sub="Attention ranks threads by when their current turn started, so streaming output, sub-agents, and tool results never re-sort the queue mid-turn. Turn this off to keep a thread parked where its turn started until the next one begins."
            source={sourceBadge(attentionPromoteOnTurnEnd)}
            onChange={(next) => {
              return props.onAttentionPromoteOnTurnEndChange(next);
            }}
          />
          <SettingsGroupLabel>Requests from waited-on threads</SettingsGroupLabel>
          <ToggleField
            checked={operatorRequestNotices.value}
            disabled={props.saving}
            label="Show a notice when a thread that others wait on needs you"
            searchKeywords={["toast", "notification", "waiting on you", "continue after"]}
            sub="The notice stays until you close it or open its thread. The request stays in its thread and in Attention either way, and the threads that wait stay blocked."
            source={sourceBadge(operatorRequestNotices)}
            onChange={(next) => {
              return props.onOperatorRequestNoticesChange(next);
            }}
          />
          <SettingsGroupLabel>Pinned threads</SettingsGroupLabel>
          <ToggleField
            checked={pinnedThreadsOnTop.value}
            disabled={props.saving}
            label="Show pinned threads in a group at the top"
            sub="Updated and Created gather every pinned thread into one Pinned group, in the order you set, above the time-sorted list. Turn this off to keep both lists sorted by time alone, with each pin in its own place. Directories always shows a project's pins at its top."
            source={sourceBadge(pinnedThreadsOnTop)}
            onChange={(next) => {
              return props.onPinnedThreadsOnTopChange(next);
            }}
          />
          <SettingsGroupLabel>Reviews</SettingsGroupLabel>
          <ToggleField
            checked={autoFixReviews.value}
            disabled={props.saving}
            label="Start reviews with Auto-fix on"
            sub="When a review finishes, this thread's agent fixes, defers, or declines each finding. The review panel's Auto-fix findings switch still changes one review."
            source={sourceBadge(autoFixReviews)}
            onChange={(next) => {
              return props.onAutoFixReviewsChange(next);
            }}
          />
          {props.onTurnRecoveryChange ? (
            <>
              <SettingsGroupLabel>Turn recovery</SettingsGroupLabel>
              <ToggleField
                checked={turnRecoveryRateLimitAutoContinue.value}
                disabled={props.saving}
                label="Auto-continue after rate limit"
                searchKeywords={["turn recovery"]}
                sub="Automatically send “Continue where you left off.” once a provider's usage-limit window resets. You can still opt in or cancel inline on any rate-limited thread."
                source={sourceBadge(turnRecoveryRateLimitAutoContinue)}
                onChange={(next) => props.onTurnRecoveryChange!({ rateLimitAutoContinue: next })}
              />
              <ToggleField
                checked={turnRecoveryTransientAutoRetry.value}
                disabled={props.saving}
                label="Auto-retry transient turn errors"
                searchKeywords={["turn recovery"]}
                sub="Automatically retry turns interrupted by temporary 5xx, overload, or transport disconnects with exponential backoff (up to 4 attempts). Auth, billing, permission, and cancelled turns never retry."
                source={sourceBadge(turnRecoveryTransientAutoRetry)}
                onChange={(next) => props.onTurnRecoveryChange!({ transientErrorAutoRetry: next })}
              />
            </>
          ) : null}
        </div>
      </SettingsSection>

      <SettingsSection title="Rendering">
        <div className="settings-fields">
          <SettingsGroupLabel>Markdown rendering</SettingsGroupLabel>
          <ToggleField
            checked={incrementalMarkdownRendering.value}
            disabled={props.saving}
            label="Incremental rendering"
            searchKeywords={["markdown"]}
            sub="Reuse finished Markdown blocks while a response streams, instead of parsing the whole message again."
            help="Off uses the standard renderer, which re-parses the full message on every update."
            source={sourceBadge(incrementalMarkdownRendering)}
            onChange={props.onIncrementalMarkdownRenderingChange}
          />
          <ToggleField
            checked={markdownMathRendering.value}
            disabled={props.saving}
            label="Math rendering"
            searchKeywords={["markdown", "katex"]}
            sub="Typeset \(…\) and \[…\] expressions with KaTeX."
            help="KaTeX loads only for messages that may contain math. Off shows the Markdown source as written."
            source={sourceBadge(markdownMathRendering)}
            onChange={props.onMarkdownMathRenderingChange}
          />
          <SettingsGroupLabel>Interactive SVGs</SettingsGroupLabel>
          <ToggleField
            checked={trustsSvgScripts}
            disabled={props.saving}
            label="Run SVG scripts without asking"
            sub="Clicking an SVG runs its scripts in an isolated frame, with no notice first."
            source={sourceBadge(svgTrustSource)}
            onChange={(next) => {
              // Opening interactive runs scripts too, so it goes off with trust.
              return props.onInteractiveSvgChange(next
                ? { interactiveSvgSkipNotice: true }
                : { interactiveSvgSkipNotice: false, interactiveSvgAutoOpen: false });
            }}
          />
          <ToggleField
            checked={interactiveSvgAutoOpen.value}
            disabled={props.saving}
            label="Open SVGs interactive"
            sub="Skip the static preview when an SVG has scripts."
            lockedReason={trustsSvgScripts
              ? undefined
              : "Needs \u201cRun SVG scripts without asking\u201d: opening an SVG runs its scripts."}
            source={sourceBadge(interactiveSvgAutoOpen)}
            onChange={(next) => {
              return props.onInteractiveSvgChange({ interactiveSvgAutoOpen: next });
            }}
          />
          <SettingsGroupLabel>HTML previews</SettingsGroupLabel>
          <ToggleField
            checked={htmlPreviewRunScripts.value}
            disabled={props.saving}
            label="Run scripts in HTML previews"
            sub="Pages open with their scripts running. Off, only a page in the thread's own folders or its agent's scratchpad does; any other opens without them, and Run Scripts turns them on for that page. Either way, a previewed page cannot reach the network."
            source={sourceBadge(htmlPreviewRunScripts)}
            onChange={(next) => {
              return props.onHtmlPreviewRunScriptsChange(next);
            }}
          />
          <SettingsGroupLabel>Pasted images</SettingsGroupLabel>
          <SegmentedField
            label="Image patch budget"
            searchKeywords={["pasted images"]}
            sub="Keep ordinary screenshots unchanged and limit large still images before upload."
            help={
              <>
                {activeOption?.description ??
                  "Custom patch budget for pasted images."}{" "}
                Patch-based models count 32 x 32 pixel blocks before
                model-specific multipliers. Images within 20% of the selected
                patch budget are left unchanged to avoid marginal re-encodes.
                Tile-based models use their own image resizing rules.
                Animated GIF and WebP images keep their original bytes and dimensions.
              </>
            }
            error={pastedImageMaxPatches.error}
            source={sourceBadge(pastedImageMaxPatches)}
            disabled={props.saving}
            options={PASTED_IMAGE_PATCH_OPTIONS}
            value={pastedImageMaxPatches.value}
            onChange={(value) => {
              return props.onPastedImageMaxPatchesChange(value);
            }}
          />
          <SettingsGroupLabel>PDF analysis</SettingsGroupLabel>
          <ToggleField
            checked={pdfAnalysisEnabled.value}
            disabled={props.saving}
            label="Use PwrAgent PDF analysis"
            sub="Use local PDF tools to select pages on supported Codex threads, or render a bounded page set when a backend requires image input. This preserves visual layout while avoiding raw PDF input overhead."
            help="Turn this off to leave PDFs as normal local-file references for model-directed code or manual inspection."
            source={sourceBadge(pdfAnalysisEnabled)}
            onChange={(value) => {
              return props.onPdfAnalysisEnabledChange(value);
            }}
          />
        </div>
      </SettingsSection>

      <SettingsSection title="App">
        <div className="settings-fields">
          <SettingsGroupLabel>Quit confirmation</SettingsGroupLabel>
          <ToggleField
            checked={confirmQuitWithInProgressThreads.value}
            disabled={props.saving}
            label="Confirm quit when threads or terminals are active"
            searchKeywords={["quit warning", "quit confirmation"]}
            sub="Warn before quitting while agent turns, integrated terminal commands, or environment actions are running. On macOS and Linux, idle terminal prompts do not block quit. The prompt auto-quits after a short countdown so shutdown can continue."
            source={sourceBadge(confirmQuitWithInProgressThreads)}
            onChange={(next) => {
              return props.onConfirmQuitWithInProgressThreadsChange(next);
            }}
          />
          <SettingsGroupLabel>Notifications</SettingsGroupLabel>
          <ToggleField
            checked={notificationsEnabled.value}
            disabled={props.saving}
            label="Desktop notifications"
            searchKeywords={["alerts"]}
            sub="Native alerts for approval/questions and turn completion while PwrAgent is unfocused or minimized."
            help="If you don't see notifications, allow them for PwrAgent in your OS notification settings."
            source={sourceBadge(notificationsEnabled)}
            onChange={(next) => {
              return props.onNotificationsEnabledChange(next);
            }}
          />
          {agentNotifications && props.onAgentNotificationsChange ? (
            <>
              <AlertNumberField
                disabled={props.saving}
                label="Agent notices per thread"
                max={MAX_AGENT_NOTIFICATION_BOUND}
                min={0}
                source={sourceBadge(agentNotifications.maxPerThreadPerDay)}
                step={1}
                sub="Notices one thread's agent may send you in a rolling 24 hours. 0 means no limit."
                suffix="a day"
                value={agentNotifications.maxPerThreadPerDay.value}
                onSave={(next) => {
                  void props.onAgentNotificationsChange?.({ maxPerThreadPerDay: Math.floor(next) });
                }}
              />
              <AlertNumberField
                disabled={props.saving}
                label="Agent notices per profile"
                max={MAX_AGENT_NOTIFICATION_BOUND}
                min={0}
                source={sourceBadge(agentNotifications.maxPerProfilePerDay)}
                step={1}
                sub="Notices all agents on this profile may send you in a rolling 24 hours. 0 means no limit."
                suffix="a day"
                value={agentNotifications.maxPerProfilePerDay.value}
                onSave={(next) => {
                  void props.onAgentNotificationsChange?.({ maxPerProfilePerDay: Math.floor(next) });
                }}
              />
              <AlertNumberField
                disabled={props.saving}
                label="Scheduled agent notices per thread"
                max={MAX_AGENT_NOTIFICATION_BOUND}
                min={0}
                source={sourceBadge(agentNotifications.maxScheduledPerThread)}
                step={1}
                sub="Notices one thread may have waiting for a later time. 0 means no limit."
                suffix="waiting"
                value={agentNotifications.maxScheduledPerThread.value}
                onSave={(next) => {
                  void props.onAgentNotificationsChange?.({ maxScheduledPerThread: Math.floor(next) });
                }}
              />
            </>
          ) : null}
          <SettingsGroupLabel>Messaging acknowledgment</SettingsGroupLabel>
          <SettingsField
            layout="trailing"
            label="Safety acknowledgment"
            searchKeywords={["messaging"]}
            sub="Your record of when you acknowledged the messaging-safety principles. Settings → Messaging shows them again until one is on record."
            help={
              messagingAcknowledgment.value ? (
                <>
                  Acknowledged{" "}
                  <strong>
                    {new Date(
                      messagingAcknowledgment.value.acknowledgedAt,
                    ).toLocaleString()}
                  </strong>
                  {messagingAcknowledgment.value.providers.length > 0 ? (
                    <>
                      {" · providers configured: "}
                      <strong>
                        {messagingAcknowledgment.value.providers.join(", ")}
                      </strong>
                    </>
                  ) : null}
                </>
              ) : (
                <>
                  Not yet acknowledged. Open Settings → Messaging to read the
                  safety principles and set up messaging.
                </>
              )
            }
            control={
              <button
                type="button"
                className="button button--secondary"
                disabled={
                  props.saving || messagingAcknowledgment.value === null
                }
                onClick={() => {
                  void props.onClearMessagingAcknowledgment();
                }}
              >
                Clear acknowledgment
              </button>
            }
          />
        </div>
      </SettingsSection>

    </SettingsSectionStack>
  );
}
