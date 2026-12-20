import React, { Suspense, lazy, type ReactElement } from "react";
import ReactDOM from "react-dom/client";
import type {
  DesktopAppearanceDensity,
  DesktopAppearanceFonts,
  DesktopDarkTheme,
  DesktopLightTheme,
  DesktopAppearanceTheme,
  DesktopTextSize,
} from "@pwragent/shared/contracts/settings";
import { App } from "./App";
import { RendererErrorBoundary } from "./features/diagnostics/RendererErrorBoundary";
import { DataTooltipLayer } from "./lib/DataTooltipLayer";
import { ImageGalleryLayer } from "./features/thread-detail/ImageGalleryLayer";
import { RendererRecoveryStateProvider } from "./lib/RendererRecoveryState";
import {
  applyAppearanceAttributes,
  applyFontAttributes,
  resolveTheme,
} from "./lib/appearance";
import { installDevPerformancePruning } from "./lib/dev-performance-pruning";
import { installGlobalRendererErrorHandlers } from "./lib/renderer-error-reporting";
import { mountRendererRoot } from "./lib/renderer-root";
import { startWindowFrameSync } from "./lib/window-frame";
import { preloadBundledFonts } from "./lib/bundled-font-preload";
import "./styles/app.css";

const uninstallGlobalErrorHandlers = installGlobalRendererErrorHandlers();
// Before anything renders, so no face arrives mid-interaction (see the module).
preloadBundledFonts();
const performancePruning = import.meta.env.DEV
  ? installDevPerformancePruning()
  : undefined;

// Subscribe to main → renderer appearance broadcasts. Every window
// (including secondary surfaces like changelog, app-log, license,
// messaging activity) listens here so when the user changes theme or
// density in Settings, the active <html data-theme/data-density>
// attributes update everywhere instead of staying stuck on whatever
// the window bootstrapped with at creation. The main window's
// useAppearance hook also re-applies via its own React state path,
// which means this listener can run unconditionally — the DOM write
// it performs is idempotent against the hook's parallel write.
//
// Done outside React so aux windows (which don't mount useAppearance)
// still get the theme-flip behavior.
const desktopApi = (
  window as unknown as {
    pwragent?: {
      onAppearanceChanged?: (
        callback: (appearance: {
          theme: DesktopAppearanceTheme;
          darkTheme: DesktopDarkTheme;
          lightTheme: DesktopLightTheme;
          density: DesktopAppearanceDensity;
          sidebarTextSize: DesktopTextSize;
          transcriptTextSize: DesktopTextSize;
          calmMotion?: boolean;
          fonts?: DesktopAppearanceFonts;
        }) => void,
      ) => () => void;
      onWindowFullscreen?: (
        callback: (isFullScreen: boolean) => void,
      ) => () => void;
      platform?: string;
      recordStartupProfileEvent?: (
        type: string,
        detail?: Record<string, unknown>,
      ) => void;
    };
  }
).pwragent;
desktopApi?.recordStartupProfileEvent?.("renderer-main-module-start", {
  hash: window.location.hash,
});
if (desktopApi?.platform) {
  document.documentElement.dataset.platform = desktopApi.platform;
}

// No platform gives our dark windows an edge that survives one window over
// another — Linux draws none, and the Windows and macOS outlines vanish against
// our near-black surfaces — so app.css paints one, and has to know when the
// window is maximized and there is no edge left to draw. Every window kind
// starts this, the same way every one of them stamps the platform above: both
// the main shell and the auxiliary windows share the hairline and Linux
// maximize-glyph sync.
startWindowFrameSync(desktopApi?.platform);
const unsubscribeAppearance = desktopApi?.onAppearanceChanged?.(
  (appearance) => {
    applyAppearanceAttributes(
      resolveTheme(appearance.theme),
      appearance.darkTheme,
      appearance.lightTheme,
      appearance.density,
      appearance.sidebarTextSize,
      appearance.transcriptTextSize,
      appearance.calmMotion === true,
    );
    if (appearance.fonts) {
      applyFontAttributes(appearance.fonts);
    }
  },
);

// Mirror native fullscreen state onto <html data-fullscreen>. macOS hides
// the traffic-light stoplights in fullscreen, so app.css reads this to
// drop the reserved stoplight inset that would otherwise leave a dead gap
// at the left of the masthead. Fired by the main window and by the Star
// Map window (the one fullscreenable aux window, which drops its stoplight
// gutter and drag strip the same way); harmless in the others.
const unsubscribeFullscreen = desktopApi?.onWindowFullscreen?.(
  (isFullScreen) => {
    if (isFullScreen) {
      document.documentElement.setAttribute("data-fullscreen", "true");
    } else {
      document.documentElement.removeAttribute("data-fullscreen");
    }
  },
);

