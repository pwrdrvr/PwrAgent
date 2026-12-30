import { prepareHtmlPreviewDocument } from "./html-preview-document";

// Visualize writes fragments whose controls and charts inherit host tokens.
// Full pages supply their own theme. Only public presentation values cross
// into the opaque frame, never a desktop API, file handle or message body.
const fragmentStyles = `
:root {
  --font-sans: system-ui, sans-serif;
  --color-text-primary: var(--foreground); --color-text-secondary: var(--muted-foreground);
  --color-bg-primary: var(--background); --color-border: var(--border);
  --card: var(--surface); --card-foreground: var(--foreground); --popover: var(--surface);
  --popover-foreground: var(--foreground); --secondary: var(--muted); --secondary-foreground: var(--foreground);
  --accent-foreground: var(--foreground); --destructive: var(--red); --input: var(--border);
  --blue: var(--viz-series-1); --orange: var(--viz-series-2); --purple: var(--viz-series-5);
  --yellow: var(--viz-series-6);
  --chart-1: var(--viz-series-1); --chart-2: var(--viz-series-2); --chart-3: var(--green);
  --chart-4: var(--red); --chart-5: var(--viz-series-5); --chart-6: var(--viz-series-6);
  --viz-series-3: var(--green); --viz-series-4: var(--red);
}
* { box-sizing: border-box }
body { margin: 0; padding: 14px; font: 400 var(--font-size-base, 14px)/1.5 var(--font-sans);
  color: var(--foreground, CanvasText); background: var(--background, Canvas); overflow-wrap: anywhere }
h1,h2,h3,h4,p { margin: 0; font-size: inherit }
h1,h2,h3,h4 { font-weight: 600; font-size: 1.12em }
.viz-controls,.visualize-controls,.viz-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px }
.viz-controls,.visualize-controls { align-items: end }
.viz-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr)); gap: 10px }
.viz-stat { display: grid; gap: 2px; align-content: start }
.viz-stat-value { font-size: 1.4em; font-weight: 600 }
.form-label { display: grid; gap: 4px; min-width: 0; max-width: 100% }
.text-small,.form-label,.table-sm { font-size: .9em }
.text-muted,.form-label { color: var(--muted-foreground) }
.text-destructive { color: var(--destructive) }
.sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap }
.table-responsive { overflow-x: auto }
hr { width: 100%; margin: 0; border: 0; border-top: 1px solid var(--border) }
.progress { height: 8px; overflow: hidden; border-radius: 4px; background: var(--muted) }
.progress-bar { height: 100%; background: var(--viz-series-1) }
button,input:not([type=range],[type=checkbox],[type=radio],[type=color]),select,textarea,.card { max-width: 100%; min-width: 0; border: 1px solid var(--border);
  background: var(--surface); color: var(--foreground); font: inherit; padding: 6px 10px; border-radius: 6px }
button,select { cursor: pointer }
button[aria-pressed=true],[aria-selected=true],.is-selected { background: var(--accent); border-color: var(--ring) }
.btn-primary { background: var(--primary); color: var(--primary-foreground); border-color: transparent }
:disabled { opacity: .55; cursor: default }
:focus-visible { outline: 2px solid var(--ring); outline-offset: 1px }
input { accent-color: var(--viz-series-2) }
table { width: 100%; border-collapse: collapse; text-align: start }
th,td { text-align: inherit; padding: 5px 0; border-bottom: 1px solid var(--border) }
.text-end { text-align: end }
.tabular-nums,table { font-variant-numeric: tabular-nums }
svg,img,canvas { max-width: 100% }
`;

const THEME_ID = "pwragent-visualization-theme";

