import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { PrChipState, PrSummary } from "@pwragent/shared/contracts/navigation";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import { PrChip } from "../src/renderer/src/features/pr-status/PrChip";
import { StackLayerMeta } from "../src/renderer/src/features/stacks/StackBody";

/**
 * Every surface that paints an accent tint under muted text, in each branch
 * its component can render, on a generated backdrop. Markup follows the
 * named component line for line; PrChip and StackLayerMeta are the real
 * components. `data-force` marks the element the spec forces into hover or
 * focus-visible, which is where each surface's pointer and focus rules hang.
 */
export type AccentTintSurface =
  // LogsWindow: a level segment (with its count) or the Debug segment.
  | { kind: "logs"; segment: "error" | "info" | "debug"; pressed: boolean; debugOff: boolean }
  // PrRollupChip: one popover row; a stack member draws StackLayerMeta.
  | { kind: "prRollup"; menuTarget: boolean; member: boolean; health: boolean }
  // StackBody: one layer of a loaded stack.
  | { kind: "stackLayer"; current: boolean; hasUrl: boolean; health: boolean; thread: boolean; thisPr: boolean; stale: boolean }
  // AutomationsScreen: one replayed message.
  | { kind: "automationScreen"; matches: boolean }
  // AutomationEditor: one preview message.
  | { kind: "automationEditor"; matched: boolean; displayName: boolean; multipleSources: boolean; history: boolean }
  // SettingsLayout: one composite option.
  | { kind: "settingsOption"; active: boolean; isDefault: boolean }
  // StarMapScreen: one cluster label.
  | { kind: "starCluster"; pressed: boolean; parentGroup: boolean; overview: boolean }
  // ReviewPullRequestPicker: one pull request row.
  | { kind: "reviewPr"; checked: boolean; branch: boolean; ageBreak: boolean; chipState: PrChipState };

export type AccentTintScenario = {
  theme: "dark" | "light";
  colorTheme?: string;
  /** The flat surface the component sits on. */
  backdrop: "--bg-app" | "--bg-panel" | "--bg-panel-elevated" | "--bg-sidebar" | "--bg-panel-hover";
  force: "none" | "hover" | "focus-visible";
  surface: AccentTintSurface;
};

function pr(chipState: PrChipState): PrSummary {
  return {
    provider: "github.com",
    number: 4182,
    org: "ExampleOrg",
    repo: "catalog-api",
    title: "Retry the lease renewal",
    state: chipState,
    checkState: chipState,
    lifecycleState: "open",
    reviewState: "ready_for_review",
    mergeState: "mergeable",
    headRefName: "lease-retry",
    url: "https://github.com/ExampleOrg/catalog-api/pull/4182",
  };
}