// Dev-only: HMR reloads re-evaluate this module without disposing the
// previous listener, so without this we'd accumulate one
// onAppearanceChanged listener per HMR cycle. In production builds
// `import.meta.hot` is undefined and the dispose registration is a
// no-op — same listener, single lifetime.
//
// The global error handlers belong here for the same reason, and the cost
// of leaving them out was visible: each re-evaluation added another
// window `error` listener, so one uncaught error became one
// `reportRendererError` round-trip per accumulated handler. A single pull
// on 2026-08-13 walked one error up to nine duplicate reports in the main
// log before the page reload reset the count.
//
// `import.meta.hot` is a Vite-injected dev-only property. We could pull
// in `vite/client` triple-slash types globally, but that drags more
// surface than we need; this single-site shape augmentation keeps the
// type narrowed without polluting the rest of the renderer types.
const importMetaHot = (
  import.meta as ImportMeta & {
    hot?: { dispose: (callback: () => void) => void };
  }
).hot;
if (importMetaHot) {
  importMetaHot.dispose(() => {
    uninstallGlobalErrorHandlers();
    unsubscribeAppearance?.();
    unsubscribeFullscreen?.();
    performancePruning?.stop();
  });
}

const ChangelogWindow = lazy(async () => ({
  default: (await import("./features/changelog/ChangelogWindow")).ChangelogWindow,
}));
const LogsWindow = lazy(async () => ({
  default: (await import("./features/logs/LogsWindow")).LogsWindow,
}));
const LicenseDocumentWindow = lazy(async () => ({
  default: (await import("./features/license/LicenseDocumentWindow"))
    .LicenseDocumentWindow,
}));
const FederationActivityWindow = lazy(async () => ({
  default: (await import("./features/federation-activity/FederationActivityWindow")).FederationActivityWindow,
}));
const UsageActivityWindow = lazy(async () => ({
  default: (await import("./features/federation-activity/UsageActivityWindow")).UsageActivityWindow,
}));
const ResearchWindow = lazy(async () => ({
  default: (await import("./features/research/ResearchWindow")).ResearchWindow,
}));
const MessagingActivityWindow = lazy(async () => ({
  default: (await import("./features/messaging-activity/MessagingActivityWindow"))
    .MessagingActivityWindow,
}));
const MarkdownFilesWindow = lazy(async () => ({
  default: (await import("./features/thread-detail/MarkdownFilesWindow"))
    .MarkdownFilesWindow,
}));
const SubAgentTranscriptWindow = lazy(async () => ({
  default: (await import("./features/thread-detail/SubAgentTranscriptWindow"))
    .SubAgentTranscriptWindow,
}));
const ToolOutputIncidentExplorerWindow = lazy(async () => ({
  default: (await import("./features/thread-detail/ToolOutputIncidentExplorerWindow"))
    .ToolOutputIncidentExplorerWindow,
}));
const AutomationRunWindow = lazy(async () => ({
  default: (await import("./features/automations/AutomationRunWindow"))
    .AutomationRunWindow,
}));
const ResourcesWindow = lazy(async () => ({
  default: (await import("./features/resources/ResourcesWindow")).ResourcesWindow,
}));
const AutomationsWindow = lazy(async () => ({
  default: (await import("./features/automations/AutomationsWindow")).AutomationsWindow,
}));
const FactoryWindow = lazy(async () => ({
  default: (await import("./features/factory/FactoryWindow")).FactoryWindow,
}));
const StarMapWindow = lazy(async () => ({
  default: (await import("./features/star-map/StarMapWindow")).StarMapWindow,
}));
// Development builds only: the Resources screen over invented fixture data
// and a simulated authority. `import.meta.env.DEV` is a build-time constant,
// so production bundles drop this route and its chunk entirely.
const ResourcesPreviewWindow = import.meta.env.DEV
  ? lazy(async () => ({
    default: (await import("./features/resources/preview/ResourcesPreviewWindow"))
      .ResourcesPreviewWindow,
  }))
  : null;