// The parent treats these as hints only. Size and failure signals cannot
// navigate, read files, send turns or grant more permissions.
const bridge = `<script>
(() => {
  const host = parent;
  const send = value => host.postMessage({ visualization: value }, "*");
  function link(event) {
    // Plot links its marks with xlink:href, which an [href] selector misses.
    const xlink = "http://www.w3.org/1999/xlink";
    const anchor = event.composedPath().find(node => node instanceof Element && /^(?:a|area)$/.test(node.localName)
      && (node.hasAttribute("href") || node.hasAttributeNS(xlink, "href")));
    const url = (anchor?.getAttribute("href") ?? anchor?.getAttributeNS(xlink, "href"))?.trim();
    if (!url || url.startsWith("#") || url.startsWith("about:srcdoc#")) return;
    event.preventDefault();
    if (event.isTrusted && event.button <= 1 && url.length <= 8192) send({ link: url });
  }
  addEventListener("click", link, true);
  addEventListener("auxclick", link, true);
  // The sandbox drops window.open without a trace. Offer its address instead.
  // The parent still requires a recent click in this frame.
  window.open = url => {
    if (url) send({ link: String(url) });
    return null;
  };
  addEventListener("error", event => {
    // Chromium reports a deferred resize as an error. Nothing failed to draw.
    if (!/^ResizeObserver loop/.test(event.message || "")) send("error");
  }, true);
  addEventListener("unhandledrejection", () => send("error"));
  addEventListener("securitypolicyviolation", () => send("error"));
  addEventListener("keydown", event => {
    // The browser closes an open popup after this event. That Escape must
    // not also close the expanded view around the chart. Escape never closes
    // a manual popover, and Plot leaves its readout open as one.
    if (event.key !== "Escape"
      || document.querySelector(":popover-open:not([popover=manual i]), dialog:modal")) return;
    queueMicrotask(() => {
      if (!event.defaultPrevented) send("escape");
    });
  });
  addEventListener("message", event => {
    const theme = event.source === host && event.data?.visualizationTheme;
    // Only fragments carry this sheet. A full page keeps its own variables.
    const sheet = document.getElementById("${THEME_ID}");
    if (typeof theme === "string" && sheet) sheet.textContent = theme;
  });
  window.openai = {
    widgetState: null,
    setWidgetState: async state => { window.openai.widgetState = state; }
  };
  addEventListener("DOMContentLoaded", () => {
    const { body, documentElement: root } = document;
    const measure = () => {
      const top = body.getBoundingClientRect().top + scrollY;
      const bottom = parseFloat(getComputedStyle(body).marginBottom) || 0;
      // The root box includes body margins. The body's scroll height also
      // covers content that outgrows a page sized to its frame.
      send(Math.ceil(Math.max(root.getBoundingClientRect().height, top + body.scrollHeight + bottom)));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    observer.observe(body);
  });
})();
</script>`;

/** A style sheet rather than inline properties, so a fragment's own colors win. */
export function visualizationTheme() {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string) => style.getPropertyValue(name).trim();
  const values: Record<string, string> = {
    "color-scheme": style.colorScheme,
    "--font-size-base": token("--transcript-text-size"),
    "--foreground": token("--text-primary"),
    "--muted-foreground": token("--text-secondary"),
    "--background": token("--bg-panel"),
    "--surface": token("--bg-input"),
    "--border": token("--border-strong"),
    "--muted": token("--surface-overlay-soft"),
    "--accent": token("--accent-soft"),
    "--primary": token("--accent-fill"),
    "--primary-foreground": token("--accent-on"),
    "--ring": token("--focus-ring"),
    "--red": token("--danger-text"),
    "--green": token("--success-text"),
    "--viz-series-1": token("--info-text"),
    "--viz-series-2": token("--accent"),
    "--viz-series-5": token("--brand-purple"),
    "--viz-series-6": token("--status-warning"),
  };
  const declarations = Object.entries(values)
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}: ${value};`);
  return `:root { ${declarations.join(" ")} }`;
}

export function visualizationDocument(content: string) {
  // The runtime's import map comes first in a file that draws with Plot.
  const markup = content.replace(/^(?:\s*(?:<!--[\s\S]*?-->|<script type="importmap">[\s\S]*?<\/script>))*/i, "");
  const fullPage = /^\s*<(?:!doctype|html|head|body)\b/i.test(markup);
  // Charts read these colors as they mount, before the frame's load event.
  const styles = fullPage
    ? ""
    : `<style id="${THEME_ID}">${visualizationTheme()}</style><style>${fragmentStyles}</style>`;
  const page = prepareHtmlPreviewDocument(
    `<!doctype html>${styles}${bridge}${content}`,
    { assets: new Map(), stylesheets: new Map() },
    {},
  );
  return {
    srcDoc: page.srcdoc(true),
    incomplete: Boolean(page.blockedRemote || page.missingLocal),
    controls: markup.includes("/controls.js"),
    unsupported: hasUnmappedModule(content, markup),
  };
}

// Only URLs in the injected import map can load. Check that map instead
// of maintaining a second version table in the renderer.
function hasUnmappedModule(content: string, markup: string) {
  const prefix = content.slice(0, content.length - markup.length);
  const mapped = new Set(Array.from(prefix.matchAll(/"(https:\/\/persistent\.oaistatic\.com\/plugins\/visualize\/[\w./-]+\.js)":"data:/g),
    (match) => match[1]));
  for (const match of markup.matchAll(/["'`](https:\/\/persistent\.oaistatic\.com\/plugins\/visualize\/[\w./-]+\.js(?:[?#][^"'\s`]*)?)["'`]/g)) {
    if (!mapped.has(match[1])) return true;
  }
  return false;
}