function Surface({ surface }: { surface: AccentTintSurface }): ReactNode {
  switch (surface.kind) {
    case "logs": {
      const debug = surface.segment === "debug";
      return (
        <div aria-label="Log levels" className="log-window__segmented" role="group">
          <button
            type="button"
            data-force=""
            aria-pressed={surface.pressed}
            className="log-window__segment"
            data-debug-collection={debug && surface.pressed && surface.debugOff ? "off" : undefined}
          >
            {debug ? "Debug" : surface.segment === "error" ? "Errors" : "Info"}
            {surface.segment === "error" ? <span className="log-window__segment-count">12</span> : null}
          </button>
        </div>
      );
    }
    case "prRollup":
      return (
        <div className="pr-rollup-popover" style={{ position: "relative" }}>
          <ul className="pr-rollup-popover__list">
            <li
              className={["pr-rollup-popover__item", surface.member ? "stack-display__layer" : "", surface.menuTarget ? "is-menu-target" : ""].filter(Boolean).join(" ")}
              data-position={surface.member ? 2 : undefined}
            >
              <button type="button" className="pr-rollup-popover__row" data-force="">
                <span className="pr-rollup-popover__title">Retry the lease renewal</span>
                {surface.member ? (
                  <StackLayerMeta className="pr-rollup-popover__status" prefix="2/3" pr={pr("passing")}
                    status="Open" health={surface.health ? "Needs rebase" : undefined} />
                ) : <span className="pr-rollup-popover__status">Open · checks passing</span>}
              </button>
            </li>
          </ul>
        </div>
      );
    case "stackLayer":
      return (
        <div className="stack-popover" style={{ position: "relative" }}>
          <ol className="stack-display__list" reversed>
            <li className="stack-display__layer" data-position={2}
              data-stale={surface.stale || undefined} data-current={surface.current || undefined}>
              <span className="stack-display__node" data-tone="passing" aria-hidden="true" />
              <div className="stack-display__text">
                {surface.hasUrl ? (
                  <button type="button" className="stack-display__title stack-display__open" data-force="">Split the renewal test</button>
                ) : <span className="stack-display__title">Split the renewal test</span>}
                <StackLayerMeta prefix="#42" pr={pr("passing")} status="Open"
                  health={surface.health ? "Needs rebase" : undefined} />
                {surface.thread ? (
                  <button type="button" className="stack-display__thread"><span>Lease renewal</span></button>
                ) : null}
              </div>
              <div className="stack-display__position">
                {surface.current && surface.thisPr ? <span className="stack-display__current">This PR</span> : null}
                2/3
              </div>
            </li>
          </ol>
        </div>
      );
    case "automationScreen":
      return (
        <ul className="automation-preview__list">
          <li className={`automation-preview__item${surface.matches ? " is-match" : ""}`} data-force="">
            <span className="automation-preview__meta">2:41 PM · Ada</span>
            <span className="automation-preview__row-text">deploy finished</span>
            <span className="automation-preview__row-actions">
              {surface.matches ? <span className="automation-preview__badge">matches</span> : (
                <span className="automation-preview__badge automation-preview__badge--muted">no match</span>
              )}
              <button className="automation-preview__use-sender" type="button">
                {surface.matches ? "Replay" : "Replay anyway"}
              </button>
            </span>
          </li>
        </ul>
      );
    case "automationEditor":
      return (
        <ul className="automation-preview__list">
          <li className={`automation-preview__item${surface.matched ? " is-match" : ""}`} data-force="">
            <span className="automation-preview__sender">
              <span className="automation-preview__sender-name">{surface.displayName ? "Ada" : "U024BE7LH"}</span>
              {surface.displayName ? <span className="automation-preview__sender-id">U024BE7LH</span> : null}
              {surface.multipleSources ? <span className="automation-preview__source">in #deploys</span> : null}
              <span className="automation-preview__time">{surface.history ? "history · 2m ago" : "2m ago"}</span>
            </span>
            <span className="automation-preview__text">deploy finished</span>
            <span className="automation-preview__row-actions">
              {surface.matched ? <span className="automation-preview__badge">matches</span> : null}
              <button className="automation-preview__use-sender" title="Filter to this sender" type="button">Use sender</button>
            </span>
          </li>
        </ul>
      );
    case "settingsOption":
      return (
        <div className="settings-comp-opts">
          <button type="button" className={`settings-comp-opt${surface.active ? " is-active" : ""}`} data-force="">
            <span aria-hidden="true" className={`settings-comp-opt__radio${surface.active ? " is-on" : ""}`}>
              {surface.active ? <span className="settings-comp-opt__radio-dot" /> : null}
            </span>
            <span className="settings-comp-opt__text">
              <span className="settings-comp-opt__title">
                Compact
                {surface.isDefault ? <span aria-hidden="true" className="settings-comp-opt__defbadge">Default</span> : null}
              </span>
              <span className="settings-comp-opt__sub">Fewer lines per thread row</span>
            </span>
          </button>
        </div>
      );
    case "starCluster":
      return (
        <div style={{ position: "relative", height: 40 }}>
          <button
            type="button"
            data-force=""
            className={`star-map__cluster-label${surface.overview ? " star-map__cluster-label--overview" : ""}${surface.parentGroup ? " star-map__cluster-label--parent" : ""}`}
            aria-pressed={surface.pressed}
            style={{ left: 100, top: 20 }}
          >
            {surface.parentGroup ? <span className="star-map__cluster-kind" aria-hidden="true">↳</span> : null}
            <span className="star-map__cluster-name">catalog</span>
            <span className="star-map__cluster-count">12</span>
          </button>
        </div>
      );
    case "reviewPr":
      return (
        <div className={`review-pr-picker__row${surface.checked ? " is-checked" : ""}`} data-force="">
          <input className="review-pr-picker__input" type="checkbox" checked={surface.checked} readOnly
            aria-label="catalog-api#4182 Retry the lease renewal" />
          <PrChip pr={pr(surface.chipState)} showRepoPrefix onOpen={() => undefined} />
          <label className="review-pr-picker__text">
            <span className="review-pr-picker__title">Retry the lease renewal</span>
            <span className="review-pr-picker__status">
              Open
              {surface.branch ? <>{" · "}<span className="review-pr-picker__branch">lease-retry</span></> : null}
            </span>
          </label>
          <label className="review-pr-picker__age">
            {surface.ageBreak ? <>opened{" "}<span className="review-pr-picker__age-when">2h ago</span></> : "opened 2h ago"}
          </label>
        </div>
      );
  }
}

const root = createRoot(document.getElementById("root")!);

const fixture = {
  render(scenario: AccentTintScenario): void {
    const html = document.documentElement;
    html.dataset.theme = scenario.theme;
    if (scenario.colorTheme) html.dataset.colorTheme = scenario.colorTheme;
    else delete html.dataset.colorTheme;
    // A fresh subtree per scenario, so no forced pseudo state survives.
    flushSync(() => root.render(
      <div key={JSON.stringify(scenario)} id="case"
        style={{ padding: 16, width: 460, background: `var(${scenario.backdrop})` }}>
        <Surface surface={scenario.surface} />
      </div>,
    ));
  },
};

declare global {
  interface Window {
    accentTintModel: typeof fixture;
  }
}

window.accentTintModel = fixture;