/**
 * Routes recognized by `chooseRoot` below. The Messaging Activity
 * window loads the same renderer bundle as the main shell but with a
 * URL hash — `main.tsx` reads the hash and mounts a different root
 * for that window. New secondary windows add an entry here; the
 * default fallback is the full `<App />` shell.
 *
 * Each route's `match` runs against the bare hash (no leading `#`).
 * Use `=== "literal"` for exact matches today; if a future deep-link
 * uses a path-style hash like `thread/abc123`, adjust the matcher
 * (e.g. `(h) => h.startsWith("thread/")`) without restructuring.
 */
const routes: Array<{
  match: (hash: string) => boolean;
  render: () => ReactElement;
}> = [
  {
    match: (hash) => hash === "federation-activity",
    render: () => <FederationActivityWindow />,
  },
  {
    // `usage-activity?provider=anthropic` opens on that provider's limits.
    match: (hash) => hash.split("?")[0] === "usage-activity",
    render: () => <UsageActivityWindow />,
  },
  {
    // `research?run=<id>` opens with that run selected.
    match: (hash) => hash.split("?")[0] === "research",
    render: () => <ResearchWindow />,
  },
  {
    match: (hash) => hash === "messaging-activity",
    render: () => <MessagingActivityWindow />,
  },
  {
    match: (hash) => hash === "star-map",
    render: () => <StarMapWindow />,
  },
  {
    match: (hash) => hash === "changelog",
    render: () => <ChangelogWindow />,
  },
  {
    match: (hash) => hash === "license" || hash === "third-party-notices",
    render: () => <LicenseDocumentWindow />,
  },
  {
    match: (hash) => hash === "logs",
    render: () => <LogsWindow />,
  },
  {
    match: (hash) => hash.startsWith("files/"),
    render: () => <MarkdownFilesWindow />,
  },
  {
    match: (hash) => hash.startsWith("sub-agent/"),
    render: () => <SubAgentTranscriptWindow />,
  },
  {
    match: (hash) => hash.startsWith("tool-output-incidents/"),
    render: () => <ToolOutputIncidentExplorerWindow />,
  },
  {
    match: (hash) => hash.startsWith("automation-run/"),
    render: () => <AutomationRunWindow />,
  },
  {
    match: (hash) => hash === "resources" || hash.startsWith("resources/"),
    render: () => <ResourcesWindow />,
  },
  {
    match: (hash) => hash.startsWith("automations?"),
    render: () => <AutomationsWindow />,
  },
  {
    match: (hash) => hash === "factory",
    render: () => <FactoryWindow />,
  },
  ...(ResourcesPreviewWindow
    ? [{
      match: (hash: string) => hash === "resources-preview",
      render: () => <ResourcesPreviewWindow />,
    }]
    : []),
];

function chooseRoot(): ReactElement {
  const hash = window.location.hash.replace(/^#/, "");
  // The Windows custom title bar (AppTitleBar) is rendered inside <App/> —
  // it needs App's handlers + messaging state, and aux windows (matched
  // routes) keep their own chrome.
  return routes.find((route) => route.match(hash))?.render() ?? <App />;
}

desktopApi?.recordStartupProfileEvent?.("react-render:start");
const rendererRoot = chooseRoot();
// Mount through `mountRendererRoot` rather than calling `createRoot` here:
// an HMR update re-executes this module in the live page (see that module's
// notes), and a second `createRoot` on the same container leaves two roots
// fighting over one DOM tree.
mountRendererRoot(
  document.getElementById("root")!,
  <React.StrictMode>
    <RendererRecoveryStateProvider draftsEnabled={rendererRoot.type === App || rendererRoot.type === StarMapWindow}>
      <RendererErrorBoundary>
        <Suspense fallback={null}>{rendererRoot}</Suspense>
      </RendererErrorBoundary>
      {/* Every window's `.tooltip-target[data-tooltip]` controls, drawn on
          document.body so no pane can clip or out-stack them. A sibling of
          the boundary, not a child: it is window chrome that keeps serving
          the recovery fallback, and the boundary's only child stays the
          Suspense the renderer-recovery E2E injects its fault into. */}
      <DataTooltipLayer />
      {/* The lightbox a queued message's thumbnails open. Window-level for
          the same reason: it must outlive the row that opened it, which
          leaves the moment the message is sent. */}
      <ImageGalleryLayer />
    </RendererRecoveryStateProvider>
  </React.StrictMode>,
  (container) => ReactDOM.createRoot(container),
);
desktopApi?.recordStartupProfileEvent?.("react-render:scheduled");
requestAnimationFrame(() => {
  desktopApi?.recordStartupProfileEvent?.("renderer-first-animation-frame");
});
